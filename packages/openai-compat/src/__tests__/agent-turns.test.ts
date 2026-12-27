import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import type {
  AgentConfig,
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  LLMBackend,
  ToolCall,
} from '@cogitator-ai/types';
import { AgentTurnRunner, type AgentTurnRequest, type ConversationItem } from '../index';
import { OpenAIServer, type OpenAIServerConfig } from '../server/api-server';

type Turn = Partial<ChatResponse> | Error;

let turns: Turn[] = [];
let asked: ChatRequest[] = [];
let onRequest: (() => Promise<void>) | undefined;

async function answer(request: ChatRequest): Promise<ChatResponse> {
  asked.push({ ...request, messages: [...request.messages] });
  await onRequest?.();
  const turn = turns.shift() ?? { content: 'ok' };
  if (turn instanceof Error) throw turn;
  return {
    id: 'r',
    content: '',
    finishReason: turn.toolCalls ? 'tool_calls' : 'stop',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    ...turn,
  };
}

const backend: LLMBackend = {
  provider: 'openai',
  chat: answer,
  async *chatStream(request): AsyncGenerator<ChatStreamChunk> {
    const { content, toolCalls, finishReason, usage } = await answer(request);
    if (content) yield { id: 'r', delta: { content } };
    if (toolCalls) yield { id: 'r', delta: { toolCalls } };
    yield { id: 'r', delta: {}, finishReason, usage };
  },
};

const cogitator = new Cogitator({ llm: { backends: { mock: backend } } });

const refunded: string[] = [];
const refund = tool({
  name: 'refund',
  description: 'Refund an order',
  parameters: z.object({ order: z.string() }),
  requiresApproval: true,
  execute: async ({ order }) => {
    refunded.push(order);
    return 'refunded';
  },
});
const clock = tool({
  name: 'clock',
  description: 'The time of the server',
  parameters: z.object({}),
  execute: async () => 'noon',
});

function agent(config: Partial<AgentConfig> = {}): Agent {
  return new Agent({ name: 'support', model: 'mock/m', instructions: 'Be kind.', ...config });
}

const servers: OpenAIServer[] = [];

async function serve(served = agent(), config: OpenAIServerConfig = {}) {
  const server = new OpenAIServer(cogitator, { agents: { support: served }, ...config });
  await server.waitUntilReady();
  servers.push(server);
  const request = async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
    server.getFastify().inject({ method, url, ...(payload && { payload }) });
  return {
    request,
    chat: (body: object) =>
      request('POST', '/v1/chat/completions', {
        model: 'support',
        messages: [{ role: 'user', content: 'Hi' }],
        ...body,
      }),
    respond: (body: object) =>
      request('POST', '/v1/responses', { model: 'support', input: 'Hi', ...body }),
  };
}

/** The data of every SSE frame, parsed unless it is the closing `[DONE]`. */
function frames(body: string): Record<string, unknown>[] {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

const call = (name: string, args: Record<string, unknown> = {}, id = 'm1'): ToolCall => ({
  id,
  name,
  arguments: args,
});

const weather = {
  name: 'get_weather',
  description: 'Weather of a city',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string', description: 'Its name' } },
    required: ['city'],
  },
};

const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };

beforeEach(() => {
  turns = [];
  asked = [];
  onRequest = undefined;
  refunded.length = 0;
});

afterEach(async () => {
  for (const server of servers.splice(0)) await server.getFastify().close();
});

afterAll(() => cogitator.close());

