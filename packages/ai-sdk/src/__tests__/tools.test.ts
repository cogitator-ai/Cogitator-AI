import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { tool, toolContent, toolOutput } from '@cogitator-ai/core';
import type { ToolContext } from '@cogitator-ai/types';
import { jsonSchema as jsonSchemaV7, tool as aiToolV7 } from 'ai';
import { jsonSchema as jsonSchemaV4 } from 'ai-v4';
import { resetSpecificationVersionCache } from '../ai-version';
import { fromAISDKTool, toAISDKTool, convertToolsFromAISDK, convertToolsToAISDK } from '../tools';

const ctx: ToolContext = {
  agentId: 'agent1',
  runId: 'run1',
  signal: new AbortController().signal,
  threadId: 'thread1',
};

const AI_SDK_SCHEMA = Symbol.for('vercel.ai.schema');
const AI_SDK_VALIDATOR = Symbol.for('vercel.ai.validator');

function makeCogitatorTool(execute = vi.fn().mockResolvedValue('result')) {
  return tool({
    name: 'test_tool',
    description: 'A test tool',
    parameters: z.object({ input: z.string(), count: z.number().default(1) }),
    execute,
  });
}

describe('fromAISDKTool', () => {
  it('refuses a name LLM providers would reject, as tool() does', () => {
    const aiTool = { description: 'x', inputSchema: z.object({}), execute: async () => 1 };
    expect(() => fromAISDKTool(aiTool, 'weather.get')).toThrow(
      /Invalid tool name "weather.get".*For example "weather_get"/
    );
    expect(fromAISDKTool(aiTool, 'weather_get').name).toBe('weather_get');
  });

  it('keeps zod 4 schemas and passes the Cogitator context to execute', async () => {
    const executeFn = vi.fn().mockResolvedValue(42);
    const aiTool = {
      description: 'Adds numbers',
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      execute: executeFn,
    };

    const converted = fromAISDKTool(aiTool, 'adder');

    expect(converted.name).toBe('adder');
    expect(converted.description).toBe('Adds numbers');
    expect(converted.parameters).toBe(aiTool.inputSchema);
    expect(converted.toJSON().parameters).toEqual({
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    });

    expect(await converted.execute({ a: 1, b: 2 }, ctx)).toBe(42);
    const context = { agentId: 'agent1', runId: 'run1', threadId: 'thread1' };
    expect(executeFn).toHaveBeenCalledWith(
      { a: 1, b: 2 },
      {
        toolCallId: expect.stringMatching(/^run1:[0-9a-f-]{36}$/),
        messages: [],
        abortSignal: ctx.signal,
        context,
        experimental_context: context,
      }
    );
  });

  it('hands an AI SDK tool the topic and conversation of the Cogitator context', async () => {
    const executeFn = vi.fn().mockResolvedValue('ok');
    const converted = fromAISDKTool(
      { description: 'Where', inputSchema: z.object({}), execute: executeFn },
      'where'
    );

    await converted.execute(
      {},
      {
        agentId: 'a',
        runId: 'r',
        signal: new AbortController().signal,
        channelId: '-100',
        topicId: '7',
        conversationId: 'thread:root',
      }
    );

    expect(executeFn.mock.calls[0][1].context).toEqual({
      agentId: 'a',
      runId: 'r',
      channelId: '-100',
      topicId: '7',
      conversationId: 'thread:root',
    });
  });

  it('accepts ai@4 tools that define parameters', () => {
    const converted = fromAISDKTool({ parameters: z.object({ x: z.number() }) }, 'legacy');
    expect(converted.toJSON().parameters.properties).toEqual({ x: { type: 'number' } });
  });

  it('converts jsonSchema() schemas and validates input before execute', async () => {
    const executeFn = vi.fn().mockResolvedValue('ok');
    const schema = jsonSchemaV7<{ city: string }>(
      { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      {
        validate: (value) =>
          typeof (value as { city?: unknown }).city === 'string'
            ? { success: true, value: value as { city: string } }
            : { success: false, error: new Error('city is required') },
      }
    );

    const converted = fromAISDKTool({ inputSchema: schema, execute: executeFn }, 'weather');

    expect(converted.toJSON().parameters).toEqual({
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    });
    await expect(converted.execute({} as never, ctx)).rejects.toThrow('city is required');
    await expect(converted.execute({ city: 'Paris' } as never, ctx)).resolves.toBe('ok');
  });

  it('converts ai@4 jsonSchema() schemas', () => {
    const schema = jsonSchemaV4({ type: 'object', properties: { id: { type: 'number' } } });
    const converted = fromAISDKTool({ parameters: schema }, 'lookup');
    expect(converted.toJSON().parameters.properties).toEqual({ id: { type: 'number' } });
  });

  it('resolves ai@7 tools with a dynamic description and streaming execute', async () => {
    const aiTool = aiToolV7({
      description: () => 'Counts up',
      inputSchema: z.object({ to: z.number() }),
      async *execute({ to }) {
        for (let i = 1; i <= to; i++) yield i;
      },
    });

    const converted = fromAISDKTool(aiTool, 'counter');

    expect(converted.description).toBe('Counts up');
    await expect(converted.execute({ to: 3 } as never, ctx)).resolves.toBe(3);
  });

  it('uses the tool name, then a fallback name', () => {
    expect(fromAISDKTool({ name: 'from_ai', parameters: z.object({}) }).name).toBe('from_ai');
    expect(fromAISDKTool({ parameters: z.object({}) }).name).toBe('unnamed_tool');
    expect(fromAISDKTool({ parameters: z.object({}) }).description).toBe('AI SDK tool');
  });

  it('throws when no schema is defined', () => {
    expect(() => fromAISDKTool({ description: 'no params' })).toThrow(
      'AI SDK tool must have parameters defined'
    );
  });

  it.each<[string, unknown, string]>([
    ['is no schema', 42, 'unsupported input schema'],
    [
      'has no JSON Schema',
      { '~standard': { vendor: 'arktype', validate: () => ({ value: {} }) } },
      'uses a arktype schema without JSON Schema support',
    ],
    [
      'gives its JSON Schema later',
      jsonSchemaV7(Promise.resolve({ type: 'object' as const })),
      'has an asynchronous JSON schema',
    ],
  ])('refuses an input schema that %s', (_what, inputSchema, message) => {
    expect(() => fromAISDKTool({ inputSchema }, 'bad')).toThrow(message);
  });

  describe('with the schema of another library', () => {
    const jsonSchema = { type: 'object', properties: { city: { type: 'string' } } };

    function weatherTool(result: (value: unknown) => unknown) {
      const execute = vi.fn(async () => 'sunny');
      const inputSchema = {
        '~standard': {
          version: 1,
          vendor: 'other',
          validate: result,
          jsonSchema: { input: () => jsonSchema },
        },
      };
      return { execute, converted: fromAISDKTool({ inputSchema, execute }, 'weather') };
    }

    it('shows the model its JSON Schema and runs on the value it parsed', async () => {
      const { converted, execute } = weatherTool(() => ({ value: { city: 'OSLO' } }));
      expect(converted.toJSON().parameters).toMatchObject(jsonSchema);
      await converted.execute({ city: 'oslo' }, ctx);
      expect(execute.mock.calls[0]).toEqual([{ city: 'OSLO' }, expect.anything()]);
    });

    it.each([
      ['at once', <T>(result: T) => result],
      ['later', <T>(result: T) => Promise.resolve(result)],
    ])('does not run on what it refuses %s, and says where', async (_when, answer) => {
      const { converted, execute } = weatherTool(() =>
        answer({
          issues: [
            { message: 'too short', path: ['stops', { key: 0 }, 'city'] },
            { message: 'no date' },
          ],
        })
      );
      await expect(converted.execute({}, ctx)).rejects.toThrow(
        'Invalid arguments for tool "weather": stops.0.city: too short; no date'
      );
      expect(execute).not.toHaveBeenCalled();
    });
  });

  it('takes a plain JSON Schema and a schema made on demand', () => {
    const schema = { type: 'object' as const, properties: { id: { type: 'number' as const } } };
    for (const inputSchema of [schema, () => jsonSchemaV7(schema)]) {
      expect(fromAISDKTool({ inputSchema }, 'lookup').toJSON().parameters).toMatchObject(schema);
    }
  });

  it('throws when executed without an execute function', async () => {
    const converted = fromAISDKTool({ parameters: z.object({}) }, 'no_exec');
    await expect(converted.execute({}, ctx)).rejects.toThrow('has no execute function');
  });
});

describe('toAISDKTool', () => {
  it('exposes the zod schema as inputSchema (ai@5+) and an AI SDK Schema as parameters (ai@4)', () => {
    const cogTool = makeCogitatorTool();
    const aiTool = toAISDKTool(cogTool);
    const expectedJSONSchema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: { input: { type: 'string' }, count: { type: 'number', default: 1 } },
      required: ['input'],
    };

    expect(aiTool.description).toBe('A test tool');
    expect(aiTool.inputSchema).toBe(cogTool.parameters);
    expect(aiTool.parameters.jsonSchema).toEqual(expectedJSONSchema);
    expect(aiTool.parameters['~standard'].jsonSchema.input({ target: 'draft-07' })).toEqual(
      expectedJSONSchema
    );
    expect((aiTool.parameters as unknown as Record<symbol, unknown>)[AI_SDK_SCHEMA]).toBe(true);
    expect((aiTool.parameters as unknown as Record<symbol, unknown>)[AI_SDK_VALIDATOR]).toBe(true);
  });

  it('validates synchronously with the Cogitator schema', () => {
    const { parameters: inputSchema } = toAISDKTool(makeCogitatorTool());

    expect(inputSchema.validate({ input: 'x' })).toEqual({
      success: true,
      value: { input: 'x', count: 1 },
    });
    const invalid = inputSchema.validate({ input: 1 });
    expect(invalid).toMatchObject({ success: false });
    const message = expect.stringMatching(/^input: /) as string;
    expect(inputSchema['~standard'].validate({ input: 1 })).toEqual({ issues: [{ message }] });
    expect(inputSchema['~standard'].validate({ input: 'x' })).toEqual({
      value: { input: 'x', count: 1 },
    });
  });

  it('refuses input it can only check later instead of letting it through', () => {
    const parameters = z.object({ input: z.string().refine(async () => false) });
    const aiTool = toAISDKTool(
      tool({ name: 'late', description: 'Checks later', parameters, execute: vi.fn() })
    );
    expect(aiTool.parameters.validate({ input: 'x' })).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('asynchronous schema') },
    });
  });

  describe('a result with an image', () => {
    const image = { type: 'image' as const, data: 'AQI=', mediaType: 'image/png' as const };
    const output = toolContent({ type: 'text', text: 'Home page' }, image);
    const hooks = toAISDKTool(makeCogitatorTool()) as unknown as {
      toModelOutput: (arg: unknown) => { value: unknown[] };
      experimental_toToolResultContent: (output: unknown) => unknown;
    };

    afterEach(() => {
      vi.restoreAllMocks();
      resetSpecificationVersionCache();
    });

    it('reaches the model of ai@4 as an image', () => {
      expect(hooks.experimental_toToolResultContent(output)).toEqual([
        { type: 'text', text: 'Home page' },
        { type: 'image', data: 'AQI=', mimeType: 'image/png' },
      ]);
    });

    it.each([
      ['5.0.271', { type: 'media', data: 'AQI=', mediaType: 'image/png' }],
      ['7.0.127', { type: 'file', data: { type: 'data', data: 'AQI=' }, mediaType: 'image/png' }],
    ])('reaches the model of an app on ai@%s in its form', (version, part) => {
      const app = mkdtempSync(join(tmpdir(), 'cogitator-ai-sdk-'));
      onTestFinished(() => rmSync(app, { recursive: true, force: true }));
      mkdirSync(join(app, 'node_modules', 'ai'), { recursive: true });
      const manifest = JSON.stringify({ name: 'ai', version });
      writeFileSync(join(app, 'node_modules', 'ai', 'package.json'), manifest);
      vi.spyOn(process, 'cwd').mockReturnValue(app);
      resetSpecificationVersionCache();

      expect(hooks.toModelOutput(output).value).toEqual([
        { type: 'text', text: 'Home page' },
        part,
      ]);
    });
  });

  it('hands the application a toolOutput result whole and the model only its content', async () => {
    const aiTool = toAISDKTool(
      tool({
        name: 'edit',
        description: 'Edits',
        parameters: z.object({}),
        execute: async () =>
          toolOutput({ content: { replacements: 1 }, details: { diff: 'secret diff' } }),
      })
    );
    const output = await aiTool.execute({}, { toolCallId: 'tc1', messages: [] });
    expect(output).toMatchObject({ details: { diff: 'secret diff' } });

    const hooks = aiTool as unknown as {
      toModelOutput: (arg: unknown) => unknown;
      experimental_toToolResultContent: (output: unknown) => unknown;
    };
    expect(hooks.toModelOutput({ toolCallId: 'tc1', input: {}, output })).toEqual({
      type: 'json',
      value: { replacements: 1 },
    });
    expect(hooks.experimental_toToolResultContent(output)).toEqual([
      { type: 'text', text: '{"replacements":1}' },
    ]);
  });

  it('maps AI SDK execute options to a Cogitator tool context', async () => {
    const executeFn = vi.fn().mockResolvedValue('hello');
    const aiTool = toAISDKTool(makeCogitatorTool(executeFn));
    const signal = new AbortController().signal;

    await expect(
      aiTool.execute(
        { input: 'test', count: 1 },
        { toolCallId: 'tc1', messages: [], abortSignal: signal, context: { userId: 'u1', n: 1 } }
      )
    ).resolves.toBe('hello');

    expect(executeFn).toHaveBeenCalledWith(
      { input: 'test', count: 1 },
      {
        agentId: 'ai-sdk',
        runId: 'tc1',
        toolCallId: 'tc1',
        signal,
        threadId: undefined,
        userId: 'u1',
        channelType: undefined,
        channelId: undefined,
        topicId: undefined,
        conversationId: undefined,
      }
    );
  });

  it('passes the channel, topic and conversation of the AI SDK context to the tool', async () => {
    const executeFn = vi.fn().mockResolvedValue('ok');
    const aiTool = toAISDKTool(makeCogitatorTool(executeFn));
    const where = {
      channelType: 'telegram',
      channelId: '-100',
      topicId: '7',
      conversationId: 'thread:root',
    };

    await aiTool.execute(
      { input: 'x', count: 1 },
      { toolCallId: 'tc3', messages: [], context: where }
    );

    expect(executeFn.mock.calls[0][1]).toMatchObject(where);
  });

  it('reads experimental_context and creates a signal when none is provided', async () => {
    const executeFn = vi.fn().mockResolvedValue(null);
    const aiTool = toAISDKTool(makeCogitatorTool(executeFn));

    await aiTool.execute(
      { input: 'x', count: 1 },
      { toolCallId: 'tc2', messages: [], experimental_context: { threadId: 't9' } }
    );

    const context = executeFn.mock.calls[0][1] as ToolContext;
    expect(context.signal).toBeInstanceOf(AbortSignal);
    expect(context.threadId).toBe('t9');
  });

  it('round-trips through fromAISDKTool', async () => {
    const cogTool = makeCogitatorTool(vi.fn(async ({ input }: { input: string }) => input.length));
    const roundTripped = fromAISDKTool(toAISDKTool(cogTool), 'test_tool');

    expect(roundTripped.toJSON()).toEqual(cogTool.toJSON());
    await expect(roundTripped.execute({ input: 'abcd' } as never, ctx)).resolves.toBe(4);
  });
});

describe('batch conversion', () => {
  it('converts a record of AI SDK tools to Cogitator tools', () => {
    const tools = convertToolsFromAISDK({
      add: { description: 'Adds', inputSchema: z.object({ a: z.number() }), execute: vi.fn() },
      sub: { description: 'Subtracts', parameters: z.object({ b: z.number() }), execute: vi.fn() },
    });

    expect(tools.map((t) => t.name)).toEqual(['add', 'sub']);
    expect(convertToolsFromAISDK({})).toHaveLength(0);
  });

  it('converts Cogitator tools to a record of AI SDK tools', () => {
    const result = convertToolsToAISDK([
      tool({ ...makeCogitatorTool(), name: 'tool_a' }),
      tool({ ...makeCogitatorTool(), name: 'tool_b' }),
    ]);

    expect(Object.keys(result)).toEqual(['tool_a', 'tool_b']);
    expect(result.tool_a.description).toBe('A test tool');
    expect(convertToolsToAISDK([])).toEqual({});
  });
});
