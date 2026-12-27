import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { tool } from '../tool';
import { z } from 'zod';
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  LLMBackend,
  Message,
  ToolContext,
} from '@cogitator-ai/types';
import { stayOffline } from './helpers/offline-models';

stayOffline();

const createMockBackend = () => {
  const responses: ChatResponse[] = [];
  let responseIndex = 0;

  const backend: LLMBackend = {
    provider: 'openai',
    chat: vi.fn(async () => {
      const response = responses[responseIndex] ?? responses[0];
      if (responseIndex < responses.length - 1) {
        responseIndex++;
      }
      return (
        response ?? {
          id: 'mock_response',
          content: 'Hello!',
          finishReason: 'stop' as const,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        }
      );
    }),
    chatStream: vi.fn(async function* (): AsyncGenerator<ChatStreamChunk> {
      yield {
        id: 'stream_1',
        delta: { content: 'Hello' },
      };
      yield {
        id: 'stream_1',
        delta: { content: ' world!' },
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    }),
  };

  return {
    backend,
    setResponse(response: ChatResponse) {
      responses.length = 0;
      responses.push(response);
      responseIndex = 0;
    },
    setResponses(newResponses: ChatResponse[]) {
      responses.length = 0;
      responses.push(...newResponses);
      responseIndex = 0;
    },
  };
};

vi.mock('../llm/index', async (importOriginal) => {
  const original = await importOriginal<typeof import('../llm/index')>();
  return {
    ...original,
    createLLMBackend: vi.fn(),
  };
});

describe('Cogitator', () => {
  let mockBackendHelper: ReturnType<typeof createMockBackend>;

  beforeEach(async () => {
    mockBackendHelper = createMockBackend();

    const { createLLMBackend } = await import('../llm/index');
    vi.mocked(createLLMBackend).mockReturnValue(mockBackendHelper.backend);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const createTestAgent = (overrides?: Partial<ConstructorParameters<typeof Agent>[0]>) =>
    new Agent({
      name: 'test-agent',
      model: 'openai/gpt-4o-mini',
      instructions: 'You are a helpful assistant.',
      ...overrides,
    });

  describe('run()', () => {
    const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
    const calls = (name: string, args: Record<string, unknown> = {}): ChatResponse => ({
      id: 'resp_calls',
      content: '',
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'call_1', name, arguments: args }],
      usage,
    });
    const says = (content: string): ChatResponse => ({
      id: 'resp_answer',
      content,
      finishReason: 'stop',
      usage,
    });

    it('answers with the output, what it used and the ids of the run', async () => {
      const cog = new Cogitator();
      const agent = createTestAgent();
      mockBackendHelper.setResponse(says('Test response'));

      const first = await cog.run(agent, { input: 'Test' });
      const second = await cog.run(agent, { input: 'Test', threadId: 'my-custom-thread' });

      expect(first).toMatchObject({ output: 'Test response', agentId: agent.id, usage });
      expect(first.runId).toMatch(/^run_/);
      expect(first.threadId).toMatch(/^thread_/);
      expect(first.trace.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(second.runId).not.toBe(first.runId);
      expect(second.threadId).toBe('my-custom-thread');

      await cog.close();
    });

    it('rejects pre-aborted runs before calling the backend', async () => {
      const cog = new Cogitator();
      const controller = new AbortController();
      controller.abort(new Error('Parent run cancelled'));

      await expect(
        cog.run(createTestAgent(), { input: 'Hello', signal: controller.signal })
      ).rejects.toThrow('Parent run cancelled');
      expect(mockBackendHelper.backend.chat).not.toHaveBeenCalled();

      await cog.close();
    });

    it.each([
      ['a model that never answers, by the timeout of the run', 60_000, 5],
      ['a tool that never returns, by the timeout of the agent', 30, undefined],
    ])('ends a run held by %s', async (_name, agentTimeout, runTimeout) => {
      const cog = new Cogitator();
      const never = () => new Promise<never>(() => {});
      const stuck = tool({
        name: 'stuck',
        description: 'Never returns, whatever its signal says',
        parameters: z.object({}),
        execute: never,
      });
      if (runTimeout === undefined) mockBackendHelper.setResponse(calls('stuck'));
      else vi.mocked(mockBackendHelper.backend.chat).mockImplementation(never);

      await expect(
        cog.run(createTestAgent({ tools: [stuck], timeout: agentTimeout }), {
          input: 'Hang',
          ...(runTimeout !== undefined && { timeout: runTimeout }),
        })
      ).rejects.toThrow(`Run timed out after ${runTimeout ?? agentTimeout}ms`);

      await cog.close();
    });

    it('gives tools the channel, topic and conversation of the run', async () => {
      const cog = new Cogitator();
      const contexts: ToolContext[] = [];
      const where = tool({
        name: 'where',
        description: 'Say where the run is',
        parameters: z.object({}),
        execute: async (_args, context) => {
          contexts.push(context);
          return { ok: true };
        },
      });
      mockBackendHelper.setResponses([calls('where'), says('Here')]);
      const place = {
        channelType: 'telegram',
        channelId: '-100',
        topicId: '7',
        conversationId: 'thread:root',
      };

      await cog.run(createTestAgent({ tools: [where] }), { input: 'Where am I?', ...place });

      expect(contexts[0]).toMatchObject(place);
      await cog.close();
    });

    it('feeds each tool result back to the model before its next call', async () => {
      const cog = new Cogitator();
      const added: [number, number][] = [];
      const numbers = z.object({ a: z.number(), b: z.number() });
      const multiply = tool({
        name: 'multiply',
        description: 'Multiply two numbers',
        parameters: numbers,
        execute: async ({ a, b }) => ({ result: a * b }),
      });
      const add = tool({
        name: 'add',
        description: 'Add two numbers',
        parameters: numbers,
        execute: async ({ a, b }) => {
          added.push([a, b]);
          return { result: a + b };
        },
      });
      mockBackendHelper.setResponses([
        {
          id: 'resp_1',
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call_multiply', name: 'multiply', arguments: { a: 3, b: 4 } }],
          usage,
        },
        {
          id: 'resp_2',
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call_add', name: 'add', arguments: { a: 12, b: 5 } }],
          usage,
        },
        { id: 'resp_3', content: 'It is 17.', finishReason: 'stop', usage },
      ]);

      const seen: Message[][] = [];
      const { backend } = mockBackendHelper;
      const chat = backend.chat.bind(backend);
      backend.chat = vi.fn((request: ChatRequest) => {
        seen.push(structuredClone(request.messages));
        return chat(request);
      });

      const result = await cog.run(createTestAgent({ tools: [multiply, add] }), {
        input: 'What is 3 times 4, plus 5?',
      });

      const toolResult = (messages: Message[] | undefined, id: string) =>
        messages?.find((message) => message.role === 'tool' && message.toolCallId === id)?.content;
      expect(seen).toHaveLength(3);
      expect(toolResult(seen[0], 'call_multiply')).toBeUndefined();
      expect(String(toolResult(seen[1], 'call_multiply'))).toContain('12');
      expect(toolResult(seen[1], 'call_add')).toBeUndefined();
      expect(String(toolResult(seen[2], 'call_multiply'))).toContain('12');
      expect(String(toolResult(seen[2], 'call_add'))).toContain('17');
      expect(added).toEqual([[12, 5]]);
      expect(result.toolCalls.map((call) => call.name)).toEqual(['multiply', 'add']);
      expect(result.output).toBe('It is 17.');

      await cog.close();
    });

    it('tells the model what a tool that threw said, and goes on', async () => {
      const cog = new Cogitator();
      const failing = tool({
        name: 'failing',
        description: 'A tool that fails',
        parameters: z.object({}),
        execute: async () => {
          throw new Error('the disk is full');
        },
      });
      mockBackendHelper.setResponses([calls('failing'), says('The tool failed, but I can go on')]);

      const result = await cog.run(createTestAgent({ tools: [failing] }), { input: 'Go' });

      expect(result.output).toBe('The tool failed, but I can go on');
      const { messages } = vi.mocked(mockBackendHelper.backend.chat).mock.calls[1][0];
      const told = messages.find((message) => message.role === 'tool');
      expect(told?.toolCallId).toBe('call_1');
      expect(told?.content).toContain('the disk is full');

      await cog.close();
    });

    it.each([false, true])(
      'reports the start, each call with its result and the end (stream: %s)',
      async (stream) => {
        const cog = new Cogitator();
        const look = tool({
          name: 'look',
          description: 'Looks',
          parameters: z.object({ at: z.string() }),
          execute: async ({ at }) => ({ seen: at }),
        });
        mockBackendHelper.setResponses([calls('look', { at: 'sky' }), says('Blue')]);
        vi.mocked(mockBackendHelper.backend.chatStream)
          .mockImplementationOnce(async function* () {
            const { toolCalls } = calls('look', { at: 'sky' });
            yield { id: 's', delta: { toolCalls }, finishReason: 'tool_calls', usage };
          })
          .mockImplementationOnce(async function* () {
            yield { id: 's', delta: { content: 'Bl' } };
            yield { id: 's', delta: { content: 'ue' }, finishReason: 'stop', usage };
          });
        const agent = createTestAgent({ tools: [look] });
        const events: unknown[] = [];

        const result = await cog.run(agent, {
          input: 'Test',
          stream,
          onRunStart: ({ agentId, input }) => events.push(['start', agentId, input]),
          ...(stream && { onToken: (token: string) => events.push(['token', token]) }),
          onToolCall: ({ id, name, arguments: args }) => events.push(['call', id, name, args]),
          onToolResult: ({ callId, result }) => events.push(['result', callId, result]),
          onRunComplete: ({ runId, output }) => events.push(['complete', runId, output]),
        });

        expect(events).toEqual([
          ['start', agent.id, 'Test'],
          ['call', 'call_1', 'look', { at: 'sky' }],
          ['result', 'call_1', { seen: 'sky' }],
          ...(stream
            ? [
                ['token', 'Bl'],
                ['token', 'ue'],
              ]
            : []),
          ['complete', result.runId, 'Blue'],
        ]);

        await cog.close();
      }
    );

    it('routes onRunStart failures through run error handling', async () => {
      const cog = new Cogitator();
      const onRunError = vi.fn();
      const startError = new Error('start callback failed');

      await expect(
        cog.run(createTestAgent(), {
          input: 'Test',
          onRunStart: () => {
            throw startError;
          },
          onRunError,
        })
      ).rejects.toThrow('start callback failed');

      expect(onRunError).toHaveBeenCalledWith(
        startError,
        expect.stringMatching(/^run_/),
        undefined
      );
      expect(mockBackendHelper.backend.chat).not.toHaveBeenCalled();

      await cog.close();
    });
  });

  describe('initialization', () => {
    it('retries after an initialization failure', async () => {
      const { createLLMBackend } = await import('../llm/index');
      const cog = new Cogitator({
        reflection: { enabled: true },
      });
      const agent = createTestAgent();

      vi.mocked(createLLMBackend).mockImplementationOnce(() => {
        throw new Error('init failed');
      });

      await expect(cog.run(agent, { input: 'First attempt' })).rejects.toThrow('init failed');

      mockBackendHelper.setResponse({
        id: 'resp_1',
        content: 'Recovered',
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      });

      const result = await cog.run(agent, { input: 'Second attempt' });

      expect(result.output).toBe('Recovered');

      await cog.close();
    });
  });

  describe('tools registry', () => {
    it('uses globally registered tools during runs', async () => {
      const cog = new Cogitator();
      const globalTool = tool({
        name: 'global_lookup',
        description: 'Global lookup tool',
        parameters: z.object({ query: z.string() }),
        execute: async ({ query }) => ({ source: 'global', query }),
      });
      const onToolResult = vi.fn();
      const agent = createTestAgent();

      cog.tools.register(globalTool);
      mockBackendHelper.setResponses([
        {
          id: 'resp_1',
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'call_1', name: 'global_lookup', arguments: { query: 'status' } }],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        },
        {
          id: 'resp_2',
          content: 'Global lookup complete',
          finishReason: 'stop',
          usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 },
        },
      ]);

      const result = await cog.run(agent, { input: 'Lookup status', onToolResult });

      expect(result.output).toBe('Global lookup complete');
      expect(result.toolCalls).toHaveLength(1);
      expect(onToolResult).toHaveBeenCalledWith(
        expect.objectContaining({
          callId: 'call_1',
          name: 'global_lookup',
          result: { source: 'global', query: 'status' },
        })
      );

      await cog.close();
    });
  });

  describe('audit regressions', () => {
    it('links child spans to the emitted root span', async () => {
      const cog = new Cogitator();
      const echo = tool({
        name: 'echo',
        description: 'Echo',
        parameters: z.object({ text: z.string() }),
        execute: async ({ text }) => text,
      });
      mockBackendHelper.setResponses([
        {
          id: 'r1',
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c1', name: 'echo', arguments: { text: 'hi' } }],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
        {
          id: 'r2',
          content: 'done',
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ]);

      const result = await cog.run(createTestAgent({ tools: [echo] }), { input: 'echo hi' });

      const [root, ...children] = result.trace.spans;
      expect(root.name).toBe('agent.run');
      expect(root.parentId).toBeUndefined();
      expect(children.length).toBeGreaterThanOrEqual(3);
      for (const child of children) {
        expect(child.parentId).toBe(root.id);
      }

      await cog.close();
    });

    it('persists duplicate-call errors so stored history keeps tool pairs intact', async () => {
      const cog = new Cogitator({ memory: { adapter: 'memory' } });
      const echo = tool({
        name: 'echo',
        description: 'Echo',
        parameters: z.object({ text: z.string() }),
        execute: async ({ text }) => text,
      });
      const repeated: ChatResponse = {
        id: 'r',
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c1', name: 'echo', arguments: { text: 'hi' } }],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
      mockBackendHelper.setResponses([
        repeated,
        { ...repeated, toolCalls: [{ id: 'c2', name: 'echo', arguments: { text: 'hi' } }] },
        {
          id: 'r3',
          content: 'done',
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ]);

      const calls: string[] = [];
      const results: (string | undefined)[] = [];
      await cog.run(createTestAgent({ tools: [echo] }), {
        input: 'echo hi twice',
        threadId: 'thread_dup',
        onToolCall: (call) => calls.push(call.id),
        onToolResult: (result) => results.push(result.error),
      });

      expect(calls).toEqual(['c1', 'c2']);
      expect(results).toEqual([
        undefined,
        'Duplicate tool call detected. Try a different approach.',
      ]);

      const entries = await cog.memory!.getEntries({ threadId: 'thread_dup' });
      expect(entries.success).toBe(true);
      const toolMessages = entries.success
        ? entries.data.map((e) => e.message).filter((m) => m.role === 'tool')
        : [];
      expect(toolMessages.map((m) => m.toolCallId)).toEqual(['c1', 'c2']);
      expect(toolMessages[1].content).toContain('Duplicate tool call detected');

      await cog.close();
    });

    it('does not send orphaned tool results from loaded history', async () => {
      const cog = new Cogitator({ memory: { adapter: 'memory' } });
      const agent = createTestAgent();
      await cog.run(agent, { input: 'warm up', threadId: 'thread_orphan' });
      await cog.memory!.addEntry({
        threadId: 'thread_orphan',
        message: { role: 'tool', content: '"stale"', toolCallId: 'missing', name: 'echo' },
        tokenCount: 3,
      });
      vi.mocked(mockBackendHelper.backend.chat).mockClear();

      await cog.run(agent, { input: 'again', threadId: 'thread_orphan' });

      const sent = vi.mocked(mockBackendHelper.backend.chat).mock.calls[0][0].messages;
      expect(sent.some((m) => m.role === 'tool')).toBe(false);
      expect(sent.filter((m) => m.role === 'user').pop()).toEqual({
        role: 'user',
        content: 'again',
      });

      await cog.close();
    });

    it('sends provider-stripped model ids to reflection and defaults to the agent model', async () => {
      const reflectionCalls = () =>
        vi
          .mocked(mockBackendHelper.backend.chat)
          .mock.calls.map(([request]) => request)
          .filter((request) => {
            const system = request.messages[0];
            return (
              system?.role === 'system' &&
              typeof system.content === 'string' &&
              system.content.startsWith('You are a reflection assistant')
            );
          });

      const explicit = new Cogitator({
        reflection: { enabled: true, reflectAtEnd: true, reflectionModel: 'openai/gpt-4o-mini' },
      });
      await explicit.run(createTestAgent(), { input: 'Hi' });
      expect(reflectionCalls().map((r) => r.model)).toEqual(['gpt-4o-mini']);
      await explicit.close();

      vi.mocked(mockBackendHelper.backend.chat).mockClear();

      const inherited = new Cogitator({ reflection: { enabled: true, reflectAtEnd: true } });
      await inherited.run(createTestAgent({ model: 'openai/gpt-4.1' }), { input: 'Hi' });
      expect(reflectionCalls().map((r) => r.model)).toEqual(['gpt-4.1']);
      await inherited.close();
    });

    it('runs the LLM injection classifier with the agent model when llmModel is unset', async () => {
      const cog = new Cogitator({
        security: {
          promptInjection: {
            detectInjection: true,
            detectJailbreak: true,
            detectRoleplay: true,
            detectEncoding: true,
            detectContextManipulation: true,
            classifier: 'llm',
            action: 'block',
            threshold: 0.7,
          },
        },
      });
      vi.mocked(mockBackendHelper.backend.chat).mockImplementationOnce(async () => ({
        id: 'sec',
        content: '{"threats": []}',
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }));

      const result = await cog.run(createTestAgent({ model: 'openai/gpt-4.1-mini' }), {
        input: 'What is the capital of France?',
      });

      const classifierRequest = vi.mocked(mockBackendHelper.backend.chat).mock.calls[0][0];
      expect(classifierRequest.model).toBe('gpt-4.1-mini');
      expect(result.output).toBe('Hello!');

      await cog.close();
    });

    it('sends the routed model id to the routed provider even when the agent pins a provider', async () => {
      const { createLLMBackend } = await import('../llm/index');
      const cog = new Cogitator({ costRouting: { enabled: true, autoSelectModel: true } });

      const result = await cog.run(
        createTestAgent({ model: 'meta-llama/llama-3-70b', provider: 'openai' }),
        { input: 'Say hello' }
      );

      const [routedProvider, ...rest] = result.modelUsed!.split('/');
      const routedModelId = rest.join('/');
      const chatRequest = vi.mocked(mockBackendHelper.backend.chat).mock.calls[0][0];
      expect(chatRequest.model).toBe(routedModelId);
      expect(vi.mocked(createLLMBackend).mock.calls.at(-1)?.[0]).toBe(routedProvider);

      await cog.close();
    });

    it('auto-selects only among providers the runtime can call', async () => {
      const cog = new Cogitator({
        llm: { providers: { anthropic: { apiKey: 'sk-ant-test' } } },
        costRouting: { enabled: true, autoSelectModel: true },
      });

      const result = await cog.run(createTestAgent({ model: 'anthropic/claude-sonnet-4-5' }), {
        input: 'Say hello',
      });

      expect(result.modelUsed?.split('/')[0]).toBe('anthropic');
      await cog.close();
    });

    it('keeps the agent model when no configured provider has a model for auto-selection', async () => {
      const local = createMockBackend();
      const cog = new Cogitator({
        llm: { backends: { local: local.backend } },
        costRouting: { enabled: true, autoSelectModel: true },
      });

      const result = await cog.run(createTestAgent({ model: 'local/tiny' }), { input: 'Hi' });

      expect(result.modelUsed).toBe('local/tiny');
      expect(vi.mocked(local.backend.chat).mock.calls[0][0].model).toBe('tiny');
      await cog.close();
    });

    it('enforces the budget without autoSelectModel', async () => {
      const cog = new Cogitator({
        costRouting: { enabled: true, budget: { maxCostPerRun: 0.0000001 } },
      });

      await expect(
        cog.run(createTestAgent({ model: 'openai/gpt-4o' }), { input: 'Say hello' })
      ).rejects.toMatchObject({
        name: 'CogitatorError',
        code: 'BUDGET_EXCEEDED',
        statusCode: 429,
        message: expect.stringContaining('Budget exceeded'),
      });
      expect(mockBackendHelper.backend.chat).not.toHaveBeenCalled();
      await cog.close();
    });

    it('says when the last answer stopped at the token limit', async () => {
      const cog = new Cogitator();
      const usage = { inputTokens: 10, outputTokens: 64, totalTokens: 74 };
      mockBackendHelper.setResponses([
        { id: 'a', content: 'A long answer that was cu', finishReason: 'length', usage },
        { id: 'b', content: 'Done.', finishReason: 'stop', usage },
      ]);

      const cut = await cog.run(createTestAgent(), { input: 'Write a lot' });
      const whole = await cog.run(createTestAgent(), { input: 'Write a little' });

      expect(cut.truncated).toBe(true);
      expect(whole.truncated).toBeUndefined();
      await cog.close();
    });

    describe('budget by real spending', () => {
      const step = tool({
        name: 'step',
        description: 'Do one step',
        parameters: z.object({}),
        execute: async () => ({ done: true }),
      });
      const call = (id: string, cost: number): ChatResponse => ({
        id,
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: `call_${id}`, name: 'step', arguments: {} }],
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cost },
      });
      const answer = (cost: number): ChatResponse => ({
        id: 'answer',
        content: 'Done.',
        finishReason: 'stop',
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cost },
      });

      it('stops a run whose real cost reaches maxCostPerRun, though its estimate was under it', async () => {
        const cog = new Cogitator({
          costRouting: { enabled: true, budget: { maxCostPerRun: 1 } },
        });
        mockBackendHelper.setResponses([call('a', 0.6), call('b', 0.6), answer(0.1)]);

        await expect(
          cog.run(createTestAgent({ tools: [step] }), { input: 'Take three steps' })
        ).rejects.toMatchObject({
          code: 'BUDGET_EXCEEDED',
          message: expect.stringContaining('per-run limit') as unknown,
        });
        expect(mockBackendHelper.backend.chat).toHaveBeenCalledTimes(2);
        expect(cog.getCostRouter()?.getHourlyCost()).toBeCloseTo(1.2);
        await cog.close();
      });

      it('counts what a failed run spent toward the hourly budget', async () => {
        const cog = new Cogitator({
          costRouting: { enabled: true, budget: { maxCostPerHour: 1 } },
        });
        vi.mocked(mockBackendHelper.backend.chat)
          .mockResolvedValueOnce(call('a', 0.7))
          .mockRejectedValueOnce(new Error('provider down'));

        await expect(
          cog.run(createTestAgent({ tools: [step] }), { input: 'Take two steps' })
        ).rejects.toThrow('provider down');
        expect(cog.getCostRouter()?.getHourlyCost()).toBeCloseTo(0.7);

        mockBackendHelper.setResponses([call('b', 0.4), answer(0.1)]);
        await expect(
          cog.run(createTestAgent({ tools: [step] }), { input: 'Take one step' })
        ).rejects.toMatchObject({
          code: 'BUDGET_EXCEEDED',
          message: expect.stringContaining('hourly budget') as unknown,
        });
        await cog.close();
      });

      it('records every model call of a run as it is answered', async () => {
        const cog = new Cogitator({ costRouting: { enabled: true, trackCosts: true } });
        const midRun: number[] = [];
        const look = tool({
          name: 'step',
          description: 'Do one step',
          parameters: z.object({}),
          execute: async (_args, context) => {
            midRun.push(cog.getCostRouter()?.getRunCost(context.runId) ?? -1);
            return { done: true };
          },
        });
        mockBackendHelper.setResponses([call('a', 0.2), answer(0.3)]);

        const result = await cog.run(createTestAgent({ tools: [look] }), {
          input: 'Take a step',
        });

        expect(midRun).toHaveLength(1);
        expect(midRun[0]).toBeCloseTo(0.2);
        expect(cog.getCostRouter()?.getRunCost(result.runId)).toBeCloseTo(0.5);
        expect(cog.getCostSummary()?.runCount).toBe(1);
        expect(cog.getCostSummary()?.totalInputTokens).toBe(200);
        await cog.close();
      });

      it('keeps the records a budget needs even with trackCosts off', async () => {
        const cog = new Cogitator({
          costRouting: { enabled: true, trackCosts: false, budget: { maxCostPerDay: 5 } },
        });
        mockBackendHelper.setResponses([answer(0.4)]);

        await cog.run(createTestAgent(), { input: 'Hi' });

        expect(cog.getCostRouter()?.getDailyCost()).toBeCloseTo(0.4);
        await cog.close();
      });
    });

    describe('audio inputs', () => {
      const originalFetch = globalThis.fetch;
      const originalKey = process.env.OPENAI_API_KEY;

      afterEach(() => {
        globalThis.fetch = originalFetch;
        if (originalKey === undefined) {
          delete process.env.OPENAI_API_KEY;
        } else {
          process.env.OPENAI_API_KEY = originalKey;
        }
      });

      it('transcribes audio and prepends the transcript to the input', async () => {
        const fetchMock = vi.fn(
          async () => new Response(JSON.stringify({ text: 'meeting notes' }))
        );
        globalThis.fetch = fetchMock as typeof fetch;
        const cog = new Cogitator({ llm: { providers: { openai: { apiKey: 'sk-test' } } } });

        await cog.run(createTestAgent(), {
          input: 'Summarize this',
          audio: [{ data: Buffer.from('fake audio').toString('base64'), format: 'wav' }],
        });

        expect(fetchMock).toHaveBeenCalledWith(
          'https://api.openai.com/v1/audio/transcriptions',
          expect.objectContaining({
            method: 'POST',
            headers: { Authorization: 'Bearer sk-test' },
          })
        );
        const sent = vi.mocked(mockBackendHelper.backend.chat).mock.calls[0][0].messages;
        expect(sent.filter((m) => m.role === 'user').pop()).toEqual({
          role: 'user',
          content: '[Audio transcription]: meeting notes\n\nSummarize this',
        });

        await cog.close();
      });

      it('fails clearly when audio is passed without an OpenAI key', async () => {
        delete process.env.OPENAI_API_KEY;
        const cog = new Cogitator();

        await expect(
          cog.run(createTestAgent(), {
            input: 'Summarize this',
            audio: [{ data: 'AAAA', format: 'mp3' }],
          })
        ).rejects.toThrow('Audio inputs require an OpenAI API key');
        expect(mockBackendHelper.backend.chat).not.toHaveBeenCalled();

        await cog.close();
      });
    });
  });
});
