import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatStreamChunk } from '@cogitator-ai/types';
import { ErrorCode } from '@cogitator-ai/types';
import { startFakeProvider, type FakeProvider } from '@cogitator-ai/test-utils';
import { OllamaBackend } from '../llm/ollama';
import { toolCallMessage } from './helpers/messages';

vi.mock('../utils/image-fetch', () => ({
  fetchImageAsBase64: async (url: string) => ({ data: `bytes of ${url}`, mediaType: 'image/png' }),
}));

describe('OllamaBackend', () => {
  let ollama: FakeProvider;

  beforeAll(async () => {
    ollama = await startFakeProvider();
  });
  beforeEach(() => {
    (ollama.requests as unknown[]).length = 0;
    answers({ content: 'ok' });
  });
  afterAll(() => ollama.close());

  const line = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    model: 'm',
    message: { role: 'assistant', content: '', ...message },
    done: false,
    ...extra,
  });
  const answers = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ollama.reply(() => ({ type: 'json', body: line(message, { done: true, ...extra }) }));
  const streams = (...lines: Array<Record<string, unknown> | string>) =>
    ollama.reply(() => ({
      type: 'stream',
      contentType: 'application/x-ndjson',
      chunks: lines.map((each) => (typeof each === 'string' ? each : JSON.stringify(each)) + '\n'),
    }));

  const ask = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
    model: 'llama3.2',
    messages: [{ role: 'user', content: 'Hi' }],
    ...extra,
  });
  const chat = (request = ask()) => new OllamaBackend({ baseUrl: ollama.url }).chat(request);
  const collect = async (request = ask()) => {
    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of new OllamaBackend({ baseUrl: ollama.url }).chatStream(request)) {
      chunks.push(chunk);
    }
    return chunks;
  };
  const tool = (name: string) => ({
    name,
    description: `Runs ${name}`,
    parameters: { type: 'object' as const, properties: { q: { type: 'string' } } },
  });
  const toolCalls = [{ function: { name: 'purge', arguments: { olderThanDays: 3 } } }];

  describe('requests', () => {
    it.each([false, true])('sends the whole request (stream: %s)', async (stream) => {
      const request: ChatRequest = {
        model: 'llama3.2',
        messages: [
          { role: 'system', content: 'You are helpful.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is this?' },
              { type: 'image_base64', image_base64: { data: 'aGk=', media_type: 'image/png' } },
              { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
            ],
          },
          toolCallMessage([{ id: 'c1', name: 'now', arguments: { zone: 'UTC' } }]),
          { role: 'tool', content: '"12:00"', toolCallId: 'c1', name: 'now' },
        ],
        tools: [tool('now')],
        toolChoice: 'auto',
        temperature: 0.7,
        topP: 0.9,
        maxTokens: 1000,
        stop: ['END'],
      };
      if (stream) streams(line({ content: 'ok' }, { done: true }));

      await (stream ? collect(request) : chat(request));

      expect(ollama.requests[0]).toMatchObject({ method: 'POST', path: '/api/chat' });
      expect(ollama.requests[0].body).toEqual({
        model: 'llama3.2',
        messages: [
          { role: 'system', content: 'You are helpful.' },
          {
            role: 'user',
            content: 'What is this?',
            images: ['aGk=', 'bytes of https://example.com/a.png'],
          },
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'c1', function: { name: 'now', arguments: { zone: 'UTC' } } }],
          },
          { role: 'tool', content: '"12:00"', tool_name: 'now' },
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'now',
              description: 'Runs now',
              parameters: { type: 'object', properties: { q: { type: 'string' } } },
            },
          },
        ],
        stream,
        options: { temperature: 0.7, top_p: 0.9, num_predict: 1000, stop: ['END'] },
      });
    });

    it.each<[ChatRequest['responseFormat'], unknown]>([
      [{ type: 'text' }, undefined],
      [{ type: 'json_object' }, 'json'],
      [
        { type: 'json_schema', jsonSchema: { name: 'person', schema: { type: 'object' } } },
        { type: 'object' },
      ],
    ])('sends response format %j', async (responseFormat, format) => {
      await chat(ask({ responseFormat }));

      expect((ollama.requests[0].body as { format?: unknown }).format).toEqual(format);
    });

    it.each<[ChatRequest['toolChoice'], string[] | undefined]>([
      ['none', undefined],
      ['required', ['one', 'two']],
      [{ type: 'function', function: { name: 'two' } }, ['two']],
    ])('offers the tools tool choice %j leaves', async (toolChoice, offered) => {
      await chat(ask({ tools: [tool('one'), tool('two')], toolChoice }));

      const { tools } = ollama.requests[0].body as {
        tools?: Array<{ function: { name: string } }>;
      };
      expect(tools?.map((each) => each.function.name)).toEqual(offered);
    });
  });

  describe('answers', () => {
    it('reads thinking, text, tool calls and usage', async () => {
      answers(
        { content: 'Cleaning.', thinking: 'Old files go.', tool_calls: toolCalls },
        { prompt_eval_count: 20, eval_count: 15 }
      );

      expect(await chat()).toEqual({
        id: expect.any(String) as unknown,
        content: 'Cleaning.',
        reasoning: 'Old files go.',
        toolCalls: [
          {
            id: expect.stringMatching(/^call_/) as unknown,
            name: 'purge',
            arguments: { olderThanDays: 3 },
          },
        ],
        finishReason: 'tool_calls',
        usage: { inputTokens: 20, outputTokens: 15, totalTokens: 35 },
      });
    });

    it('counts nothing when the answer has no usage', async () => {
      expect((await chat()).usage).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    });

    it('does not run the tool calls of a turn cut at the token limit', async () => {
      answers({ tool_calls: toolCalls }, { done_reason: 'length' });

      const response = await chat();

      expect(response.finishReason).toBe('length');
      expect(response.toolCalls).toBeUndefined();
    });

    it('fails on an error in place of an answer, and on an answer without a message', async () => {
      ollama.reply(() => ({ type: 'json', body: { error: 'model not found' } }));
      await expect(chat()).rejects.toThrow('model not found');

      ollama.reply(() => ({ type: 'json', body: { done: true } }));
      await expect(chat()).rejects.toMatchObject({ code: ErrorCode.LLM_INVALID_RESPONSE });
    });

    it('says when no Ollama answers at the address, which is worth a retry', async () => {
      const closed = await startFakeProvider();
      await closed.close();
      const backend = new OllamaBackend({ baseUrl: closed.url });
      const failure = {
        code: ErrorCode.LLM_UNAVAILABLE,
        retryable: true,
        message: expect.stringContaining('Failed to connect to Ollama') as unknown,
      };

      await expect(backend.chat(ask())).rejects.toMatchObject(failure);
      await expect(backend.chatStream(ask()).next()).rejects.toMatchObject(failure);
    });
  });

  describe('streams', () => {
    it('streams thinking, text and tool calls, the usage with the last line', async () => {
      streams(
        line({ thinking: 'Hm.' }),
        line({ content: 'Hello' }),
        line({ tool_calls: toolCalls }),
        line({}, { done: true, done_reason: 'stop', prompt_eval_count: 5, eval_count: 3 })
      );

      const chunks = await collect();

      expect(chunks.map(({ id: _, ...chunk }) => chunk)).toEqual([
        { delta: { reasoning: 'Hm.' } },
        { delta: { content: 'Hello' } },
        {
          delta: {
            toolCalls: [
              {
                id: expect.stringMatching(/^call_/) as unknown,
                name: 'purge',
                arguments: { olderThanDays: 3 },
              },
            ],
          },
        },
        {
          delta: {},
          finishReason: 'tool_calls',
          usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
        },
      ]);
    });

    it('streams a turn cut at the token limit as truncated even after its tool calls', async () => {
      streams(line({ tool_calls: toolCalls }), line({}, { done: true, done_reason: 'length' }));

      expect((await collect()).flatMap((chunk) => chunk.finishReason ?? [])).toEqual(['length']);
    });

    it('fails on an error line after the text it already gave', async () => {
      streams(line({ content: 'Hi' }), { error: 'model runner has unexpectedly stopped' });

      const seen: string[] = [];
      const read = async () => {
        const backend = new OllamaBackend({ baseUrl: ollama.url });
        for await (const chunk of backend.chatStream(ask())) seen.push(chunk.delta.content ?? '');
      };

      await expect(read()).rejects.toThrow('model runner has unexpectedly stopped');
      expect(seen).toEqual(['Hi']);
    });

    it('skips a line that is not JSON, but fails when no line is', async () => {
      streams('<html>', line({ content: 'Hi' }, { done: true }));
      expect((await collect()).map((chunk) => chunk.delta.content)).toEqual(['Hi']);

      streams('<html>', '</html>');
      await expect(collect()).rejects.toMatchObject({ code: ErrorCode.LLM_INVALID_RESPONSE });
    });
  });
});
