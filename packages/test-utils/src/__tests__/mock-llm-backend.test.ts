import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ChatStreamChunk, Message } from '@cogitator-ai/types';
import { MockLLMBackend, createMockLLMBackend } from '../mocks/mock-llm-backend';
import { collectStreamChunks, collectStreamContent } from '../helpers/streams';

const ask = (content = 'Hi') => ({
  model: 'test',
  messages: [{ role: 'user' as const, content }],
});

describe('MockLLMBackend', () => {
  let backend: MockLLMBackend;

  beforeEach(() => {
    backend = createMockLLMBackend();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers with nothing and estimated usage until a response is set', async () => {
    const response = await backend.chat(ask('Hello world'));

    expect(response).toMatchObject({
      content: '',
      finishReason: 'stop',
      usage: { inputTokens: 3, outputTokens: 0, totalTokens: 3 },
    });
    expect(await collectStreamChunks(backend.chatStream(ask()))).toMatchObject([
      { delta: { content: '' }, finishReason: 'stop' },
    ]);
  });

  it('gives its responses in turn, then the last one again', async () => {
    backend.setResponses([
      { content: 'First', usage: { inputTokens: 100, outputTokens: 7, totalTokens: 107 } },
      { content: 'Second response' },
    ]);

    const responses = [
      await backend.chat(ask()),
      await backend.chat(ask()),
      await backend.chat(ask()),
    ];

    expect(responses.map(({ content }) => content)).toEqual([
      'First',
      'Second response',
      'Second response',
    ]);
    expect(responses.map(({ usage }) => usage.totalTokens)).toEqual([107, 5, 5]);
  });

  it('gives its streams in turn, then the last one again', async () => {
    backend.setMultipleStreamChunks([[{ content: 'one' }], [{ content: 'two' }]]);

    const contents = [
      await collectStreamContent(backend.chatStream(ask())),
      await collectStreamContent(backend.chatStream(ask())),
      await collectStreamContent(backend.chatStream(ask())),
    ];

    expect(contents).toEqual(['one', 'two', 'two']);
  });

  it('ends a turn with tool calls on tool_calls', async () => {
    const calls = [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Tokyo' } }];

    backend.setToolCallResponse(calls);
    expect(await backend.chat(ask())).toMatchObject({
      toolCalls: calls,
      finishReason: 'tool_calls',
    });

    backend.setResponse({ toolCalls: calls });
    expect((await backend.chat(ask())).finishReason).toBe('tool_calls');
  });

  it('throws the error that is set, once for each call that gets it', async () => {
    backend.setResponses([{ error: new Error('API Error') }, { content: 'recovered' }]);

    await expect(backend.chat(ask())).rejects.toThrow('API Error');
    expect((await backend.chat(ask())).content).toBe('recovered');
  });

  it('streams its chunks as they are set, with the finish reason and usage on the last', async () => {
    const start = { type: 'start' as const, toolCallId: 'call_1', toolName: 'calculator' };
    const call = { id: 'call_1', name: 'calculator', arguments: { expr: '2+2' } };
    backend.setStreamChunks([
      { content: 'Let me see' },
      { toolInput: [start] },
      { toolCalls: [call], finishReason: 'tool_calls' },
    ]);

    const chunks = await collectStreamChunks(backend.chatStream(ask('Hello world')));

    expect(
      chunks.map(({ delta, finishReason, usage }) => ({ delta, finishReason, usage }))
    ).toEqual([
      { delta: { content: 'Let me see' } },
      { delta: { toolInput: [start] } },
      {
        delta: { toolCalls: [call] },
        finishReason: 'tool_calls',
        usage: { inputTokens: 3, outputTokens: 3, totalTokens: 6 },
      },
    ]);
  });

  it('waits for the delay of a response, or else the default one', async () => {
    vi.useFakeTimers();
    backend
      .setDefaultDelay(100)
      .setResponses([{ content: 'slow', delay: 300 }, { content: 'default' }])
      .setStreamChunks([{ content: 'chunk' }]);
    const answered = vi.fn();

    for (const [call, ms] of [
      [() => backend.chat(ask()), 300],
      [() => backend.chat(ask()), 100],
      [() => backend.chatStream(ask()).next(), 100],
    ] as const) {
      void call().then(answered);
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(answered).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(answered).toHaveBeenCalledOnce();
      answered.mockClear();
    }
  });

  it('records each call as it was sent, though the caller keeps appending to its messages', async () => {
    const messages: Message[] = [{ role: 'user', content: 'Hi' }];

    await backend.chat({ model: 'first', messages });
    messages.push({ role: 'assistant', content: '' }, { role: 'user', content: 'More' });
    await backend.chat({ model: 'second', messages });
    messages.push({ role: 'assistant', content: '' });
    const stream = backend.chatStream({ model: 'third', messages });
    await stream.next();
    messages.push({ role: 'user', content: 'Later' });

    expect(backend.getCalls().map((call) => call.messages.length)).toEqual([1, 3, 4]);
    expect(backend.getLastCall()?.model).toBe('third');
    expect(backend.wasCalledWith((request) => request.model === 'second')).toBe(true);
    expect(backend.wasCalledWith((request) => request.model === 'fourth')).toBe(false);
  });

  it('counts input tokens of the request as it was sent, not of messages added while it answers', async () => {
    backend
      .setResponse({ content: 'ok', delay: 1 })
      .setStreamChunks([{ content: 'Hello', delay: 1 }]);
    const messages: Message[] = [{ role: 'user', content: 'a'.repeat(40) }];

    const response = backend.chat({ model: 'test', messages: messages });
    const streamed = backend.chatStream({ model: 'test', messages }).next();
    messages.push({ role: 'user', content: 'b'.repeat(400) });

    expect((await response).usage.inputTokens).toBe(10);
    expect(((await streamed).value as ChatStreamChunk).usage?.inputTokens).toBe(10);
  });

  it('forgets its calls, responses and streams on reset', async () => {
    backend.setResponse({ content: 'Test' }).setStreamChunks([{ content: 'Test' }]);
    await backend.chat(ask());

    backend.reset();

    expect(backend.getCallCount()).toBe(0);
    expect((await backend.chat(ask())).content).toBe('');
    expect(await collectStreamContent(backend.chatStream(ask()))).toBe('');
  });
});
