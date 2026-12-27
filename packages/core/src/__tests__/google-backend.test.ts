import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ChatRequest, ChatStreamChunk } from '@cogitator-ai/types';
import { ErrorCode } from '@cogitator-ai/types';
import { startFakeProvider, type FakeProvider } from '@cogitator-ai/test-utils';
import { toLLMResponseFormat } from '../cogitator/response-format';
import { GoogleBackend } from '../llm/google';
import { toolCallMessage } from './helpers/messages';

type Part = Record<string, unknown>;

describe('GoogleBackend', () => {
  let gemini: FakeProvider;

  beforeAll(async () => {
    gemini = await startFakeProvider();
  });
  beforeEach(() => {
    (gemini.requests as unknown[]).length = 0;
    answers([{ text: 'ok' }]);
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(() => gemini.close());

  const usageMetadata = { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 };
  const candidate = (parts: Part[], finishReason?: string, extra: Part = {}) => ({
    candidates: [{ content: { role: 'model', parts }, finishReason, ...extra }],
  });
  const replies = (body: unknown) => gemini.reply(() => ({ type: 'json', body }));
  const answers = (parts: Part[], finishReason = 'STOP', extra: Part = {}) =>
    replies({ ...candidate(parts, finishReason, extra), usageMetadata });
  const streams = (...chunks: string[]) =>
    gemini.reply(() => ({ type: 'stream', contentType: 'text/event-stream', chunks }));
  const event = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;

  const backend = (options: Partial<ConstructorParameters<typeof GoogleBackend>[0]> = {}) =>
    new GoogleBackend({ apiKey: 'test-api-key', baseUrl: `${gemini.url}/v1beta`, ...options });
  const ask = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'Hi' }],
    ...extra,
  });
  const collect = async (request = ask()) => {
    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of backend().chatStream(request)) chunks.push(chunk);
    return chunks;
  };
  const sent = async (request: ChatRequest) => {
    await backend().chat(request);
    return gemini.requests.at(-1)!.body as {
      contents: Array<{ role: string; parts: unknown[] }>;
      systemInstruction?: unknown;
      tools?: unknown;
      toolConfig?: unknown;
      generationConfig?: Record<string, unknown>;
    };
  };
  const lookup = {
    name: 'lookup',
    description: 'Looks up',
    parameters: { type: 'object' as const, properties: { q: { type: 'string' } } },
  };

  it('asks Google itself when no base URL is set, the key in a header and never in the URL', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return Response.json(candidate([{ text: 'ok' }], 'STOP'));
    });

    await new GoogleBackend({ apiKey: 'test-api-key' }).chat(ask());

    expect(urls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    ]);
  });

  it('sends the headers of the config, but not over the key', async () => {
    const custom = backend({
      baseUrl: `${gemini.url}/gateway/v1beta/`,
      headers: { 'x-gateway-key': 'gw-secret', 'x-goog-api-key': 'ignored' },
    });

    await custom.chat(ask());

    expect(gemini.requests[0].path).toBe('/gateway/v1beta/models/gemini-2.5-flash:generateContent');
    expect(gemini.requests[0].headers).toMatchObject({
      'x-gateway-key': 'gw-secret',
      'x-goog-api-key': 'test-api-key',
      'content-type': 'application/json',
    });
  });

  describe('requests', () => {
    it('sends the whole request as the Gemini API takes it', async () => {
      const body = await sent({
        model: 'gemini-2.5-flash',
        messages: [
          { role: 'system', content: 'You are helpful.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is this?' },
              { type: 'image_url', image_url: { url: 'https://example.com/a.jpg' } },
              { type: 'image_url', image_url: { url: 'data:image/webp;base64,aGk=' } },
              { type: 'image_base64', image_base64: { data: 'aGk=', media_type: 'image/png' } },
            ],
          },
          { ...toolCallMessage([{ id: 'c1', name: 'lookup', arguments: { q: 'x' } }]) },
          { role: 'tool', content: '{"found":true}', toolCallId: 'c1', name: 'lookup' },
        ],
        tools: [lookup],
        toolChoice: 'auto',
        temperature: 0.7,
        topP: 0.9,
        maxTokens: 1000,
        stop: ['END'],
      });

      expect(body).toEqual({
        systemInstruction: { parts: [{ text: 'You are helpful.' }] },
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'What is this?' },
              { fileData: { mimeType: 'image/jpeg', fileUri: 'https://example.com/a.jpg' } },
              { inlineData: { mimeType: 'image/webp', data: 'aGk=' } },
              { inlineData: { mimeType: 'image/png', data: 'aGk=' } },
            ],
          },
          { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { q: 'x' } } }] },
          {
            role: 'user',
            parts: [{ functionResponse: { name: 'lookup', response: { found: true } } }],
          },
        ],
        tools: [{ functionDeclarations: [lookup] }],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        generationConfig: {
          temperature: 0.7,
          topP: 0.9,
          maxOutputTokens: 1000,
          stopSequences: ['END'],
        },
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
        ],
      });
    });

    it.each<[ChatRequest['toolChoice'], unknown]>([
      ['none', { mode: 'NONE' }],
      ['required', { mode: 'ANY' }],
      [
        { type: 'function', function: { name: 'lookup' } },
        { mode: 'ANY', allowedFunctionNames: ['lookup'] },
      ],
    ])('sends tool choice %j', async (toolChoice, expected) => {
      const body = await sent(ask({ tools: [lookup], toolChoice }));

      expect(body.toolConfig).toEqual({ functionCallingConfig: expected });
    });

    it.each([
      ['google/default', 'gemini-3.8-flash'],
      ['gemini-pro', 'gemini-3.1-pro-preview'],
      ['gemini-flash', 'gemini-3.8-flash'],
      ['google/gemini-3.5-flash-lite', 'gemini-3.5-flash-lite'],
    ])('runs %s on %s', async (alias, expected) => {
      await sent(ask({ model: alias }));

      expect(gemini.requests[0].path).toBe(`/v1beta/models/${expected}:generateContent`);
    });

    it('turns the nulls of a zod .nullable() response schema into nullable: true', async () => {
      const body = await sent(
        ask({
          responseFormat: toLLMResponseFormat({
            type: 'json_schema',
            schema: z.object({
              title: z.string(),
              note: z.string().nullable(),
              tags: z.array(z.string()).nullable(),
              when: z.union([z.string(), z.number()]).nullable(),
            }),
          }),
        })
      );

      expect(body.generationConfig?.responseMimeType).toBe('application/json');
      const schema = body.generationConfig?.responseSchema as Part;
      expect(schema.properties).toEqual({
        title: { type: 'string' },
        note: { type: 'string', nullable: true },
        tags: { type: 'array', items: { type: 'string' }, nullable: true },
        when: { anyOf: [{ type: 'string' }, { type: 'number' }], nullable: true },
      });
      expect(JSON.stringify(schema)).not.toContain('"null"');
    });

    it('turns a null in a type array into nullable: true', async () => {
      const body = await sent(
        ask({
          responseFormat: {
            type: 'json_schema',
            jsonSchema: {
              name: 'r',
              schema: {
                type: 'object',
                properties: {
                  one: { type: ['integer', 'null'] },
                  two: { type: ['integer', 'string', 'null'] },
                },
              },
            },
          },
        })
      );

      expect((body.generationConfig?.responseSchema as Part).properties).toEqual({
        one: { type: 'integer', nullable: true },
        two: { anyOf: [{ type: 'integer' }, { type: 'string' }], nullable: true },
      });
    });

    it('asks a model that refuses JSON mode next to tools for JSON in the system prompt', async () => {
      const request = ask({
        messages: [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: 'Hi' },
        ],
        tools: [lookup],
        responseFormat: { type: 'json_object' },
      });

      const older = await sent(request);
      const newer = await sent({ ...request, model: 'gemini-3.8-flash' });

      expect(older.systemInstruction).toEqual({
        parts: [
          {
            text: 'Be brief.\n\nWhen you give your final answer, respond with valid JSON only.',
          },
        ],
      });
      expect(older).not.toHaveProperty('generationConfig');
      expect(newer.systemInstruction).toEqual({ parts: [{ text: 'Be brief.' }] });
      expect(newer.generationConfig).toEqual({ responseMimeType: 'application/json' });
    });

    it('combines every system message into the system instruction', async () => {
      const body = await sent(
        ask({
          messages: [
            { role: 'system', content: 'Base prompt' },
            { role: 'user', content: 'Hi' },
            { role: 'system', content: '[Previous conversation summary] stuff' },
          ],
        })
      );

      expect(body.systemInstruction).toEqual({
        parts: [{ text: 'Base prompt\n\n[Previous conversation summary] stuff' }],
      });
    });

    it('answers parallel calls in one turn, results that are no object wrapped, images last', async () => {
      const calls = ['list', 'count', 'screenshot', 'note'].map((name) => ({
        id: name,
        name,
        arguments: {},
      }));
      const result = (name: string, content: string) => ({
        role: 'tool' as const,
        content,
        toolCallId: name,
        name,
      });

      const { contents } = await sent(
        ask({
          messages: [
            { role: 'user', content: 'Look' },
            toolCallMessage(calls),
            result('list', '[{"id":1},{"id":2}]'),
            result('count', '42'),
            {
              role: 'tool',
              content: [
                { type: 'text', text: '{"image":"(image attached)"}' },
                { type: 'image_base64', image_base64: { data: 'aGk=', media_type: 'image/png' } },
              ],
              toolCallId: 'screenshot',
              name: 'screenshot',
            },
            result('note', 'plain text'),
          ],
        })
      );

      expect(contents).toHaveLength(3);
      expect(contents[2]).toEqual({
        role: 'user',
        parts: [
          { functionResponse: { name: 'list', response: { result: [{ id: 1 }, { id: 2 }] } } },
          { functionResponse: { name: 'count', response: { result: 42 } } },
          { functionResponse: { name: 'screenshot', response: { image: '(image attached)' } } },
          { functionResponse: { name: 'note', response: { result: 'plain text' } } },
          { inlineData: { mimeType: 'image/png', data: 'aGk=' } },
        ],
      });
    });
  });

  describe('answers', () => {
    it('reads text, tool calls and usage', async () => {
      answers([
        { text: 'Let me look. ' },
        { text: 'One moment.' },
        { functionCall: { name: 'lookup', args: { q: 'x' } } },
        { functionCall: { name: 'now' } },
      ]);

      expect(await backend().chat(ask())).toEqual({
        id: expect.any(String) as unknown,
        content: 'Let me look. One moment.',
        toolCalls: [
          { id: expect.stringMatching(/^call_/) as unknown, name: 'lookup', arguments: { q: 'x' } },
          { id: expect.stringMatching(/^call_/) as unknown, name: 'now', arguments: {} },
        ],
        finishReason: 'tool_calls',
        usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
      });
    });

    it('sends the thought signature of a function call back with it', async () => {
      answers([{ functionCall: { name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'sig-1' }]);
      const { toolCalls = [] } = await backend().chat(ask({ model: 'gemini-3-flash' }));

      const { contents } = await sent(
        ask({
          model: 'gemini-3-flash',
          messages: [
            { role: 'user', content: 'Look up x' },
            toolCallMessage(toolCalls),
            { role: 'tool', content: '"found"', toolCallId: toolCalls[0].id, name: 'lookup' },
          ],
        })
      );

      expect(contents[1].parts).toEqual([
        { functionCall: { name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'sig-1' },
      ]);
    });

    it('counts nothing when the answer has no usage', async () => {
      replies(candidate([{ text: 'Answer' }], 'STOP'));

      expect((await backend().chat(ask())).usage).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      });
    });

    it.each([
      ['SAFETY', 'content_filter'],
      ['RECITATION', 'content_filter'],
      ['BLOCKLIST', 'content_filter'],
      ['PROHIBITED_CONTENT', 'content_filter'],
      ['SPII', 'content_filter'],
      ['MAX_TOKENS', 'length'],
      ['OTHER', 'error'],
    ])('reports finish reason %s as %s', async (reason, expected) => {
      answers([], reason);

      expect((await backend().chat(ask())).finishReason).toBe(expected);
    });

    it('does not run the tool calls of a turn cut at MAX_TOKENS', async () => {
      const parts = [{ functionCall: { name: 'purge', args: { olderThanDays: 3 } } }];
      answers(parts, 'MAX_TOKENS');
      const response = await backend().chat(ask());
      streams(event(candidate(parts, 'MAX_TOKENS')));
      const last = (await collect()).at(-1);

      expect(response.finishReason).toBe('length');
      expect(response.toolCalls).toBeUndefined();
      expect(last?.finishReason).toBe('length');
      expect(last?.delta.toolCalls).toBeUndefined();
    });

    it('passes on the explanation of a malformed function call', async () => {
      const finishMessage = 'Malformed function call: call:default_api:purge{olderThanDays: 3';
      answers([{ text: '' }], 'MALFORMED_FUNCTION_CALL', { finishMessage });
      const response = await backend().chat(ask());
      streams(event(candidate([{ text: '' }], 'MALFORMED_FUNCTION_CALL', { finishMessage })));
      const last = (await collect()).at(-1);

      expect(response).toMatchObject({ finishReason: 'error', finishMessage });
      expect(last).toMatchObject({ finishReason: 'error', finishMessage });
    });

    it('reports a blocked prompt as filtered, not to be retried', async () => {
      const blocked = { promptFeedback: { blockReason: 'SAFETY' } };
      const failure = {
        code: ErrorCode.LLM_CONTENT_FILTERED,
        retryable: false,
        message: expect.stringContaining('Gemini blocked the prompt: SAFETY') as unknown,
      };

      replies(blocked);
      await expect(backend().chat(ask())).rejects.toMatchObject(failure);
      streams(event(blocked));
      await expect(collect()).rejects.toMatchObject(failure);
    });

    it('rejects an answer without candidates', async () => {
      replies({ usageMetadata });

      await expect(backend().chat(ask())).rejects.toMatchObject({
        code: ErrorCode.LLM_INVALID_RESPONSE,
      });
    });
  });

  describe('streams', () => {
    it('streams text and tool calls, the usage with the end of the turn', async () => {
      streams(
        event(candidate([{ text: 'Hello' }])),
        event(candidate([{ functionCall: { name: 'lookup', args: { q: 'x' } } }])),
        event({ ...candidate([{ text: ' world' }], 'STOP'), usageMetadata })
      );

      const chunks = await collect();

      expect(gemini.requests[0].path).toBe(
        '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse'
      );
      const call = chunks.at(-1)!.delta.toolCalls![0];
      expect(call).toMatchObject({ name: 'lookup', arguments: { q: 'x' } });
      expect(chunks.map(({ id: _, ...chunk }) => chunk)).toEqual([
        { delta: { content: 'Hello' } },
        {
          delta: {
            toolInput: [
              { type: 'start', toolCallId: call.id, toolName: 'lookup' },
              { type: 'delta', toolCallId: call.id, delta: '{"q":"x"}' },
              { type: 'end', toolCallId: call.id },
            ],
          },
        },
        { delta: { content: ' world' } },
        {
          delta: { toolCalls: [call] },
          finishReason: 'tool_calls',
          usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
        },
      ]);
    });

    it('reads events cut anywhere, a last one without a newline and lines it cannot parse', async () => {
      const text = event(candidate([{ text: 'Привет' }]));
      const bytes = new TextEncoder().encode(text);
      const end = event(candidate([{ text: ' мир' }], 'STOP')).trimEnd();
      gemini.reply(() => ({
        type: 'stream',
        contentType: 'text/event-stream',
        chunks: [': ping\n\n', 'data: {broken\n\n', bytes.slice(0, 60), bytes.slice(60), end],
      }));

      const chunks = await collect();

      expect(chunks.map((chunk) => chunk.delta.content ?? '').join('')).toBe('Привет мир');
      expect(chunks.at(-1)?.finishReason).toBe('stop');
    });
  });
});
