import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatStreamChunk } from '@cogitator-ai/types';
import { toolCallMessage } from './helpers/messages';

const mockSend = vi.fn();
let sdkBroken = false;

class MockBedrockRuntimeClient {
  constructor() {
    if (sdkBroken) throw new Error('SDK init failed');
  }
  send = mockSend;
}
class MockConverseCommand {
  constructor(readonly input: Record<string, unknown>) {}
}
class MockConverseStreamCommand {
  constructor(readonly input: Record<string, unknown>) {}
}

vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: MockBedrockRuntimeClient,
  ConverseCommand: MockConverseCommand,
  ConverseStreamCommand: MockConverseStreamCommand,
}));

vi.mock('../utils/image-fetch', () => ({
  fetchImageAsBase64: async () => ({ data: btoa('fetched'), mediaType: 'image/webp' }),
}));

import { BedrockBackend } from '../llm/bedrock';
import { getLogger } from '../logger';

const CLAUDE = 'anthropic.claude-3-sonnet-20240229-v1:0';
const LLAMA = 'meta.llama3-3-70b-instruct-v1:0';

const ask = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
  model: CLAUDE,
  messages: [{ role: 'user', content: 'Hi' }],
  ...extra,
});
const answers = (content: unknown[] = [{ text: 'ok' }], stopReason = 'end_turn', usage = {}) =>
  mockSend.mockResolvedValueOnce({ output: { message: { content } }, stopReason, usage });
const streams = (...events: unknown[]) =>
  mockSend.mockResolvedValueOnce({
    stream: (async function* () {
      for (const event of events) {
        if (event instanceof Error) throw event;
        yield event;
      }
    })(),
  });
const delta = (contentBlockIndex: number, part: Record<string, unknown>) => ({
  contentBlockDelta: { contentBlockIndex, delta: part },
});
const startOf = (contentBlockIndex: number, toolUseId: string, name: string) => ({
  contentBlockStart: { contentBlockIndex, start: { toolUse: { toolUseId, name } } },
});
const endOf = (contentBlockIndex: number) => ({ contentBlockStop: { contentBlockIndex } });
const stopped = (stopReason: string) => ({ messageStop: { stopReason } });
const sent = () => (mockSend.mock.calls.at(-1)![0] as MockConverseCommand).input;
const bytes = (text: string) => new TextEncoder().encode(text);

const tool1 = {
  name: 'tool1',
  description: 'Tool 1',
  parameters: { type: 'object' as const, properties: { q: { type: 'string' } } },
};
const forced = { type: 'function', function: { name: 'tool1' } } as const;

