import { describe, it, expect, vi } from 'vitest';
import type {
  LanguageModelV2,
  LanguageModelV2CallOptions,
  LanguageModelV2StreamPart,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { LLMError } from '@cogitator-ai/core';
import type { ChatRequest, ChatStreamChunk, Message, ToolCall } from '@cogitator-ai/types';
import { AISDKBackend } from '../model-wrapper';
import type {
  LanguageModelV1,
  LanguageModelV1CallOptions,
  LanguageModelV1StreamPart,
} from '../v1-types';
import { collectAsync } from './helpers';

function streamOf<T>(parts: T[]): ReadableStream<T> {
  return new ReadableStream<T>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

function req(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return { model: 'test-model', messages: [{ role: 'user', content: 'test' }], ...overrides };
}

function v1Model(overrides: Partial<LanguageModelV1> = {}) {
  const doGenerate = vi.fn(async (_options: LanguageModelV1CallOptions) => ({
    text: 'v1 response',
    finishReason: 'stop' as const,
    usage: { promptTokens: 5, completionTokens: 10 },
    rawCall: { rawPrompt: '', rawSettings: {} },
  }));
  const doStream = vi.fn(async (_options: LanguageModelV1CallOptions) => ({
    stream: streamOf<LanguageModelV1StreamPart>([
      { type: 'text-delta', textDelta: 'hel' },
      { type: 'text-delta', textDelta: 'lo' },
      { type: 'finish', finishReason: 'stop', usage: { promptTokens: 3, completionTokens: 7 } },
    ]),
    rawCall: { rawPrompt: '', rawSettings: {} },
  }));
  const model: LanguageModelV1 = {
    specificationVersion: 'v1',
    provider: 'mock.v1',
    modelId: 'mock-v1',
    defaultObjectGenerationMode: 'json',
    doGenerate,
    doStream,
    ...overrides,
  };
  return { model, doGenerate, doStream };
}

function v2Model(
  content: Awaited<ReturnType<LanguageModelV2['doGenerate']>>['content'] = [
    { type: 'text', text: 'v2 response' },
  ]
) {
  const doGenerate = vi.fn(async (_options: LanguageModelV2CallOptions) => ({
    content,
    finishReason: 'stop' as const,
    usage: {
      inputTokens: 5,
      outputTokens: 10,
      totalTokens: 15,
      cachedInputTokens: 2,
      reasoningTokens: 1,
    },
    response: { id: 'resp_v2' },
    warnings: [],
  }));
  const doStream = vi.fn(async (_options: LanguageModelV2CallOptions) => ({
    stream: streamOf<LanguageModelV2StreamPart>([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'hi' },
      { type: 'text-end', id: 't1' },
      { type: 'tool-call', toolCallId: 'tc1', toolName: 'search', input: '{"q":"x"}' },
      {
        type: 'tool-call',
        toolCallId: 'tc2',
        toolName: 'web_search',
        input: '{}',
        providerExecuted: true,
      },
      {
        type: 'finish',
        finishReason: 'tool-calls',
        usage: { inputTokens: 3, outputTokens: 7, totalTokens: 10 },
      },
    ]),
  }));
  const model: LanguageModelV2 = {
    specificationVersion: 'v2',
    provider: 'mock.v2',
    modelId: 'mock-v2',
    supportedUrls: {},
    doGenerate,
    doStream,
  };
  return { model, doGenerate, doStream };
}

const v3Usage = {
  inputTokens: { total: 5, noCache: 3, cacheRead: 2, cacheWrite: undefined },
  outputTokens: { total: 10, text: 9, reasoning: 1 },
};

function v3Model() {
  const doGenerate = vi.fn(async (_options: LanguageModelV3CallOptions) => ({
    content: [
      { type: 'text' as const, text: 'v3 response' },
      {
        type: 'tool-call' as const,
        toolCallId: 'tc1',
        toolName: 'search',
        input: '{"q":"x"}',
        providerMetadata: { google: { thoughtSignature: 'sig-1' } },
      },
    ],
    finishReason: { unified: 'tool-calls' as const, raw: 'TOOL_USE' },
    usage: v3Usage,
    warnings: [],
  }));
  const doStream = vi.fn(async (_options: LanguageModelV3CallOptions) => ({
    stream: streamOf<LanguageModelV3StreamPart>([
      { type: 'text-delta', id: 't1', delta: 'v3' },
      { type: 'finish', finishReason: { unified: 'stop', raw: 'STOP' }, usage: v3Usage },
    ]),
  }));
  const model: LanguageModelV3 = {
    specificationVersion: 'v3',
    provider: 'google.generative-ai',
    modelId: 'mock-v3',
    supportedUrls: {},
    doGenerate,
    doStream,
  };
  return { model, doGenerate, doStream };
}

function v4Model() {
  const doGenerate = vi.fn(async (_options: LanguageModelV4CallOptions) => ({
    content: [{ type: 'text' as const, text: 'v4 response' }],
    finishReason: { unified: 'length' as const, raw: 'max_tokens' },
    usage: v3Usage,
    warnings: [],
  }));
  const doStream = vi.fn(async (_options: LanguageModelV4CallOptions) => ({
    stream: streamOf<LanguageModelV4StreamPart>([
      { type: 'text-delta', id: 't1', delta: 'v4' },
      { type: 'error', error: new Error('stream broke') },
    ]),
  }));
  const model: LanguageModelV4 = {
    specificationVersion: 'v4',
    provider: 'mock.v4',
    modelId: 'mock-v4',
    supportedUrls: {},
    doGenerate,
    doStream,
  };
  return { model, doGenerate, doStream };
}

const conversation: Message[] = [
  { role: 'system', content: 'Be brief' },
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Look' },
      { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
      { type: 'image_base64', image_base64: { data: 'aGVsbG8=', media_type: 'image/png' } },
    ],
  },
  {
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'tc1', name: 'search', arguments: { q: 'cats' }, thoughtSignature: 'sig-1' }],
  } as Message,
  { role: 'tool', content: '{"hits":3}', toolCallId: 'tc1', name: 'search' },
  { role: 'tool', content: 'plain text', toolCallId: 'tc2', name: 'search' },
];