describe('settings of a request', () => {
  const settings = { temperature: 0, top_p: 0.5 };
  const own = { temperature: 0.7, topP: 0.9, maxTokens: 300, stopSequences: ['STOP'] };

  it('reach the model from Chat Completions', async () => {
    const { chat } = await serve(agent(own));
    const tools = [{ type: 'function', function: weather }];
    await chat({ ...settings, tools, max_tokens: 20, stop: 'END' });
    await chat({ stop: ['A', 'B'], max_tokens: 20, max_completion_tokens: 30 });

    expect(asked[0]).toMatchObject({
      temperature: 0,
      topP: 0.5,
      maxTokens: 20,
      stop: ['END'],
    });
    expect(asked[1]).toMatchObject({ stop: ['A', 'B'], maxTokens: 30 });
  });

  it('reach the model from Responses and are given back', async () => {
    const { respond } = await serve(agent(own));
    const body = {
      ...settings,
      parallel_tool_calls: false,
      max_output_tokens: 20,
      tool_choice: 'auto',
      metadata: { order: '7' },
      text: { format: { type: 'json_schema', name: 'answer', schema } },
      tools: [{ type: 'function', ...weather }],
    };
    turns = [{ content: '{"ok":true}' }];
    const response = await respond(body);

    expect(response.json()).toMatchObject(body);
    expect(asked[0]).toMatchObject({
      temperature: 0,
      topP: 0.5,
      maxTokens: 20,
    });
  });

  it.each(['chat', 'respond'] as const)(
    'left out of a %s request leave the agent its own',
    async (endpoint) => {
      const server = await serve(agent(own));
      const response = await server[endpoint]({});

      expect(asked[0]).toMatchObject({
        temperature: 0.7,
        topP: 0.9,
        maxTokens: 300,
        stop: ['STOP'],
      });
      if (endpoint === 'respond') {
        expect(response.json()).toMatchObject({
          max_output_tokens: null,
          metadata: {},
          parallel_tool_calls: true,
          temperature: null,
          text: { format: { type: 'text' } },
          tool_choice: 'auto',
          tools: [],
          top_p: null,
        });
      }
    }
  );

  it.each(['chat', 'respond'] as const)(
    'let the calls of one %s turn run at once with parallel_tool_calls only',
    async (endpoint) => {
      const log: string[] = [];
      const slow = tool({
        name: 'slow',
        description: 'Takes a while',
        parameters: z.object({ id: z.string() }),
        isConcurrencySafe: true,
        execute: async ({ id }) => {
          log.push(`start ${id}`);
          await new Promise((resolve) => setImmediate(resolve));
          log.push(`end ${id}`);
          return id;
        },
      });
      const server = await serve(agent({ tools: [slow] }));
      const both = () => [
        { toolCalls: [call('slow', { id: 'a' }, 'm1'), call('slow', { id: 'b' }, 'm2')] },
        { content: 'done' },
      ];
      turns = [...both(), ...both()];
      await server[endpoint]({ parallel_tool_calls: true });
      expect(log.splice(0)).toEqual(['start a', 'start b', 'end a', 'end b']);
      await server[endpoint]({});
      expect(log).toEqual(['start a', 'end a', 'start b', 'end b']);
    }
  );

  it('ask for JSON of a schema on both endpoints', async () => {
    const { chat, respond } = await serve();
    const format = { name: 'answer', description: 'The answer', schema };
    turns = [{ content: '{"ok":true}' }, { content: '{"ok":true}' }, { content: '{}' }];
    await chat({ response_format: { type: 'json_schema', json_schema: format } });
    await respond({ text: { format: { type: 'json_schema', ...format } } });
    await chat({ response_format: { type: 'json_object' } });

    expect(asked.map((request) => request.responseFormat)).toEqual(
      Array.from({ length: 3 }, () => ({ type: 'json_object' }))
    );
    const instructions = asked.map((request) => request.messages[0].content);
    expect(instructions[0]).toMatch(/^Be kind\.\n\nRespond with a JSON object .*\(answer\)/);
    expect(instructions[0]).toContain(JSON.stringify(schema));
    expect(instructions[1]).toBe(instructions[0]);
    expect(instructions[2]).toBe('Be kind.');
  });
});

