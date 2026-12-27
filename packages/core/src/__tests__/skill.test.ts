import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillConfig } from '@cogitator-ai/types';
import { defineSkill, validateSkill, mergeSkillsIntoAgent } from '../skill';
import { Agent } from '../agent';
import { tool } from '../tool';
import { z } from 'zod';

const namedTool = (name: string, description = name) =>
  tool({ name, description, parameters: z.object({}), execute: async () => name });

const searchTool = namedTool('web_search');
const calcTool = namedTool('calculator');

const skill = (extra: Partial<SkillConfig> = {}) =>
  defineSkill({
    name: 'search',
    version: '1.0.0',
    description: 'Search',
    tools: [searchTool],
    ...extra,
  });

describe('validateSkill', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('accepts a skill whose variables are set and whose dependencies resolve', () => {
    vi.stubEnv('COGITATOR_TEST_SKILL_KEY', 'set');
    expect(
      validateSkill(skill({ env: ['COGITATOR_TEST_SKILL_KEY'], dependencies: ['zod'] }))
    ).toEqual({ valid: true, errors: [], warnings: [], missingEnv: [], missingDependencies: [] });
  });

  it.each([
    ['name', ''],
    ['name', '  '],
    ['version', ''],
    ['version', '  '],
  ])('refuses the %s %j', (field, value) => {
    const result = validateSkill(skill({ [field]: value }));
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([`Skill ${field} is required`]);
  });

  it('only warns about a skill without tools', () => {
    const result = validateSkill(skill({ tools: [] }));
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual(['Skill has no tools']);
  });

  it('refuses a skill whose variables are missing, and names them', () => {
    vi.stubEnv('COGITATOR_TEST_SKILL_KEY', '');
    const result = validateSkill(skill({ env: ['COGITATOR_TEST_SKILL_KEY'] }));
    expect(result).toMatchObject({ valid: false, missingEnv: ['COGITATOR_TEST_SKILL_KEY'] });
  });

  it('refuses a skill whose dependencies are missing, and names them', () => {
    const result = validateSkill(
      skill({ dependencies: ['zod', 'definitely-missing-cogitator-dep'] })
    );
    expect(result).toMatchObject({
      valid: false,
      missingDependencies: ['definitely-missing-cogitator-dep'],
    });
  });
});

describe('mergeSkillsIntoAgent', () => {
  it('adds the tools and instructions of each skill in order, the first tool of a name staying', () => {
    const own = namedTool('web_search', 'The one of the agent');
    const email = namedTool('send_email');
    const result = mergeSkillsIntoAgent([own], 'Base.', [
      skill({ instructions: 'Search well.' }),
      skill({ name: 'silent', tools: [calcTool] }),
      skill({ name: 'email', tools: [email], instructions: 'Write politely.' }),
    ]);

    expect(result.tools).toEqual([own, calcTool, email]);
    expect(result.instructions).toBe('Base.\n\nSearch well.\n\nWrite politely.');
  });

  it('merges the instructions of the skills of an agent once, clone after clone', () => {
    const agent = new Agent({
      name: 'original',
      model: 'test/model',
      instructions: 'Base.',
      tools: [calcTool],
      skills: [skill({ instructions: 'Search stuff.' })],
    });

    const twice = agent.clone({ temperature: 0.5 }).clone({ maxTokens: 100 });
    expect(twice.instructions).toBe('Base.\n\nSearch stuff.');
    expect(twice.tools.map((t) => t.name)).toEqual(['calculator', 'web_search']);
    expect(agent.clone({ instructions: 'Other.' }).instructions).toBe('Other.\n\nSearch stuff.');
  });
});
