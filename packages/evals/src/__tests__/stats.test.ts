import { describe, it, expect } from 'vitest';
import { percentile, mean, median, stdDev, aggregate, pairedTTest, mcnemarsTest } from '../stats';

describe('percentiles', () => {
  it('interpolates between the values, in any order, and leaves them as they are', () => {
    const values = [5, 3, 1, 4, 2];

    expect([0, 0.25, 0.5, 0.95, 1].map((p) => percentile(values, p))).toEqual([1, 2, 3, 4.8, 5]);
    expect(percentile([42], 0.99)).toBe(42);
    expect(median([10, 9, 100, 1])).toBe(9.5);
    expect(values).toEqual([5, 3, 1, 4, 2]);
  });

  it('computes the sample standard deviation', () => {
    expect(stdDev([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2.13809, 5);
    expect(stdDev([5])).toBe(0);
  });

  it('aggregates every figure of the values', () => {
    const result = aggregate([10, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

    expect(result).toMatchObject({ mean: 5.5, median: 5.5, min: 1, max: 10, p50: 5.5 });
    expect(result.stdDev).toBeCloseTo(3.02765, 5);
    expect(result.p95).toBeCloseTo(9.55, 10);
    expect(result.p99).toBeCloseTo(9.91, 10);
  });

  it('is 0 without values, never NaN', () => {
    expect([mean([]), percentile([], 0.5), stdDev([])]).toEqual([0, 0, 0]);
    expect(new Set(Object.values(aggregate([])))).toEqual(new Set([0]));
  });
});

describe('paired t-test', () => {
  it.each([
    {
      verdict: 'a clear difference',
      a: [85, 90, 78, 92, 88, 95, 82, 91],
      b: [80, 85, 79, 90, 84, 88, 76, 85],
      expected: { t: 4.614622, df: 7, p: 0.0024416, ci: [2.072215, 6.427785], significant: true },
    },
    {
      verdict: 'one just short of significant',
      a: [85, 90, 78, 92, 88],
      b: [80, 85, 79, 90, 84],
      expected: { t: 2.631174, df: 4, p: 0.0581147, ci: [-0.165634, 6.165634], significant: false },
    },
    {
      verdict: 'no difference to speak of',
      a: [50, 51, 49, 50, 51],
      b: [50, 50, 50, 51, 49],
      expected: { t: 0.342997, df: 4, p: 0.7488685, ci: [-1.418932, 1.818932], significant: false },
    },
  ])('gives the published figures for $verdict, both ways round', ({ a, b, expected }) => {
    const result = pairedTTest(a, b);
    const swapped = pairedTTest(b, a);

    expect(result.tStatistic).toBeCloseTo(expected.t, 5);
    expect(result.degreesOfFreedom).toBe(expected.df);
    expect(result.pValue).toBeCloseTo(expected.p, 6);
    expect(result.confidenceInterval[0]).toBeCloseTo(expected.ci[0], 5);
    expect(result.confidenceInterval[1]).toBeCloseTo(expected.ci[1], 5);
    expect(result.significant).toBe(expected.significant);
    expect(swapped.pValue).toBeCloseTo(expected.p, 6);
    expect(swapped.tStatistic).toBeCloseTo(-expected.t, 5);
  });

  it('is certain of a constant difference, with its sign, and of none', () => {
    expect(pairedTTest([1, 1, 1], [2, 2, 2])).toMatchObject({
      tStatistic: -Infinity,
      pValue: 0,
      significant: true,
      confidenceInterval: [-1, -1],
    });
    expect(pairedTTest([2, 2, 2], [1, 1, 1]).tStatistic).toBe(Infinity);
    expect(pairedTTest([10, 20], [10, 20])).toMatchObject({
      tStatistic: 0,
      pValue: 1,
      significant: false,
      confidenceInterval: [0, 0],
    });
  });

  it('refuses samples that do not pair up or fewer than 2', () => {
    expect(() => pairedTTest([1, 2, 3], [1, 2])).toThrow('equal length');
    expect(() => pairedTTest([1], [2])).toThrow('at least 2');
  });
});

describe('McNemar test', () => {
  it.each([
    [20, 5, 7.84, 0.0051103, true],
    [5, 20, 7.84, 0.0051103, true],
    [10, 8, 1 / 18, 0.8136637, false],
    [100, 10, 7921 / 110, 0, true],
    [1, 0, 0, 1, false],
    [15, 15, 0, 1, false],
    [0, 0, 0, 1, false],
  ])('of %i and %i discordant pairs', (b, c, chiSquare, pValue, significant) => {
    const result = mcnemarsTest(b, c);

    expect(result.chiSquare).toBeCloseTo(chiSquare, 10);
    expect(result.pValue).toBeCloseTo(pValue, 6);
    expect(result.significant).toBe(significant);
  });
});