describe('content sent in parts', () => {
  it('reaches the model from Chat Completions as text', async () => {
    const { chat } = await serve();
    const text = (value: string) => ({ type: 'text', text: value });
    await chat({
      messages: [
        { role: 'system', content: [text('Answer '), text('briefly.')] },
        { role: 'developer', content: 'In English.' },
        {
          role: 'user',
          content: [
            text('one'),
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
            text('two'),
          ],
        },
        { role: 'assistant', content: [text('No'), { type: 'refusal', refusal: ', sorry' }] },
        {
          role: 'assistant',
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: [text('4'), text('2')] },
      ],
    });

    expect(asked[0].messages).toMatchObject([
      { role: 'system', content: 'Be kind.\n\nAnswer briefly.\n\nIn English.' },
      {
        role: 'user',
        content: [
          'Conversation so far:',
          'User: one\ntwo [1 image(s)]',
          'Assistant: No, sorry',
          'Assistant called function f (call c1) with arguments: {"a":1}',
          'Function result for call c1: 42',
          'Continue the conversation.',
        ].join('\n\n'),
      },
    ]);
  });

  it('reaches the model from Responses, the images of the last message with it', async () => {
    const { respond } = await serve();
    await respond({
      input: [
        { role: 'developer', content: 'In English.' },
        { role: 'user', content: 'Before' },
        { role: 'assistant', content: [{ type: 'output_text', text: 'Yes' }] },
        { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'c1',
          output: [
            { type: 'input_text', text: '4' },
            { type: 'input_text', text: '2' },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'What is' },
            { type: 'input_image', image_url: 'https://example.com/a.png' },
            { type: 'input_text', text: 'this?' },
          ],
        },
      ],
    });

    const [system, user] = asked[0].messages;
    expect(system.content).toBe('Be kind.\n\nIn English.');
    const text = [
      'Conversation so far:',
      'User: Before',
      'Assistant: Yes',
      'Assistant called function f (call c1) with arguments: {}',
      'Function result for call c1: 42',
      'User: What is\nthis?',
    ].join('\n\n');
    expect(user.content).toEqual([
      { type: 'text', text },
      { type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'auto' } },
    ]);
  });

  it.each([
    ['chat', { messages: [{ role: 'system', content: 'Only this' }] }, 'messages'],
    ['respond', { input: [{ role: 'system', content: 'Only this' }] }, 'input'],
  ] as const)('is refused by %s without a message to answer', async (endpoint, body, param) => {
    const server = await serve();
    const response = await server[endpoint](body);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { type: 'invalid_request_error', param } });
    expect(asked).toHaveLength(0);
  });
});

describe('functions of the client', () => {
  const tools = [{ type: 'function', function: weather }];

  it('are offered to the model as declared, next to the tools of the agent', async () => {
    const { chat, respond } = await serve(agent({ tools: [clock] }));
    await chat({ tools });
    await respond({ tools: [{ type: 'function', ...weather }] });
    await chat({ tools: [{ type: 'function', function: { name: 'ping' } }] });

    for (const { tools: offered } of asked.slice(0, 2)) {
      expect(offered).toMatchObject([{ name: 'clock' }, weather]);
    }
    expect(asked[2].tools?.[1]).toMatchObject({
      name: 'ping',
      parameters: { type: 'object', properties: {} },
    });
  });

  it('do not take the place of a tool of the agent', async () => {
    const { chat } = await serve(agent({ tools: [clock] }));
    turns = [{ toolCalls: [call('clock')] }, { content: 'It is noon' }];
    const response = await chat({ tools: [{ type: 'function', function: { name: 'clock' } }] });

    expect(asked[0].tools).toHaveLength(1);
    expect(asked[1].messages.at(-1)).toMatchObject({ role: 'tool', content: '"noon"' });
    expect(response.json()).toMatchObject({
      choices: [{ message: { content: 'It is noon' }, finish_reason: 'stop' }],
    });
  });

  it('are not offered with tool_choice none, and neither are the tools of the agent', async () => {
    const { chat } = await serve(agent({ tools: [clock] }));
    await chat({ tools, tool_choice: 'none' });
    expect(asked[0].tools ?? []).toEqual([]);
  });

  it.each([
    ['chat', { tool_choice: { type: 'function', function: { name: 'clock' } } }],
    ['respond', { tool_choice: { type: 'function', name: 'clock' } }],
  ] as const)('are not needed for %s to force a tool of the agent', async (endpoint, body) => {
    const server = await serve(agent({ tools: [clock] }));
    expect((await server[endpoint](body)).statusCode).toBe(200);
    expect(asked[0].toolChoice).toEqual({ type: 'function', function: { name: 'clock' } });
  });

  it('and the tools of the agent are all that tool_choice may name', async () => {
    const { chat, respond } = await serve(agent({ tools: [clock] }));
    const refused = [
      await chat({ tools, tool_choice: { type: 'function', function: { name: 'missing' } } }),
      await respond({
        tools: [{ type: 'function', ...weather }],
        tool_choice: { type: 'function', name: 'missing' },
      }),
    ];
    for (const response of refused) {
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { param: 'tool_choice' } });
    }
    expect(asked).toHaveLength(0);
  });
});

