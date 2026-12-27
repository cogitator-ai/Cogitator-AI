import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@cogitator-ai/types';
import type { ChatRequest, ChatStreamChunk, LLMBackend, ToolCall } from '@cogitator-ai/types';
import { countMessagesTokens } from '@cogitator-ai/memory';
import { streamChatRequest } from '../cogitator/streaming';

const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15, cost: 0.01 };
const request: ChatRequest = {
  model: 'm',
  messages: [
    { role: 'system', content: 'You are helpful.' },
    { role: 'user', content: 'Hello' },
  ],
};

function backendOf(chunks: Array<Omit<ChatStreamChunk, 'id'>>): LLMBackend {
  return {
    provider: 'openai',
    chat: () => Promise.reject(new Error('only streams')),
    async *chatStream() {
      for (const chunk of chunks) yield { id: 's', ...chunk };
    },
  };
}

async function stream(chunks: Array<Omit<ChatStreamChunk, 'id'>>, signal?: AbortSignal) {
  const tokens: string[] = [];
  const reasoning: string[] = [];
  const timing: { firstChunkAt?: number } = {};
  const result = await streamChatRequest(
    backendOf(chunks),
    { ...request, ...(signal && { signal }) },
    { onToken: (token) => tokens.push(token), onReasoning: (delta) => reasoning.push(delta) },
    timing
  );
  return { result, tokens, reasoning, timing };
}

