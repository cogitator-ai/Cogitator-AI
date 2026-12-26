import { describe, it, expect } from 'vitest';
import {
  EvalCaseSchema,
  EvalSuiteConfigSchema,
  JudgeConfigSchema,
  EvalComparisonConfigSchema,
} from '../schema';

describe('EvalCaseSchema', () => {
  it('keeps every field of a case', () => {
    const full = {
      input: 'What is 2+2?',
      expected: '4',
      context: { topic: 'math' },
      metadata: { version: 1 },
      turns: ['and then?'],
      expectedToolCalls: [{ name: 'search', arguments: { q: 'x' } }, { name: 'answer' }],
      expectedPassages: ['doc:0', 'some text'],
    };

    expect(EvalCaseSchema.parse(full)).toEqual(full);
    expect(EvalCaseSchema.parse({ input: '' })).toEqual({ input: '' });
  });

  it.each([
    ['input', { expected: '4' }],
    ['input', { input: 42 }],
    ['turns', { input: 'x', turns: 'more' }],
    ['expectedToolCalls.0.name', { input: 'x', expectedToolCalls: [{ name: '' }] }],
    [
      'expectedToolCalls.0.arguments',
      { input: 'x', expectedToolCalls: [{ name: 'a', arguments: [] }] },
    ],
    ['expectedPassages.0', { input: 'x', expectedPassages: [''] }],
  ])('refuses a malformed %s', (path, value) => {
    const issues = EvalCaseSchema.safeParse(value).error?.issues ?? [];
    expect(issues.map((issue) => issue.path.join('.'))).toEqual([path]);
  });
});

describe('run settings', () => {
  const defaults = { concurrency: 5, timeout: 30_000, retries: 0, trials: 1 };

  it('have the documented defaults', () => {
    expect(EvalSuiteConfigSchema.parse({})).toEqual(defaults);
    expect(EvalComparisonConfigSchema.parse({})).toEqual({ ...defaults, alpha: 0.05, test: 't' });
    expect(JudgeConfigSchema.parse({ model: 'judge' })).toEqual({ model: 'judge', temperature: 0 });
  });

  it.each([
    { concurrency: 0 },
    { timeout: 999 },
    { retries: -1 },
    { retries: 11 },
    { trials: 0 },
    { trials: 1.5 },
  ])('refuse %o for a suite and for a comparison', (settings) => {
    expect(EvalSuiteConfigSchema.safeParse(settings).success).toBe(false);
    expect(EvalComparisonConfigSchema.safeParse(settings).success).toBe(false);
  });

  it.each([
    {},
    { model: 'm', samples: 0 },
    { model: 'm', samples: 1.5 },
    { model: 'm', concurrency: 0 },
    { model: 'm', cogitator: { run: 'not a function' } },
    { model: 'm', cache: { get: () => undefined } },
  ])('refuse the judge %o', (judge) => {
    expect(JudgeConfigSchema.safeParse(judge).success).toBe(false);
  });
});