const plainMessages: Message[] = [
  { role: 'user', content: 'Hi' },
  { role: 'assistant', content: '' },
  { role: 'assistant', content: 'Hello' },
  {
    role: 'user',
    content: [{ type: 'image_url', image_url: { url: 'data:image/gif;base64,AQI=' } }],
  },
];

const searchSchema = {
  name: 'search',
  description: 'Search',
  parameters: { type: 'object' as const, properties: { q: { type: 'string' } }, required: ['q'] },
};

describe('AISDKBackend', () => {
  describe('LanguageModelV1 (ai@4)', () => {
    it('maps the request to v1 call options', async () => {
      const { model, doGenerate } = v1Model();
      const signal = new AbortController().signal;

      await new AISDKBackend(model).chat(
        req({
          messages: conversation,
          tools: [searchSchema],
          toolChoice: 'required',
          temperature: 0.5,
          maxTokens: 100,
          topP: 0.9,
          stop: ['END'],
          responseFormat: { type: 'json_object' },
          signal,
        })
      );

      const options = doGenerate.mock.calls[0][0];
      expect(options).toMatchObject({
        inputFormat: 'messages',
        mode: {
          type: 'regular',
          tools: [{ type: 'function', name: 'search', parameters: searchSchema.parameters }],
          toolChoice: { type: 'required' },
        },
        temperature: 0.5,
        maxTokens: 100,
        topP: 0.9,
        stopSequences: ['END'],
        responseFormat: { type: 'json' },
        abortSignal: signal,
      });
      expect(options.prompt).toEqual([
        { role: 'system', content: 'Be brief' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', image: new URL('https://example.com/cat.png') },
            { type: 'image', image: Uint8Array.from(Buffer.from('hello')), mimeType: 'image/png' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', toolCallId: 'tc1', toolName: 'search', args: { q: 'cats' } },
          ],
        },
        {
          role: 'tool',
          content: [
            { type: 'tool-result', toolCallId: 'tc1', toolName: 'search', result: { hits: 3 } },
            { type: 'tool-result', toolCallId: 'tc2', toolName: 'search', result: 'plain text' },
          ],
        },
      ]);
    });

    it('parses text, tool calls and usage', async () => {
      const { model } = v1Model({
        doGenerate: async () => ({
          text: '',
          toolCalls: [
            { toolCallType: 'function', toolCallId: 'tc1', toolName: 'calc', args: '{"x":1}' },
          ],
          finishReason: 'tool-calls',
          usage: { promptTokens: 5, completionTokens: Number.NaN },
          rawCall: { rawPrompt: '', rawSettings: {} },
        }),
      });

      const response = await new AISDKBackend(model).chat(req());

      expect(response.finishReason).toBe('tool_calls');
      expect(response.toolCalls).toEqual([{ id: 'tc1', name: 'calc', arguments: { x: 1 } }]);
      expect(response.usage).toEqual({ inputTokens: 5, outputTokens: 0, totalTokens: 5 });
    });

    it('streams text and finish chunks', async () => {
      const chunks = await collectAsync(new AISDKBackend(v1Model().model).chatStream(req()));

      expect(chunks.map((chunk) => chunk.delta.content).filter(Boolean)).toEqual(['hel', 'lo']);
      expect(chunks.at(-1)).toMatchObject({
        finishReason: 'stop',
        usage: { inputTokens: 3, outputTokens: 7, totalTokens: 10 },
      });
    });

    it('maps v1 reasoning in results and streams', async () => {
      const { model } = v1Model({
        doGenerate: vi.fn(async () => ({
          text: 'answer',
          reasoning: [
            { type: 'text' as const, text: 'step one, ' },
            { type: 'redacted' as const, data: 'xxx' },
            { type: 'text' as const, text: 'step two' },
          ],
          finishReason: 'stop' as const,
          usage: { promptTokens: 1, completionTokens: 2 },
          rawCall: { rawPrompt: '', rawSettings: {} },
        })),
        doStream: vi.fn(async () => ({
          stream: streamOf<LanguageModelV1StreamPart>([
            { type: 'reasoning', textDelta: 'hmm' },
            { type: 'reasoning-signature', signature: 'sig' },
            { type: 'text-delta', textDelta: 'ok' },
            {
              type: 'finish',
              finishReason: 'stop',
              usage: { promptTokens: 1, completionTokens: 2 },
            },
          ]),
          rawCall: { rawPrompt: '', rawSettings: {} },
        })),
      });
      const backend = new AISDKBackend(model);

      expect((await backend.chat(req())).reasoning).toBe('step one, step two');
      const chunks = await collectAsync(backend.chatStream(req()));
      expect(chunks.map((chunk) => chunk.delta)).toEqual([
        { reasoning: 'hmm' },
        { content: 'ok' },
        {},
      ]);
    });

    describe('replays reasoning before the call it led to', () => {
      const calls = ['tc1', 'tc2'].map((toolCallId) => ({
        toolCallType: 'function' as const,
        toolCallId,
        toolName: 'calc',
        args: '{}',
      }));
      const usage = { promptTokens: 1, completionTokens: 1 };
      const rawCall = { rawPrompt: '', rawSettings: {} };

      async function sentBack(toolCalls: ToolCall[] | undefined) {
        const { model, doGenerate } = v1Model();
        await new AISDKBackend(model).chat(
          req({ messages: [{ role: 'assistant', content: 'On it', toolCalls } as Message] })
        );
        return doGenerate.mock.calls[0][0].prompt;
      }

      const callParts = calls.map(({ toolCallId }) => ({
        type: 'tool-call',
        toolCallId,
        toolName: 'calc',
        args: {},
      }));
      const signed = [
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'add them', signature: 'sig' },
            { type: 'redacted-reasoning', data: 'opaque' },
            { type: 'text', text: 'On it' },
            ...callParts,
          ],
        },
      ];

      it('of a generated result, with signatures and redacted parts', async () => {
        const { model } = v1Model({
          doGenerate: async () => ({
            reasoning: [
              { type: 'text', text: 'add them', signature: 'sig' },
              { type: 'redacted', data: 'opaque' },
            ],
            toolCalls: calls,
            finishReason: 'tool-calls',
            usage,
            rawCall,
          }),
        });

        const { toolCalls } = await new AISDKBackend(model).chat(req());
        expect(await sentBack(toolCalls)).toEqual(signed);
      });

      it('of a stream, with signatures and redacted parts', async () => {
        const { model } = v1Model({
          doStream: async () => ({
            stream: streamOf<LanguageModelV1StreamPart>([
              { type: 'reasoning', textDelta: 'add ' },
              { type: 'reasoning', textDelta: 'them' },
              { type: 'reasoning-signature', signature: 'sig' },
              { type: 'redacted-reasoning', data: 'opaque' },
              ...calls.map((call) => ({ type: 'tool-call' as const, ...call })),
              { type: 'finish', finishReason: 'stop', usage },
            ]),
            rawCall,
          }),
        });

        const chunks = await collectAsync(new AISDKBackend(model).chatStream(req()));
        const toolCalls = chunks.flatMap((chunk) => (chunk.delta.toolCalls ?? []) as ToolCall[]);
        expect(await sentBack(toolCalls)).toEqual(signed);
        expect(chunks.at(-1)?.finishReason).toBe('tool_calls');
      });

      it('given as a plain string', async () => {
        const { model } = v1Model({
          doGenerate: async () => ({
            reasoning: 'add them',
            toolCalls: calls,
            finishReason: 'tool-calls',
            usage,
            rawCall,
          }),
        });

        const response = await new AISDKBackend(model).chat(req());
        expect(response.reasoning).toBe('add them');
        expect(await sentBack(response.toolCalls)).toEqual([
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'add them' },
              { type: 'text', text: 'On it' },
              ...callParts,
            ],
          },
        ]);
      });
    });

    it('tells the model which tool results are errors', async () => {
      const { model, doGenerate } = v1Model();
      const results = ['{"error":"no such city"}', '{"error":"late","code":7}', '{"error":7}'];

      await new AISDKBackend(model).chat(
        req({
          messages: results.map((content, index) => ({
            role: 'tool',
            content,
            toolCallId: `tc${index}`,
            name: 'weather',
          })),
        })
      );

      const result = { type: 'tool-result', toolName: 'weather' };
      expect(doGenerate.mock.calls[0][0].prompt).toEqual([
        {
          role: 'tool',
          content: [
            { ...result, toolCallId: 'tc0', result: 'no such city', isError: true },
            { ...result, toolCallId: 'tc1', result: { error: 'late', code: 7 } },
            { ...result, toolCallId: 'tc2', result: { error: 7 } },
          ],
        },
      ]);
    });

    it('sends plain messages, inline images and no tools as they are', async () => {
      const { model, doGenerate } = v1Model();

      await new AISDKBackend(model).chat(
        req({ messages: plainMessages, tools: [], toolChoice: 'auto' })
      );

      const { prompt, mode } = doGenerate.mock.calls[0][0];
      expect(prompt).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
        {
          role: 'user',
          content: [{ type: 'image', image: new Uint8Array([1, 2]), mimeType: 'image/gif' }],
        },
      ]);
      expect(mode).toEqual({ type: 'regular' });
    });

    it.each([
      ['[1]', '[mock.v1] Arguments of tool call "calc" must be a JSON object: [1]'],
      ['{"x":', '[mock.v1] Failed to parse arguments of tool call "calc": {"x":'],
    ])('rejects the tool arguments %s', async (args, message) => {
      const { model } = v1Model({
        doGenerate: async () => ({
          toolCalls: [{ toolCallType: 'function', toolCallId: 'tc1', toolName: 'calc', args }],
          finishReason: 'tool-calls',
          usage: { promptTokens: 1, completionTokens: 1 },
          rawCall: { rawPrompt: '', rawSettings: {} },
        }),
      });

      const failure = new AISDKBackend(model).chat(req());
      await expect(failure).rejects.toBeInstanceOf(LLMError);
      await expect(failure).rejects.toMatchObject({ message, code: 'LLM_INVALID_RESPONSE' });
    });

    it('throws a stream error given as text', async () => {
      const { model } = v1Model({
        doStream: async () => ({
          stream: streamOf<LanguageModelV1StreamPart>([{ type: 'error', error: 'overloaded' }]),
          rawCall: { rawPrompt: '', rawSettings: {} },
        }),
      });

      await expect(collectAsync(new AISDKBackend(model).chatStream(req()))).rejects.toThrow(
        new Error('overloaded')
      );
    });
  });

  describe('LanguageModelV2 (ai@5)', () => {
    it('maps the request to v2 call options', async () => {
      const { model, doGenerate } = v2Model();
      const signal = new AbortController().signal;

      await new AISDKBackend(model).chat(
        req({
          messages: conversation,
          tools: [searchSchema],
          toolChoice: { type: 'function', function: { name: 'search' } },
          maxTokens: 50,
          temperature: 0.5,
          topP: 0.9,
          stop: ['END'],
          signal,
          responseFormat: {
            type: 'json_schema',
            jsonSchema: { name: 'out', schema: { type: 'object' } },
          },
        })
      );

      const options = doGenerate.mock.calls[0][0];
      expect(options).toMatchObject({
        maxOutputTokens: 50,
        temperature: 0.5,
        topP: 0.9,
        stopSequences: ['END'],
        abortSignal: signal,
        tools: [{ type: 'function', name: 'search', inputSchema: searchSchema.parameters }],
        toolChoice: { type: 'tool', toolName: 'search' },
        responseFormat: { type: 'json', name: 'out', schema: { type: 'object' } },
      });
      expect(options.prompt.slice(1)).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'file', data: new URL('https://example.com/cat.png'), mediaType: 'image/*' },
            { type: 'file', data: 'aGVsbG8=', mediaType: 'image/png' },
          ],
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'tc1',
              toolName: 'search',
              input: { q: 'cats' },
              providerOptions: { mock: { thoughtSignature: 'sig-1' } },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'tc1',
              toolName: 'search',
              output: { type: 'json', value: { hits: 3 } },
            },
            {
              type: 'tool-result',
              toolCallId: 'tc2',
              toolName: 'search',
              output: { type: 'text', value: 'plain text' },
            },
          ],
        },
      ]);
    });

    it('sends plain messages, inline images and no tools as they are', async () => {
      const { model, doGenerate } = v2Model();

      await new AISDKBackend(model).chat(
        req({ messages: plainMessages, tools: [], toolChoice: 'auto' })
      );

      const options = doGenerate.mock.calls[0][0];
      expect(options.prompt).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
        { role: 'user', content: [{ type: 'file', data: 'AQI=', mediaType: 'image/gif' }] },
      ]);
      expect(options.tools).toBeUndefined();
      expect(options.toolChoice).toBeUndefined();
    });

    it('names an image a v2 tool result cannot carry', async () => {
      const { model, doGenerate } = v2Model();

      await new AISDKBackend(model).chat(
        req({
          messages: [
            {
              role: 'tool',
              toolCallId: 'tc1',
              name: 'shot',
              content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }],
            },
          ],
        })
      );

      expect(doGenerate.mock.calls[0][0].prompt[0].content).toMatchObject([
        {
          output: {
            type: 'content',
            value: [{ type: 'text', text: '[image: https://example.com/a.png]' }],
          },
        },
      ]);
    });

    it.each([
      ['length', 'length'],
      ['content-filter', 'content_filter'],
      ['error', 'error'],
      ['tool-calls', 'tool_calls'],
      ['other', 'stop'],
    ] as const)('reports the finish reason %s as %s', async (finishReason, expected) => {
      const { model } = v2Model();
      const usage = { inputTokens: 3, outputTokens: 4, totalTokens: undefined };
      const backend = new AISDKBackend({
        ...model,
        doGenerate: async () => ({ content: [], finishReason, usage, warnings: [] }),
        doStream: async () => ({
          stream: streamOf<LanguageModelV2StreamPart>([{ type: 'finish', finishReason, usage }]),
        }),
      });

      const response = await backend.chat(req());
      const [chunk] = await collectAsync(backend.chatStream(req()));

      expect(response).toMatchObject({ finishReason: expected, usage: { totalTokens: 7 } });
      expect(response.toolCalls).toBeUndefined();
      expect(chunk).toMatchObject({ finishReason: expected, usage: { totalTokens: 7 } });
    });

    it('takes null arguments of a call as none', async () => {
      const { model } = v2Model([
        { type: 'tool-call', toolCallId: 'tc1', toolName: 'now', input: 'null' },
      ]);
      const { toolCalls } = await new AISDKBackend(model).chat(req());
      expect(toolCalls).toEqual([{ id: 'tc1', name: 'now', arguments: {} }]);
    });

    it('parses content, skipping provider-executed tool calls', async () => {
      const { model } = v2Model([
        { type: 'text', text: 'Hello ' },
        { type: 'reasoning', text: 'thinking' },
        { type: 'text', text: 'world' },
        { type: 'tool-call', toolCallId: 'tc1', toolName: 'search', input: '' },
        {
          type: 'tool-call',
          toolCallId: 'tc2',
          toolName: 'web',
          input: '{}',
          providerExecuted: true,
        },
      ]);

      const response = await new AISDKBackend(model).chat(req());

      expect(response).toEqual({
        id: 'resp_v2',
        content: 'Hello world',
        reasoning: 'thinking',
        toolCalls: [
          {
            id: 'tc1',
            name: 'search',
            arguments: {},
            replay: { precedingItems: [{ type: 'ai-sdk-reasoning', text: 'thinking' }] },
          },
        ],
        finishReason: 'tool_calls',
        usage: {
          inputTokens: 5,
          outputTokens: 10,
          totalTokens: 15,
          cachedInputTokens: 2,
          reasoningTokens: 1,
        },
      });
    });

    it('joins several reasoning parts like the native backends', async () => {
      const { model } = v2Model([
        { type: 'reasoning', text: 'first' },
        { type: 'reasoning', text: '' },
        { type: 'reasoning', text: 'second' },
        { type: 'text', text: 'answer' },
      ]);

      const response = await new AISDKBackend(model).chat(req());

      expect(response.reasoning).toBe('first\n\nsecond');
      expect(response.content).toBe('answer');
    });

    it('streams reasoning deltas as reasoning chunks', async () => {
      const model: LanguageModelV2 = {
        ...v2Model().model,
        doStream: vi.fn(async () => ({
          stream: streamOf<LanguageModelV2StreamPart>([
            { type: 'stream-start', warnings: [] },
            { type: 'reasoning-start', id: 'r1' },
            { type: 'reasoning-delta', id: 'r1', delta: 'Let me ' },
            { type: 'reasoning-delta', id: 'r1', delta: '' },
            { type: 'reasoning-delta', id: 'r1', delta: 'think' },
            { type: 'reasoning-end', id: 'r1' },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Done' },
            { type: 'text-end', id: 't1' },
            {
              type: 'finish',
              finishReason: 'stop',
              usage: { inputTokens: 3, outputTokens: 7, totalTokens: 10, reasoningTokens: 4 },
            },
          ]),
        })),
      };

      const chunks = await collectAsync(new AISDKBackend(model).chatStream(req()));

      expect(chunks.map((chunk) => chunk.delta)).toEqual([
        { reasoning: 'Let me ' },
        { reasoning: 'think' },
        { content: 'Done' },
        {},
      ]);
      expect(chunks.at(-1)?.usage).toMatchObject({ reasoningTokens: 4 });
    });

    it('leaves the reasoning settings of a v2 call to the provider model', async () => {
      const { model, doGenerate } = v2Model();

      await new AISDKBackend(model).chat(req({ reasoning: { effort: 'high', summary: true } }));

      expect(doGenerate.mock.calls[0][0]).not.toHaveProperty('reasoning');
    });

    it('streams text and client tool calls', async () => {
      const chunks: ChatStreamChunk[] = await collectAsync(
        new AISDKBackend(v2Model().model).chatStream(req())
      );

      expect(chunks.map((chunk) => chunk.delta)).toEqual([
        { content: 'hi' },
        { toolCalls: [{ id: 'tc1', name: 'search', arguments: { q: 'x' } }] },
        {},
      ]);
      expect(chunks.at(-1)).toMatchObject({
        finishReason: 'tool_calls',
        usage: { inputTokens: 3, outputTokens: 7, totalTokens: 10 },
      });
    });
  });

  describe('LanguageModelV3 (ai@6)', () => {
    it('parses structured finish reason, usage and thought signatures', async () => {
      const { model } = v3Model();

      const response = await new AISDKBackend(model).chat(req());

      expect(response.content).toBe('v3 response');
      expect(response.finishReason).toBe('tool_calls');
      expect(response.toolCalls).toEqual([
        {
          id: 'tc1',
          name: 'search',
          arguments: { q: 'x' },
          thoughtSignature: 'sig-1',
          replay: { providerMetadata: { google: { thoughtSignature: 'sig-1' } } },
        },
      ]);
      expect(response.usage).toEqual({
        inputTokens: 5,
        outputTokens: 10,
        totalTokens: 15,
        cachedInputTokens: 2,
        reasoningTokens: 1,
      });
    });

    it('replays thought signatures under the provider metadata key', async () => {
      const { model, doGenerate } = v3Model();
      const backend = new AISDKBackend(model);
      const first = await backend.chat(req());

      await backend.chat(
        req({
          messages: [
            { role: 'user', content: 'go' },
            { role: 'assistant', content: '', toolCalls: first.toolCalls } as Message,
          ],
        })
      );

      expect(doGenerate.mock.calls[1][0].prompt[1]).toEqual({
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'tc1',
            toolName: 'search',
            input: { q: 'x' },
            providerOptions: { google: { thoughtSignature: 'sig-1' } },
          },
        ],
      });
    });

    it('streams with v3 finish parts', async () => {
      const chunks = await collectAsync(new AISDKBackend(v3Model().model).chatStream(req()));

      expect(chunks[0].delta.content).toBe('v3');
      expect(chunks.at(-1)).toMatchObject({ finishReason: 'stop', usage: { totalTokens: 15 } });
    });
  });

  describe('LanguageModelV4 (ai@7)', () => {
    it('sends v4 file data and maps the finish reason', async () => {
      const { model, doGenerate } = v4Model();

      const response = await new AISDKBackend(model).chat(
        req({ messages: conversation.slice(0, 2) })
      );

      expect(response.finishReason).toBe('length');
      expect(response.content).toBe('v4 response');
      expect(doGenerate.mock.calls[0][0].prompt[1]).toEqual({
        role: 'user',
        content: [
          { type: 'text', text: 'Look' },
          {
            type: 'file',
            data: { type: 'url', url: new URL('https://example.com/cat.png') },
            mediaType: 'image/*',
          },
          { type: 'file', data: { type: 'data', data: 'aGVsbG8=' }, mediaType: 'image/png' },
        ],
      });
    });

    it('passes the reasoning effort as the v4 reasoning option', async () => {
      const { model, doGenerate, doStream } = v4Model();
      const backend = new AISDKBackend(model);

      await backend.chat(req({ reasoning: { effort: 'low', budgetTokens: 2000, summary: true } }));
      await backend.chat(req({ reasoning: { effort: 'max' } }));
      await backend.chat(req({ reasoning: { summary: true } }));
      await collectAsync(backend.chatStream(req({ reasoning: { effort: 'none' } }))).catch(
        () => undefined
      );

      expect(doGenerate.mock.calls.map(([options]) => options.reasoning)).toEqual([
        'low',
        'xhigh',
        undefined,
      ]);
      expect(doGenerate.mock.calls[2][0]).not.toHaveProperty('reasoning');
      expect(doStream.mock.calls[0][0].reasoning).toBe('none');
    });

    it('maps cache writes from v4 usage', async () => {
      const model: LanguageModelV4 = {
        ...v4Model().model,
        doGenerate: vi.fn(async () => ({
          content: [{ type: 'text' as const, text: 'cached' }],
          finishReason: { unified: 'stop' as const, raw: 'end_turn' },
          usage: {
            inputTokens: { total: 100, noCache: 10, cacheRead: 60, cacheWrite: 30 },
            outputTokens: { total: 5, text: 5, reasoning: undefined },
          },
          warnings: [],
        })),
      };

      const response = await new AISDKBackend(model).chat(req());

      expect(response.usage).toMatchObject({
        inputTokens: 100,
        cachedInputTokens: 60,
        cacheWriteTokens: 30,
      });
    });

    it('throws stream error parts', async () => {
      const chunks: ChatStreamChunk[] = [];
      await expect(async () => {
        for await (const chunk of new AISDKBackend(v4Model().model).chatStream(req())) {
          chunks.push(chunk);
        }
      }).rejects.toThrow('stream broke');
      expect(chunks).toEqual([{ id: expect.any(String), delta: { content: 'v4' } }]);
    });
  });

  describe('a stream that goes wrong', () => {
    const streaming = (stream: ReadableStream<LanguageModelV4StreamPart>) =>
      new AISDKBackend({ ...v4Model().model, doStream: async () => ({ stream }) }).chatStream(
        req()
      );
    const delta: LanguageModelV4StreamPart = {
      type: 'text-delta',
      id: 't1',
      delta: 'The dose is 5',
    };

    it.each([
      [{ type: 'overloaded_error', message: 'Overloaded' }, 'Overloaded'],
      [{ code: 529 }, '{"code":529}'],
      [undefined, 'undefined'],
    ])('tells what the error part %j says', async (error, message) => {
      await expect(collectAsync(streaming(streamOf([{ type: 'error', error }])))).rejects.toThrow(
        new Error(message)
      );
    });

    it('does not pass for a whole answer when it ends without a finish part', async () => {
      const chunks: ChatStreamChunk[] = [];
      await expect(async () => {
        for await (const chunk of streaming(streamOf([delta]))) chunks.push(chunk);
      }).rejects.toMatchObject({ code: 'LLM_INVALID_RESPONSE' });
      expect(chunks.map((chunk) => chunk.delta.content)).toEqual(['The dose is 5']);
    });

    it.each(['closes', 'fails to close'])(
      'is cancelled when the reader stops early, also when it %s',
      async (how) => {
        const cancelled = vi.fn(() => {
          if (how === 'fails to close') throw new Error('already gone');
        });
        const endless = new ReadableStream<LanguageModelV4StreamPart>({
          pull: (controller) => controller.enqueue(delta),
          cancel: cancelled,
        });
        for await (const _chunk of streaming(endless)) break;
        expect(cancelled).toHaveBeenCalledOnce();
      }
    );
  });
});
