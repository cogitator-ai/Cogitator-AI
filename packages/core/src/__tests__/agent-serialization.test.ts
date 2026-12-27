import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AgentConfig, SerializedAgentConfig } from '@cogitator-ai/types';
import { Agent, AgentDeserializationError } from '../agent';
import { ToolRegistry } from '../registry';
import { tool } from '../tool';

const named = (name: string) =>
  tool({
    name,
    description: `Test tool: ${name}`,
    parameters: z.object({ input: z.string() }),
    execute: async ({ input }) => input,
  });
const calc = named('calculator');
const search = named('search');

const full = {
  model: 'anthropic/claude-opus-4-5',
  provider: 'anthropic',
  fallbackModels: ['openai/gpt-4o', { model: 'steady', provider: 'backup' }],
  instructions: 'Be helpful and use tools.',
  description: 'Test description',
  temperature: 0.8,
  topP: 0.95,
  maxTokens: 4000,
  stopSequences: ['###'],
  responseFormat: { type: 'json' },
  reasoning: { effort: 'high', summary: true },
  maxIterations: 8,
  onIterationLimit: 'stop',
  timeout: 90_000,
  timeouts: { stepMs: 30_000 },
  completionWindow: '8h',
  todos: false,
  deferredTools: ['search'],
  permissions: {
    mode: 'plan',
    allow: ['Read'],
    ask: ['Write'],
    deny: ['Bash(git push *)'],
    inherited: [
      {
        root: '/base',
        cwd: '/base/src',
        allow: ['Read'],
        ask: ['Edit'],
        deny: ['Read(/private/**)'],
      },
      { root: '/other', cwd: '/other' },
    ],
  },
  budget: { maxCostUsd: 5 },
} satisfies Required<Omit<SerializedAgentConfig, 'tools'>> & Partial<AgentConfig>;

const throughJson = (agent: Agent) =>
  JSON.parse(JSON.stringify(agent.serialize())) as ReturnType<Agent['serialize']>;

describe('a serialized agent', () => {
  it('comes back from JSON with every field, its tools found by name', () => {
    const registry = new ToolRegistry();
    registry.registerMany([calc, search]);
    const original = new Agent({ id: 'a1', name: 'full', ...full, tools: [calc, search] });

    const snapshot = throughJson(original);
    const restored = Agent.deserialize(snapshot, { toolRegistry: registry });

    expect(snapshot).toEqual({
      version: '1.0.0',
      id: 'a1',
      name: 'full',
      config: { ...full, tools: ['calculator', 'search'] },
      metadata: { serializedAt: expect.any(String) as unknown },
    });
    expect(restored.config).toEqual(original.config);
    expect(restored.tools).toEqual([calc, search]);
    expect(Agent.deserialize(snapshot, { tools: [search, calc] }).tools).toEqual([calc, search]);
  });

  it('comes back without a model or tools, and runs on llm.defaultModel', () => {
    const original = new Agent({ id: 'bare', name: 'bare', instructions: 'Hi' });

    const restored = Agent.deserialize(throughJson(original));

    expect(restored.model).toBeUndefined();
    expect(restored.config).toMatchObject({ ...original.config, tools: [] });
  });

  it('does not share its permissions with the agent', () => {
    const agent = new Agent({ name: 'a', ...full });

    const { permissions } = agent.serialize().config;

    (permissions!.inherited![0].deny as string[]).length = 0;
    (permissions!.deny as string[]).length = 0;
    expect(agent.config.permissions).toEqual(full.permissions);
  });

  it('takes overrides over what was saved', () => {
    const restored = Agent.deserialize(new Agent({ name: 'original', ...full }).serialize(), {
      overrides: { model: 'openai/gpt-4o', temperature: 0.1 },
    });

    expect(restored.config).toMatchObject({
      name: 'original',
      model: 'openai/gpt-4o',
      temperature: 0.1,
      topP: 0.95,
    });
  });

  it('asks for the Zod schema of its answers back, which JSON cannot carry', () => {
    const responseFormat = {
      type: 'json_schema' as const,
      schema: z.object({ ok: z.boolean() }).describe('verdict'),
    };
    const snapshot = throughJson(new Agent({ name: 'judge', instructions: 'x', responseFormat }));

    expect(snapshot.config.responseFormat).toEqual({ type: 'json_schema', schemaName: 'verdict' });
    expect(() => Agent.deserialize(snapshot)).toThrow('JSON schema "verdict"');
    expect(
      Agent.deserialize(snapshot, { overrides: { responseFormat } }).config.responseFormat
    ).toBe(responseFormat);
  });

  it.each([
    ['a registry', { toolRegistry: new ToolRegistry() }],
    ['a list', { tools: [search] }],
    ['nothing', {}],
  ])('is refused when %s lacks one of its tools', (_name, options) => {
    const snapshot = new Agent({ name: 'a', instructions: 'x', tools: [calc] }).serialize();

    expect(() => Agent.deserialize(snapshot, options)).toThrow(AgentDeserializationError);
    expect(() => Agent.deserialize(snapshot, options)).toThrow('Tool "calculator" not found');
  });
});

describe('validateSnapshot', () => {
  const minimal = {
    version: '1.0.0',
    id: 'x',
    name: 'y',
    config: { instructions: 'i', tools: [] },
  };

  it('takes the least a snapshot needs', () => {
    expect(Agent.validateSnapshot(minimal)).toBe(true);
  });

  it.each([
    ['null', null],
    ['text', 'snapshot'],
    ['another version', { ...minimal, version: '2.0.0' }],
    ['no id', { ...minimal, id: undefined }],
    ['no name', { ...minimal, name: undefined }],
    ['no config', { ...minimal, config: undefined }],
    ['no instructions', { ...minimal, config: { tools: [] } }],
    ['no tools', { ...minimal, config: { instructions: 'i' } }],
    ['a tool that is no name', { ...minimal, config: { instructions: 'i', tools: ['a', 42] } }],
    ['a model that is no name', { ...minimal, config: { ...minimal.config, model: 42 } }],
    ['a provider that is no name', { ...minimal, config: { ...minimal.config, provider: 42 } }],
  ])('refuses %s', (_name, snapshot) => {
    expect(Agent.validateSnapshot(snapshot)).toBe(false);
    expect(() => Agent.deserialize(snapshot as never)).toThrow('Invalid snapshot format');
  });
});
