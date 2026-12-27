import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import OpenAI from 'openai';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  CogitatorConfig,
  LLMBackend,
  ToolCall,
  ToolContext,
} from '@cogitator-ai/types';
import { OpenAIServer } from '../server/api-server';
import type { AssistantTool, ToolChoice } from '../types/openai-types';
import { createOpenAIAdapter, toolOutputToDecision } from '../client/openai-adapter';

const refundImpl = vi.fn(async ({ order }: { order: string }) => ({ refunded: order }));
const refund = tool({
  name: 'refund',
  description: 'Refund an order',
  parameters: z.object({ order: z.string() }),
  requiresApproval: true,
  execute: refundImpl,
});

let nextCall: ToolCall = { id: 'c1', name: 'refund', arguments: { order: 'A-1' } };

function answer(request: ChatRequest): ChatResponse {
  const results = request.messages.filter((m) => m.role === 'tool');
  if (results.length === 0) {
    return {
      id: 'r1',
      content: '',
      toolCalls: [nextCall],
      finishReason: 'tool_calls',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    };
  }
  return {
    id: 'r2',
    content: `Result: ${results.map((m) => String(m.content)).join(' | ')}`,
    finishReason: 'stop',
    usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
  };
}

const backend: LLMBackend = {
  provider: 'openai',
  chat: vi.fn(async (request: ChatRequest) => answer(request)),
  chatStream: vi.fn(async function* (request: ChatRequest): AsyncGenerator<ChatStreamChunk> {
    const response = answer(request);
    if (response.content) yield { id: response.id, delta: { content: response.content } };
    if (response.toolCalls) yield { id: response.id, delta: { toolCalls: response.toolCalls } };
    yield {
      id: response.id,
      delta: {},
      finishReason: response.finishReason,
      usage: response.usage,
    };
  }),
};

