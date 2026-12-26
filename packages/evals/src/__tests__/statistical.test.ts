import { describe, it, expect } from 'vitest';
import { latency, cost, tokenUsage } from '../metrics/statistical';
import type { EvalCaseResult } from '../metrics/types';

function makeResult(duration: number, usage?: Partial<EvalCaseResult['usage']>): EvalCaseResult {
  return {
    case: { input: 'test' },
    output: 'output',
    duration,
    ...(usage && {
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0, duration, ...usage },
    }),
  };
}

describe('latency', () => {
  it('aggregates durations with their percentiles', () => {
    const durations = [1000, 100, 200, 300, 400, 500, 600, 700, 800, 900];
    const score = latency()(durations.map((duration) => makeResult(duration)));

    expect(score).toMatchObject({ name: 'latency', score: 550, values: durations });
    expect(score.metadata).toMatchObject({ mean: 550, median: 550, p50: 550, min: 100, max: 1000 });
    expect(score.metadata?.p95).toBeCloseTo(955);
    expect(score.metadata?.p99).toBeCloseTo(991);
  });

  it('is 0 without results', () => {
    const score = latency()([]);

    expect(score.score).toBe(0);
    expect(new Set(Object.values(score.metadata ?? {}))).toEqual(new Set([0]));
  });
});

describe('cost', () => {
  it('aggregates what the runs that report usage cost', () => {
    const score = cost()([
      makeResult(100, { cost: 0.01 }),
      makeResult(200),
      makeResult(300, { cost: 0.02 }),
      makeResult(300, { cost: 0.06 }),
    ]);

    expect(score).toMatchObject({ name: 'cost', values: [0.01, 0.02, 0.06] });
    expect(score.score).toBeCloseTo(0.03, 10);
    expect(score.metadata).toMatchObject({ median: 0.02, min: 0.01, max: 0.06 });
    expect(score.metadata?.total).toBeCloseTo(0.09, 10);
    expect(score.metadata?.mean).toBeCloseTo(0.03, 10);
  });
});

describe('tokenUsage', () => {
  it('aggregates the tokens of the runs that report usage', () => {
    const score = tokenUsage()([
      makeResult(100, { inputTokens: 100, outputTokens: 50, totalTokens: 150 }),
      makeResult(200),
      makeResult(300, { inputTokens: 300, outputTokens: 250, totalTokens: 550 }),
    ]);

    expect(score).toMatchObject({ name: 'tokenUsage', score: 350, values: [150, 550] });
    expect(score.metadata).toMatchObject({
      totalInput: 400,
      totalOutput: 300,
      totalTokens: 700,
      meanInput: 200,
      meanOutput: 150,
    });
  });
});

it.each([
  ['cost', cost],
  ['tokenUsage', tokenUsage],
])('%s is 0 when no run reports usage', (_, create) => {
  const score = create()([makeResult(100), makeResult(200)]);

  expect(score.score).toBe(0);
  expect(new Set(Object.values(score.metadata ?? {}))).toEqual(new Set([0]));
});