describe('a streamed model turn', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('hands text and reasoning on as they arrive and puts them together', async () => {
    const { result, tokens, reasoning } = await stream([
      { delta: { reasoning: 'Greet ' } },
      { delta: { reasoning: 'back.' } },
      { delta: { content: 'Hello' } },
      { delta: { content: ' world' } },
      { delta: {}, finishReason: 'stop', usage },
    ]);

    expect(tokens).toEqual(['Hello', ' world']);
    expect(reasoning).toEqual(['Greet ', 'back.']);
    expect(result).toMatchObject({
      content: 'Hello world',
      reasoning: 'Greet back.',
      finishReason: 'stop',
      usage,
    });
    expect(result.toolCalls).toBeUndefined();
  });

  it.each<[string, Array<Partial<ToolCall>>, ToolCall[]]>([
    [
      'several calls',
      [
        { id: 'a', name: 'search', arguments: { q: 'cats' } },
        { id: 'b', name: 'ping' },
      ],
      [
        { id: 'a', name: 'search', arguments: { q: 'cats' } },
        { id: 'b', name: 'ping', arguments: {} },
      ],
    ],
    [
      'one call in pieces under its id',
      [
        { id: 'a', name: 'search', arguments: { q: 'cats' } },
        { id: 'a', name: 'search', arguments: { limit: 5 } },
      ],
      [{ id: 'a', name: 'search', arguments: { q: 'cats', limit: 5 } }],
    ],
    [
      'pieces without an id, which belong to the last call',
      [
        { id: 'a', name: 'ping', arguments: {} },
        { id: 'b', name: 'search', arguments: { q: 'cats' } },
        { arguments: { limit: 5 } },
        { arguments: { offset: 20 } },
      ],
      [
        { id: 'a', name: 'ping', arguments: {} },
        { id: 'b', name: 'search', arguments: { q: 'cats', limit: 5, offset: 20 } },
      ],
    ],
    [
      'what the provider needs back with the call, also in a later piece',
      [
        {
          id: 'a',
          name: 'search',
          arguments: {},
          thoughtSignature: 'sig',
          replay: { itemId: 'fc_1' },
        },
        { id: 'b', name: 'search', arguments: {} },
        { id: 'b', name: 'search', thoughtSignature: 'late', replay: { itemId: 'fc_2' } },
      ],
      [
        {
          id: 'a',
          name: 'search',
          arguments: {},
          thoughtSignature: 'sig',
          replay: { itemId: 'fc_1' },
        },
        {
          id: 'b',
          name: 'search',
          arguments: {},
          thoughtSignature: 'late',
          replay: { itemId: 'fc_2' },
        },
      ],
    ],
    [
      'arguments that could not be read',
      [
        { id: 'a', name: 'search', arguments: {}, argumentsError: 'cut' },
        { id: 'b', name: 'search', arguments: {} },
        { id: 'b', name: 'search', argumentsError: 'cut later' },
      ],
      [
        { id: 'a', name: 'search', arguments: {}, argumentsError: 'cut' },
        { id: 'b', name: 'search', arguments: {}, argumentsError: 'cut later' },
      ],
    ],
  ])('puts together %s', async (_name, pieces, calls) => {
    const { result } = await stream([
      ...pieces.map((piece) => ({ delta: { toolCalls: [piece] } })),
      { delta: {}, finishReason: 'tool_calls' as const, usage },
    ]);

    expect(result.toolCalls).toEqual(calls);
  });

  it.each<[string, Partial<ToolCall>]>([
    ['an id', { name: 'search', arguments: { q: 'x' } }],
    ['a name', { id: 'a', arguments: { q: 'x' } }],
  ])('makes no call of a piece without %s', async (_name, piece) => {
    const { result } = await stream([
      { delta: { toolCalls: [piece] } },
      { delta: {}, finishReason: 'stop', usage },
    ]);

    expect(result.toolCalls).toBeUndefined();
  });

  it('counts the tokens itself when the provider reports none', async () => {
    const { result } = await stream([
      { delta: { content: 'Twelve chars' } },
      { delta: {}, finishReason: 'stop' },
    ]);

    const inputTokens = countMessagesTokens(request.messages);
    expect(inputTokens).toBeGreaterThan(0);
    expect(result.usage).toEqual({
      inputTokens,
      outputTokens: 3,
      totalTokens: inputTokens + 3,
    });
  });

  it('keeps what the provider says about a refused answer', async () => {
    const { result } = await stream([
      { delta: {}, finishReason: 'content_filter', finishMessage: 'SAFETY' },
    ]);

    expect(result).toMatchObject({ finishReason: 'content_filter', finishMessage: 'SAFETY' });
  });

  it('notes when the first chunk with something of the answer came', async () => {
    const empty = await stream([{ delta: {} }, { delta: {}, finishReason: 'stop', usage }]);
    const answered = await stream([{ delta: { content: 'x' } }, { delta: {}, usage }]);

    expect(empty.timing.firstChunkAt).toBeUndefined();
    expect(answered.timing.firstChunkAt).toEqual(expect.any(Number));
  });

  it.each([
    [new Error('Stream cancelled'), 'Stream cancelled'],
    ['stopped by hand', 'stopped by hand'],
  ])('takes nothing of a stream once it is aborted (%s)', async (reason, message) => {
    const controller = new AbortController();
    controller.abort(reason);

    await expect(stream([{ delta: { content: 'x' } }], controller.signal)).rejects.toThrow(message);
  });

  describe('hands the input of a tool call on as the model writes it', () => {
    async function inputsOf(chunks: Array<Omit<ChatStreamChunk, 'id'>>) {
      const seen: unknown[] = [];
      await streamChatRequest(backendOf(chunks), request, {
        onToken: () => undefined,
        onToolInputStart: ({ toolCallId, toolName }) => seen.push(['start', toolCallId, toolName]),
        onToolInputDelta: ({ toolCallId, toolName, delta }) =>
          seen.push(['delta', toolCallId, toolName, delta]),
        onToolInputAvailable: ({ toolCallId, toolName, input }) =>
          seen.push(['available', toolCallId, toolName, input]),
      });
      return seen;
    }
    const start = { type: 'start', toolCallId: 'a', toolName: 'search' } as const;
    const delta = (text: string) => ({ type: 'delta', toolCallId: 'a', delta: text }) as const;
    const end = { type: 'end', toolCallId: 'a' } as const;
    const done = { delta: {}, finishReason: 'tool_calls', usage } as const;
    const whole = { id: 'a', name: 'search', arguments: { q: 'cats' } };

    it('in pieces, each event once although the whole call follows', async () => {
      const seen = await inputsOf([
        { delta: { toolInput: [start, start, delta('{"q":')] } },
        { delta: { toolInput: [delta(''), delta('"cats"}'), end, end, delta(' ')] } },
        { delta: { toolCalls: [whole] } },
        done,
      ]);

      expect(seen).toEqual([
        ['start', 'a', 'search'],
        ['delta', 'a', 'search', '{"q":'],
        ['delta', 'a', 'search', '"cats"}'],
        ['available', 'a', 'search', { q: 'cats' }],
      ]);
    });

    it('never as available when its arguments could not be read', async () => {
      const cut = { ...whole, arguments: {}, argumentsError: 'cut' };
      const seen = await inputsOf([
        { delta: { toolInput: [start, delta('{"q":'), end] } },
        { delta: { toolCalls: [cut, { ...cut, id: 'b' }] } },
        done,
      ]);

      expect(seen).toEqual([
        ['start', 'a', 'search'],
        ['delta', 'a', 'search', '{"q":'],
        ['start', 'b', 'search'],
      ]);
    });

    it('not at all for a call that never started', async () => {
      expect(await inputsOf([{ delta: { toolInput: [delta('{}'), end] } }, done])).toEqual([]);
    });
  });

  it('takes nothing more of a stream aborted halfway', async () => {
    const controller = new AbortController();
    const tokens: string[] = [];
    const backend = backendOf([{ delta: { content: 'one' } }, { delta: { content: 'two' } }]);

    await expect(
      streamChatRequest(
        backend,
        { ...request, signal: controller.signal },
        {
          onToken: (token) => {
            tokens.push(token);
            controller.abort('enough');
          },
        }
      )
    ).rejects.toThrow('enough');
    expect(tokens).toEqual(['one']);
  });

  it('leaves no timer behind when it ends before the chunk timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { content } = await streamChatRequest(
      backendOf([{ delta: { content: 'a' } }, { delta: { content: 'b' }, finishReason: 'stop' }]),
      request,
      { onToken: () => undefined },
      undefined,
      { chunkTimeout: 60_000 }
    );

    expect(content).toBe('ab');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes a stream that goes quiet for longer than the chunk timeout', async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const backend: LLMBackend = {
      provider: 'openai',
      chat: () => Promise.reject(new Error('only streams')),
      async *chatStream() {
        try {
          for (const [ms, content] of [
            [900, 'in time'],
            [900, 'again'],
            [5_000, 'late'],
            [0, 'later still'],
          ] as const) {
            await wait(ms);
            seen.push(content);
            yield { id: 's', delta: { content } };
          }
        } finally {
          seen.push('closed');
        }
      },
    };
    const tokens: string[] = [];
    const failed = expect(
      streamChatRequest(backend, request, { onToken: (token) => tokens.push(token) }, undefined, {
        chunkTimeout: 1_000,
      })
    ).rejects.toMatchObject({ code: ErrorCode.RUN_CHUNK_TIMEOUT });

    await vi.advanceTimersByTimeAsync(10_000);
    await failed;

    expect(tokens).toEqual(['in time', 'again']);
    expect(seen).toEqual(['in time', 'again', 'late', 'closed']);
  });
});
