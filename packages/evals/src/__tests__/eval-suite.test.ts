import { afterEach, describe, it, expect, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvalSuite } from '../eval-suite';
import type { EvalProgress, EvalSuiteOptions, EvalTarget } from '../eval-suite';
import { Dataset } from '../datasets';
import { metric } from '../metrics/custom';
import { exactMatch, regex } from '../metrics/deterministic';
import { faithfulness } from '../metrics/llm-judge';
import { cost, latency, tokenUsage } from '../metrics/statistical';
import { threshold, type AssertionFn } from '../assertions';

const threeCases = Dataset.from([
  { input: 'a', expected: 'A' },
  { input: 'b', expected: 'B' },
  { input: 'c', expected: 'x' },
]);

const upper: EvalTarget = { fn: async (input) => input.toUpperCase() };

const suiteOf = (options: Partial<EvalSuiteOptions> = {}) =>
  new EvalSuite({ dataset: threeCases, target: upper, ...options });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs the suite on fake timers, so waits cost no time and durations are exact */
async function runInstantly(suite: EvalSuite) {
  vi.useFakeTimers();
  const running = suite.run();
  await vi.runAllTimersAsync();
  return running;
}

const usage = (inputTokens: number, spent: number) => ({
  inputTokens,
  outputTokens: 20,
  totalTokens: inputTokens + 20,
  cost: spent,
  duration: 100,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('EvalSuite', () => {
  it('scores every case, keeps their order and aggregates each metric', async () => {
    const suite = suiteOf({
      target: {
        fn: async (input) => {
          await sleep(input === 'a' ? 30 : 10);
          return input.toUpperCase();
        },
      },
      metrics: [
        exactMatch(),
        metric({ name: 'half', evaluate: ({ input }) => ({ score: input === 'c' ? 0 : 0.5 }) }),
      ],
    });

    const result = await runInstantly(suite);

    expect(result.results.map(({ output, duration }) => [output, duration])).toEqual([
      ['A', 30],
      ['B', 10],
      ['C', 10],
    ]);
    expect(result.results.map((one) => one.scores.map(({ name, score }) => [name, score]))).toEqual(
      [
        [
          ['exactMatch', 1],
          ['half', 0.5],
        ],
        [
          ['exactMatch', 1],
          ['half', 0.5],
        ],
        [
          ['exactMatch', 0],
          ['half', 0],
        ],
      ]
    );
    expect(result.aggregated.exactMatch).toMatchObject({ name: 'exactMatch', min: 0, max: 1 });
    expect(result.aggregated.exactMatch.mean).toBeCloseTo(2 / 3, 10);
    expect(result.aggregated.half.mean).toBeCloseTo(1 / 3, 10);
    expect(result.stats).toEqual({
      total: 3,
      errors: 0,
      metricErrors: 0,
      duration: 30,
      cost: 0,
      targetCost: 0,
      judgeCost: 0,
    });
  });

  it('gives nothing to aggregate for an empty dataset', async () => {
    const result = await suiteOf({ dataset: Dataset.from([]), metrics: [exactMatch()] }).run();

    expect(result.results).toEqual([]);
    expect(result.aggregated).toEqual({});
    expect(result.stats.total).toBe(0);
  });

  describe('agent target', () => {
    it('runs the agent with the case and keeps its answer, tool calls and usage', async () => {
      const toolCalls = [{ id: 'tc1', name: 'search', arguments: { q: 'test' } }];
      const run = vi
        .fn()
        .mockResolvedValueOnce({ output: 'first', usage: usage(10, 0.001), toolCalls })
        .mockResolvedValueOnce({ output: 'second', usage: usage(30, 0.005) })
        .mockResolvedValueOnce({ output: undefined });
      const agent = { name: 'test-agent' };
      const suite = suiteOf({
        dataset: Dataset.from([
          { input: 'q', context: { key: 'value' } },
          { input: 'r' },
          { input: 's' },
        ]),
        target: { agent, cogitator: { run } },
        concurrency: 1,
      });

      const result = await suite.run();
      const [first, second, silent] = result.results;

      expect(run).toHaveBeenNthCalledWith(1, agent, {
        input: 'q',
        context: { key: 'value' },
        signal: expect.any(AbortSignal),
        onToolResult: expect.any(Function),
      });
      expect(first).toMatchObject({ output: 'first', usage: usage(10, 0.001), toolCalls });
      expect(second.output).toBe('second');
      expect(silent.output).toBe('');
      expect(silent.usage).toBeUndefined();
      expect(silent.toolCalls).toBeUndefined();
      expect(result.stats.cost).toBeCloseTo(0.006, 10);
    });

    it('carries how each run ended into its result and the reports', async () => {
      const outcomes: Record<string, Record<string, unknown>> = {
        long: { output: 'cut', truncated: true },
        loop: { output: '', iterationLimitReached: true },
        wait: { output: 'Go ahead?', status: 'paused', pendingApprovals: [] },
        done: { output: 'fine', status: 'completed' },
      };
      const cogitator = {
        run: async (_agent: unknown, { input }: { input: string }) => outcomes[input],
      };
      const result = await suiteOf({
        dataset: Dataset.from(Object.keys(outcomes).map((input) => ({ input }))),
        target: { agent: {}, cogitator },
      }).run();
      const flags = ['truncated', 'iterationLimitReached', 'paused'] as const;
      const flagsOf = (one: object) => flags.filter((flag) => Reflect.get(one, flag) === true);
      const expected = [['truncated'], ['iterationLimitReached'], ['paused'], []];

      expect(result.results.map(flagsOf)).toEqual(expected);

      const dir = mkdtempSync(join(tmpdir(), 'evals-flags-'));
      try {
        result.report('json', { path: join(dir, 'report') });
        const written = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf-8')) as {
          results: object[];
        };
        expect(written.results.map(flagsOf)).toEqual(expected);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it.each<[string, EvalTarget, string]>([
    ['nothing to run', {}, 'either fn or agent+cogitator'],
    ['both kinds', { fn: async () => '', agent: {}, cogitator: {} }, 'not both'],
    ['a fn and a Cogitator', { fn: async () => '', cogitator: {} }, 'not both'],
    ['an agent alone', { agent: {} }, 'requires cogitator'],
    ['a Cogitator alone', { cogitator: {} }, 'requires agent'],
  ])('refuses a target with %s', (_, target, message) => {
    expect(() => suiteOf({ target })).toThrow(message);
  });

  it.each([1, 2])('runs up to %i cases at once and reports progress', async (concurrency) => {
    const started: string[] = [];
    const progress: EvalProgress[] = [];
    let running = 0;
    let peak = 0;
    const suite = suiteOf({
      target: {
        fn: async (input) => {
          started.push(input);
          running++;
          peak = Math.max(peak, running);
          await sleep(20);
          running--;
          return input;
        },
      },
      concurrency,
      onProgress: (p) => progress.push(p),
    });

    await runInstantly(suite);

    expect(peak).toBe(concurrency);
    expect(started).toEqual(['a', 'b', 'c']);
    expect(progress).toEqual(
      threeCases.cases.map((currentCase, i) => ({ completed: i + 1, total: 3, currentCase }))
    );
  });

  describe('maxCases', () => {
    it('runs and counts only the first cases, every case when it is more', async () => {
      const suite = suiteOf();

      const two = await suite.run({ maxCases: 2 });

      expect(two.results.map((r) => r.case.input)).toEqual(['a', 'b']);
      expect(two.stats.total).toBe(2);
      expect((await suite.run({ maxCases: 100 })).stats.total).toBe(3);
    });

    it.each([0, 1.5])('refuses %s', async (maxCases) => {
      await expect(suiteOf().run({ maxCases })).rejects.toThrow(
        'maxCases must be a positive integer'
      );
    });
  });

  it('aggregates statistical metrics over the cases, not over one score', async () => {
    let call = 0;
    const suite = suiteOf({
      target: {
        agent: {},
        cogitator: {
          run: async () => {
            const at = ++call;
            await sleep(at * 100);
            return { output: 'ok', usage: usage(10, at * 0.01) };
          },
        },
      },
      statisticalMetrics: [latency(), cost()],
      concurrency: 1,
    });

    const { aggregated, results } = await runInstantly(suite);

    expect(aggregated.latency).toMatchObject({ mean: 200, min: 100, max: 300 });
    expect(aggregated.latency.metadata).toMatchObject({ p50: 200 });
    expect(aggregated.cost.mean).toBeCloseTo(0.02, 10);
    expect(aggregated.cost.max).toBeCloseTo(0.03, 10);
    expect(aggregated.cost.metadata?.total).toBeCloseTo(0.06, 10);
    expect(results.flatMap((r) => r.scores)).toEqual([]);
  });

  it('fails a limit on the cost of a target that reports no usage', async () => {
    const result = await suiteOf({
      statisticalMetrics: [cost(), tokenUsage()],
      assertions: [threshold('cost', 0.01), threshold('tokenUsage', 100)],
    }).run();

    expect(result.aggregated.cost).toMatchObject({ mean: Number.NaN, count: 0 });
    expect(result.assertions.map(({ passed }) => passed)).toEqual([false, false]);
    expect(result.assertions[0]?.message).toContain('cost has no scored cases');
  });

  it('hands the assertions what the run came to and keeps their verdicts', async () => {
    const check = vi.fn<AssertionFn>(() => ({ name: 'mine', passed: false, message: 'too low' }));

    const result = await suiteOf({ metrics: [exactMatch()], assertions: [check] }).run();

    expect(check).toHaveBeenCalledExactlyOnceWith(result.aggregated, result.stats);
    expect(result.assertions).toEqual([{ name: 'mine', passed: false, message: 'too low' }]);
  });

  describe('metrics it refuses', () => {
    it('LLM metrics without a judge or without anything to run it', () => {
      expect(() => suiteOf({ metrics: [faithfulness()] })).toThrow('require a judge config');
      expect(() => suiteOf({ metrics: [faithfulness()], judge: { model: 'judge' } })).toThrow(
        'judge.cogitator'
      );
    });

    it('two of one name, statistical ones included, until one is renamed', async () => {
      expect(() => suiteOf({ metrics: [regex(/a/), regex(/b/)] })).toThrow("named 'regex'");
      expect(() =>
        suiteOf({
          metrics: [metric({ name: 'latency', evaluate: () => ({ score: 1 }) })],
          statisticalMetrics: [latency()],
        })
      ).toThrow("named 'latency'");

      const { aggregated } = await suiteOf({
        metrics: [regex(/[A-Z]/, { name: 'capital' }), regex(/\d/, { name: 'digit' })],
      }).run();
      expect([aggregated.capital.mean, aggregated.digit.mean]).toEqual([1, 0]);
    });
  });

  describe('saveBaseline', () => {
    let dir: string;
    const save = async (options: Partial<EvalSuiteOptions>) => {
      dir = mkdtempSync(join(tmpdir(), 'evals-baseline-'));
      const path = join(dir, 'baseline.json');
      const result = await suiteOf(options).run();
      return { path, write: () => result.saveBaseline(path) };
    };

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('writes the mean of each metric as JSON', async () => {
      const { path, write } = await save({
        metrics: [
          metric({ name: 'accuracy', evaluate: () => ({ score: 0.85 }) }),
          metric({ name: 'tone', evaluate: ({ input }) => ({ score: input === 'c' ? 0 : 0.75 }) }),
        ],
      });

      write();

      expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({
        accuracy: expect.closeTo(0.85, 10) as number,
        tone: 0.5,
      });
    });

    it('writes nothing when a value is not a finite number', async () => {
      const weird = Object.assign(() => ({ name: 'weird', score: Number.NaN }), {
        metricName: 'weird',
      });
      const { path, write } = await save({ statisticalMetrics: [weird] });

      expect(write).toThrow('weird = NaN');
      expect(existsSync(path)).toBe(false);
    });
  });
});
