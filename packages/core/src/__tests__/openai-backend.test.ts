import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ErrorCode,
  type ChatRequest,
  type ChatStreamChunk,
  type ToolSchema,
} from '@cogitator-ai/types';
import type { Message } from '@cogitator-ai/types';
import { Stream } from 'openai/streaming';
import { OpenAIBackend } from '../llm/openai';

const mockCreate = vi.fn();

class MockAPIError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
    this.name = 'APIError';
    Object.setPrototypeOf(this, MockAPIError.prototype);
  }
}

vi.mock('openai', () => {
  class APIError extends Error {
    status?: number;
    constructor(message: string, status?: number) {
      super(message);
      this.status = status;
      this.name = 'APIError';
      Object.setPrototypeOf(this, APIError.prototype);
    }
  }

  class MockOpenAI {
    chat = {
      completions: {
        create: mockCreate,
      },
    };
    baseURL = 'https://api.openai.com/v1';
    static APIError = APIError;
  }

  return {
    default: MockOpenAI,
  };
});

describe('OpenAIBackend (Chat Completions wire API)', () => {
  let backend: OpenAIBackend;

  beforeEach(() => {
    backend = new OpenAIBackend({ apiKey: 'test-api-key', api: 'chat-completions' });
    mockCreate.mockReset();
  });
  const messages = [{ role: 'user' as const, content: 'Hi' }];
  const ask = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
    model: 'gpt-4o-mini',
    messages,
    ...extra,
  });
  const completion = (
    message: Record<string, unknown> = {},
    finish_reason: string | null = 'stop',
    usage: Record<string, unknown> = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  ) => ({
    id: 'chatcmpl-1',
    choices: [{ message: { role: 'assistant', content: 'OK', ...message }, finish_reason }],
    usage,
  });
  const streamOf = (chunks: unknown[]) =>
    (async function* () {
      for (const chunk of chunks) yield chunk;
    })();
  const collect = async (from: OpenAIBackend, request = ask()) => {
    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of from.chatStream(request)) chunks.push(chunk);
    return chunks;
  };
  /** The body as it goes over the wire, without the fields left undefined */
  const sentBody = (call = 0) =>
    JSON.parse(JSON.stringify(mockCreate.mock.calls[call][0])) as Record<string, unknown>;
  const compatible = (options: { baseUrl?: string; provider?: 'openrouter' | 'vllm' } = {}) =>
    new OpenAIBackend({ apiKey: 'k', baseUrl: 'https://llm.example/v1', ...options });

  describe('chat', () => {
    it('sends the whole request as Chat Completions takes it', async () => {
      mockCreate.mockResolvedValueOnce(completion());

      await backend.chat({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: 'You are helpful.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is this?' },
              {
                type: 'image_url',
                image_url: { url: 'https://example.com/image.jpg', detail: 'low' },
              },
              { type: 'image_base64', image_base64: { data: 'aGk=', media_type: 'image/png' } },
            ],
          },
          {
            role: 'assistant',
            content: 'Looking.',
            toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Tokyo' } }],
          } as Message,
          { role: 'tool', content: '{"sky":"clear"}', toolCallId: 'call_1', name: 'get_weather' },
        ],
        tools: [
          {
            name: 'get_weather',
            description: 'Weather of a city',
            parameters: { type: 'object', properties: { city: { type: 'string' } } },
          },
        ],
        toolChoice: 'auto',
        temperature: 0.7,
        topP: 0.9,
        maxTokens: 1000,
        stop: ['END'],
      });

      expect(sentBody()).toEqual({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: 'You are helpful.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is this?' },
              {
                type: 'image_url',
                image_url: { url: 'https://example.com/image.jpg', detail: 'low' },
              },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,aGk=' } },
            ],
          },
          {
            role: 'assistant',
            content: 'Looking.',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' },
              },
            ],
          },
          { role: 'tool', content: '{"sky":"clear"}', tool_call_id: 'call_1' },
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Weather of a city',
              parameters: { type: 'object', properties: { city: { type: 'string' } } },
            },
          },
        ],
        tool_choice: 'auto',
        temperature: 0.7,
        top_p: 0.9,
        max_completion_tokens: 1000,
        stop: ['END'],
      });
    });

    it.each<[string, Partial<ChatRequest>, Record<string, unknown>]>([
      ['text', { responseFormat: { type: 'text' } }, { response_format: { type: 'text' } }],
      [
        'any JSON',
        { responseFormat: { type: 'json_object' } },
        { response_format: { type: 'json_object' } },
      ],
      [
        'a JSON schema, strict unless told otherwise',
        {
          responseFormat: {
            type: 'json_schema',
            jsonSchema: { name: 'Stock', description: 'd', schema: { type: 'object' } },
          },
        },
        {
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'Stock',
              description: 'd',
              schema: { type: 'object' },
              strict: true,
            },
          },
        },
      ],
      [
        'a JSON schema that is not strict',
        {
          responseFormat: {
            type: 'json_schema',
            jsonSchema: { name: 'Stock', schema: { type: 'object' }, strict: false },
          },
        },
        {
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'Stock', schema: { type: 'object' }, strict: false },
          },
        },
      ],
      [
        'a call of one tool',
        {
          tools: [
            {
              name: 'get_weather',
              description: 'W',
              parameters: { type: 'object', properties: {} },
            },
          ],
          toolChoice: { type: 'function', function: { name: 'get_weather' } },
        },
        {
          tools: [
            {
              type: 'function',
              function: {
                name: 'get_weather',
                description: 'W',
                parameters: { type: 'object', properties: {} },
              },
            },
          ],
          tool_choice: { type: 'function', function: { name: 'get_weather' } },
        },
      ],
      ['nothing of tools when there are none', { tools: [], toolChoice: 'required' }, {}],
    ])('asks for %s', async (_, request, expected) => {
      mockCreate.mockResolvedValueOnce(completion());

      await backend.chat(ask(request));

      expect(sentBody()).toEqual({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'Hi' }],
        ...expected,
      });
    });

    it('sends reasoning effort and reads reasoning text and cache usage', async () => {
      mockCreate.mockResolvedValueOnce(
        completion({ content: '42', reasoning_content: 'Six times seven.' }, 'stop', {
          prompt_tokens: 100,
          completion_tokens: 30,
          total_tokens: 130,
          prompt_tokens_details: { cached_tokens: 64 },
          completion_tokens_details: { reasoning_tokens: 20 },
        })
      );

      const result = await backend.chat(
        ask({ model: 'deepseek-reasoner', reasoning: { effort: 'low' } })
      );

      expect(sentBody()).toMatchObject({ reasoning_effort: 'low' });
      expect(result).toEqual({
        id: 'chatcmpl-1',
        content: '42',
        reasoning: 'Six times seven.',
        finishReason: 'stop',
        usage: {
          inputTokens: 100,
          outputTokens: 30,
          totalTokens: 130,
          cachedInputTokens: 64,
          reasoningTokens: 20,
        },
      });
    });

    it('hands the signal of the request to the SDK', async () => {
      mockCreate.mockResolvedValueOnce(completion());
      const { signal } = new AbortController();

      await backend.chat(ask({ signal }));

      expect(mockCreate.mock.calls[0][1]).toEqual({ signal });
    });

    it.each([
      ['the official API', () => backend, 'gpt-5'],
      ['an OpenAI proxy', () => compatible(), 'o4-mini'],
    ])(
      'sends a reasoning model on %s no sampling and max_completion_tokens',
      async (_, on, model) => {
        mockCreate.mockResolvedValueOnce(completion());

        await on().chat(ask({ model, temperature: 0.7, topP: 0.9, maxTokens: 500, stop: ['END'] }));

        expect(sentBody()).toEqual({
          model,
          messages: [{ role: 'user', content: 'Hi' }],
          max_completion_tokens: 500,
          stop: ['END'],
        });
      }
    );

    it('uses max_tokens for OpenAI-compatible endpoints', async () => {
      mockCreate.mockResolvedValueOnce(completion());

      await compatible().chat(ask({ model: 'some-model', temperature: 0.7, maxTokens: 50 }));

      expect(sentBody()).toEqual({
        model: 'some-model',
        messages: [{ role: 'user', content: 'Hi' }],
        temperature: 0.7,
        max_tokens: 50,
      });
    });

    it('names an OpenAI-compatible service in its errors', async () => {
      mockCreate.mockRejectedValueOnce(new MockAPIError('Upstream overloaded', 503));

      await expect(compatible({ provider: 'openrouter' }).chat(ask())).rejects.toMatchObject({
        details: { provider: 'openrouter' },
      });
    });

    it('treats empty tool call arguments as an empty object', async () => {
      const call = (id: string, args: string) => ({
        id,
        type: 'function',
        function: { name: 'get_time', arguments: args },
      });
      mockCreate.mockResolvedValueOnce(
        completion({ content: null, tool_calls: [call('1', ''), call('2', 'null')] }, 'tool_calls')
      );

      const response = await backend.chat(ask());

      expect(response.toolCalls?.map((tc) => tc.arguments)).toEqual([{}, {}]);
    });

    it('keeps a call whose arguments are not a JSON object, with the reason', async () => {
      mockCreate.mockResolvedValueOnce(
        completion(
          {
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'x', arguments: '[1,2]' } },
            ],
          },
          'tool_calls'
        )
      );

      const response = await backend.chat(ask());

      expect(response.finishReason).toBe('tool_calls');
      expect(response.toolCalls).toEqual([
        { id: 'call_1', name: 'x', arguments: {}, argumentsError: 'not a JSON object: [1,2]' },
      ]);
    });

    it('follows the tool messages of a turn with the images their results returned', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'chatcmpl-123',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      const screenshot = (id: string) => ({
        role: 'tool' as const,
        content: [
          { type: 'text' as const, text: '{"image":"(image attached)"}' },
          {
            type: 'image_base64' as const,
            image_base64: { data: 'iVBORw0KGgoAAAANSUhEUg==', media_type: 'image/png' as const },
          },
        ],
        toolCallId: id,
        name: 'screenshot',
      });

      await backend.chat({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'user', content: 'Look' },
          { role: 'assistant', content: '' },
          screenshot('call_1'),
          screenshot('call_2'),
          { role: 'user', content: 'And?' },
        ],
      });

      const sent = mockCreate.mock.calls[0][0].messages;
      expect(sent.map((m: { role: string }) => m.role)).toEqual([
        'user',
        'assistant',
        'tool',
        'tool',
        'user',
        'user',
      ]);
      expect(sent[2]).toEqual({
        role: 'tool',
        content: '{"image":"(image attached)"}',
        tool_call_id: 'call_1',
      });
      const image = {
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' },
      };
      expect(sent[4].content).toEqual([
        { type: 'text', text: 'Images returned by the tool calls above:' },
        image,
        image,
      ]);
    });

    it('sends the images of tool results that end the conversation, as in a tool loop', async () => {
      mockCreate.mockResolvedValueOnce(completion());

      await backend.chat(
        ask({
          messages: [
            ...messages,
            {
              role: 'tool',
              toolCallId: 'call_1',
              name: 'screenshot',
              content: [
                { type: 'image_base64', image_base64: { data: 'aGk=', media_type: 'image/png' } },
              ],
            },
          ],
        })
      );

      expect((sentBody().messages as unknown[]).slice(1)).toEqual([
        { role: 'tool', content: '', tool_call_id: 'call_1' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Images returned by the tool calls above:' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,aGk=' } },
          ],
        },
      ]);
    });

    it('reports a provider error sent in a successful response, retryable', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'gen-1',
        error: {
          code: 502,
          message: 'Upstream provider returned an error',
          metadata: { provider_name: 'Example' },
        },
      });

      await expect(
        backend.chat({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Test' }] })
      ).rejects.toMatchObject({
        name: 'LLMError',
        code: ErrorCode.LLM_UNAVAILABLE,
        retryable: true,
        message: expect.stringContaining('Upstream provider returned an error') as unknown,
      });
    });

    it('reads a rate limit in the body as a rate limit', async () => {
      mockCreate.mockResolvedValueOnce({
        error: { code: 429, message: 'Rate limited upstream', retry_after: 3 },
      });

      await expect(
        backend.chat({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Test' }] })
      ).rejects.toMatchObject({
        code: ErrorCode.LLM_RATE_LIMITED,
        retryable: true,
        retryAfter: 3000,
      });
    });

    it('keeps a client error in the body from being retried', async () => {
      mockCreate.mockResolvedValueOnce({
        error: { code: 402, message: 'Insufficient credits' },
      });

      await expect(
        backend.chat({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Test' }] })
      ).rejects.toMatchObject({ retryable: false });
    });

    it('treats an error code that is not a status as a bad gateway', async () => {
      mockCreate.mockResolvedValueOnce({
        error: { code: 'server_error', message: 'Something broke' },
      });

      await expect(
        backend.chat({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Test' }] })
      ).rejects.toMatchObject({ code: ErrorCode.LLM_UNAVAILABLE, retryable: true });
    });

    it('rejects a response without choices as invalid', async () => {
      mockCreate.mockResolvedValueOnce({ id: 'gen-2' });

      await expect(
        backend.chat({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Test' }] })
      ).rejects.toMatchObject({
        code: ErrorCode.LLM_INVALID_RESPONSE,
        message: expect.stringContaining('No choices') as unknown,
      });
    });

    it.each([
      ['length', 'length'],
      ['content_filter', 'content_filter'],
      ['tool_calls', 'stop'],
      ['eos_token', 'stop'],
      [null, 'stop'],
    ])('reads finish_reason %s of an answer without tool calls as %s', async (reason, expected) => {
      mockCreate.mockResolvedValueOnce(completion({}, reason));

      expect((await backend.chat(ask())).finishReason).toBe(expected);
    });
  });

  describe('chatStream', () => {
    it('streams reasoning, text and the usage of the last chunk, which it asks for', async () => {
      mockCreate.mockResolvedValueOnce(
        streamOf([
          { id: 'c', choices: [{ delta: { reasoning: 'Hmm, ' } }] },
          { id: 'c', choices: [{ delta: { reasoning: 'yes.' } }] },
          { id: 'c' },
          { id: 'c', choices: [{ delta: { content: 'Yes' }, finish_reason: 'stop' }] },
          {
            id: 'c',
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
          },
        ])
      );

      const chunks = await collect(backend);

      expect(sentBody()).toMatchObject({ stream: true, stream_options: { include_usage: true } });
      expect(chunks).toEqual([
        { id: 'c', delta: { reasoning: 'Hmm, ' } },
        { id: 'c', delta: { reasoning: 'yes.' } },
        { id: 'c', delta: { content: 'Yes' }, finishReason: 'stop' },
        { id: 'c', delta: {}, usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } },
      ]);
    });

    it('hands the signal of a streamed request to the SDK', async () => {
      mockCreate.mockResolvedValueOnce(
        streamOf([{ id: 'c', choices: [{ delta: {}, finish_reason: 'stop' }] }])
      );
      const { signal } = new AbortController();

      await collect(backend, ask({ signal }));

      expect(mockCreate.mock.calls[0][1]).toEqual({ signal });
    });

    it('streams tool call arguments as the model writes them', async () => {
      mockCreate.mockResolvedValueOnce(
        (async function* () {
          yield {
            id: 'chatcmpl-1',
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_a', function: { name: 'write', arguments: '{"pa' } },
                  ],
                },
              },
            ],
          };
          yield {
            id: 'chatcmpl-1',
            choices: [
              { delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] } },
            ],
          };
          yield {
            id: 'chatcmpl-1',
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 1, id: 'call_b', function: { name: 'read', arguments: '{}' } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          };
        })()
      );

      const parts: unknown[] = [];
      for await (const chunk of backend.chatStream({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'Go' }],
      })) {
        parts.push(...(chunk.delta.toolInput ?? []));
      }

      expect(parts).toEqual([
        { type: 'start', toolCallId: 'call_a', toolName: 'write' },
        { type: 'delta', toolCallId: 'call_a', delta: '{"pa' },
        { type: 'delta', toolCallId: 'call_a', delta: 'th":"a"}' },
        { type: 'end', toolCallId: 'call_a' },
        { type: 'start', toolCallId: 'call_b', toolName: 'read' },
        { type: 'delta', toolCallId: 'call_b', delta: '{}' },
        { type: 'end', toolCallId: 'call_b' },
      ]);
    });

    it('keeps the first id and name of a call when later chunks send an empty or other one', async () => {
      mockCreate.mockResolvedValueOnce(
        (async function* () {
          yield {
            id: 'c',
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_a', function: { name: 'write', arguments: '{"a"' } },
                  ],
                },
              },
            ],
          };
          yield {
            id: 'c',
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: '', function: { name: '', arguments: ':1' } }],
                },
              },
            ],
          };
          yield {
            id: 'c',
            choices: [
              {
                delta: { tool_calls: [{ index: 0, id: 'call_z', function: { arguments: '}' } }] },
                finish_reason: 'tool_calls',
              },
            ],
          };
        })()
      );

      const chunks = [];
      for await (const chunk of backend.chatStream({ model: 'gpt-4o-mini', messages: [] })) {
        chunks.push(chunk);
      }

      const parts = chunks.flatMap((chunk) => chunk.delta.toolInput ?? []);
      expect(parts.filter((part) => part.type === 'start')).toEqual([
        { type: 'start', toolCallId: 'call_a', toolName: 'write' },
      ]);
      expect(chunks.at(-1)!.delta.toolCalls).toEqual([
        { id: 'call_a', name: 'write', arguments: { a: 1 } },
      ]);
    });

    it('ends a complete call once the next one starts, and keeps an unfinished one open for its later pieces', async () => {
      const call = (index: number, extra: Record<string, unknown>) => ({
        id: 'c',
        choices: [{ delta: { tool_calls: [{ index, ...extra }] } }],
      });
      mockCreate.mockResolvedValueOnce(
        (async function* () {
          yield call(0, { id: 'call_a', function: { name: 'read', arguments: '{"path":' } });
          yield call(1, { id: 'call_b', function: { name: 'read', arguments: '{"path":"b"}' } });
          yield call(0, { function: { arguments: '"a"}' } });
          yield {
            id: 'c',
            choices: [{ delta: {}, finish_reason: 'tool_calls' }],
          };
        })()
      );

      const chunks = [];
      for await (const chunk of backend.chatStream({ model: 'gpt-4o-mini', messages: [] })) {
        chunks.push(chunk);
      }

      expect(chunks.flatMap((chunk) => chunk.delta.toolInput ?? [])).toEqual([
        { type: 'start', toolCallId: 'call_a', toolName: 'read' },
        { type: 'delta', toolCallId: 'call_a', delta: '{"path":' },
        { type: 'start', toolCallId: 'call_b', toolName: 'read' },
        { type: 'delta', toolCallId: 'call_b', delta: '{"path":"b"}' },
        { type: 'end', toolCallId: 'call_b' },
        { type: 'delta', toolCallId: 'call_a', delta: '"a"}' },
        { type: 'end', toolCallId: 'call_a' },
      ]);
      expect(chunks.at(-1)!.delta.toolCalls).toEqual([
        { id: 'call_a', name: 'read', arguments: { path: 'a' } },
        { id: 'call_b', name: 'read', arguments: { path: 'b' } },
      ]);
    });

    it('does not end the call a turn cut at the token limit was writing', async () => {
      mockCreate.mockResolvedValueOnce(
        (async function* () {
          yield {
            id: 'c',
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_a', function: { name: 'write', arguments: '{"pa' } },
                  ],
                },
                finish_reason: 'length',
              },
            ],
          };
        })()
      );

      const chunks = [];
      for await (const chunk of backend.chatStream({ model: 'gpt-4o-mini', messages: [] })) {
        chunks.push(chunk);
      }

      expect(
        chunks.flatMap((chunk) => chunk.delta.toolInput ?? []).map((part) => part.type)
      ).toEqual(['start', 'delta']);
      expect(chunks.at(-1)!.delta.toolCalls).toBeUndefined();
    });

    it('stops with a retryable error when a chunk it is handed carries a provider error', async () => {
      mockCreate.mockResolvedValueOnce(
        (async function* () {
          yield { id: 'gen-3', choices: [{ delta: { content: 'Hel' }, finish_reason: null }] };
          yield {
            id: 'gen-3',
            error: { code: 503, message: 'Provider overloaded' },
            choices: [{ delta: { content: '' }, finish_reason: 'error' }],
          };
        })()
      );

      const content: string[] = [];
      await expect(async () => {
        for await (const chunk of backend.chatStream({
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'Test' }],
        })) {
          if (chunk.delta.content) content.push(chunk.delta.content);
        }
      }).rejects.toMatchObject({ code: ErrorCode.LLM_UNAVAILABLE, retryable: true });
      expect(content).toEqual(['Hel']);
    });

    it('makes the provider error the SDK raises mid-stream a retryable error', async () => {
      const events = [
        { id: 'gen-5', choices: [{ index: 0, delta: { content: 'Hel' }, finish_reason: null }] },
        {
          id: 'gen-5',
          error: { code: 503, message: 'Provider overloaded' },
          choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }],
        },
      ];
      const body = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`;
      mockCreate.mockResolvedValueOnce(
        Stream.fromSSEResponse(
          new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
          new AbortController()
        )
      );

      const content: string[] = [];
      let failure: unknown;
      try {
        for await (const chunk of backend.chatStream({
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'Test' }],
        })) {
          if (chunk.delta.content) content.push(chunk.delta.content);
        }
      } catch (error) {
        failure = error;
      }

      expect(content).toEqual(['Hel']);
      expect(failure).toMatchObject({
        name: 'LLMError',
        code: ErrorCode.LLM_UNAVAILABLE,
        retryable: true,
        message: expect.stringContaining('Provider overloaded') as unknown,
      });
      expect((failure as Error).cause).toBeInstanceOf(Error);
    });

    it('lets an abort while reading a stream through as it is', async () => {
      const abort = new DOMException('The operation was aborted.', 'AbortError');
      mockCreate.mockResolvedValueOnce(
        (async function* () {
          yield { id: 'gen-6', choices: [{ delta: { content: 'Hi' }, finish_reason: null }] };
          throw abort;
        })()
      );

      await expect(async () => {
        for await (const _ of backend.chatStream({
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'Test' }],
        })) {
          /* consume stream */
        }
      }).rejects.toBe(abort);
    });

    it('keeps usage reported on the finishing choice chunk', async () => {
      const mockStream = (async function* () {
        yield {
          id: 'chatcmpl-123',
          choices: [{ delta: { content: 'Hi' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
        };
      })();

      mockCreate.mockResolvedValueOnce(mockStream);

      const chunks = [];
      for await (const chunk of backend.chatStream({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'Test' }],
      })) {
        chunks.push(chunk);
      }

      expect(chunks).toEqual([
        {
          id: 'chatcmpl-123',
          delta: { content: 'Hi' },
          finishReason: 'stop',
          usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 },
        },
      ]);
    });
  });
  describe('structured output with tools', () => {
    const schema = {
      type: 'object',
      properties: { units: { type: 'integer' } },
      required: ['units'],
    };
    const tools: ToolSchema[] = [
      {
        name: 'warehouse_stock',
        description: 'Stock of an item',
        parameters: { type: 'object', properties: { item: { type: 'string' } } },
      },
    ];
    const responseFormat = {
      type: 'json_schema' as const,
      jsonSchema: { name: 'Stock', schema },
    };
    const answer = {
      id: 'chatcmpl-1',
      choices: [{ message: { role: 'assistant', content: '{"units":1}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    const openRouter = () =>
      new OpenAIBackend({
        apiKey: 'test-api-key',
        baseUrl: 'https://openrouter.ai/api/v1',
        provider: 'openrouter',
      });
    type SentMessage = { role: string; content: unknown };
    const sent = () =>
      mockCreate.mock.calls[0][0] as { response_format?: unknown; messages: SentMessage[] };

    it('moves the schema into the system prompt for an OpenAI-compatible server', async () => {
      mockCreate.mockResolvedValueOnce(answer);

      await openRouter().chat({
        model: 'deepseek/deepseek-v4-pro',
        messages: [
          { role: 'system', content: 'You manage a warehouse.' },
          { role: 'user', content: 'Stock?' },
        ],
        tools,
        responseFormat,
      });

      expect(sent().response_format).toBeUndefined();
      expect(sent().messages[0]).toEqual({
        role: 'system',
        content: `You manage a warehouse.\n\nWhen you give your final answer, respond with valid JSON only, conforming to this JSON schema:\n${JSON.stringify(schema)}`,
      });
      expect(sent().messages).toHaveLength(2);
    });

    it('adds a system message when the request has none', async () => {
      mockCreate.mockResolvedValueOnce(answer);

      await openRouter().chat({
        model: 'qwen/qwen3.8-flash',
        messages: [{ role: 'user', content: 'Stock?' }],
        tools,
        responseFormat: { type: 'json_object' },
      });

      expect(sent().response_format).toBeUndefined();
      expect(sent().messages[0]).toEqual({
        role: 'system',
        content: 'When you give your final answer, respond with valid JSON only.',
      });
    });

    it('keeps response_format when no tools are offered', async () => {
      mockCreate.mockResolvedValueOnce(answer);

      await openRouter().chat({
        model: 'deepseek/deepseek-v4-pro',
        messages: [{ role: 'user', content: 'Stock?' }],
        responseFormat,
      });

      expect(sent().response_format).toMatchObject({
        type: 'json_schema',
        json_schema: { name: 'Stock', schema },
      });
      expect(sent().messages).toEqual([{ role: 'user', content: 'Stock?' }]);
    });

    it('keeps response_format with tools on the official OpenAI API', async () => {
      mockCreate.mockResolvedValueOnce(answer);

      await backend.chat({
        model: 'gpt-6-luna',
        messages: [{ role: 'user', content: 'Stock?' }],
        tools,
        responseFormat,
      });

      expect(sent().response_format).toMatchObject({ type: 'json_schema' });
      expect(sent().messages).toEqual([{ role: 'user', content: 'Stock?' }]);
    });

    it('moves the schema into the prompt for streamed requests too', async () => {
      mockCreate.mockResolvedValueOnce(
        (async function* () {
          yield {
            id: 'c',
            choices: [{ delta: { content: '{"units":1}' }, finish_reason: 'stop' }],
          };
        })()
      );

      for await (const chunk of openRouter().chatStream({
        model: 'deepseek/deepseek-v4-pro',
        messages: [{ role: 'user', content: 'Stock?' }],
        tools,
        responseFormat,
      })) {
        expect(chunk).toBeDefined();
      }

      expect(sent().response_format).toBeUndefined();
      expect(sent().messages[0]).toMatchObject({ role: 'system' });
    });
  });
  describe('reported cost', () => {
    it('reads the cost an OpenAI-compatible service adds to usage', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'chatcmpl-1',
        choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 6, completion_tokens: 10, total_tokens: 16, cost: 0.0000246 },
      });

      const response = await backend.chat({
        model: 'deepseek/deepseek-v4-pro',
        messages: [{ role: 'user', content: 'Say hi' }],
      });

      expect(response.usage).toMatchObject({ inputTokens: 6, outputTokens: 10, cost: 0.0000246 });
    });

    it('reads it from the final chunk of a stream', async () => {
      mockCreate.mockResolvedValueOnce(
        (async function* () {
          yield { id: 'c', choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] };
          yield {
            id: 'c',
            choices: [],
            usage: { prompt_tokens: 6, completion_tokens: 10, total_tokens: 16, cost: 0.00003 },
          };
        })()
      );

      const usages = [];
      for await (const chunk of backend.chatStream({
        model: 'deepseek/deepseek-v4-pro',
        messages: [{ role: 'user', content: 'Say hi' }],
      })) {
        if (chunk.usage) usages.push(chunk.usage);
      }

      expect(usages.at(-1)).toMatchObject({ cost: 0.00003 });
    });

    it.each(['free', -0.01, null])('leaves out a cost of %j', async (cost) => {
      mockCreate.mockResolvedValueOnce(
        completion({}, 'stop', {
          prompt_tokens: 1,
          completion_tokens: 1,
          total_tokens: 2,
          cost,
        })
      );

      expect((await backend.chat(ask())).usage).not.toHaveProperty('cost');
    });
  });

  describe('turn outcome', () => {
    it('keeps a finished streamed call whose arguments are not valid JSON, with the reason', async () => {
      mockCreate.mockResolvedValueOnce(
        streamOf([
          {
            id: 'c',
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_1',
                      function: { name: 'purge', arguments: '{"days": 3, "why": "ol' },
                    },
                  ],
                },
              },
            ],
          },
          { id: 'c', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ])
      );

      expect((await collect(backend)).at(-1)).toMatchObject({
        finishReason: 'tool_calls',
        delta: {
          toolCalls: [
            {
              id: 'call_1',
              name: 'purge',
              arguments: {},
              argumentsError: 'not valid JSON: {"days": 3, "why": "ol',
            },
          ],
        },
      });
    });

    it('reports a refusal with its explanation', async () => {
      mockCreate.mockResolvedValueOnce(
        completion({ content: null, refusal: 'I cannot help with that.' })
      );

      expect(await backend.chat(ask())).toMatchObject({
        finishReason: 'refusal',
        content: 'I cannot help with that.',
      });
    });

    it('streams a refusal with its explanation', async () => {
      mockCreate.mockResolvedValueOnce(
        streamOf([
          { id: 'c', choices: [{ delta: { refusal: 'I cannot ' } }] },
          { id: 'c', choices: [{ delta: { refusal: 'help.' }, finish_reason: 'stop' }] },
        ])
      );

      const chunks = await collect(backend);

      expect(chunks.map((c) => c.delta.content ?? '').join('')).toBe('I cannot help.');
      expect(chunks.at(-1)?.finishReason).toBe('refusal');
    });
  });
  describe('prompt caching of Claude on OpenRouter', () => {
    const answer = (
      usage: Record<string, unknown> = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    ) => ({
      id: 'chatcmpl-1',
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage,
    });
    const openRouter = (provider: 'openrouter' | 'gateway' = 'openrouter') =>
      new OpenAIBackend({
        apiKey: 'test-api-key',
        baseUrl: 'https://openrouter.ai/api/v1',
        provider,
      });
    const instructions = 'You are the copy desk. Follow the style guide.';
    const messages = [
      { role: 'system' as const, content: `${instructions}\n\nContext: today's dossier` },
      { role: 'user' as const, content: 'Draft the story.' },
    ];
    const tools: ToolSchema[] = [
      {
        name: 'search',
        description: 'Search the archive',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
      },
    ];
    type Sent = { cache_control?: unknown; messages: Array<{ role: string; content: unknown }> };
    const sent = (call = 0) => mockCreate.mock.calls[call][0] as Sent;

    it('marks the end of the instructions in the system prompt, leaving the run additions after it', async () => {
      mockCreate.mockResolvedValueOnce(answer());

      await openRouter().chat({
        model: 'anthropic/claude-sonnet-5.5',
        messages,
        cache: { ttl: '1h' },
        cachePrefix: instructions,
      });

      expect(sent().messages[0]).toEqual({
        role: 'system',
        content: [
          { type: 'text', text: instructions, cache_control: { type: 'ephemeral', ttl: '1h' } },
          { type: 'text', text: "\n\nContext: today's dossier" },
        ],
      });
      expect(sent().cache_control).toBeUndefined();
    });

    it('marks the end of the history a context marked, and nothing for other models', async () => {
      mockCreate.mockResolvedValue(answer());
      const history = [
        { role: 'system' as const, content: instructions },
        { role: 'user' as const, content: 'Earlier question' },
        { role: 'assistant' as const, content: 'Earlier answer', cacheBreakpoint: true },
        { role: 'user' as const, content: 'Draft the story.' },
      ];

      await openRouter().chat({
        model: 'anthropic/claude-sonnet-5.5',
        messages: history,
        cache: {},
      });
      await openRouter().chat({ model: 'openai/gpt-5.5', messages: history, cache: {} });

      expect(sent(0).messages[2]).toEqual({
        role: 'assistant',
        content: [{ type: 'text', text: 'Earlier answer', cache_control: { type: 'ephemeral' } }],
      });
      expect(sent(1).messages[2]).toEqual({ role: 'assistant', content: 'Earlier answer' });
    });

    it('marks the last text of a message with images, and leaves one without text as it is', async () => {
      mockCreate.mockResolvedValueOnce(answer());
      const picture = {
        type: 'image_url' as const,
        image_url: { url: 'https://example.com/a.png' },
      };

      await openRouter().chat({
        model: 'anthropic/claude-sonnet-5.5',
        messages: [
          {
            role: 'user',
            content: [picture, { type: 'text', text: 'What is it?' }],
            cacheBreakpoint: true,
          },
          { role: 'user', content: [picture], cacheBreakpoint: true },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c', name: 'search', arguments: {} }],
            cacheBreakpoint: true,
          } as Message,
        ],
        cache: {},
      });

      const [mixed, image, call] = sent().messages;
      expect(mixed.content).toEqual([
        picture,
        { type: 'text', text: 'What is it?', cache_control: { type: 'ephemeral' } },
      ]);
      expect(image.content).toEqual([picture]);
      expect(call.content).toBe('');
    });

    it('marks the end of the conversation too when another turn is likely', async () => {
      mockCreate.mockResolvedValue(answer());

      await openRouter().chat({
        model: 'anthropic/claude-sonnet-5.5',
        messages,
        tools,
        cache: {},
        cachePrefix: instructions,
      });
      await openRouter().chat({
        model: 'anthropic/claude-sonnet-5.5',
        messages: [
          ...messages,
          { role: 'assistant', content: 'Draft.' },
          { role: 'user', content: 'Tighten it.' },
        ],
        cache: {},
        cachePrefix: instructions,
      });
      await openRouter().chat({
        model: 'anthropic/claude-sonnet-5.5',
        messages,
        cache: { conversation: true },
        cachePrefix: instructions,
      });
      await openRouter().chat({
        model: 'anthropic/claude-sonnet-5.5',
        messages,
        tools,
        cache: { conversation: false },
        cachePrefix: instructions,
      });

      expect([0, 1, 2, 3].map((call) => sent(call).cache_control)).toEqual([
        { type: 'ephemeral' },
        { type: 'ephemeral' },
        { type: 'ephemeral' },
        undefined,
      ]);
    });

    it('marks a streamed Claude request too', async () => {
      mockCreate.mockResolvedValueOnce(
        (async function* () {
          yield { id: 'c', choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] };
        })()
      );

      const chunks = [];
      for await (const chunk of openRouter().chatStream({
        model: 'anthropic/claude-haiku-4.5',
        messages,
        cache: {},
        cachePrefix: instructions,
      }))
        chunks.push(chunk);

      expect(chunks.length).toBeGreaterThan(0);
      expect(Array.isArray(sent().messages[0].content)).toBe(true);
    });

    it('leaves the system prompt alone when it does not open with the stable prefix', async () => {
      mockCreate.mockResolvedValueOnce(answer());

      await openRouter().chat({
        model: 'anthropic/claude-sonnet-5.5',
        messages,
        cache: {},
        cachePrefix: 'Some other agent',
      });

      expect(sent().messages[0].content).toBe(messages[0].content);
    });

    it('marks nothing when caching is off, for other models, or for other servers', async () => {
      mockCreate.mockResolvedValue(answer());
      const request = { messages, tools, cachePrefix: instructions };

      await openRouter().chat({ model: 'anthropic/claude-sonnet-5.5', ...request, cache: false });
      await openRouter().chat({ model: 'openai/gpt-6-luna', ...request, cache: {} });
      await openRouter().chat({ model: 'google/gemini-3.5-flash', ...request, cache: {} });
      await new OpenAIBackend({
        apiKey: 'test-api-key',
        baseUrl: 'https://llm-gateway.internal/v1',
        provider: 'gateway',
      }).chat({ model: 'anthropic/claude-sonnet-5.5', ...request, cache: {} });
      await backend.chat({ model: 'gpt-4o-mini', ...request, cache: {} });

      expect(mockCreate.mock.calls.length).toBe(5);
      for (let call = 0; call < 5; call++) {
        expect(sent(call).cache_control).toBeUndefined();
        expect(sent(call).messages[0].content).toBe(messages[0].content);
      }
    });

    it('recognizes OpenRouter by its host when the provider has another name', async () => {
      mockCreate.mockResolvedValueOnce(answer());

      await openRouter('gateway').chat({
        model: 'anthropic/claude-sonnet-5.5',
        messages,
        cache: {},
        cachePrefix: instructions,
      });

      expect(Array.isArray(sent().messages[0].content)).toBe(true);
    });

    it('reports cache reads and writes from the usage', async () => {
      mockCreate.mockResolvedValueOnce(
        answer({
          prompt_tokens: 13517,
          completion_tokens: 5,
          total_tokens: 13522,
          cost: 0.016751295,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 13514 },
        })
      );
      mockCreate.mockResolvedValueOnce(
        answer({
          prompt_tokens: 13517,
          completion_tokens: 5,
          total_tokens: 13522,
          cost: 0.001365606,
          prompt_tokens_details: { cached_tokens: 13514, cache_write_tokens: 0 },
        })
      );

      const first = await openRouter().chat({
        model: 'anthropic/claude-haiku-4.5',
        messages,
        cache: {},
      });
      const second = await openRouter().chat({
        model: 'anthropic/claude-haiku-4.5',
        messages,
        cache: {},
      });

      expect(first.usage).toMatchObject({ cacheWriteTokens: 13514, cost: 0.016751295 });
      expect(first.usage.cachedInputTokens).toBeUndefined();
      expect(second.usage).toMatchObject({ cachedInputTokens: 13514, cost: 0.001365606 });
      expect(second.usage.cacheWriteTokens).toBeUndefined();
    });
  });
});
