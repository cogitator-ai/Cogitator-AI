import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { threshold, noRegression, assertion, maxErrorRate } from '../assertions';
import type { AggregatedMetric } from '../assertions';

function scored(name: string, mean: number, more: Partial<AggregatedMetric> = {}) {
  const metric: AggregatedMetric = {
    name,
    mean,
    median: mean,
    min: mean,
    max: mean,
    stdDev: 0,
    p50: mean,
    p95: mean,
    p99: mean,
    ...more,
  };
  return { [name]: metric };
}

const stats = { total: 100, duration: 5000, cost: 0.5 };

const LOWER_IS_BETTER = [
  'latency',
  'latencyMs',
  'cost',
  'costUsd',
  'tokenUsage',
  'responseDuration',
  'apiLatency',
];

describe('threshold', () => {
  it('passes a metric at or above the value and fails one below it', () => {
    const check = threshold('accuracy', 0.8);

    expect(check(scored('accuracy', 0.8), stats)).toEqual({
      name: 'threshold(accuracy)',
      passed: true,
      message: 'accuracy = 0.8 >= 0.8',
      actual: 0.8,
      expected: 0.8,
    });
    expect(check(scored('accuracy', 0.79), stats)).toEqual({
      name: 'threshold(accuracy)',
      passed: false,
      message: 'accuracy = 0.79, expected >= 0.8',
      actual: 0.79,
      expected: 0.8,
    });
  });

  it('holds times, costs and token counts to at most the value', () => {
    for (const name of LOWER_IS_BETTER) {
      expect(threshold(name, 200)(scored(name, 200), stats).passed, name).toBe(true);
      expect(threshold(name, 200)(scored(name, 201), stats)).toMatchObject({
        passed: false,
        message: `${name} = 201, expected <= 200`,
      });
    }
  });

  it('reads a field of the metric by its path, in the direction of the metric', () => {
    const run = scored('latency', 150, { p95: 250 });

    expect(threshold('latency.p95', 300)(run, stats)).toMatchObject({ passed: true, actual: 250 });
    expect(threshold('latency.p95', 200)(run, stats)).toMatchObject({ passed: false, actual: 250 });
  });

  it.each(['missing', 'accuracy.p42', 'accuracy.name'])(
    'fails for %s, which the run does not have',
    (name) => {
      expect(threshold(name, 0)(scored('accuracy', 1), stats)).toMatchObject({
        passed: false,
        message: `Metric '${name}' not found in aggregated results`,
      });
    }
  );

  it('fails a mean that is not a number, whichever way is better', () => {
    expect(threshold('latency', 100)(scored('latency', Number.NaN), stats)).toMatchObject({
      passed: false,
      message: 'latency = NaN is not a finite number',
    });
    expect(threshold('m', 0)(scored('m', Number.NaN, { count: 0 }), stats)).toMatchObject({
      passed: false,
      message: 'm has no scored cases: every case errored or none reported what it measures',
    });
  });
});

