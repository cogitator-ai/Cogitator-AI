import { describe, it, expect } from 'vitest';
import { EvalComparison } from '../eval-comparison';
import type { EvalComparisonOptions } from '../eval-comparison';
import { Dataset } from '../datasets';
import { metric } from '../metrics/custom';
import { exactMatch } from '../metrics/deterministic';
import { passAtK } from '../metrics/statistical';

const ten = Dataset.from(
  Array.from({ length: 10 }, (_, i) => ({ input: `q${i}`, expected: `q${i}` }))
);
const echo = { fn: async (input: string) => input };
const wrong = { fn: async () => 'wrong' };

const compare = (options: Partial<EvalComparisonOptions> = {}) =>
  new EvalComparison({
    dataset: ten,
    targets: { baseline: wrong, challenger: echo },
    metrics: [exactMatch()],
    ...options,
  });

/** A metric that prefers one side: the echoing challenger, the baseline, or neither */
const prefers = (name: string, side: 'baseline' | 'challenger' | 'neither') =>
  metric({
    name,
    evaluate: ({ input, output }) => ({
      score: side === 'neither' ? 0.5 : (output === input) === (side === 'challenger') ? 0.9 : 0.2,
    }),
  });

describe('EvalComparison', () => {
  it('runs both sides over the same cases, reporting the progress of each', async () => {
    const progress: string[] = [];
    const result = await compare({
      dataset: Dataset.from([{ input: 'a' }, { input: 'b' }]),
      targets: {
        baseline: { fn: async (input) => `baseline ${input}` },
        challenger: { fn: async (input) => `challenger ${input}` },
      },
      metrics: undefined,
      onProgress: (p) => progress.push(`${p.target} ${p.completed}/${p.total}`),
    }).run();

    expect(result.baseline.results.map((r) => r.output)).toEqual(['baseline a', 'baseline b']);
    expect(result.challenger.results.map((r) => r.output)).toEqual([
      'challenger a',
      'challenger b',
    ]);
    expect(progress.sort()).toEqual([
      'baseline 1/2',
      'baseline 2/2',
      'challenger 1/2',
      'challenger 2/2',
    ]);
    expect(result.summary.metrics).toEqual({});
    expect(result.summary.winner).toBe('tie');
  });

  it.each([
    [['challenger', 'challenger', 'baseline'], 'challenger'],
    [['baseline', 'baseline', 'challenger'], 'baseline'],
    [['baseline', 'neither', 'neither'], 'baseline'],
    [['baseline', 'challenger', 'neither'], 'tie'],
    [['neither', 'neither', 'neither'], 'tie'],
  ] as const)('with metrics preferring %j the winner is the %s', async (sides, winner) => {
    const { summary } = await compare({
      metrics: sides.map((side, i) => prefers(`m${i}`, side)),
    }).run();

    expect(Object.values(summary.metrics).map((m) => m.winner)).toEqual(
      sides.map((side) => (side === 'neither' ? 'tie' : side))
    );
    expect(summary.winner).toBe(winner);
  });

  it('draws no conclusion from a single case', async () => {
    const { summary } = await compare({ dataset: Dataset.from([ten.cases[0]]) }).run();

    expect(summary.metrics.exactMatch).toMatchObject({
      baseline: 0,
      challenger: 1,
      n: 1,
      test: 'none',
      pValue: 1,
      significant: false,
      winner: 'tie',
    });
  });

  it.each([{ trials: 0 }, { alpha: 0 }, { alpha: 1 }])('refuses %o when constructed', (options) => {
    expect(() => compare(options)).toThrow(`EvalComparison: ${Object.keys(options)[0]}`);
  });

  describe('errored cases', () => {
    const failsOn = (inputs: string[]) => ({
      fn: async (input: string) => {
        if (inputs.includes(input)) throw new Error('provider down');
        return input;
      },
    });

    it('are lost by the side that errored, even when it errored on all', async () => {
      const { summary } = await compare({
        targets: { baseline: failsOn(ten.cases.map((c) => c.input)), challenger: echo },
      }).run();

      expect(summary.metrics.exactMatch).toMatchObject({
        baseline: 0,
        challenger: 1,
        n: 10,
        winner: 'challenger',
      });
      expect(summary.winner).toBe('challenger');
    });

    it('are left out when both sides errored on them', async () => {
      const { summary } = await compare({
        targets: { baseline: failsOn(['q0', 'q1']), challenger: failsOn(['q0', 'q1', 'q2']) },
      }).run();

      expect(summary.metrics.exactMatch).toMatchObject({ n: 8, baseline: 1, challenger: 7 / 8 });
    });
  });

  describe('with trials', () => {
    it('runs every case several times on both sides and supports passAtK', async () => {
      let calls = 0;
      const result = await compare({
        dataset: Dataset.from(ten.cases.slice(0, 2)),
        targets: {
          baseline: { fn: async (input) => (calls++ % 2 === 0 ? input : 'no') },
          challenger: echo,
        },
        statisticalMetrics: [passAtK('exactMatch', { k: 2 })],
        trials: 2,
        concurrency: 1,
      }).run();

      for (const side of [result.baseline, result.challenger]) {
        expect(side.results.map((r) => r.trials?.length)).toEqual([2, 2]);
      }
      expect(result.baseline.aggregated['passAtK(exactMatch,2)'].mean).toBe(1);
      expect(result.summary.metrics.exactMatch).toMatchObject({ baseline: 0.5, challenger: 1 });
    });

    it('counts an errored trial as a 0 for its side, so a flaky target loses the case', async () => {
      let calls = 0;
      const { summary } = await compare({
        dataset: Dataset.from([ten.cases[0]]),
        targets: {
          baseline: {
            fn: async (input) => {
              if (calls++ < 2) throw new Error('flaky');
              return input;
            },
          },
          challenger: echo,
        },
        trials: 3,
        concurrency: 1,
      }).run();

      expect(summary.metrics.exactMatch.baseline).toBeCloseTo(1 / 3);
      expect(summary.metrics.exactMatch.challenger).toBe(1);
    });
  });
});