describe('a tool of the agent that needs an approval', () => {
  it('is declined, as nobody can approve it over this API, and the run goes on', async () => {
    const { chat } = await serve(agent({ tools: [refund] }));
    turns = [{ toolCalls: [call('refund', { order: 'A-1' })] }, { content: 'I may not do that' }];
    const response = await chat({});

    expect(refunded).toEqual([]);
    expect(asked[1].messages.at(-1)).toMatchObject({
      role: 'tool',
      content: expect.stringContaining('nobody can give through this API') as string,
    });
    expect(response.json()).toMatchObject({
      choices: [{ message: { content: 'I may not do that' }, finish_reason: 'stop' }],
    });
  });
});

describe('the limits of a parameter', () => {
  const named = (name: string) => ({ tools: [{ type: 'function', function: { name } }] });

  it.each([
    { temperature: 0, top_p: 0, stop: ['a', 'b', 'c', 'd'] },
    { temperature: 2, top_p: 1, ...named('a-Z_9'.padEnd(64, 'x')) },
  ])('are part of what is taken: %j', async (body) => {
    const { chat } = await serve();
    expect((await chat(body)).statusCode).toBe(200);
  });

  it.each([
    [{ temperature: -0.1 }, 'temperature'],
    [{ temperature: 2.1 }, 'temperature'],
    [{ top_p: 1.1 }, 'top_p'],
    [{ stop: ['a', 'b', 'c', 'd', 'e'] }, 'stop'],
    [{ max_tokens: 0 }, 'max_tokens'],
    [{ messages: [] }, 'messages'],
    [{ model: '' }, 'model'],
    [named('get weather'), 'tools.0.function.name'],
    [named('x'.repeat(65)), 'tools.0.function.name'],
    [named(''), 'tools.0.function.name'],
  ])('refuse %j', async (body, param) => {
    const { chat } = await serve();
    const response = await chat(body);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { type: 'invalid_request_error', param } });
    expect(asked).toHaveLength(0);
  });
});

