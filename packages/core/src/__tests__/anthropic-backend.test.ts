import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatRequest, ChatStreamChunk, Message, ToolSchema } from '@cogitator-ai/types';
import { toolCallMessage } from './helpers/messages';
import { AnthropicBackend } from '../llm/anthropic';
import { getLogger } from '../logger';

const mockCreate = vi.fn();
const mockStream = vi.fn();
const clientOptions = vi.fn();

class MockAPIError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
    this.name = 'APIError';
    Object.setPrototypeOf(this, MockAPIError.prototype);
  }
}

vi.mock('@anthropic-ai/sdk', () => {
  class APIError extends Error {
    status?: number;
    constructor(message: string, status?: number) {
      super(message);
      this.status = status;
      this.name = 'APIError';
      Object.setPrototypeOf(this, APIError.prototype);
    }
  }

  class MockAnthropic {
    messages = {
      create: mockCreate,
      stream: mockStream,
    };
    static APIError = APIError;
    constructor(options: unknown) {
      clientOptions(options);
    }
  }

  return {
    default: MockAnthropic,
  };
});

describe('AnthropicBackend', () => {
  let backend: AnthropicBackend;

  beforeEach(() => {
    backend = new AnthropicBackend({ apiKey: 'test-api-key' });
    mockCreate.mockReset();
    mockStream.mockReset();
  });

  const messages = [{ role: 'user' as const, content: 'Hi' }];
  const ask = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
    model: 'claude-sonnet-4-20250514',
    messages,
    ...extra,
  });
  const message = (
    content: unknown[] = [{ type: 'text', text: 'OK' }],
    stop_reason = 'end_turn'
  ) => ({
    id: 'msg_123',
    content,
    stop_reason,
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  const collect = async (request = ask()) => {
    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of backend.chatStream(request)) chunks.push(chunk);
    return chunks;
  };
  const streams = (events: unknown[]) =>
    mockStream.mockReturnValueOnce(
      (async function* () {
        for (const event of events) yield event;
      })()
    );
  /** The body as it goes over the wire, without the fields left undefined */
  const sentBody = () =>
    JSON.parse(JSON.stringify(mockCreate.mock.calls[0][0])) as Record<string, unknown>;
  const weather = {
    name: 'get_weather',
    description: 'Weather of a city',
    parameters: { type: 'object' as const, properties: { city: { type: 'string' } } },
  };
  const memory = {
    name: 'memory',
    description: 'Your memory directory',
    parameters: { type: 'object' as const, properties: {} },
    providerTypes: { anthropic: 'memory_20250818' },
  };

  it('passes a custom base URL and headers to the SDK', () => {
    clientOptions.mockClear();
    new AnthropicBackend({
      apiKey: 'test-api-key',
      baseUrl: 'https://gateway.example.com/anthropic',
      headers: { 'x-gateway-key': 'gw-secret' },
      maxRetries: 0,
    });
    expect(clientOptions).toHaveBeenCalledWith({
      apiKey: 'test-api-key',
      maxRetries: 0,
      baseURL: 'https://gateway.example.com/anthropic',
      defaultHeaders: {
        'X-Api-Key': 'test-api-key',
        Authorization: null,
        'x-gateway-key': 'gw-secret',
      },
    });
  });

  it('leaves the base URL to the SDK when none is set', () => {
    clientOptions.mockClear();
    new AnthropicBackend({ apiKey: 'test-api-key' });
    expect(clientOptions.mock.calls[0][0]).not.toHaveProperty('baseURL');
  });

  describe('chat', () => {
    it('sends the whole request as the Messages API takes it', async () => {
      mockCreate.mockResolvedValueOnce(message());

      await backend.chat({
        model: 'claude-3-5-sonnet-20241022',
        messages: [
          { role: 'system', content: 'You are helpful.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is this?' },
              { type: 'image_url', image_url: { url: 'https://example.com/image.jpg' } },
              { type: 'image_base64', image_base64: { media_type: 'image/png', data: 'aGk=' } },
            ],
          },
          {
            ...toolCallMessage([
              { id: 'toolu_1', name: 'get_weather', arguments: { city: 'Tokyo' } },
            ]),
            content: 'Looking.',
          },
          { role: 'tool', content: '{"sky":"clear"}', toolCallId: 'toolu_1', name: 'get_weather' },
        ],
        tools: [weather],
        toolChoice: 'auto',
        temperature: 0.7,
        topP: 0.9,
        maxTokens: 1000,
        stop: ['END'],
      });

      expect(sentBody()).toEqual({
        model: 'claude-3-5-sonnet-20241022',
        system: 'You are helpful.',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is this?' },
              { type: 'image', source: { type: 'url', url: 'https://example.com/image.jpg' } },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } },
            ],
          },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Looking.' },
              { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Tokyo' } },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"sky":"clear"}' }],
          },
        ],
        tools: [
          {
            name: 'get_weather',
            description: 'Weather of a city',
            input_schema: { type: 'object', properties: { city: { type: 'string' } } },
          },
        ],
        tool_choice: { type: 'auto' },
        temperature: 0.7,
        top_p: 0.9,
        max_tokens: 1000,
        stop_sequences: ['END'],
      });
      expect(mockCreate.mock.calls[0][1]).toEqual({
        headers: { 'anthropic-version': '2023-06-01' },
      });
    });

    it('sends a bare request on the default model with room for 4096 tokens', async () => {
      mockCreate.mockResolvedValueOnce(message());

      await backend.chat(ask({ model: '' }));

      expect(sentBody()).toEqual({
        model: 'claude-sonnet-5-5',
        messages: [{ role: 'user', content: 'Hi' }],
        max_tokens: 4096,
      });
    });

    it('hands the signal of the request to the SDK', async () => {
      mockCreate.mockResolvedValueOnce(message());
      const { signal } = new AbortController();

      await backend.chat(ask({ signal }));

      expect(mockCreate.mock.calls[0][1]).toEqual({ signal });
    });

    it('returns the text of every block and the tool calls', async () => {
      mockCreate.mockResolvedValueOnce(
        message(
          [
            { type: 'text', text: 'First. ' },
            { type: 'text', text: 'Second.' },
            { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Tokyo' } },
          ],
          'tool_use'
        )
      );

      expect(await backend.chat(ask({ tools: [weather] }))).toEqual({
        id: 'msg_123',
        content: 'First. Second.',
        toolCalls: [{ id: 'toolu_1', name: 'get_weather', arguments: { city: 'Tokyo' } }],
        finishReason: 'tool_calls',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      });
    });

    it('sends a tool with an Anthropic type as that type, but as a schema to a model older than Claude 4', async () => {
      mockCreate.mockResolvedValue(message());

      await backend.chat(ask({ tools: [memory, weather] }));
      await backend.chat(ask({ model: 'claude-3-5-haiku-20241022', tools: [memory] }));

      expect(mockCreate.mock.calls[0][0].tools).toEqual([
        { type: 'memory_20250818', name: 'memory' },
        {
          name: 'get_weather',
          description: 'Weather of a city',
          input_schema: weather.parameters,
        },
      ]);
      expect(mockCreate.mock.calls[1][0].tools).toEqual([
        {
          name: 'memory',
          description: 'Your memory directory',
          input_schema: { type: 'object', properties: {} },
        },
      ]);
    });
    it.each([
      ['stop_sequence', 'stop'],
      ['tool_use', 'stop'],
      ['max_tokens', 'length'],
      ['model_context_window_exceeded', 'length'],
      ['pause_turn', 'length'],
      ['refusal', 'refusal'],
    ])('reads stop_reason %s of an answer without tool calls as %s', async (reason, expected) => {
      mockCreate.mockResolvedValueOnce(message(undefined, reason));

      expect((await backend.chat(ask())).finishReason).toBe(expected);
    });

    it('drops the tool calls of a turn that broke its schema', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'msg_123',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 1 } }],
        stop_reason: 'schema_enforcement_failed',
        usage: { input_tokens: 5, output_tokens: 2 },
      });
      const request = {
        model: 'claude-sonnet-5-6',
        messages: [{ role: 'user' as const, content: 'Test' }],
      };

      const response = await backend.chat(request);

      expect(response.finishReason).toBe('error');
      expect(response.toolCalls).toBeUndefined();

      mockStream.mockReturnValueOnce(
        (async function* () {
          yield {
            type: 'content_block_start',
            content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup' },
          };
          yield {
            type: 'content_block_delta',
            delta: { type: 'input_json_delta', partial_json: '{"q":1}' },
          };
          yield { type: 'content_block_stop' };
          yield {
            type: 'message_delta',
            delta: { stop_reason: 'schema_enforcement_failed' },
            usage: { output_tokens: 2 },
          };
          yield { type: 'message_stop' };
        })()
      );
      const chunks = [];
      for await (const chunk of backend.chatStream(request)) chunks.push(chunk);

      expect(chunks.at(-1)?.finishReason).toBe('error');
      expect(chunks.some((chunk) => chunk.delta.toolCalls?.length)).toBe(false);
    });

    it('keeps real tools callable when an older model needs a JSON schema', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'msg_1',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5 },
      });

      const response = await backend.chat({
        model: 'claude-sonnet-4-20250514',
        messages: [{ role: 'user', content: 'Test' }],
        tools: [
          {
            name: 'lookup',
            description: 'Look something up',
            parameters: { type: 'object', properties: { q: { type: 'string' } } },
          },
        ],
        responseFormat: {
          type: 'json_schema',
          jsonSchema: {
            name: 'answer',
            schema: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] },
          },
        },
      });

      const params = mockCreate.mock.calls[0][0] as {
        tools: Array<{ name: string }>;
        tool_choice?: unknown;
        system: string;
      };
      expect(params.tools.map((t) => t.name)).toEqual(['lookup']);
      expect(params.tool_choice).toBeUndefined();
      expect(params.system).toContain('"required":["a"]');
      expect(response.toolCalls?.[0].name).toBe('lookup');
    });

    it('asks an older model for a JSON schema with a tool it must call, and reads the answer from it', async () => {
      const schema = {
        type: 'object',
        properties: { name: { type: 'string' }, age: { type: 'number' } },
        required: ['name'],
      };
      mockCreate.mockResolvedValueOnce(
        message(
          [
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: '__json_response',
              input: { name: 'John', age: 30 },
            },
          ],
          'tool_use'
        )
      );

      const response = await backend.chat(
        ask({
          responseFormat: {
            type: 'json_schema',
            jsonSchema: { name: 'person', description: 'A person object', schema },
          },
        })
      );

      expect(sentBody()).toMatchObject({
        tools: [{ name: '__json_response', description: 'A person object', input_schema: schema }],
        tool_choice: { type: 'tool', name: '__json_response' },
      });
      expect(response).toMatchObject({
        content: '{"name":"John","age":30}',
        finishReason: 'stop',
      });
      expect(response.toolCalls).toBeUndefined();
    });

    it.each<[ChatRequest['toolChoice'], unknown]>([
      ['required', { type: 'any' }],
      ['none', { type: 'none' }],
      [
        { type: 'function', function: { name: 'get_weather' } },
        { type: 'tool', name: 'get_weather' },
      ],
    ])('sends tool choice %j', async (toolChoice, expected) => {
      mockCreate.mockResolvedValueOnce(message());

      await backend.chat(ask({ tools: [weather], toolChoice }));

      expect(sentBody().tool_choice).toEqual(expected);
    });
  });

  describe('chatStream', () => {
    it('streams text, then the usage and the stop reason', async () => {
      streams([
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        { type: 'content_block_start', content_block: { type: 'text' } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: ' world' } },
        { type: 'content_block_stop' },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ]);

      const chunks = await collect();

      expect(chunks.map(({ id: _, ...chunk }) => chunk)).toEqual([
        { delta: { content: 'Hello' } },
        { delta: { content: ' world' } },
        {
          delta: {},
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        },
      ]);
    });

    it('reads the streamed answer of the JSON tool as text', async () => {
      streams([
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'toolu_1', name: '__json_response' },
        },
        {
          type: 'content_block_delta',
          delta: { type: 'input_json_delta', partial_json: '{"name":' },
        },
        {
          type: 'content_block_delta',
          delta: { type: 'input_json_delta', partial_json: '"John"}' },
        },
        { type: 'content_block_stop' },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ]);

      const chunks = await collect();

      expect(chunks.flatMap((chunk) => chunk.delta.content ?? [])).toEqual(['{"name":"John"}']);
      expect(chunks.at(-1)).toMatchObject({ finishReason: 'stop' });
      expect(chunks.at(-1)?.delta.toolCalls).toBeUndefined();
    });

    it('ends a call with empty input that sent no argument text', async () => {
      const mockEvents = [
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'toolu_e', name: 'ping' },
        },
        { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '' } },
        { type: 'content_block_stop' },
        { type: 'message_delta', usage: { output_tokens: 3 }, delta: { stop_reason: 'tool_use' } },
        { type: 'message_stop' },
      ];
      mockStream.mockReturnValueOnce(
        (async function* () {
          for (const event of mockEvents) yield event;
        })()
      );

      const chunks = [];
      for await (const chunk of backend.chatStream({
        model: 'claude-sonnet-4-20250514',
        messages: [{ role: 'user', content: 'Ping' }],
      })) {
        chunks.push(chunk);
      }

      expect(chunks.flatMap((chunk) => chunk.delta.toolInput ?? [])).toEqual([
        { type: 'start', toolCallId: 'toolu_e', toolName: 'ping' },
        { type: 'end', toolCallId: 'toolu_e' },
      ]);
      expect(chunks.at(-1)!.delta.toolCalls).toEqual([
        expect.objectContaining({ id: 'toolu_e', name: 'ping', arguments: {} }),
      ]);
    });

    it('streams tool input as the model writes it, and keeps the JSON answer tool out', async () => {
      const mockEvents = [
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'write' },
        },
        { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '' } },
        { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"pa' } },
        {
          type: 'content_block_delta',
          delta: { type: 'input_json_delta', partial_json: 'th":"a"}' },
        },
        { type: 'content_block_stop' },
        {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'toolu_2', name: '__json_response' },
        },
        { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{}' } },
        { type: 'content_block_stop' },
        { type: 'message_delta', usage: { output_tokens: 10 }, delta: { stop_reason: 'tool_use' } },
        { type: 'message_stop' },
      ];
      mockStream.mockReturnValueOnce(
        (async function* () {
          for (const event of mockEvents) yield event;
        })()
      );

      const parts: unknown[] = [];
      for await (const chunk of backend.chatStream({
        model: 'claude-sonnet-4-20250514',
        messages: [{ role: 'user', content: 'Write' }],
      })) {
        parts.push(...(chunk.delta.toolInput ?? []));
      }

      expect(parts).toEqual([
        { type: 'start', toolCallId: 'toolu_1', toolName: 'write' },
        { type: 'delta', toolCallId: 'toolu_1', delta: '{"pa' },
        { type: 'delta', toolCallId: 'toolu_1', delta: 'th":"a"}' },
        { type: 'end', toolCallId: 'toolu_1' },
      ]);
    });
  });

  describe('conversation', () => {
    const okResponse = {
      id: 'msg_1',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    };

    it('keeps the base system prompt when later system messages are present', async () => {
      mockCreate.mockResolvedValueOnce(okResponse);

      await backend.chat({
        model: 'claude-sonnet-4-20250514',
        messages: [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: 'Hi' },
          { role: 'system', content: 'Reflection: be concise.' },
        ],
      });

      expect(mockCreate.mock.calls[0][0].system).toBe(
        'You are helpful.\n\nReflection: be concise.'
      );
    });

    it('sends the image of a tool result inside its tool_result block', async () => {
      mockCreate.mockResolvedValueOnce(okResponse);

      await backend.chat({
        model: 'claude-sonnet-4-20250514',
        messages: [
          { role: 'user', content: 'Look' },
          toolCallMessage([{ id: 'toolu_1', name: 'screenshot', arguments: {} }]),
          {
            role: 'tool',
            content: [
              { type: 'text', text: '{"image":"(image attached)"}' },
              {
                type: 'image_base64',
                image_base64: { data: 'iVBORw0KGgoAAAANSUhEUg==', media_type: 'image/png' },
              },
            ],
            toolCallId: 'toolu_1',
            name: 'screenshot',
          },
        ],
      });

      expect(mockCreate.mock.calls[0][0].messages[2].content).toEqual([
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: [
            { type: 'text', text: '{"image":"(image attached)"}' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' },
            },
          ],
        },
      ]);
    });

    it('groups parallel tool results into a single user message', async () => {
      mockCreate.mockResolvedValueOnce(okResponse);

      await backend.chat({
        model: 'claude-sonnet-4-20250514',
        messages: [
          { role: 'user', content: 'Weather in Tokyo and Paris?' },
          toolCallMessage([
            { id: 'toolu_1', name: 'weather', arguments: { city: 'Tokyo' } },
            { id: 'toolu_2', name: 'weather', arguments: { city: 'Paris' } },
          ]),
          { role: 'tool', content: '"sunny"', toolCallId: 'toolu_1', name: 'weather' },
          { role: 'tool', content: '"rainy"', toolCallId: 'toolu_2', name: 'weather' },
        ],
      });

      const sent = mockCreate.mock.calls[0][0].messages;
      expect(sent).toHaveLength(3);
      expect(sent[2]).toEqual({
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: '"sunny"' },
          { type: 'tool_result', tool_use_id: 'toolu_2', content: '"rainy"' },
        ],
      });
    });
  });

  describe('streams', () => {
    it('wraps errors raised while iterating the stream', async () => {
      mockStream.mockReturnValueOnce(
        (async function* () {
          yield { type: 'message_start', message: { usage: { input_tokens: 1 } } };
          throw new MockAPIError('Overloaded', 529);
        })()
      );

      const consume = async () => {
        for await (const _ of backend.chatStream({
          model: 'claude-sonnet-4-20250514',
          messages: [{ role: 'user', content: 'Hi' }],
        })) {
          /* consume stream */
        }
      };

      await expect(consume()).rejects.toMatchObject({
        name: 'LLMError',
        message: expect.stringContaining('Overloaded'),
      });
    });

    it('reads the stop reason of a stream', async () => {
      mockStream.mockReturnValueOnce(
        (async function* () {
          yield { type: 'message_start', message: { usage: { input_tokens: 1 } } };
          yield {
            type: 'message_delta',
            delta: { stop_reason: 'refusal' },
            usage: { output_tokens: 1 },
          };
          yield { type: 'message_stop' };
        })()
      );

      const finishReasons: unknown[] = [];
      for await (const chunk of backend.chatStream({
        model: 'claude-sonnet-5-5',
        messages: [{ role: 'user', content: 'Hi' }],
      })) {
        if (chunk.finishReason) finishReasons.push(chunk.finishReason);
      }

      expect(finishReasons).toEqual(['refusal']);
    });
  });

  describe('current model compatibility', () => {
    const personSchema = {
      name: 'person',
      description: 'A person object',
      schema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1 },
          age: { type: 'integer', minimum: 0 },
        },
        required: ['name'],
      },
    };

    const tool1 = {
      name: 'tool1',
      description: 'Tool 1',
      parameters: { type: 'object' as const, properties: {} },
    };

    const textResponse = (text: string, stopReason = 'end_turn') => ({
      id: 'msg_123',
      content: [{ type: 'text', text }],
      stop_reason: stopReason,
      usage: { input_tokens: 5, output_tokens: 5 },
    });

    const sentParams = (index = 0) => mockCreate.mock.calls[index][0] as Record<string, unknown>;

    describe('json_schema via native structured outputs', () => {
      it('sends the schema as output_config.format', async () => {
        mockCreate.mockResolvedValueOnce(textResponse('{"name":"John","age":30}'));

        const response = await backend.chat({
          model: 'claude-sonnet-5-5',
          messages: [{ role: 'user', content: 'Test' }],
          responseFormat: { type: 'json_schema', jsonSchema: personSchema },
        });

        const params = sentParams();
        expect(params.output_config).toEqual({
          format: {
            type: 'json_schema',
            schema: {
              type: 'object',
              description: 'A person object',
              properties: {
                name: { type: 'string', description: '{minLength: 1}' },
                age: { type: 'integer', description: '{minimum: 0}' },
              },
              required: ['name'],
              additionalProperties: false,
            },
          },
        });
        expect(params.tools).toBeUndefined();
        expect(params.tool_choice).toBeUndefined();
        expect(response.content).toBe('{"name":"John","age":30}');
        expect(response.finishReason).toBe('stop');
        expect(response.toolCalls).toBeUndefined();
      });

      it('keeps user tools and their tool choice alongside structured output', async () => {
        mockCreate.mockResolvedValueOnce(textResponse('{"name":"Ann"}'));

        await backend.chat({
          model: 'claude-sonnet-5-5',
          messages: [{ role: 'user', content: 'Test' }],
          tools: [tool1],
          toolChoice: 'auto',
          responseFormat: { type: 'json_schema', jsonSchema: personSchema },
        });

        const params = sentParams();
        expect(params.tools).toEqual([
          { name: 'tool1', description: 'Tool 1', input_schema: tool1.parameters },
        ]);
        expect(params.tool_choice).toEqual({ type: 'auto' });
        expect(params.output_config).toBeDefined();
      });

      it('streams structured output as text deltas', async () => {
        mockStream.mockReturnValueOnce(
          (async function* () {
            yield { type: 'message_start', message: { usage: { input_tokens: 3 } } };
            yield {
              type: 'content_block_start',
              content_block: { type: 'text', text: '' },
            };
            yield {
              type: 'content_block_delta',
              delta: { type: 'text_delta', text: '{"name":' },
            };
            yield {
              type: 'content_block_delta',
              delta: { type: 'text_delta', text: '"John"}' },
            };
            yield { type: 'content_block_stop' };
            yield {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 4 },
            };
            yield { type: 'message_stop' };
          })()
        );

        let content = '';
        let finishReason: string | undefined;
        for await (const chunk of backend.chatStream({
          model: 'claude-sonnet-5-5',
          messages: [{ role: 'user', content: 'Test' }],
          responseFormat: { type: 'json_schema', jsonSchema: personSchema },
        })) {
          content += chunk.delta.content ?? '';
          finishReason = chunk.finishReason ?? finishReason;
        }

        const params = mockStream.mock.calls[0][0] as Record<string, unknown>;
        expect(params.output_config).toMatchObject({ format: { type: 'json_schema' } });
        expect(params.tool_choice).toBeUndefined();
        expect(params.tools).toBeUndefined();
        expect(JSON.parse(content)).toEqual({ name: 'John' });
        expect(finishReason).toBe('stop');
      });
    });

    describe('json_object', () => {
      it.each(['claude-sonnet-5-5', 'claude-3-5-sonnet-20241022'])(
        'uses a system instruction without forcing tools for %s',
        async (model) => {
          mockCreate.mockResolvedValueOnce(textResponse('{"ok":true}'));

          const response = await backend.chat({
            model,
            messages: [
              { role: 'system', content: 'Be terse.' },
              { role: 'user', content: 'Test' },
            ],
            responseFormat: { type: 'json_object' },
          });

          const params = sentParams();
          expect(params.system).toBe(
            'Be terse.\n\nYou must respond with valid JSON only. Do not include any text before or after the JSON object.'
          );
          expect(params.output_config).toBeUndefined();
          expect(params.tool_choice).toBeUndefined();
          expect(response.content).toBe('{"ok":true}');
        }
      );
    });

    describe('forced tool choice', () => {
      it.each([
        ['claude-sonnet-5-5', 'required', undefined],
        ['claude-fable-5-1', { type: 'function', function: { name: 'tool1' } }, 'tool1'],
      ] as const)('%s downgrades %o to auto with an instruction', async (model, choice, name) => {
        mockCreate.mockResolvedValueOnce(textResponse('ok'));

        await backend.chat({
          model,
          messages: [
            { role: 'system', content: 'Base.' },
            { role: 'user', content: 'Test' },
          ],
          tools: [tool1],
          toolChoice: choice,
        });

        const params = sentParams();
        expect(params.tool_choice).toEqual({ type: 'auto' });
        expect(params.system).toBe(
          name
            ? `Base.\n\nYou must respond by calling the "${name}" tool.`
            : 'Base.\n\nYou must respond by calling one of the provided tools.'
        );
      });

      it.each([
        ['claude-opus-5', 'required', { type: 'any' }],
        [
          'claude-opus-4-8',
          { type: 'function', function: { name: 'tool1' } },
          { type: 'tool', name: 'tool1' },
        ],
      ] as const)('%s keeps forced tool choice %o', async (model, choice, expected) => {
        mockCreate.mockResolvedValueOnce(textResponse('ok'));

        await backend.chat({
          model,
          messages: [{ role: 'user', content: 'Test' }],
          tools: [tool1],
          toolChoice: choice,
        });

        const params = sentParams();
        expect(params.tool_choice).toEqual(expected);
        expect(params.system).toBeUndefined();
      });

      it('keeps auto and none on models that reject forced tool use', async () => {
        mockCreate.mockResolvedValueOnce(textResponse('ok'));
        mockCreate.mockResolvedValueOnce(textResponse('ok'));

        await backend.chat({
          model: 'claude-sonnet-5-5',
          messages: [{ role: 'user', content: 'Test' }],
          tools: [tool1],
          toolChoice: 'none',
        });
        await backend.chat({
          model: 'claude-sonnet-5-5',
          messages: [{ role: 'user', content: 'Test' }],
          tools: [tool1],
          toolChoice: 'auto',
        });

        expect(sentParams(0).tool_choice).toEqual({ type: 'none' });
        expect(sentParams(1).tool_choice).toEqual({ type: 'auto' });
      });

      it('warns once per model and choice kind', async () => {
        const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
        for (let i = 0; i < 3; i++) mockCreate.mockResolvedValueOnce(textResponse('ok'));

        for (let i = 0; i < 3; i++) {
          await backend.chat({
            model: 'claude-sonnet-5-5',
            messages: [{ role: 'user', content: 'Test' }],
            tools: [tool1],
            toolChoice: 'required',
          });
        }

        const forcedWarnings = warn.mock.calls.filter(([message]) =>
          message.includes('does not support forced tool use')
        );
        expect(forcedWarnings).toHaveLength(1);
        expect(forcedWarnings[0][1]).toMatchObject({
          provider: 'anthropic',
          model: 'claude-sonnet-5-5',
          requested: 'required',
        });
        warn.mockRestore();
      });
    });
  });

  describe('prompt cache marks', () => {
    const instructions = 'You are the copy desk. Follow the style guide.';
    const messages = [
      { role: 'system' as const, content: `${instructions}\n\nContext: today's dossier` },
      { role: 'user' as const, content: 'Draft the story.' },
    ];
    const answer = {
      id: 'msg_1',
      content: [{ type: 'text', text: 'OK' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    const sent = (call = 0) =>
      mockCreate.mock.calls[call][0] as { system?: unknown; cache_control?: unknown };

    it('marks the end of the instructions, not what the run added after them', async () => {
      mockCreate.mockResolvedValueOnce(answer);

      await backend.chat({
        model: 'claude-sonnet-5-5',
        messages,
        cache: { ttl: '1h' },
        cachePrefix: instructions,
      });

      expect(sent().system).toEqual([
        { type: 'text', text: instructions, cache_control: { type: 'ephemeral', ttl: '1h' } },
        { type: 'text', text: "\n\nContext: today's dossier" },
      ]);
      expect(sent().cache_control).toBeUndefined();
    });

    it('marks the end of the history a context marked, with plain text and with tool results', async () => {
      mockCreate.mockResolvedValue(answer);
      const history = [
        { role: 'system' as const, content: instructions },
        { role: 'user' as const, content: 'Earlier question' },
        { role: 'assistant' as const, content: 'Earlier answer', cacheBreakpoint: true },
        { role: 'user' as const, content: 'Memory for this turn\n\nDraft the story.' },
      ];

      await backend.chat({ model: 'claude-sonnet-5-5', messages: history, cache: {} });
      await backend.chat({
        model: 'claude-sonnet-5-5',
        messages: [
          { role: 'system' as const, content: instructions },
          {
            role: 'assistant' as const,
            content: '',
            toolCalls: [{ id: 'c1', name: 'search', arguments: {} }],
          } as Message,
          { role: 'tool' as const, content: 'found', toolCallId: 'c1', cacheBreakpoint: true },
          { role: 'user' as const, content: 'Go on.' },
        ],
        cache: {},
      });
      await backend.chat({ model: 'claude-sonnet-5-5', messages: history, cache: false });

      const sentMessages = (call: number) =>
        (mockCreate.mock.calls[call][0] as { messages: Array<{ content: unknown }> }).messages;
      expect(sentMessages(0)[1]?.content).toEqual([
        { type: 'text', text: 'Earlier answer', cache_control: { type: 'ephemeral' } },
      ]);
      expect(sentMessages(0)[2]?.content).toBe('Memory for this turn\n\nDraft the story.');
      expect(sentMessages(1)[1]?.content).toEqual([
        {
          type: 'tool_result',
          tool_use_id: 'c1',
          content: 'found',
          cache_control: { type: 'ephemeral' },
        },
      ]);
      expect(sentMessages(2)[1]?.content).toBe('Earlier answer');
    });

    it('marks the end of the turn before as well, so the next turn finds the cached prefix', async () => {
      mockCreate.mockResolvedValue(answer);

      await backend.chat({
        model: 'claude-sonnet-5-5',
        messages: [
          { role: 'system' as const, content: instructions },
          { role: 'user' as const, content: 'first' },
          { role: 'assistant' as const, content: 'one', cacheBreakpoint: true },
          { role: 'user' as const, content: 'second' },
          { role: 'assistant' as const, content: 'two', cacheBreakpoint: true },
          { role: 'user' as const, content: 'third' },
        ],
        cache: {},
      });

      const sentMessages = (
        mockCreate.mock.calls[0][0] as { messages: Array<{ content: unknown }> }
      ).messages;
      const marked = sentMessages.filter(
        (message) =>
          Array.isArray(message.content) &&
          JSON.stringify(message.content).includes('cache_control')
      );
      expect(marked).toHaveLength(2);
    });

    it('marks the conversation end only when another turn is likely, unless told', async () => {
      mockCreate.mockResolvedValue(answer);
      const tools: ToolSchema[] = [
        {
          name: 'search',
          description: 'Search the archive',
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        },
      ];

      await backend.chat({
        model: 'claude-sonnet-5-5',
        messages,
        cache: {},
        cachePrefix: instructions,
      });
      await backend.chat({
        model: 'claude-sonnet-5-5',
        messages,
        tools,
        cache: {},
        cachePrefix: instructions,
      });
      await backend.chat({
        model: 'claude-sonnet-5-5',
        messages: [
          ...messages,
          { role: 'assistant', content: 'Draft.' },
          { role: 'user', content: 'Tighten.' },
        ],
        cache: {},
        cachePrefix: instructions,
      });
      await backend.chat({
        model: 'claude-sonnet-5-5',
        messages,
        cache: { conversation: true },
        cachePrefix: instructions,
      });

      expect([0, 1, 2, 3].map((call) => sent(call).cache_control)).toEqual([
        undefined,
        { type: 'ephemeral' },
        { type: 'ephemeral' },
        { type: 'ephemeral' },
      ]);
    });

    it('sends the system prompt as text without a matching prefix or with caching off', async () => {
      mockCreate.mockResolvedValue(answer);

      await backend.chat({ model: 'claude-sonnet-5-5', messages, cache: {}, cachePrefix: 'Other' });
      await backend.chat({
        model: 'claude-sonnet-5-5',
        messages,
        cache: false,
        cachePrefix: instructions,
      });

      expect(sent(0).system).toBe(messages[0].content);
      expect(sent(1).system).toBe(messages[0].content);
      expect(sent(1).cache_control).toBeUndefined();
    });
  });

  describe('prompt cache usage', () => {
    it('reports the cache writes made with the 1-hour TTL', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'msg_1',
        content: [{ type: 'text', text: 'OK' }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 500,
          cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 400 },
        },
      });

      const response = await backend.chat({
        model: 'claude-sonnet-5-5',
        messages: [{ role: 'user', content: 'x' }],
        cache: { ttl: '1h' },
      });

      expect(response.usage).toMatchObject({
        inputTokens: 510,
        cacheWriteTokens: 500,
        cacheWrite1hTokens: 400,
      });
    });

    it('leaves the 1-hour count out when nothing was written for an hour', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'msg_1',
        content: [{ type: 'text', text: 'OK' }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          cache_creation_input_tokens: 100,
          cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 0 },
        },
      });

      const response = await backend.chat({
        model: 'claude-sonnet-5-5',
        messages: [{ role: 'user', content: 'x' }],
      });

      expect(response.usage).not.toHaveProperty('cacheWrite1hTokens');
    });
  });

  describe('turn outcome', () => {
    const purge = {
      name: 'purge',
      description: 'Delete old records',
      parameters: {
        type: 'object' as const,
        properties: { olderThanDays: { type: 'number' } },
      },
    };
    const toolStream = (partialJson: string, stopReason: string) =>
      (async function* () {
        yield { type: 'message_start', message: { usage: { input_tokens: 1 } } };
        yield {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'purge' },
        };
        yield {
          type: 'content_block_delta',
          delta: { type: 'input_json_delta', partial_json: partialJson },
        };
        yield { type: 'content_block_stop' };
        yield {
          type: 'message_delta',
          delta: { stop_reason: stopReason },
          usage: { output_tokens: 1 },
        };
        yield { type: 'message_stop' };
      })();
    const collect = async () => {
      const finishReasons: unknown[] = [];
      const toolCalls: unknown[] = [];
      for await (const chunk of backend.chatStream({
        model: 'claude-sonnet-5-5',
        messages: [{ role: 'user', content: 'Clean up' }],
        tools: [purge],
      })) {
        if (chunk.finishReason) finishReasons.push(chunk.finishReason);
        if (chunk.delta.toolCalls) toolCalls.push(...chunk.delta.toolCalls);
      }
      return { finishReasons, toolCalls };
    };

    it('streams a turn cut at max_tokens inside a tool call as truncated, without the call', async () => {
      mockStream.mockReturnValueOnce(toolStream('{"olderThanDays": 3', 'max_tokens'));

      const { finishReasons, toolCalls } = await collect();

      expect(finishReasons).toEqual(['length']);
      expect(toolCalls).toEqual([]);
    });

    it('keeps a finished call whose streamed tool input is not valid JSON, with the reason', async () => {
      mockStream.mockReturnValueOnce(toolStream('{"olderThanDays": 3', 'tool_use'));

      const { finishReasons, toolCalls } = await collect();

      expect(finishReasons).toEqual(['tool_calls']);
      expect(toolCalls).toEqual([
        expect.objectContaining({
          name: 'purge',
          arguments: {},
          argumentsError: 'not valid JSON: {"olderThanDays": 3',
        }),
      ]);
    });

    it('drops the tool call of a turn cut at max_tokens', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'msg_1',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'purge', input: {} }],
        stop_reason: 'max_tokens',
        usage: { input_tokens: 1, output_tokens: 1 },
      });

      const response = await backend.chat({
        model: 'claude-sonnet-5-5',
        messages: [{ role: 'user', content: 'Clean up' }],
        tools: [purge],
      });

      expect(response.finishReason).toBe('length');
      expect(response.toolCalls).toBeUndefined();
    });

    it('reports a json_schema answer cut at max_tokens as truncated', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'msg_1',
        content: [{ type: 'tool_use', id: 'toolu_1', name: '__json_response', input: {} }],
        stop_reason: 'max_tokens',
        usage: { input_tokens: 1, output_tokens: 1 },
      });

      const response = await backend.chat({
        model: 'claude-sonnet-4-20250514',
        messages: [{ role: 'user', content: 'Person?' }],
        responseFormat: {
          type: 'json_schema',
          jsonSchema: { name: 'person', schema: { type: 'object', properties: {} } },
        },
      });

      expect(response.finishReason).toBe('length');
    });
  });
});
