import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ToolConfig } from '@cogitator-ai/types';
import { Cogitator } from '../cogitator';
import { tool, toolToSchema, withParsedArguments } from '../tool';
import { createToolContext } from './helpers/tool-context';

const parameters = z.object({ count: z.string().transform((value) => Number(value)) });

const full: Required<ToolConfig<{ count: number }, number>> = {
  name: 'double',
  title: 'Double',
  description: 'Doubles a number',
  category: 'math',
  tags: ['math'],
  parameters,
  outputSchema: z.number(),
  annotations: { idempotentHint: true },
  execute: async ({ count }) => count * 2,
  sideEffects: ['network'],
  requiresApproval: ({ count }) => count > 100,
  access: { kind: 'read', paths: () => ['/a'] },
  mcp: { server: 'math', tool: 'double' },
  app: {
    resourceUri: 'ui://double',
    read: async () => ({ uri: 'ui://double', mimeType: 'text/html', html: '<p>2</p>' }),
  },
  timeout: 5000,
  sandbox: { type: 'native' },
  maxResultLength: 50,
  providerTypes: { anthropic: 'double_1' },
  deferred: true,
  isConcurrencySafe: () => true,
  lockKeys: ({ count }) => [`n${count}`],
  background: { afterMs: 1000 },
  presentation: { label: 'Doubling' },
  onInputStart: () => undefined,
  onInputDelta: () => undefined,
  onInputAvailable: () => undefined,
  onInputAbandoned: () => undefined,
};

describe('tool()', () => {
  it('keeps every field of its config', () => {
    const { toJSON, ...fields } = tool(full);

    expect(fields).toEqual(full);
    expect(toJSON.call(tool(full))).toEqual(toolToSchema(tool(full)));
  });

  it('keeps every field when its arguments are parsed already, all but the schema', async () => {
    const calls: string[] = [];
    const events = [
      'onInputStart',
      'onInputDelta',
      'onInputAvailable',
      'onInputAbandoned',
    ] as const;
    const noted = Object.fromEntries(events.map((name) => [name, () => calls.push(name)]));
    const parsed = withParsedArguments(tool({ ...full, ...noted }));

    expect(Object.keys(parsed).sort()).toEqual(Object.keys(tool(full)).sort());
    expect(parsed).toMatchObject(
      Object.fromEntries(
        Object.entries(full).filter(
          ([name, value]) =>
            name !== 'parameters' && (typeof value !== 'function' || name === 'requiresApproval')
        )
      )
    );
    expect(parsed.toJSON()).toEqual(tool(full).toJSON());
    expect(await parsed.execute({ count: 21 }, createToolContext())).toBe(42);
    expect(parsed.lockKeys?.({ count: 7 }, createToolContext())).toEqual(['n7']);
    for (const name of events) (parsed[name] as (event: unknown) => void)({});
    expect(calls).toEqual(events);
  });

  it('runs parsed arguments through invokeTool without parsing them again', async () => {
    const cogitator = new Cogitator();
    const double = tool({
      name: 'double',
      description: 'Doubles',
      parameters,
      execute: full.execute,
    });

    const parsed = await cogitator.invokeTool(withParsedArguments(double), { count: 21 });
    const again = await cogitator.invokeTool(double, { count: 21 });

    expect(parsed).toMatchObject({ result: 42 });
    expect(parsed.error).toBeUndefined();
    expect(again.error).toContain('Invalid arguments');
    await cogitator.close();
  });
});

describe('toolToSchema()', () => {
  afterEach(() => vi.restoreAllMocks());

  const schemaOf = (shape: z.ZodType) =>
    toolToSchema(
      tool({ name: 'search', description: 'Searches', parameters: shape, execute: async () => [] })
    );

  it('describes the arguments as the model writes them, before defaults and transforms', () => {
    expect(
      schemaOf(
        z.object({
          query: z.string().describe('The search query'),
          limit: z.number().default(10),
          since: z.string().transform((value) => new Date(value)),
          user: z.object({ name: z.string(), age: z.number().optional() }),
          tags: z.array(z.string()).optional(),
        })
      )
    ).toEqual({
      name: 'search',
      description: 'Searches',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The search query' },
          limit: { type: 'number', default: 10 },
          since: { type: 'string' },
          user: {
            type: 'object',
            properties: { name: { type: 'string' }, age: { type: 'number' } },
            required: ['name'],
          },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['query', 'since', 'user'],
      },
    });
  });

  it('takes a JSON Schema as it is, and a value JSON Schema cannot name as anything', () => {
    const jsonSchema = { type: 'object', properties: { q: { type: 'string' } } };

    expect(schemaOf(jsonSchema as unknown as z.ZodType).parameters).toEqual(jsonSchema);
    expect(schemaOf(z.object({ when: z.date() })).parameters.properties).toEqual({ when: {} });
  });
});
