import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ABTest, ABTestResults } from '@cogitator-ai/types';
import { ABTestingFramework } from '../learning/ab-testing';
import { InMemoryABTestStore } from '../learning/prompt-stores';

const DAY = 24 * 60 * 60 * 1000;

function resultsOf(scores: number[]): ABTestResults {
  return {
    sampleSize: scores.length,
    successRate: 0,
    avgScore: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0,
    avgLatency: 0,
    totalCost: 0,
    scores,
  };
}

function abTest(control: number[], treatment: number[], overrides: Partial<ABTest> = {}): ABTest {
  return {
    id: 't1',
    agentId: 'a1',
    name: 'test',
    status: 'running',
    controlInstructions: 'old',
    treatmentInstructions: 'new',
    treatmentAllocation: 0.5,
    minSampleSize: 2,
    maxDuration: DAY,
    confidenceLevel: 0.95,
    metricToOptimize: 'score',
    controlResults: resultsOf(control),
    treatmentResults: resultsOf(treatment),
    createdAt: new Date(0),
    ...overrides,
  };
}

describe('ABTestingFramework', () => {
  let store: InMemoryABTestStore;
  let framework: ABTestingFramework;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    store = new InMemoryABTestStore();
    framework = new ABTestingFramework({ store, defaultMinSampleSize: 3 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const create = (overrides: { minSampleSize?: number; maxDuration?: number } = {}) =>
    framework.createTest({
      agentId: 'a1',
      name: 'shorter',
      controlInstructions: 'old',
      treatmentInstructions: 'new',
      ...overrides,
    });
  const record = async (id: string, control: number[], treatment: number[]) => {
    for (const score of control) await framework.recordResult(id, 'control', score, 100, 0.01);
    for (const score of treatment) await framework.recordResult(id, 'treatment', score, 200, 0.02);
  };

  describe('analyzeResults', () => {
    const low = [0.4, 0.5, 0.45, 0.55, 0.5, 0.4, 0.5, 0.45, 0.55, 0.5];
    const high = low.map((score) => score + 0.4);

    it.each([
      ['the treatment when it is clearly better', low, high, 'treatment'],
      ['the control when the treatment is clearly worse', high, low, 'control'],
      ['nobody when both did the same', low, low, null],
      [
        'nobody when chance explains the difference',
        [0, 1, 0.2, 0.8, 0.5],
        [0.1, 1, 0.3, 0.9, 0.4],
        null,
      ],
      ['nobody after one run each', [0.1], [0.9], null],
      [
        'the better one when every run of each did the same',
        Array(5).fill(0),
        Array(5).fill(1),
        'treatment',
      ],
      ['nobody after two such runs each', [0, 0], [1, 1], null],
      ['nobody when all runs did the same', Array(7).fill(0.7), Array(9).fill(0.7), null],
      ['nobody when one variant hardly ran', low, [0.9], null],
      ['nobody without runs', [], [], null],
    ])('names as the winner %s', (_, control, treatment, winner) => {
      const outcome = framework.analyzeResults(abTest(control, treatment));

      expect(outcome.winner).toBe(winner);
      expect(outcome.isSignificant).toBe(winner !== null);
    });

    it('gives the size of the effect in standard deviations and an interval around it', () => {
      const control = [2, 4, 6];
      const treatment = [5, 7, 9, 11];

      const outcome = framework.analyzeResults(abTest(control, treatment));

      const pooledDeviation = Math.sqrt((8 + 20) / 5);
      expect(outcome.effectSize).toBeCloseTo(4 / pooledDeviation);
      const [low, high] = outcome.confidenceInterval;
      expect((low + high) / 2).toBeCloseTo(4);
      expect(low).toBeLessThan(high);
    });

    it("agrees with the textbook on Student's sleep data", () => {
      const outcome = framework.analyzeResults(
        abTest(
          [0.7, -1.6, -0.2, -1.2, -0.1, 3.4, 3.7, 0.8, 0, 2],
          [1.9, 0.8, 1.1, 0.1, -0.1, 4.4, 5.5, 1.6, 4.6, 3.4]
        )
      );

      expect(outcome.pValue).toBeCloseTo(0.07939, 4);
      expect(outcome.confidenceInterval[0]).toBeCloseTo(-0.2055, 3);
      expect(outcome.confidenceInterval[1]).toBeCloseTo(3.3655, 3);
      expect(outcome.winner).toBeNull();
    });

    it('gives a wider interval for more confidence', () => {
      const widthAt = (confidenceLevel: number) => {
        const { confidenceInterval } = framework.analyzeResults(
          abTest(low, high, { confidenceLevel })
        );
        return confidenceInterval[1] - confidenceInterval[0];
      };

      expect(widthAt(0.99)).toBeGreaterThan(widthAt(0.95));
    });

    it('asks for more evidence at a higher confidence level', () => {
      const control = [0.1, 0.5, 0.3, 0.7, 0.4];
      const treatment = control.map((score) => score + 0.45);

      expect(
        framework.analyzeResults(abTest(control, treatment, { confidenceLevel: 0.9 })).winner
      ).toBe('treatment');
      expect(
        framework.analyzeResults(abTest(control, treatment, { confidenceLevel: 0.9999 })).winner
      ).toBeNull();
    });

    it('stays finite with thousands of runs', () => {
      const scores = Array.from({ length: 5000 }, (_, i) => 0.5 + (i % 10) * 0.01);

      const outcome = framework.analyzeResults(
        abTest(
          scores,
          scores.map((score) => score + 0.05)
        )
      );

      expect(outcome.pValue).toBeGreaterThanOrEqual(0);
      expect(outcome.pValue).toBeLessThan(1e-6);
      expect(outcome.confidenceInterval[0]).toBeGreaterThan(0.04);
      expect(outcome.confidenceInterval[1]).toBeLessThan(0.06);
    });
  });

  describe('checkAndCompleteIfReady', () => {
    it('completes once there are enough runs and a clear winner', async () => {
      const { id } = await create();
      await framework.startTest(id);
      await record(id, [0.1, 0.12, 0.11], [0.9, 0.92]);

      expect(await framework.checkAndCompleteIfReady(id)).toBeNull();
      expect((await framework.getTest(id))?.status).toBe('running');

      vi.setSystemTime(5000);
      await record(id, [], [0.91]);
      expect((await framework.checkAndCompleteIfReady(id))?.winner).toBe('treatment');
      expect(await framework.getTest(id)).toMatchObject({
        status: 'completed',
        completedAt: new Date(5000),
      });
      expect(await framework.checkAndCompleteIfReady(id)).toBeNull();
    });

    it('goes on without a clear winner until its time is up', async () => {
      const { id } = await create({ maxDuration: 1000 });
      vi.setSystemTime(10_000);
      await framework.startTest(id);
      await record(id, [0.1, 0.9, 0.5, 0.4], [0.2, 0.8, 0.5, 0.5]);

      vi.setSystemTime(10_999);
      expect(await framework.checkAndCompleteIfReady(id)).toBeNull();

      vi.setSystemTime(11_000);
      expect(await framework.checkAndCompleteIfReady(id)).toMatchObject({
        winner: null,
        isSignificant: false,
      });
      expect((await framework.getTest(id))?.status).toBe('completed');
    });

    it('leaves a test alone that is not running', async () => {
      const { id } = await create();
      await record(id, [0.1, 0.12, 0.11], [0.9, 0.92, 0.91]);

      expect(await framework.checkAndCompleteIfReady(id)).toBeNull();
      expect((await framework.getTest(id))?.status).toBe('draft');
      await framework.startTest(id);
      await framework.pauseTest(id);
      expect(await framework.checkAndCompleteIfReady(id)).toBeNull();
      expect(await framework.checkAndCompleteIfReady('unknown')).toBeNull();
    });
  });

  it('serves an agent only while its test runs', async () => {
    const { id } = await create();
    const active = async () => (await framework.getActiveTest('a1'))?.id ?? null;

    expect(await active()).toBeNull();
    vi.setSystemTime(1000);
    expect((await framework.startTest(id)).startedAt).toEqual(new Date(1000));
    expect(await active()).toBe(id);
    expect(await framework.getActiveTest('a2')).toBeNull();
    await framework.pauseTest(id);
    expect(await active()).toBeNull();
    vi.setSystemTime(2000);
    expect((await framework.resumeTest(id)).startedAt).toEqual(new Date(1000));
    expect(await active()).toBe(id);
    vi.setSystemTime(3000);
    expect(await framework.cancelTest(id)).toMatchObject({
      status: 'cancelled',
      completedAt: new Date(3000),
    });
    expect(await active()).toBeNull();
  });

  it('gives the outcome when it is ended early', async () => {
    const { id } = await create({ minSampleSize: 100 });
    await framework.startTest(id);
    await record(id, [0.9, 0.92, 0.91], [0.1, 0.12, 0.11]);

    const { test, outcome } = await framework.completeTest(id);

    expect(test.status).toBe('completed');
    expect(outcome.winner).toBe('control');
  });

  it('adds up the results of each variant', async () => {
    const { id } = await create();

    await record(id, [0.5, 0.49], [1]);
    await framework.recordResult(id, 'control', 0.81, 400, 0.02);

    const test = await framework.getTest(id);
    expect(test?.controlResults).toMatchObject({
      sampleSize: 3,
      successRate: expect.closeTo(2 / 3),
      avgScore: expect.closeTo(0.6),
      avgLatency: expect.closeTo(200),
      totalCost: expect.closeTo(0.04),
      scores: [0.5, 0.49, 0.81],
    });
    expect(test?.treatmentResults).toMatchObject({ sampleSize: 1, avgLatency: 200 });
  });

  it('counts results that arrive together', async () => {
    const { id } = await create();

    await Promise.all(
      Array.from({ length: 20 }, () => framework.recordResult(id, 'treatment', 1, 1, 1))
    );

    expect((await framework.getTest(id))?.treatmentResults).toMatchObject({
      sampleSize: 20,
      totalCost: 20,
    });
  });

  it.each([
    [0.3, 0.29, 'treatment', 'new'],
    [0.3, 0.3, 'control', 'old'],
    [0, 0, 'control', 'old'],
    [1, 0.999, 'treatment', 'new'],
  ])(
    'sends the share %d to the treatment, a draw of %d gets the %s',
    (share, draw, variant, text) => {
      vi.spyOn(Math, 'random').mockReturnValue(draw);
      const test = abTest([], [], { treatmentAllocation: share });

      const selected = framework.selectVariant(test);

      expect(selected).toBe(variant);
      expect(framework.getInstructionsForVariant(test, selected)).toBe(text);
    }
  );
});

describe('InMemoryABTestStore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists the latest tests first, by agent and status, and is not changed through them', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1 });
    const store = new InMemoryABTestStore();
    const first = await store.create(abTest([], [], { name: 'first' }));
    vi.setSystemTime(2);
    await store.create(abTest([], [], { name: 'second', status: 'draft' }));
    vi.setSystemTime(3);
    await store.create(abTest([], [], { name: 'third', agentId: 'a2' }));
    first.controlResults.scores.push(1);
    (await store.get(first.id))!.name = 'changed';

    const names = async (...filter: Parameters<InMemoryABTestStore['list']>) =>
      (await store.list(...filter)).map((test) => test.name);
    expect(await names()).toEqual(['third', 'second', 'first']);
    expect(await names('a1')).toEqual(['second', 'first']);
    expect(await names(undefined, 'running')).toEqual(['third', 'first']);
    expect((await store.get(first.id))?.controlResults.scores).toEqual([]);
    expect(await store.delete(first.id)).toBe(true);
    expect(await store.delete(first.id)).toBe(false);
    expect(await names('a1')).toEqual(['second']);
  });

  it('refuses to update a test it does not have', async () => {
    const store = new InMemoryABTestStore();

    await expect(store.update('gone', { status: 'running' })).rejects.toThrow('gone not found');
    await store.recordResult('gone', 'control', 1, 1, 1);
    expect(await store.list()).toEqual([]);
  });
});