describe('a turn that waits for function outputs', () => {
  const ask: ConversationItem = { kind: 'user', text: 'Weather?', images: [] };
  const output = (callId: string, text: string): ConversationItem => ({
    kind: 'function_call_output',
    callId,
    output: text,
  });
  const turn = (items: ConversationItem[]): AgentTurnRequest => ({
    agent: agent(),
    items,
    functions: [weather],
    toolChoice: 'auto',
    signal: new AbortController().signal,
  });
  const paused = async (runner: AgentTurnRunner, count = 1) => {
    const toolCalls = Array.from({ length: count }, (_, i) =>
      call('get_weather', { city: `c${i}` }, `m${i}`)
    );
    turns = [{ toolCalls }];
    const result = await runner.run(turn([ask]));
    asked = [];
    return result.functionCalls.map(({ callId }) => callId);
  };
  const roles = () => asked[0].messages.map((message) => message.role);
  const resumed = (calls = 1) => [
    'system',
    'user',
    'assistant',
    ...Array.from({ length: calls }, () => 'tool'),
  ];
  const replayed = ['system', 'user'];

  afterEach(() => {
    vi.useRealTimers();
  });

  it('goes on once with each output at its call, a second time it is replayed', async () => {
    const runner = new AgentTurnRunner(cogitator);
    const [first, second] = await paused(runner, 2);
    const items = [ask, output(second, 'rain'), output(first, 'sun')];
    await runner.run(turn(items));

    expect(roles()).toEqual(resumed(2));
    expect(
      asked[0].messages.slice(-2).map(({ toolCallId, content }) => [toolCallId, content])
    ).toEqual([
      ['m0', '"sun"'],
      ['m1', '"rain"'],
    ]);

    asked = [];
    await runner.run(turn(items));
    expect(roles()).toEqual(replayed);
  });

  it('can be answered again when the model failed on the outputs', async () => {
    const runner = new AgentTurnRunner(cogitator);
    const [callId] = await paused(runner);
    const answered = turn([ask, output(callId, 'sun')]);
    onRequest = () => Promise.reject(new TypeError('connection reset'));
    await expect(runner.run(answered)).rejects.toThrow();

    onRequest = undefined;
    asked = [];
    await runner.run(answered);
    expect(roles()).toEqual(resumed());
  });

  it('reports to each request the tokens of its own model calls', async () => {
    const usage = (inputTokens: number, outputTokens: number) => ({
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      cachedInputTokens: inputTokens / 10,
      reasoningTokens: outputTokens / 5,
    });
    const runner = new AgentTurnRunner(cogitator);
    const items: ConversationItem[] = [ask];
    const spent = [];
    for (const [used, city] of [
      [usage(10, 5), 'Rome'],
      [usage(20, 10), 'Oslo'],
      [usage(40, 20), undefined],
    ] as const) {
      const toolCalls = city && [call('get_weather', { city }, city)];
      turns = [{ usage: used, ...(toolCalls ? { toolCalls } : { content: 'Sunny' }) }];
      const result = await runner.run(turn(items));
      spent.push(result.usage);
      items.push(...result.functionCalls.map(({ callId }) => output(callId, 'sun')));
    }
    expect(spent).toEqual([usage(10, 5), usage(20, 10), usage(40, 20)]);
  });

  it('counts a model call once when the tool it asked for is declined', async () => {
    turns = [{ toolCalls: [call('refund', { order: '7' })] }, { content: 'No' }];
    const result = await new AgentTurnRunner(cogitator).run({
      ...turn([ask]),
      agent: agent({ tools: [refund] }),
    });
    expect(result.usage).toMatchObject({ inputTokens: 20, outputTokens: 10, totalTokens: 30 });
    expect(refunded).toEqual([]);
  });

  it('keeps waiting while the output of one call is missing', async () => {
    const runner = new AgentTurnRunner(cogitator);
    const [first, second] = await paused(runner, 2);
    await runner.run(turn([ask, output(first, 'sun')]));
    expect(roles()).toEqual(replayed);

    asked = [];
    await runner.run(turn([ask, output(first, 'sun'), output(second, 'rain')]));
    expect(roles()).toEqual(resumed(2));
  });

  it('waits ten minutes unless told otherwise', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const usual = new AgentTurnRunner(cogitator);
    const [inTime] = await paused(usual);
    vi.setSystemTime(Date.now() + 10 * 60_000 - 1);
    await usual.run(turn([ask, output(inTime, 'sun')]));
    expect(roles()).toEqual(resumed());

    const [late] = await paused(usual);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await usual.run(turn([ask, output(late, 'sun')]));
    expect(roles()).toEqual(replayed);

    const short = new AgentTurnRunner(cogitator, { pausedTurnTtlMs: 50 });
    const [expired] = await paused(short);
    vi.setSystemTime(Date.now() + 50);
    await short.run(turn([ask, output(expired, 'sun')]));
    expect(roles()).toEqual(replayed);
  });

  it('gives way to newer ones beyond maxPausedTurns', async () => {
    const runner = new AgentTurnRunner(cogitator, { maxPausedTurns: 2 });
    const [oldest] = await paused(runner);
    const [older] = await paused(runner);
    await paused(runner);

    await runner.run(turn([ask, output(oldest, 'sun')]));
    expect(roles()).toEqual(replayed);
    asked = [];
    await runner.run(turn([ask, output(older, 'sun')]));
    expect(roles()).toEqual(resumed());
  });
});

