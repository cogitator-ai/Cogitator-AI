import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it } from 'vitest';
import type { ChatRequest, ChatResponse, Message, Span } from '@cogitator-ai/types';
import { CogitatorError, ErrorCode } from '@cogitator-ai/types';
import {
  GEN_AI,
  chatContentAttributes,
  chatRequestAttributes,
  chatResponseAttributes,
  errorType,
  genAiProviderName,
  genAiSpanName,
  invokeAgentAttributes,
  safeJson,
  withoutContent,
} from '../observability/genai';
import {
  currentTraceContext,
  formatTraceparent,
  isSpanId,
  isTraceId,
  newSpanId,
  newTraceId,
  normalizeTraceParent,
  parseTraceparent,
  withTraceContext,
} from '../observability/trace-context';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN = '00f067aa0ba902b7';

describe('traceparent', () => {
  it('names new ids in a header it reads back', () => {
    const [traceId, parentSpanId] = [newTraceId(), newSpanId()];

    expect(isTraceId(traceId) && isSpanId(parentSpanId)).toBe(true);
    expect(parseTraceparent(formatTraceparent(traceId, parentSpanId))).toEqual({
      traceId,
      parentSpanId,
    });
    expect(formatTraceparent(TRACE, SPAN)).toBe(`00-${TRACE}-${SPAN}-01`);
  });

  it.each([
    ['of version 00', `00-${TRACE}-${SPAN}-00`],
    ['in capitals, with spaces around it', ` 00-${TRACE.toUpperCase()}-${SPAN}-01 `],
    ['of a later version, which may say more', `01-${TRACE}-${SPAN}-01-extra`],
  ])('reads a header %s', (_name, header) => {
    expect(parseTraceparent(header)).toEqual({ traceId: TRACE, parentSpanId: SPAN });
  });

  it('refuses any other header', () => {
    const headers = [
      ['an empty header', ''],
      ['no flags', `00-${TRACE}-${SPAN}`],
      ['more than version 00 has', `00-${TRACE}-${SPAN}-01-extra`],
      ['the version nobody may use', `ff-${TRACE}-${SPAN}-01`],
      ['a long version', `000-${TRACE}-${SPAN}-01`],
      ['a version that ends well', `x00-${TRACE}-${SPAN}-01`],
      ['long flags', `00-${TRACE}-${SPAN}-011`],
      ['flags that end well', `00-${TRACE}-${SPAN}-x01`],
      ['a trace id of zeros', `00-${'0'.repeat(32)}-${SPAN}-01`],
      ['a span id of zeros', `00-${TRACE}-${'0'.repeat(16)}-01`],
      ['a short trace id', `00-${TRACE.slice(1)}-${SPAN}-01`],
    ] as const;
    for (const [name, header] of headers) {
      expect(parseTraceparent(header), name).toBeUndefined();
    }
  });

  it('takes a parent from outside only with a trace id it can name', () => {
    expect(
      normalizeTraceParent({ traceId: ` ${TRACE.toUpperCase()} `, parentSpanId: SPAN })
    ).toEqual({ traceId: TRACE, parentSpanId: SPAN });
    expect(normalizeTraceParent({ traceId: TRACE, parentSpanId: 'not-a-span' })).toEqual({
      traceId: TRACE,
    });
    for (const parent of [undefined, null, TRACE, {}, { traceId: 7 }, { traceId: 'x' }]) {
      expect(normalizeTraceParent(parent as never)).toBeUndefined();
    }
  });
});