describe('BedrockBackend', () => {
  let backend: BedrockBackend;

  beforeEach(() => {
    backend = new BedrockBackend({ region: 'us-east-1' });
    mockSend.mockReset();
    sdkBroken = false;
  });

  const collect = async (request = ask()) => {
    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of backend.chatStream(request)) chunks.push(chunk);
    return chunks;
  };

  describe('requests', () => {
    it('sends the whole request as Converse takes it', async () => {
      answers();
      const { signal } = new AbortController();

      await backend.chat({
        model: CLAUDE,
        messages: [
          { role: 'system', content: 'Base' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Weather here?' },
              { type: 'image_url', image_url: { url: 'https://example.com/a.webp' } },
            ],
          },
          toolCallMessage([
            { id: 't1', name: 'tool1', arguments: { q: 'Tokyo' } },
            { id: 't2', name: 'tool1', arguments: { q: 'Paris' } },
          ]),
          { role: 'tool', content: 'sunny', toolCallId: 't1', name: 'tool1' },
          {
            role: 'tool',
            content: [
              { type: 'text', text: '{"image":"(image attached)"}' },
              {
                type: 'image_base64',
                image_base64: { data: btoa('photo'), media_type: 'image/png' },
              },
            ],
            toolCallId: 't2',
            name: 'tool1',
          },
          { role: 'system', content: 'Reflection' },
        ],
        tools: [tool1],
        toolChoice: 'auto',
        temperature: 0.7,
        topP: 0.9,
        maxTokens: 500,
        stop: ['END'],
        signal,
      });

      expect(sent()).toEqual({
        modelId: CLAUDE,
        system: [{ text: 'Base\n\nReflection' }],
        messages: [
          {
            role: 'user',
            content: [
              { text: 'Weather here?' },
              { image: { format: 'webp', source: { bytes: bytes('fetched') } } },
            ],
          },
          {
            role: 'assistant',
            content: [
              { toolUse: { toolUseId: 't1', name: 'tool1', input: { q: 'Tokyo' } } },
              { toolUse: { toolUseId: 't2', name: 'tool1', input: { q: 'Paris' } } },
            ],
          },
          {
            role: 'user',
            content: [
              { toolResult: { toolUseId: 't1', content: [{ text: 'sunny' }] } },
              {
                toolResult: {
                  toolUseId: 't2',
                  content: [
                    { text: '{"image":"(image attached)"}' },
                    { image: { format: 'png', source: { bytes: bytes('photo') } } },
                  ],
                },
              },
            ],
          },
        ],
        toolConfig: {
          tools: [
            {
              toolSpec: {
                name: 'tool1',
                description: 'Tool 1',
                inputSchema: { json: tool1.parameters },
              },
            },
          ],
          toolChoice: { auto: {} },
        },
        inferenceConfig: { temperature: 0.7, topP: 0.9, maxTokens: 500, stopSequences: ['END'] },
      });
      expect(mockSend).toHaveBeenCalledWith(expect.any(MockConverseCommand), {
        abortSignal: signal,
      });
    });

    it.each([
      ['global.anthropic.claude-sonnet-5-5', undefined],
      [
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8',
        undefined,
      ],
      ['us.anthropic.claude-haiku-4-5-20251001-v1:0', { temperature: 0.7 }],
      [LLAMA, { temperature: 0.7, topP: 0.9 }],
    ])('sends only the sampling parameters %s takes', async (model, expected) => {
      answers();
      await backend.chat(ask({ model, temperature: 0.7, topP: 0.9 }));
      expect(sent().inferenceConfig).toEqual(expected);

      streams(stopped('end_turn'));
      await collect(ask({ model, temperature: 0.7, topP: 0.9, maxTokens: 100 }));
      expect(sent().inferenceConfig).toEqual({ ...expected, maxTokens: 100 });
    });

    it.each([
      ['required', 'You must respond by calling one of the provided tools.'],
      [forced, 'You must respond by calling the "tool1" tool.'],
    ] as const)(
      'asks a model that refuses a forced tool for %j in the system prompt, and warns once',
      async (toolChoice, instruction) => {
        const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
        const request = ask({
          model: 'global.anthropic.claude-sonnet-5-5',
          messages: [
            { role: 'system', content: 'Base.' },
            { role: 'user', content: 'Test' },
          ],
          tools: [tool1],
          toolChoice,
        });
        answers();
        answers();

        await backend.chat(request);
        await backend.chat(request);

        expect(sent().toolConfig).toMatchObject({ toolChoice: { auto: {} } });
        expect(sent().system).toEqual([{ text: `Base.\n\n${instruction}` }]);
        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();
      }
    );

    it.each([
      ['anthropic.claude-opus-5', 'required', { any: {} }],
      ['anthropic.claude-3-5-sonnet-20241022-v2:0', forced, { tool: { name: 'tool1' } }],
      [LLAMA, 'required', { any: {} }],
    ] as const)('%s keeps forced tool choice %j', async (model, toolChoice, expected) => {
      answers();

      await backend.chat(ask({ model, tools: [tool1], toolChoice }));

      expect(sent().toolConfig).toMatchObject({ toolChoice: expected });
      expect(sent()).not.toHaveProperty('system');
    });
  });

  describe('response format', () => {
    const jsonSchema = {
      name: 'person',
      description: 'A person object',
      schema: {
        type: 'object',
        properties: {
          name: { type: 'string', maxLength: 50 },
          tags: { type: 'array', items: { type: 'string' }, minItems: 2 },
        },
        required: ['name'],
      },
    };

    it.each([false, true])(
      'has Bedrock enforce the schema where it can (stream: %s)',
      async (stream) => {
        const request = ask({
          model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
          responseFormat: { type: 'json_schema', jsonSchema },
        });
        if (stream) {
          streams(stopped('end_turn'));
          await collect(request);
        } else {
          answers();
          await backend.chat(request);
        }

        const { textFormat } = sent().outputConfig as {
          textFormat: { type: string; structure: { jsonSchema: Record<string, string> } };
        };
        const { schema, ...named } = textFormat.structure.jsonSchema;
        expect(textFormat.type).toBe('json_schema');
        expect(named).toEqual({ name: 'person', description: 'A person object' });
        expect(JSON.parse(schema)).toEqual({
          type: 'object',
          properties: {
            name: { type: 'string', description: '{maxLength: 50}' },
            tags: { type: 'array', items: { type: 'string' }, description: '{minItems: 2}' },
          },
          required: ['name'],
          additionalProperties: false,
        });
        expect(sent()).not.toHaveProperty('system');
      }
    );

    it.each(['anthropic.claude-opus-4-7', LLAMA])(
      'puts the schema in the system prompt of %s',
      async (model) => {
        answers();

        await backend.chat(ask({ model, responseFormat: { type: 'json_schema', jsonSchema } }));

        expect(sent()).not.toHaveProperty('outputConfig');
        const [system] = sent().system as Array<{ text: string }>;
        expect(system.text).toContain('You must respond with valid JSON only');
        expect(system.text).toContain(JSON.stringify(jsonSchema.schema));
      }
    );

    it('adds a JSON instruction for json_object', async () => {
      answers();

      await backend.chat(
        ask({
          messages: [
            { role: 'system', content: 'Be terse.' },
            { role: 'user', content: 'Test' },
          ],
          responseFormat: { type: 'json_object' },
        })
      );

      expect(sent()).not.toHaveProperty('outputConfig');
      expect(sent().system).toEqual([
        {
          text: 'Be terse.\n\nYou must respond with valid JSON only. Do not include any text before or after the JSON object.',
        },
      ]);
    });
  });

  describe('answers', () => {
    const cutInput = '{"olderThanDays": 3';

    it('reads text, tool calls and usage', async () => {
      answers(
        [
          { text: 'Checking.' },
          { toolUse: { toolUseId: 't1', name: 'tool1', input: { q: 'Berlin' } } },
        ],
        'tool_use',
        { inputTokens: 20, outputTokens: 10, totalTokens: 30 }
      );

      expect(await backend.chat(ask())).toMatchObject({
        content: 'Checking.',
        toolCalls: [{ id: 't1', name: 'tool1', arguments: { q: 'Berlin' } }],
        finishReason: 'tool_calls',
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      });
    });

    it('streams text and tool calls, the usage last', async () => {
      streams(
        delta(0, { text: 'Hello' }),
        delta(0, { text: ' world' }),
        endOf(0),
        startOf(1, 't1', 'search'),
        delta(1, { toolUse: { input: '{"query":' } }),
        delta(1, { toolUse: { input: '"cats"}' } }),
        endOf(1),
        startOf(2, 't2', 'now'),
        endOf(2),
        stopped('tool_use'),
        { metadata: { usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } } }
      );

      const chunks = await collect();

      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(MockConverseStreamCommand);
      expect(chunks.flatMap((chunk) => chunk.delta.content ?? [])).toEqual(['Hello', ' world']);
      expect(chunks.flatMap((chunk) => chunk.delta.toolInput ?? [])).toEqual([
        { type: 'start', toolCallId: 't1', toolName: 'search' },
        { type: 'delta', toolCallId: 't1', delta: '{"query":' },
        { type: 'delta', toolCallId: 't1', delta: '"cats"}' },
        { type: 'end', toolCallId: 't1' },
        { type: 'start', toolCallId: 't2', toolName: 'now' },
        { type: 'end', toolCallId: 't2' },
      ]);
      expect(chunks.at(-2)).toMatchObject({
        finishReason: 'tool_calls',
        delta: {
          toolCalls: [
            { id: 't1', name: 'search', arguments: { query: 'cats' } },
            { id: 't2', name: 'now', arguments: {} },
          ],
        },
      });
      expect(chunks.at(-1)?.usage).toEqual({ inputTokens: 8, outputTokens: 2, totalTokens: 10 });
    });

    it('does not run the tool call of a turn cut at max_tokens', async () => {
      answers([{ toolUse: { toolUseId: 't1', name: 'purge', input: {} } }], 'max_tokens');
      const response = await backend.chat(ask());
      streams(
        startOf(0, 't1', 'purge'),
        delta(0, { toolUse: { input: cutInput } }),
        endOf(0),
        stopped('max_tokens')
      );
      const last = (await collect()).at(-1);

      expect(response.finishReason).toBe('length');
      expect(response.toolCalls).toBeUndefined();
      expect(last?.finishReason).toBe('length');
      expect(last?.delta.toolCalls).toBeUndefined();
    });

    it('keeps a finished call whose streamed input is not valid JSON, with the reason', async () => {
      streams(
        startOf(0, 't1', 'purge'),
        delta(0, { toolUse: { input: cutInput } }),
        endOf(0),
        stopped('tool_use')
      );

      expect((await collect()).at(-1)).toMatchObject({
        finishReason: 'tool_calls',
        delta: {
          toolCalls: [
            { name: 'purge', arguments: {}, argumentsError: `not valid JSON: ${cutInput}` },
          ],
        },
      });
    });
  });

  describe('errors', () => {
    const awsError = (name: string, message: string, httpStatusCode?: number) =>
      Object.assign(new Error(message), {
        name,
        ...(httpStatusCode && { $metadata: { httpStatusCode } }),
      });

    it.each([
      [
        'an input that is too long',
        awsError('ValidationException', 'Input is too long for requested model.', 400),
        { code: 'LLM_CONTEXT_LENGTH_EXCEEDED', retryable: false },
      ],
      [
        'a validation error whose text contains "rate"',
        awsError('ValidationException', 'Messages must separate user and assistant turns.', 400),
        { code: 'VALIDATION_ERROR', retryable: false },
      ],
      [
        'a denied access',
        awsError('AccessDeniedException', "You don't have access to the model.", 403),
        { code: 'LLM_UNAVAILABLE', retryable: false },
      ],
      [
        'throttling',
        awsError('ThrottlingException', 'Too many requests.', 429),
        { code: 'LLM_RATE_LIMITED', retryable: true },
      ],
      [
        'a model timeout',
        awsError('ModelTimeoutException', 'Model timed out.', 408),
        { retryable: true },
      ],
      [
        'throttling that only its message tells',
        new Error('Too many requests, please wait.'),
        { code: 'LLM_RATE_LIMITED', retryable: true },
      ],
      [
        'credentials that only its message tells are refused',
        new Error('The security token included in the request is invalid'),
        { code: 'LLM_UNAVAILABLE', retryable: false },
      ],
      [
        'a lost connection',
        new Error('socket hang up'),
        { code: 'LLM_UNAVAILABLE', retryable: true },
      ],
      [
        'an unknown error by its HTTP status',
        awsError('SomethingNew', 'Not available right now.', 503),
        { code: 'LLM_UNAVAILABLE', retryable: true },
      ],
    ])('classifies %s', async (_, error, expected) => {
      mockSend.mockRejectedValueOnce(error);

      await expect(backend.chat(ask())).rejects.toMatchObject({ name: 'LLMError', ...expected });
    });

    it('classifies an error raised while reading the stream by its name', async () => {
      streams(
        delta(0, { text: 'Hi' }),
        awsError('ValidationException', 'Input is too long for requested model.')
      );

      await expect(collect()).rejects.toMatchObject({
        name: 'LLMError',
        code: 'LLM_CONTEXT_LENGTH_EXCEEDED',
        retryable: false,
      });
    });

    it.each([
      ['anthropic.claude-sonnet-4-5-20250929-v1:0', true],
      ['us.anthropic.claude-3-5-sonnet-20241022-v2:0', true],
      ['amazon.nova-pro-v1:0', true],
      ['arn:aws:bedrock:us-east-1:1:application-inference-profile/abc', true],
      ['anthropic.claude-3-haiku-20240307-v1:0', false],
      ['anthropic.claude-3-5-sonnet-20240620-v1:0', false],
      [LLAMA, false],
      ['mistral.mistral-large-2407-v1:0', false],
    ])('marks the prompt cache for %s: %s', async (model, marked) => {
      answers();
      await backend.chat(ask({ model, cache: {} }));

      expect(JSON.stringify(sent()).includes('cachePoint')).toBe(marked);
    });

    it('leaves the tools out of a turn that may not call any', async () => {
      answers();
      await backend.chat(ask({ tools: [tool1], toolChoice: 'none' }));

      expect(sent()).not.toHaveProperty('toolConfig');
    });

    it('says so instead when the conversation holds tool calls, which need the tools', async () => {
      answers();
      const messages: ChatRequest['messages'] = [
        { role: 'user', content: 'Look it up' },
        toolCallMessage([{ id: 'c1', name: 'tool1', arguments: {} }]),
        { role: 'tool', content: 'found', toolCallId: 'c1', name: 'tool1' },
      ];
      await backend.chat(ask({ messages, tools: [tool1], toolChoice: 'none' }));

      expect(sent().toolConfig).toEqual({ tools: [expect.anything()] });
      expect(sent().system).toEqual([{ text: expect.stringContaining('must not call any tool') }]);
    });

    it('tries to load the SDK again after it failed to', async () => {
      sdkBroken = true;
      await expect(backend.chat(ask())).rejects.toThrow(
        /Could not set up the Bedrock client: SDK init failed/
      );

      sdkBroken = false;
      answers();
      expect((await backend.chat(ask())).content).toBe('ok');
    });
  });
});