describe('a stream of Chat Completions', () => {
  it('opens with the role and ends with [DONE], the usage null until its own chunk', async () => {
    const { chat } = await serve();
    turns = [{ content: 'Hello' }];
    const response = await chat({ stream: true, stream_options: { include_usage: true } });
    const chunks = frames(response.body);

    expect(response.headers['content-type']).toBe('text/event-stream');
    expect(response.body.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(chunks.map((chunk) => chunk.choices)).toMatchObject([
      [{ delta: { role: 'assistant', content: '', refusal: null }, finish_reason: null }],
      [{ delta: { content: 'Hello' }, finish_reason: null }],
      [{ delta: {}, finish_reason: 'stop' }],
      [],
    ]);
    expect(chunks.map((chunk) => chunk.usage)).toEqual([
      null,
      null,
      null,
      expect.objectContaining({ total_tokens: 15 }),
    ]);
  });

  it('says nothing of usage unless asked', async () => {
    const { chat } = await serve();
    const response = await chat({ stream: true });
    expect(frames(response.body)).toHaveLength(3);
    expect(response.body).not.toContain('"usage"');
  });

  it('ends with the error of a failed run, its details kept to the server', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { chat } = await serve(agent({ maxIterations: 1 }));
    turns = [new TypeError('no route to 10.0.0.5')];
    const response = await chat({ stream: true });
    logged.mockRestore();

    expect(response.body).not.toContain('[DONE]');
    expect(response.body).not.toContain('10.0.0.5');
    expect(frames(response.body).at(-1)).toMatchObject({
      error: { type: 'server_error', code: 'server_error', param: null },
    });
  });

  it('sends comments while the run is silent', async () => {
    const { chat } = await serve(agent(), { sseHeartbeatMs: 5 });
    onRequest = () => new Promise((resolve) => setTimeout(resolve, 60));
    const { body } = await chat({ stream: true });
    const [silent, spoken] = body.split('"content":"ok"');
    expect(silent).toMatch(/^:/m);
    expect(spoken.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });
});

describe('a stream of Responses', () => {
  const events = (body: string) => frames(body).map((event) => event.type);

  it('opens and closes every part of a message in order', async () => {
    const { respond } = await serve();
    turns = [{ content: 'Hello' }];
    const { body } = await respond({ stream: true });

    expect(events(body)).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.output_text.done',
      'response.content_part.done',
      'response.output_item.done',
      'response.completed',
    ]);
    const item = frames(body)[7].item as { id: string };
    expect(frames(body)[4]).toMatchObject({ item_id: item.id, delta: 'Hello' });
    expect(item).toMatchObject({ status: 'completed', content: [{ text: 'Hello' }] });
  });

  it('gives a function call with its arguments, no message when nothing was said', async () => {
    const { respond } = await serve();
    turns = [{ toolCalls: [call('get_weather', { city: 'Rome' })] }];
    const { body } = await respond({ stream: true, tools: [{ type: 'function', ...weather }] });

    expect(events(body)).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.function_call_arguments.delta',
      'response.function_call_arguments.done',
      'response.output_item.done',
      'response.completed',
    ]);
    const [, , added, delta, , done] = frames(body);
    expect(added).toMatchObject({ item: { arguments: '', status: 'in_progress' } });
    expect(delta).toMatchObject({ delta: '{"city":"Rome"}' });
    expect(done).toMatchObject({ item: { name: 'get_weather', arguments: '{"city":"Rome"}' } });
  });

  it('ends incomplete when the answer was cut', async () => {
    const { respond } = await serve();
    turns = [{ content: 'Hel', finishReason: 'length' }];
    const { body } = await respond({ stream: true });
    expect(frames(body).at(-1)).toMatchObject({
      type: 'response.incomplete',
      response: {
        status: 'incomplete',
        completed_at: null,
        output: [{ status: 'incomplete' }],
      },
    });
  });
});