describe('withTraceContext', () => {
  const context = { traceId: TRACE, parentSpanId: SPAN };

  it('holds until the work returns, its promise settles or it throws', async () => {
    const left: Array<(read: typeof currentTraceContext) => unknown> = [];
    const leaveBehind = () => {
      left.push(AsyncLocalStorage.snapshot());
      return currentTraceContext();
    };

    expect(withTraceContext(context, leaveBehind)).toEqual(context);
    const settled = withTraceContext(context, async () => {
      await Promise.resolve();
      return leaveBehind();
    });
    expect(await settled).toEqual(context);
    expect(() =>
      withTraceContext(context, () => {
        leaveBehind();
        throw new Error('failed');
      })
    ).toThrow('failed');

    expect(left.map((within) => within(currentTraceContext))).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('stays in the trace around it when it is given none it can name', () => {
    const inner = withTraceContext(context, () =>
      withTraceContext({ traceId: 'nobody' }, currentTraceContext)
    );

    expect(inner).toEqual(context);
    expect(currentTraceContext()).toBeUndefined();
  });
});

describe('safeJson', () => {
  it('writes what JSON cannot instead of failing', () => {
    const shared = { n: 1 };
    const loop: Record<string, unknown> = { id: 7n, first: shared, second: shared };
    loop.list = [loop, { deep: { up: loop } }, null, 'text'];

    expect(JSON.parse(safeJson(loop))).toEqual({
      id: '7',
      first: { n: 1 },
      second: { n: 1 },
      list: ['[Circular]', { deep: { up: '[Circular]' } }, null, 'text'],
    });
    expect(safeJson(undefined)).toBe('null');
    expect(safeJson({ a: 1 }, 2)).toBe('{\n  "a": 1\n}');
  });

  it('gives a placeholder for a value that can be read in no way', () => {
    const hostile = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(hostile, 'toJSON', {
      value: () => {
        throw new Error('no');
      },
    });

    expect(safeJson(hostile)).toBe('"[Unserializable]"');
  });
});

describe('the attributes of a model call', () => {
  const request: ChatRequest = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  const response: ChatResponse = {
    id: 'r-1',
    content: 'hello',
    finishReason: 'stop',
    usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
  };

  it('name what was asked of the model, and nothing that was not', () => {
    expect(chatRequestAttributes({ ...request, stop: [], stream: false })).toEqual({
      'gen_ai.request.model': 'm',
    });
    expect(
      chatRequestAttributes({
        ...request,
        temperature: 0,
        topP: 0,
        maxTokens: 100,
        stop: ['END'],
        stream: true,
        responseFormat: { type: 'json_object' },
      })
    ).toEqual({
      'gen_ai.request.model': 'm',
      'gen_ai.request.temperature': 0,
      'gen_ai.request.top_p': 0,
      'gen_ai.request.max_tokens': 100,
      'gen_ai.request.stop_sequences': ['END'],
      'gen_ai.request.stream': true,
      'gen_ai.output.type': 'json',
    });
    expect(
      chatRequestAttributes({ ...request, responseFormat: { type: 'text' } })
    ).not.toHaveProperty(['gen_ai.output.type']);
  });

  it('name why the model stopped by the words of the convention', () => {
    const reasons = [
      ['stop', 'stop'],
      ['tool_calls', 'tool_call'],
      ['length', 'length'],
      ['content_filter', 'content_filter'],
      ['refusal', 'content_filter'],
      ['error', 'error'],
    ] as const;
    for (const [finishReason, name] of reasons) {
      expect(chatResponseAttributes({ ...response, finishReason })).toEqual({
        'gen_ai.response.id': 'r-1',
        'gen_ai.response.finish_reasons': [name],
        'gen_ai.usage.input_tokens': 12,
        'gen_ai.usage.output_tokens': 3,
      });
    }
  });

  it('count the tokens read from and written to the cache, and those of reasoning', () => {
    const usage = {
      ...response.usage,
      cachedInputTokens: 5,
      cacheWriteTokens: 4,
      reasoningTokens: 2,
    };

    expect(chatResponseAttributes({ ...response, usage })).toMatchObject({
      'gen_ai.usage.cache_read.input_tokens': 5,
      'gen_ai.usage.cache_write.input_tokens': 4,
      'gen_ai.usage.reasoning.output_tokens': 2,
    });
  });

  it('hold the conversation in the shapes of the convention, once content is asked for', () => {
    const messages: Message[] = [
      { role: 'system', content: 'Be brief.' },
      {
        role: 'user',
        name: 'ann',
        content: [
          { type: 'text', text: 'What is it?' },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          { type: 'image_base64', image_base64: { data: 'aGk=', media_type: 'image/png' } },
        ],
      },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c-1', name: 'look', arguments: { at: 1 } }],
      } as Message,
      { role: 'tool', content: 'a cat', toolCallId: 'c-1', name: 'look' },
      { role: 'tool', content: [{ type: 'text', text: 'a dog' }], name: 'look' } as Message,
    ];

    const attributes = chatContentAttributes(
      { ...request, messages },
      { ...response, reasoning: 'Hm.' }
    );

    expect(
      Object.fromEntries(Object.entries(attributes).map(([key, json]) => [key, JSON.parse(json)]))
    ).toEqual({
      'gen_ai.system_instructions': [{ type: 'text', content: 'Be brief.' }],
      'gen_ai.input.messages': [
        {
          role: 'user',
          name: 'ann',
          parts: [
            { type: 'text', content: 'What is it?' },
            { type: 'uri', modality: 'image', uri: 'https://example.com/a.png' },
            { type: 'blob', modality: 'image', mime_type: 'image/png', content: 'aGk=' },
          ],
        },
        {
          role: 'assistant',
          parts: [{ type: 'tool_call', id: 'c-1', name: 'look', arguments: { at: 1 } }],
        },
        { role: 'tool', parts: [{ type: 'tool_call_response', id: 'c-1', response: 'a cat' }] },
        {
          role: 'tool',
          parts: [
            {
              type: 'tool_call_response',
              id: null,
              response: [{ type: 'text', content: 'a dog' }],
            },
          ],
        },
      ],
      'gen_ai.output.messages': [
        {
          role: 'assistant',
          parts: [
            { type: 'reasoning', content: 'Hm.' },
            { type: 'text', content: 'hello' },
          ],
          finish_reason: 'stop',
        },
      ],
    });
  });

  it('list no instructions and no tools where there are none', () => {
    expect(Object.keys(chatContentAttributes({ ...request, tools: [] }, response))).toEqual([
      'gen_ai.input.messages',
      'gen_ai.output.messages',
    ]);
  });
});

describe('withoutContent', () => {
  it('takes every attribute with content off a copy of the span', () => {
    const kept = { 'llm.model': 'm', 'gen_ai.usage.input_tokens': 3 };
    const span = {
      name: 'llm.chat',
      attributes: {
        ...kept,
        'gen_ai.system_instructions': '[]',
        'gen_ai.input.messages': '[]',
        'gen_ai.output.messages': '[]',
        'gen_ai.tool.definitions': '[]',
        'gen_ai.tool.call.arguments': '{}',
        'gen_ai.tool.call.result': '1',
      },
    } as unknown as Span;

    expect(withoutContent(span).attributes).toEqual(kept);
    expect(Object.keys(span.attributes)).toHaveLength(8);
  });
});

describe('GenAI names', () => {
  it('call each provider by its name in the convention, and one of your own by yours', () => {
    const names = {
      openai: 'openai',
      anthropic: 'anthropic',
      google: 'gcp.gemini',
      azure: 'azure.ai.openai',
      bedrock: 'aws.bedrock',
      mistral: 'mistral',
      ollama: 'ollama',
      'house-gpu': 'house-gpu',
    };
    for (const [provider, name] of Object.entries(names)) {
      expect(genAiProviderName(provider)).toBe(name);
    }
  });

  it('name a span by its operation and what it is about', () => {
    const spans: Array<[Record<string, unknown>, string | undefined]> = [
      [{ [GEN_AI.operationName]: 'chat', [GEN_AI.requestModel]: 'gpt-5' }, 'chat gpt-5'],
      [
        { [GEN_AI.operationName]: 'execute_tool', [GEN_AI.toolName]: 'search' },
        'execute_tool search',
      ],
      [{ [GEN_AI.operationName]: 'invoke_agent', [GEN_AI.agentName]: 'ann' }, 'invoke_agent ann'],
      [
        { [GEN_AI.operationName]: 'invoke_workflow', [GEN_AI.workflowName]: 'etl' },
        'invoke_workflow etl',
      ],
      [{ [GEN_AI.operationName]: 'invoke_agent' }, 'invoke_agent'],
      [{ [GEN_AI.operationName]: 'chat', [GEN_AI.requestModel]: 7 }, 'chat'],
      [{ 'llm.model': 'x' }, undefined],
    ];
    for (const [attributes, name] of spans) expect(genAiSpanName(attributes)).toBe(name);
  });

  it.each([
    [new CogitatorError({ message: 'x', code: ErrorCode.RUN_TIMEOUT }), 'RUN_TIMEOUT'],
    [new TypeError('x'), 'TypeError'],
    [Object.assign(new Error('x'), { name: '' }), '_OTHER'],
    ['x', '_OTHER'],
    [undefined, '_OTHER'],
  ])('give %s the error type %s', (error, type) => {
    expect(errorType(error)).toBe(type);
  });

  it('say of an agent only what is known', () => {
    expect(invokeAgentAttributes({ id: 'a', name: 'ann' }, undefined, undefined)).toEqual({
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.id': 'a',
      'gen_ai.agent.name': 'ann',
    });
    expect(
      invokeAgentAttributes({ id: 'a', name: 'ann', config: { description: 'Helps' } }, 't', 'm')
    ).toMatchObject({
      'gen_ai.agent.description': 'Helps',
      'gen_ai.request.model': 'm',
      'gen_ai.conversation.id': 't',
    });
  });
});
