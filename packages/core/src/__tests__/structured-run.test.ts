import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import type { ChatRequest, ChatResponse, ChatStreamChunk, LLMBackend } from '@cogitator-ai/types';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { parseStructuredOutput, toLLMResponseFormat } from '../cogitator/response-format';

vi.mock('../llm/index', async (importOriginal) => {
  const original = await importOriginal<typeof import('../llm/index')>();
  return { ...original, createLLMBackend: vi.fn() };
});

const Weather = z.object({ city: z.string(), celsius: z.number() });

function backendAnswering(content: string) {
  const requests: ChatRequest[] = [];
  const backend: LLMBackend = {
    provider: 'openai',
    chat: vi.fn(async (request: ChatRequest): Promise<ChatResponse> => {
      requests.push(request);
      return {
        id: 'r',
        content,
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    }),
    chatStream: vi.fn(async function* (request: ChatRequest): AsyncGenerator<ChatStreamChunk> {
      requests.push(request);
      yield {
        id: 's',
        delta: { content },
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    }),
  };
  return { backend, requests };
}

describe('structured output in runs', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  async function useBackend(backend: LLMBackend) {
    const { createLLMBackend } = await import('../llm/index');
    vi.mocked(createLLMBackend).mockReturnValue(backend);
  }

  const weatherAgent = () =>
    new Agent({
      name: 'weather',
      model: 'openai/gpt-6-luna',
      instructions: 'Answer with the weather.',
      responseFormat: { type: 'json_schema', schema: Weather },
    });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends the schema to the backend and returns the parsed object', async () => {
    const { backend, requests } = backendAnswering('{"city":"Oslo","celsius":4}');
    await useBackend(backend);
    const cog = new Cogitator();

    const result = await cog.run(weatherAgent(), { input: 'Oslo?' });

    expect(requests[0].responseFormat).toMatchObject({
      type: 'json_schema',
      jsonSchema: {
        name: 'response',
        strict: true,
        schema: { type: 'object', required: ['city', 'celsius'] },
      },
    });
    expect(result.structured).toEqual({ city: 'Oslo', celsius: 4 });
    expect(result.structuredError).toBeUndefined();
    await cog.close();
  });

  it('sends the format on the streaming path too', async () => {
    const { backend, requests } = backendAnswering('```json\n{"city":"Rome","celsius":21}\n```');
    await useBackend(backend);
    const cog = new Cogitator();

    const result = await cog.run(weatherAgent(), {
      input: 'Rome?',
      stream: true,
      onToken: () => undefined,
    });

    expect(requests[0].responseFormat?.type).toBe('json_schema');
    expect(result.structured).toEqual({ city: 'Rome', celsius: 21 });
    await cog.close();
  });

  it('asks for a JSON object in json mode and sends nothing for text', async () => {
    const { backend, requests } = backendAnswering('{"ok":true}');
    await useBackend(backend);
    const cog = new Cogitator();
    const agent = (type: 'json' | 'text') =>
      new Agent({
        name: type,
        model: 'openai/gpt-6-luna',
        instructions: 'x',
        responseFormat: { type },
      });

    const json = await cog.run(agent('json'), { input: 'x' });
    const text = await cog.run(agent('text'), { input: 'x' });

    expect(requests[0].responseFormat).toEqual({ type: 'json_object' });
    expect(json.structured).toEqual({ ok: true });
    expect(requests[1].responseFormat).toBeUndefined();
    expect(text.structured).toBeUndefined();
    await cog.close();
  });
});

describe('toLLMResponseFormat', () => {
  const optional = z.object({ name: z.string(), nickname: z.string().optional() });

  it.each<[string, z.ZodType]>([
    ['an optional field', optional],
    ['an optional field in a nested object', z.object({ person: optional })],
    ['an optional field under a name JSON Schema uses', z.object({ required: optional })],
    ['an optional field in the items of a list', z.object({ people: z.array(optional) })],
    [
      'an optional field in one member of a union',
      z.object({ who: z.union([z.object({ id: z.string() }), optional]) }),
    ],
    ['keys of any name', z.looseObject({ name: z.string() })],
    ['a record', z.object({ counts: z.record(z.string(), z.number()) })],
  ])('turns off strict mode for a schema with %s', (_name, schema) => {
    expect(toLLMResponseFormat({ type: 'json_schema', schema })).toMatchObject({
      type: 'json_schema',
      jsonSchema: { strict: false },
    });
  });

  it('keeps strict mode for nested objects that require every field', () => {
    const format = toLLMResponseFormat({
      type: 'json_schema',
      schema: z
        .object({
          items: z.array(z.object({ id: z.number(), tags: z.array(z.string()) })),
          state: z.enum(['open', 'paid']),
        })
        .describe('An order'),
    });
    expect(format).toMatchObject({
      jsonSchema: { strict: true, description: 'An order' },
    });
    expect(JSON.stringify(format)).not.toContain('$schema');
  });
});

describe('parseStructuredOutput', () => {
  it.each<[string, string, unknown]>([
    ['a fenced block', '```json\n{"a":1}\n```', { a: 1 }],
    ['a fenced block without a language', '```\n"text"\n```', 'text'],
    ['a fenced block on one line', '```json 7```', 7],
    ['a value alone, blanks around it', '  null\n', null],
    ['a list of one in prose', 'Here: [{"a":1}] done', [{ a: 1 }]],
    ['a list of two in prose', 'Here: [{"a":1},{"a":2}] done', [{ a: 1 }, { a: 2 }]],
    ['an object after a note in brackets', 'See [1]: {"a":[2]}', { a: [2] }],
    ['an object in prose', 'Here it is: {"a":1} - enjoy!', { a: 1 }],
    ['no JSON at all', 'Sure! Here you go.', undefined],
  ])('reads %s', (_name, text, value) => {
    expect(parseStructuredOutput({ type: 'json' }, text)).toEqual(value);
  });

  it('applies the schema output, so transforms and defaults are kept', () => {
    const schema = z.object({
      count: z.string().transform(Number),
      unit: z.string().default('kg'),
    });
    expect(parseStructuredOutput({ type: 'json_schema', schema }, '{"count":"3"}')).toEqual({
      count: 3,
      unit: 'kg',
    });
  });
});