describe('stored responses', () => {
  it('list their input newest first or in order, page by page, with ids', async () => {
    const { respond, request } = await serve();
    const { id } = (
      await respond({
        input: [
          { role: 'user', content: 'one', id: 'msg_mine' },
          { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
          { type: 'function_call_output', call_id: 'c1', output: 'x' },
          { role: 'user', content: 'two' },
        ],
      })
    ).json<{ id: string }>();
    const list = async (query: string) =>
      (await request('GET', `/v1/responses/${id}/input_items${query}`)).json<{
        data: { id: string }[];
        has_more: boolean;
      }>();

    const all = await list('?order=asc');
    const ids = all.data.map((item) => item.id);
    expect(ids).toEqual([
      'msg_mine',
      expect.stringMatching(/^fc_/),
      expect.stringMatching(/^fco_/),
      expect.stringMatching(/^msg_/),
    ]);
    expect((await list('')).data.map((item) => item.id)).toEqual([...ids].reverse());
    const page = await list(`?order=asc&limit=2&after=${ids[0]}`);
    expect(page.data.map((item) => item.id)).toEqual(ids.slice(1, 3));
    expect(page.has_more).toBe(true);
    for (const query of ['?limit=0', '?order=up']) {
      const refused = await request('GET', `/v1/responses/${id}/input_items${query}`);
      expect(refused.statusCode).toBe(400);
    }
  });

  it('carry a function call on to the next response', async () => {
    const { respond } = await serve();
    turns = [{ content: 'Let me look.', toolCalls: [call('get_weather', { city: 'Rome' })] }];
    const first = (await respond({ tools: [{ type: 'function', ...weather }] })).json<{
      id: string;
      output: { call_id?: string }[];
    }>();
    await respond({ previous_response_id: first.id, input: 'Never mind' });

    expect(asked[1].messages.at(-1)?.content).toBe(
      [
        'Conversation so far:',
        'User: Hi',
        'Assistant: Let me look.',
        `Assistant called function get_weather (call ${first.output[1].call_id}) with arguments: {"city":"Rome"}`,
        'User: Never mind',
      ].join('\n\n')
    );
  });

  it('are the latest maxStoredResponses, and none with store false', async () => {
    const { respond, request } = await serve(agent(), { maxStoredResponses: 2 });
    const ids: string[] = [];
    for (const body of [{}, {}, {}, { store: false }]) {
      ids.push((await respond(body)).json<{ id: string }>().id);
    }
    const statuses = [];
    for (const id of ids) statuses.push((await request('GET', `/v1/responses/${id}`)).statusCode);
    expect(statuses).toEqual([404, 200, 200, 404]);
  });

  it('are gone once deleted, a second time a 404', async () => {
    const { respond, request } = await serve();
    const { id } = (await respond({})).json<{ id: string }>();
    const url = `/v1/responses/${id}`;
    expect((await request('DELETE', url)).json()).toEqual({
      id,
      object: 'response',
      deleted: true,
    });
    expect((await request('DELETE', url)).statusCode).toBe(404);
    expect((await request('GET', `${url}/input_items`)).statusCode).toBe(404);
  });

  it('say when the provider withheld the answer', async () => {
    const { respond } = await serve();
    turns = [{ content: 'I ca', finishReason: 'content_filter' }];
    expect((await respond({})).json()).toMatchObject({
      status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
    });
  });
});

it('answers a model that is not served with 404 on Responses', async () => {
  const { respond } = await serve();
  const response = await respond({ model: 'gpt-5' });
  expect(response.statusCode).toBe(404);
  expect(response.json()).toMatchObject({ error: { code: 'model_not_found', param: 'model' } });
});
