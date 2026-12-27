import { describe, expect, it } from 'vitest';
import type { ChatRequest, ChatStreamChunk, LLMBackend } from '@cogitator-ai/types';
import { withDebug, type LLMDebugOptions } from '../llm/debug';

const response = {
  id: 'resp-1',
  content: 'Hello world',
  finishReason: 'stop' as const,
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
};
const chunks: ChatStreamChunk[] = [
  { id: 'c', delta: { content: 'A'.repeat(20) } },
  { id: 'c', delta: { content: 'B'.repeat(20) }, finishReason: 'stop', usage: response.usage },
];

function setup(options: LLMDebugOptions = {}, failure?: Error) {
  const requests: ChatRequest[] = [];
  const logs: Array<{ level: string; message: string; data?: unknown }> = [];
  const backend: LLMBackend = {
    provider: 'google',
    chat: async (request) => {
      requests.push(request);
      if (failure) throw failure;
      return response;
    },
    async *chatStream(request) {
      requests.push(request);
      yield* chunks;
      if (failure) throw failure;
    },
  };
  const debug = withDebug(backend, {
    logger: { log: (level, message, data) => logs.push({ level, message, data }) },
    ...options,
  });
  const logged = (text: string) => logs.filter((entry) => entry.message.includes(text));
  return { debug, requests, logs, logged };
}

const ask = (content: ChatRequest['messages'][number]['content'] = 'Hello'): ChatRequest => ({
  model: 'm',
  messages: [{ role: 'user', content }],
});
const collect = async (stream: AsyncGenerator<ChatStreamChunk>) => {
  const seen: ChatStreamChunk[] = [];
  for await (const chunk of stream) seen.push(chunk);
  return seen;
};
const contentIn = (entry: { data?: unknown }) =>
  (entry.data as { messages: Array<{ content: unknown }> }).messages[0].content;

describe('withDebug', () => {
  it.each([true, false])('changes nothing in a call (enabled: %s)', async (enabled) => {
    const { debug, requests, logs } = setup({ enabled });
    const request = ask();

    expect(debug.provider).toBe('google');
    expect(await debug.chat(request)).toEqual(response);
    expect(await collect(debug.chatStream(request))).toEqual(chunks);
    expect(requests).toEqual([request, request]);
    expect(logs.length > 0).toBe(enabled);
  });

  it('passes on an error of a call or a stream, and logs it', async () => {
    const down = new Error('API timeout');
    const { debug, logs } = setup({}, down);

    await expect(debug.chat(ask())).rejects.toBe(down);
    await expect(collect(debug.chatStream(ask()))).rejects.toBe(down);
    expect(logs.filter((entry) => entry.level === 'error')).toHaveLength(2);
  });

  it('keeps images out of the log, and cuts long texts', async () => {
    const { debug, requests, logged } = setup({ maxContentLength: 20 });
    const content: Exclude<ChatRequest['messages'][number]['content'], string> = [
      { type: 'text', text: 'A'.repeat(100) },
      { type: 'image_url', image_url: { url: 'https://example.com/secret.jpg' } },
      { type: 'image_base64', image_base64: { data: 'aGk=', media_type: 'image/png' } },
    ];

    await debug.chat(ask(content));
    await debug.chat(ask('B'.repeat(100)));

    const [parts, text] = logged('Chat request');
    expect(contentIn(parts)).toEqual([
      { type: 'text', text: `${'A'.repeat(20)}... [truncated]` },
      { type: 'image_url', image_url: { url: '[image]' } },
      {
        type: 'image_base64',
        image_base64: { data: '[base64 image/png]', media_type: 'image/png' },
      },
    ]);
    expect(contentIn(text)).toBe(`${'B'.repeat(20)}... [truncated]`);
    expect(requests[0].messages[0].content).toEqual(content);
  });

  it('sums up a stream, its chunks one by one only with logStream', async () => {
    const quiet = setup({ maxContentLength: 10 });
    const verbose = setup({ logStream: true });
    await collect(quiet.debug.chatStream(ask()));
    await collect(verbose.debug.chatStream(ask()));

    expect(quiet.logged('Stream chunk')).toHaveLength(0);
    expect(verbose.logged('Stream chunk')).toHaveLength(2);
    expect(quiet.logged('Stream complete')[0].data).toMatchObject({
      chunkCount: 2,
      contentLength: 40,
      content: `${'A'.repeat(10)}... [truncated]`,
    });
  });
});
