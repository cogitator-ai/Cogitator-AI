import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { Agent, memoryAgentId } from '../agent';
import { defineSkill } from '../skill';
import { tool } from '../tool';
import { builtinTools } from '../tools/index';

vi.mock('nanoid', async (importOriginal) => {
  const actual = await importOriginal<typeof import('nanoid')>();
  return { ...actual, nanoid: vi.fn(actual.nanoid) };
});

const echo = (name: string) =>
  tool({
    name,
    description: 'Says it again',
    parameters: z.object({ text: z.string() }),
    execute: async ({ text }) => text,
  });
const base = { name: 'test-agent', model: 'ollama/llama3.1:8b', instructions: 'Help.' };

describe('Agent', () => {
  beforeEach(() => vi.mocked(nanoid).mockClear());
  afterEach(() => vi.restoreAllMocks());

  it('generates its id on first read, not in the constructor', () => {
    const agent = new Agent(base);
    expect(nanoid).not.toHaveBeenCalled();

    expect(agent.id).toMatch(/^agent_/);
    expect(agent.id).toBe(agent.id);
    expect(nanoid).toHaveBeenCalledTimes(1);
    expect(new Agent(base).id).not.toBe(agent.id);
    expect(new Agent({ ...base, id: 'fixed' }).id).toBe('fixed');
  });

  it('keeps its memory under its id, or its name, which every new instance shares', () => {
    expect(memoryAgentId(new Agent({ ...base, id: 'fixed' }))).toBe('fixed');
    expect(memoryAgentId(new Agent(base))).toBe('test-agent');
  });

  it('runs at 0.7 for ten iterations unless told, the timeout left to the runtime', () => {
    expect(new Agent(base).config).toEqual({ ...base, temperature: 0.7, maxIterations: 10 });
    expect(new Agent({ ...base, temperature: 0, maxIterations: 5 }).config).toMatchObject({
      temperature: 0,
      maxIterations: 5,
    });
  });

  it('clones itself under a new id with overrides, leaving the original alone', () => {
    const original = new Agent({ ...base, id: 'fixed', temperature: 0.5 });

    const cloned = original.clone({ name: 'cloned', temperature: 0.9 });

    expect(cloned.id).not.toBe('fixed');
    expect(cloned.config).toEqual({
      ...original.config,
      id: undefined,
      name: 'cloned',
      temperature: 0.9,
    });
    expect(original.config).toMatchObject({ id: 'fixed', name: 'test-agent', temperature: 0.5 });
  });

  it('merges a skill once, however often it is cloned', () => {
    const skill = defineSkill({
      name: 'citations',
      version: '1.0.0',
      description: 'Cites sources',
      tools: [echo('cite')],
      instructions: 'Cite every source.',
    });
    const cloned = new Agent({ ...base, tools: [echo('search')], skills: [skill] })
      .clone({})
      .clone({ name: 'again' });

    expect(cloned.tools.map((each) => each.name)).toEqual(['search', 'cite']);
    expect(cloned.instructions.split('Cite every source.')).toHaveLength(2);
    expect(cloned.clone({ skills: [] }).instructions).toBe('Help.');
  });

  it.each([
    ['nothing at all', null, 'skills[0] is not a skill'],
    ['a skill without a version', { name: 'x', tools: [] }, 'made with defineSkill()'],
  ])('refuses %s among its skills', (_name, skill, message) => {
    expect(() => new Agent({ ...base, skills: [skill as never] })).toThrow(message);
  });

  it('takes the built-in tools as they are exported', () => {
    const agent = new Agent({ name: 'toolbox', instructions: 'x', tools: builtinTools });

    expect(agent.tools.map((t) => t.name)).toContain('calculator');
  });
});