describe('noRegression', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evals-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function baseline(content: unknown): string {
    const filePath = path.join(tmpDir, 'baseline.json');
    fs.writeFileSync(filePath, typeof content === 'string' ? content : JSON.stringify(content));
    return filePath;
  }

  it('allows a drop of 5% by default, or the tolerance given', () => {
    const file = baseline({ accuracy: 1 });

    expect(noRegression(file)(scored('accuracy', 0.95), stats).passed).toBe(true);
    expect(noRegression(file)(scored('accuracy', 0.94), stats)).toMatchObject({
      passed: false,
      message: "Regression in 'accuracy': 0.94 < 0.95 (baseline 1, tolerance 5%)",
      actual: 0.94,
      expected: 0.95,
    });
    const tolerant = noRegression(file, { tolerance: 0.2 });
    expect(tolerant(scored('accuracy', 0.8), stats).passed).toBe(true);
    expect(tolerant(scored('accuracy', 0.79), stats).passed).toBe(false);
  });

  it('takes a rise of times, costs and token counts for the regression, not a fall', () => {
    for (const name of LOWER_IS_BETTER) {
      const check = noRegression(baseline({ [name]: 200 }));

      expect(check(scored(name, 100), stats).passed, name).toBe(true);
      expect(check(scored(name, 210), stats).passed, name).toBe(true);
      expect(check(scored(name, 211), stats)).toMatchObject({ passed: false, expected: 210 });
    }
  });

  it('checks every metric of the baseline the run has, whatever their order', () => {
    const check = noRegression(baseline({ gone: 1, fine: 0.5, worse: 0.9 }));
    const run = { ...scored('fine', 0.5), ...scored('worse', 0.1) };

    expect(check(run, stats)).toMatchObject({
      passed: false,
      message: expect.stringContaining("Regression in 'worse'") as string,
    });
    expect(check({ ...run, ...scored('worse', 0.9) }, stats).passed).toBe(true);
  });

  it('fails when the run has no metric of the baseline', () => {
    const result = noRegression(baseline({ accuracy: 0.9 }))(scored('latency', 100), stats);

    expect(result.passed).toBe(false);
    expect(result.message).toContain('No baseline metrics');
  });

  it.each([
    ['missing', undefined],
    ['not JSON', '{oops'],
    ['a list', [0.9]],
    ['null', 'null'],
  ])('fails naming the file when it is %s', (_, content) => {
    const file = content === undefined ? path.join(tmpDir, 'nonexistent.json') : baseline(content);

    expect(noRegression(file)(scored('accuracy', 1), stats)).toEqual({
      name: 'noRegression',
      passed: false,
      message: `Failed to read baseline file: ${file}`,
    });
  });

  it('fails on a value that is not a number, in the run or in the baseline', () => {
    const check = noRegression(baseline({ accuracy: 0.9 }));

    expect(check(scored('accuracy', Number.NaN), stats)).toMatchObject({
      passed: false,
      message: "'accuracy' = NaN is not a finite number (baseline 0.9)",
    });
    expect(check(scored('accuracy', Number.NaN, { count: 0 }), stats)).toMatchObject({
      passed: false,
      message:
        "'accuracy' has no scored cases, every case errored or none reported what it measures (baseline 0.9)",
    });
    expect(noRegression(baseline({ accuracy: null }))(scored('accuracy', 1), stats)).toMatchObject({
      passed: false,
      message: "Baseline value of 'accuracy' is null, not a finite number: save a new baseline",
    });
  });
});

describe('maxErrorRate', () => {
  it('allows at most the rate of errored cases', () => {
    const check = maxErrorRate(0.1);

    expect(check({}, { ...stats, errors: 10 })).toEqual({
      name: 'maxErrorRate(0.1)',
      passed: true,
      message: '10 of 100 cases errored, at most 10% allowed',
      actual: 0.1,
      expected: 0.1,
    });
    expect(check({}, { ...stats, errors: 11 })).toMatchObject({
      passed: false,
      message: '11 of 100 cases errored (11%), expected at most 10%',
    });
    expect(check({}, { ...stats, total: 0 }).passed).toBe(true);
  });

  it.each([-0.1, 1.1, Number.NaN])('refuses a rate of %s', (rate) => {
    expect(() => maxErrorRate(rate)).toThrow('maxErrorRate takes a rate from 0 to 1');
  });
});

describe('assertion (custom)', () => {
  it('passes or fails by its check of the aggregated metrics and the stats', () => {
    const aggregated = scored('accuracy', 1);
    const check = vi.fn(() => true);

    expect(assertion({ name: 'mine', check })(aggregated, stats)).toEqual({
      name: 'mine',
      passed: true,
      message: "Custom assertion 'mine' passed",
    });
    expect(check).toHaveBeenCalledWith(aggregated, stats);
    expect(assertion({ name: 'mine', check: () => false })({}, stats)).toEqual({
      name: 'mine',
      passed: false,
      message: "Custom assertion 'mine' failed",
    });
    expect(
      assertion({ name: 'mine', check: () => false, message: 'Too slow' })({}, stats).message
    ).toBe('Too slow');
  });

  it('fails with the error of a check that throws', () => {
    const check = () => {
      throw new Error('check blew up');
    };

    expect(assertion({ name: 'broken', check })({}, stats)).toEqual({
      name: 'broken',
      passed: false,
      message: "Custom assertion 'broken' threw: check blew up",
    });
  });
});