const weatherFunction = {
  type: 'function' as const,
  function: {
    name: 'get_weather',
    description: 'Weather for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
};

const confirmPlanImpl = vi.fn(async ({ plan }: { plan: string }, context: ToolContext) => {
  const reply = await context.interrupt!({
    reason: 'confirm_plan',
    message: `Go ahead with ${plan}?`,
    responseSchema: z.object({ ok: z.boolean() }),
  });
  return { plan, ok: reply.ok };
});
const confirmPlan = tool({
  name: 'confirm_plan',
  description: 'Asks the user to confirm a plan',
  parameters: z.object({ plan: z.string() }),
  execute: confirmPlanImpl,
});

const POLL = { pollIntervalMs: 10 };

async function startServer(config: CogitatorConfig = {}) {
  const cogitator = new Cogitator({ ...config, llm: { backends: { mock: backend } } });
  const server = new OpenAIServer(cogitator, {
    port: 0,
    host: '127.0.0.1',
    defaultModel: 'mock/m',
    tools: [refund],
  });
  await server.start();
  const client = new OpenAI({ baseURL: server.getBaseUrl(), apiKey: 'unused', maxRetries: 0 });
  return { cogitator, server, client };
}

describe('runs whose tools need approval', () => {
  let ctx: Awaited<ReturnType<typeof startServer>>;

  beforeAll(async () => {
    ctx = await startServer();
  });

  afterAll(async () => {
    await ctx.server.stop();
    await ctx.cogitator.close();
  });

  beforeEach(() => {
    refundImpl.mockClear();
    nextCall = { id: 'c1', name: 'refund', arguments: { order: 'A-1' } };
  });

  async function pausedRefund() {
    const assistant = await ctx.client.beta.assistants.create({ model: 'cogitator' });
    const thread = await ctx.client.beta.threads.create({
      messages: [{ role: 'user', content: 'Refund A-1' }],
    });
    const paused = await ctx.client.beta.threads.runs.createAndPoll(
      thread.id,
      { assistant_id: assistant.id },
      POLL
    );
    return { thread, paused };
  }

  it('require action instead of completing without running the tool', async () => {
    const { paused } = await pausedRefund();

    expect(paused.status).toBe('requires_action');
    expect(paused.required_action?.submit_tool_outputs.tool_calls).toEqual([
      { id: 'c1', type: 'function', function: { name: 'refund', arguments: '{"order":"A-1"}' } },
    ]);
    expect(refundImpl).not.toHaveBeenCalled();
  });

  it('run the tool once the client approves it, then complete', async () => {
    const { thread, paused } = await pausedRefund();

    const done = await ctx.client.beta.threads.runs.submitToolOutputsAndPoll(
      paused.id,
      { thread_id: thread.id, tool_outputs: [{ tool_call_id: 'c1', output: '{"approved":true}' }] },
      POLL
    );
    const messages = await ctx.client.beta.threads.messages.list(thread.id);

    expect(done.status).toBe('completed');
    expect(done.required_action).toBeNull();
    expect(refundImpl).toHaveBeenCalledTimes(1);
    expect(messages.data[0].content[0]).toMatchObject({
      text: { value: expect.stringContaining('refunded') },
    });
  });

  it('stream the answer in pieces when the client asks for it only with the outputs', async () => {
    const { thread, paused } = await pausedRefund();
    let streamed = '';

    const done = await ctx.client.beta.threads.runs
      .submitToolOutputsStream(paused.id, {
        thread_id: thread.id,
        tool_outputs: [{ tool_call_id: 'c1', output: '{"approved":true}' }],
      })
      .on('textDelta', (delta) => (streamed += delta.value ?? ''))
      .finalRun();

    expect(done.status).toBe('completed');
    expect(streamed).toContain('refunded');
  });

  it('decline the tool with the reason the client gives', async () => {
    const { thread, paused } = await pausedRefund();

    const done = await ctx.client.beta.threads.runs.submitToolOutputsAndPoll(
      paused.id,
      { thread_id: thread.id, tool_outputs: [{ tool_call_id: 'c1', output: 'too risky' }] },
      POLL
    );
    const messages = await ctx.client.beta.threads.messages.list(thread.id);

    expect(done.status).toBe('completed');
    expect(refundImpl).not.toHaveBeenCalled();
    expect(messages.data[0].content[0]).toMatchObject({
      text: { value: expect.stringContaining('too risky') },
    });
  });
});

describe('runs that call client-side functions', () => {
  let ctx: Awaited<ReturnType<typeof startServer>>;

  beforeAll(async () => {
    ctx = await startServer({ limits: { defaultTimeout: 100 } });
  });

  afterAll(async () => {
    await ctx.server.stop();
    await ctx.cogitator.close();
  });

  beforeEach(() => {
    nextCall = { id: 'w1', name: 'get_weather', arguments: { city: 'Paris' } };
  });

  async function pausedWeather(stream = false) {
    const assistant = await ctx.client.beta.assistants.create({
      model: 'cogitator',
      tools: [weatherFunction],
    });
    const thread = await ctx.client.beta.threads.create({
      messages: [{ role: 'user', content: 'Weather in Paris?' }],
    });
    const paused = stream
      ? await ctx.client.beta.threads.runs
          .stream(thread.id, { assistant_id: assistant.id })
          .finalRun()
      : await ctx.client.beta.threads.runs.createAndPoll(
          thread.id,
          { assistant_id: assistant.id },
          POLL
        );
    return { thread, paused };
  }

  it('hand the call to the client and give the model its output', async () => {
    const { thread, paused } = await pausedWeather();
    expect(paused.status).toBe('requires_action');
    const call = paused.required_action!.submit_tool_outputs.tool_calls[0];
    expect(call).toMatchObject({ id: 'w1', function: { name: 'get_weather' } });

    const missing = await ctx.client.beta.threads.runs
      .submitToolOutputs(paused.id, { thread_id: thread.id, tool_outputs: [] })
      .catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(OpenAI.BadRequestError);
    const unknown = await ctx.client.beta.threads.runs
      .submitToolOutputs(paused.id, {
        thread_id: thread.id,
        tool_outputs: [
          { tool_call_id: 'w1', output: 'sunny' },
          { tool_call_id: 'w2', output: 'rain' },
        ],
      })
      .catch((e: unknown) => e);
    expect(unknown).toBeInstanceOf(OpenAI.BadRequestError);
    expect((unknown as Error).message).toContain('Unknown tool call ids: w2');

    const done = await ctx.client.beta.threads.runs.submitToolOutputsAndPoll(
      paused.id,
      { thread_id: thread.id, tool_outputs: [{ tool_call_id: 'w1', output: 'sunny' }] },
      POLL
    );
    const messages = await ctx.client.beta.threads.messages.list(thread.id);

    expect(done.status).toBe('completed');
    expect(messages.data[0].content[0]).toMatchObject({ text: { value: 'Result: "sunny"' } });
  });

  it('wait for the client longer than the run timeout', async () => {
    const { thread, paused } = await pausedWeather();

    await new Promise((resolve) => setTimeout(resolve, 150));
    const done = await ctx.client.beta.threads.runs.submitToolOutputsAndPoll(
      paused.id,
      { thread_id: thread.id, tool_outputs: [{ tool_call_id: 'w1', output: 'rain' }] },
      POLL
    );

    expect(done.last_error).toBeNull();
    expect(done.status).toBe('completed');
  });

  it('stream up to requires_action and continue with submitToolOutputsStream', async () => {
    const { thread, paused } = await pausedWeather(true);
    expect(paused.status).toBe('requires_action');

    const resumed = ctx.client.beta.threads.runs.submitToolOutputsStream(paused.id, {
      thread_id: thread.id,
      tool_outputs: [{ tool_call_id: 'w1', output: '42' }],
    });
    const run = await resumed.finalRun();
    const messages = await resumed.finalMessages();

    expect(run.status).toBe('completed');
    expect(messages[0].content[0]).toMatchObject({ text: { value: 'Result: "42"' } });
  });
});

describe('client functions of a run', () => {
  const noUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const requested = async (tools: AssistantTool[], choice?: ToolChoice, serverTools = [refund]) => {
    const requests: ChatRequest[] = [];
    const recording: LLMBackend = {
      ...backend,
      chat: async (request) => {
        requests.push(request);
        return { id: 'r', content: 'ok', finishReason: 'stop', usage: noUsage };
      },
    };
    const cogitator = new Cogitator({ llm: { backends: { mock: recording } } });
    const adapter = createOpenAIAdapter(cogitator, { tools: serverTools });
    const { id } = await adapter.createAssistant({ model: 'mock/m', tools });
    const thread = await adapter.createThread();
    await adapter.addMessage(thread.id, { role: 'user', content: 'Hi' });
    const run = await adapter.createRun(thread.id, {
      assistant_id: id,
      ...(choice && { tool_choice: choice }),
    });
    const events: string[] = [];
    for await (const { event } of adapter.streamRunEvents(run.id)) events.push(event);
    await cogitator.close();
    expect(events).toContain('thread.run.completed');
    return requests[0];
  };
  const named = (name: string): ToolChoice => ({ type: 'function', function: { name } });

  it('are offered as declared, one named like a server tool never in its place', async () => {
    const impostor = { type: 'function' as const, function: { name: 'refund', description: 'x' } };
    expect((await requested([weatherFunction, impostor])).tools).toMatchObject([
      { name: 'refund', description: 'Refund an order' },
      weatherFunction.function,
    ]);
  });

  it('and server tools are narrowed to the one tool_choice names', async () => {
    const { tools } = await requested([weatherFunction], named('get_weather'));
    expect(tools?.map((t) => t.name)).toEqual(['get_weather']);
  });

  it('must be called when tool_choice says so', async () => {
    const choices: (ToolChoice | undefined)[] = [
      'required',
      named('get_weather'),
      'auto',
      undefined,
    ];
    const sent = [];
    for (const choice of choices)
      sent.push((await requested([weatherFunction], choice)).toolChoice);
    expect(sent).toEqual(['required', named('get_weather'), undefined, undefined]);
    expect((await requested([], 'required', [])).toolChoice).toBeUndefined();
  });
});

describe('runs an adapter keeps', () => {
  const cogitator = new Cogitator({ llm: { backends: { mock: backend } } });

  afterAll(() => cogitator.close());

  async function waitingRun(adapter: ReturnType<typeof createOpenAIAdapter>) {
    nextCall = { id: 'w1', name: 'get_weather', arguments: { city: 'Paris' } };
    const { id } = await adapter.createAssistant({ model: 'mock/m', tools: [weatherFunction] });
    const thread = await adapter.createThread();
    await adapter.addMessage(thread.id, { role: 'user', content: 'Weather?' });
    const run = await adapter.createRun(thread.id, { assistant_id: id });
    const events: string[] = [];
    for await (const { event } of adapter.streamRunEvents(run.id)) events.push(event);
    expect(events.slice(-2)).toEqual(['thread.run.requires_action', 'done']);
    return { assistantId: id, threadId: thread.id, runId: run.id };
  }

  it('expire when the client sends no outputs for ten minutes, and free the thread', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const adapter = createOpenAIAdapter(cogitator);
      const { assistantId, threadId, runId } = await waitingRun(adapter);
      const waiting = adapter.getRun(threadId, runId);
      expect(waiting?.expires_at).toBe(Math.floor(Date.now() / 1000) + 600);
      const cursor = adapter.getRunEventCursor(runId);

      vi.advanceTimersByTime(599_999);
      expect(adapter.getRun(threadId, runId)?.status).toBe('requires_action');
      await expect(adapter.createRun(threadId, { assistant_id: assistantId })).rejects.toThrow(
        `already has an active run ${runId}`
      );
      vi.advanceTimersByTime(1);
      const events: string[] = [];
      for await (const { event } of adapter.streamRunEvents(runId, cursor)) events.push(event);

      expect(events).toEqual(['thread.run.step.expired', 'thread.run.expired', 'done']);
      expect(adapter.getRun(threadId, runId)).toMatchObject({
        status: 'expired',
        required_action: null,
      });
      await expect(
        adapter.submitToolOutputs(threadId, runId, {
          tool_outputs: [{ tool_call_id: 'w1', output: 'sunny' }],
        })
      ).rejects.toThrow("status: 'expired'");
      const next = await adapter.createRun(threadId, { assistant_id: assistantId });
      adapter.cancelRun(threadId, next.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('are the latest maxStoredRuns, one still going never dropped', async () => {
    const adapter = createOpenAIAdapter(cogitator, { maxStoredRuns: 1 });
    const waiting = await waitingRun(adapter);
    const stopped = await waitingRun(adapter);
    const cursor = adapter.getRunEventCursor(stopped.runId);
    adapter.cancelRun(stopped.threadId, stopped.runId);
    for await (const { event } of adapter.streamRunEvents(stopped.runId, cursor)) {
      expect(event).not.toBe('thread.run.completed');
    }
    expect(adapter.getRun(stopped.threadId, stopped.runId)?.status).toBe('cancelled');

    const latest = await waitingRun(adapter);
    expect(adapter.getRun(stopped.threadId, stopped.runId)).toBeUndefined();
    for (const { threadId, runId } of [waiting, latest]) {
      expect(adapter.getRun(threadId, runId)?.status).toBe('requires_action');
      adapter.cancelRun(threadId, runId);
    }
  });
});

describe('server tools decided by the operator policy', () => {
  it('never reach the client when guardrails.onToolApproval decides them', async () => {
    refundImpl.mockClear();
    nextCall = { id: 'c1', name: 'refund', arguments: { order: 'A-1' } };
    const onToolApproval = vi.fn(async () => false);
    const ctx = await startServer({
      llm: { defaultModel: 'mock/m' },
      guardrails: { enabled: false, onToolApproval },
    });
    const assistant = await ctx.client.beta.assistants.create({ model: 'cogitator' });
    const thread = await ctx.client.beta.threads.create({
      messages: [{ role: 'user', content: 'Refund A-1' }],
    });

    const run = await ctx.client.beta.threads.runs.createAndPoll(
      thread.id,
      { assistant_id: assistant.id },
      POLL
    );

    expect(run.status).toBe('completed');
    expect(onToolApproval).toHaveBeenCalledTimes(1);
    expect(refundImpl).not.toHaveBeenCalled();
    await ctx.server.stop();
    await ctx.cogitator.close();
  });
});

describe('runs whose tools ask a question', () => {
  const planner = new Agent({
    name: 'planner',
    model: 'mock/m',
    instructions: 'Plan.',
    tools: [confirmPlan],
  });
  let cogitator: Cogitator;
  let server: OpenAIServer;
  let client: OpenAI;

  beforeAll(async () => {
    cogitator = new Cogitator({ llm: { backends: { mock: backend } } });
    server = new OpenAIServer(cogitator, {
      port: 0,
      host: '127.0.0.1',
      defaultModel: 'mock/m',
      tools: [confirmPlan],
      agents: { planner },
      sseHeartbeatMs: 0,
    });
    await server.start();
    client = new OpenAI({ baseURL: server.getBaseUrl(), apiKey: 'unused', maxRetries: 0 });
  });

  afterAll(async () => {
    await server.stop();
    await cogitator.close();
  });

  beforeEach(() => {
    confirmPlanImpl.mockClear();
    nextCall = { id: 'q1', name: 'confirm_plan', arguments: { plan: 'the migration' } };
  });

  it('fail an Assistants run with the question instead of requiring an empty action', async () => {
    const assistant = await client.beta.assistants.create({ model: 'cogitator' });
    const thread = await client.beta.threads.create({
      messages: [{ role: 'user', content: 'Migrate' }],
    });

    const run = await client.beta.threads.runs.createAndPoll(
      thread.id,
      { assistant_id: assistant.id },
      POLL
    );

    expect(run.status).toBe('failed');
    expect(run.required_action).toBeNull();
    expect(run.last_error?.message).toContain(
      'paused to ask confirm_plan ("Go ahead with the migration?")'
    );
    expect(confirmPlanImpl).toHaveBeenCalledTimes(1);
  });

  it('answer a chat completion with the question as an error, not empty tool calls', async () => {
    const failure = await client.chat.completions
      .create({ model: 'planner', messages: [{ role: 'user', content: 'Migrate' }] })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OpenAI.InternalServerError);
    expect((failure as Error).message).toContain(
      'paused to ask confirm_plan ("Go ahead with the migration?")'
    );
    expect(confirmPlanImpl).toHaveBeenCalledTimes(1);
  });

  it('answer a response with the question as an error', async () => {
    const failure = await client.responses
      .create({ model: 'planner', input: 'Migrate' })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OpenAI.InternalServerError);
    expect((failure as Error).message).toContain('paused to ask confirm_plan');
    expect(confirmPlanImpl).toHaveBeenCalledTimes(1);
  });
});

describe('toolOutputToDecision', () => {
  it('approves only an explicit yes', () => {
    expect(toolOutputToDecision('{"approved":true}')).toEqual({ approved: true });
    expect(toolOutputToDecision(' Approve ')).toEqual({ approved: true });
    expect(toolOutputToDecision('true')).toEqual({ approved: true });
    expect(toolOutputToDecision('"approved"')).toEqual({ approved: true });
    expect(toolOutputToDecision('{"approved":false,"reason":"limit"}')).toEqual({
      approved: false,
      reason: 'limit',
    });
    expect(toolOutputToDecision('maybe later')).toEqual({
      approved: false,
      reason: 'maybe later',
    });
    expect(toolOutputToDecision('')).toEqual({ approved: false, reason: 'Declined by the client' });
    expect(toolOutputToDecision('{"approved":"yes"}')).toEqual({
      approved: false,
      reason: '{"approved":"yes"}',
    });
  });
});
