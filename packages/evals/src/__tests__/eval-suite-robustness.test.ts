import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EvalSuite } from '../eval-suite';
import type { EvalSuiteOptions, EvalTarget } from '../eval-suite';
import { Dataset } from '../datasets';
import { exactMatch } from '../metrics/deterministic';
import { maxErrorRate } from '../assertions';
import type { EvalCaseResult, MetricFn, MetricScore } from '../metrics/types';

function rawMetric(name: string, score: (r: EvalCaseResult) => unknown): MetricFn {
  const fn = (async (r: EvalCaseResult) => score(r) as MetricScore) as MetricFn;
  fn.metricName = name;
  return fn;
}

const threeCases = Dataset.from([{ input: 'a' }, { input: 'b' }, { input: 'c' }]);
const oneCase = Dataset.from([{ input: 'slow' }]);

const suiteOf = (options: Partial<EvalSuiteOptions> = {}) =>
  new EvalSuite({ dataset: threeCases, target: { fn: async (input) => input }, ...options });

/** Runs the suite on fake timers, so timeouts pass at once and durations are exact */
async function runInstantly(suite: EvalSuite) {
  const running = suite.run();
  await vi.runAllTimersAsync();
  return running;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
      },
      { once: true }
    );
  });
}

describe('a metric that fails', () => {
  it.each([
    [
      'throws',
      () => {
        throw new Error('metric blew up');
      },
      'metric blew up',
    ],
    ['gives NaN', () => ({ name: 'flaky', score: Number.NaN }), 'not a finite number'],
    ['gives no score', () => undefined, 'metric returned undefined instead of a score'],
    ['gives null', () => null, 'metric returned null instead of a score'],
  ])('scores 0 with the reason when it %s, sparing the rest', async (_, fail, message) => {
    const flaky = rawMetric('flaky', (r) =>
      r.case.input === 'b' ? fail() : { name: 'flaky', score: 1 }
    );
    const other = rawMetric('other', () => ({ name: 'other', score: 0.5 }));

    const result = await suiteOf({ metrics: [flaky, other] }).run();

    expect(result.results[1].scores).toEqual([
      {
        name: 'flaky',
        score: 0,
        details: expect.stringMatching(/^metric error: /) as string,
        error: expect.stringContaining(message) as string,
      },
      { name: 'other', score: 0.5 },
    ]);
    expect(result.stats.metricErrors).toBe(1);
    expect(result.aggregated.flaky.mean).toBeCloseTo(2 / 3, 10);
    expect(result.aggregated.flaky.count).toBe(3);
  });
});

describe('an onProgress callback that fails', () => {
  it.each([
    [
      'throws',
      () => {
        throw new Error('progress bar crashed');
      },
    ],
    ['rejects', () => Promise.reject(new Error('progress bar crashed'))],
  ])('loses no case and only warns when it %s', async (_, onProgress) => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      const result = await suiteOf({ onProgress }).run();

      expect(result.results.map((r) => r.output)).toEqual(['a', 'b', 'c']);
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warn.mock.calls[0][0]).toContain('progress bar crashed');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('cases whose target fails', () => {
  const failsOnB: EvalTarget = {
    fn: async (input) => {
      if (input === 'b') throw new Error('provider down');
      return input;
    },
  };

  it('are counted and left unscored, the aggregate covering the cases that answered', async () => {
    const score = vi.fn(() => ({ name: 'm', score: 1 }));

    const result = await suiteOf({
      target: failsOnB,
      metrics: [rawMetric('m', score)],
      assertions: [maxErrorRate(0.25)],
    }).run();

    expect(result.results[1]).toMatchObject({ output: '', error: 'provider down', scores: [] });
    expect(score).toHaveBeenCalledTimes(2);
    expect(result.aggregated.m).toMatchObject({ mean: 1, count: 2 });
    expect(result.stats.errors).toBe(1);
    expect(result.assertions[0]).toMatchObject({ passed: false, actual: 1 / 3 });
  });

  it('leave a metric without a mean when every case failed', async () => {
    const target: EvalTarget = {
      fn: async () => {
        throw new Error('down');
      },
    };

    const { aggregated } = await suiteOf({ target, metrics: [exactMatch()] }).run();

    expect(aggregated.exactMatch).toMatchObject({ mean: Number.NaN, count: 0 });
  });

  it('are tried again up to retries times, each attempt told its number', async () => {
    const attempts: Array<[string, number]> = [];
    const result = await suiteOf({
      target: {
        fn: async (_input, context) => {
          attempts.push([context.case.input, context.attempt]);
          if (context.case.input === 'b' || context.attempt === 0) throw new Error('transient');
          return 'answered';
        },
      },
      dataset: Dataset.from([{ input: 'a' }, { input: 'b' }]),
      retries: 2,
      concurrency: 1,
    }).run();

    expect(attempts).toEqual([
      ['a', 0],
      ['a', 1],
      ['b', 0],
      ['b', 1],
      ['b', 2],
    ]);
    expect(result.results[0]).toMatchObject({ output: 'answered', attempts: 2 });
    expect(result.results[0].error).toBeUndefined();
    expect(result.results[1]).toMatchObject({ output: '', error: 'transient', attempts: 3 });
  });
});

describe('timeouts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fail the case and abort the signal of a fn target', async () => {
    let seen: AbortSignal | undefined;
    const suite = suiteOf({
      dataset: oneCase,
      target: {
        fn: async (_input, { signal }) => {
          seen = signal;
          await sleep(5000, signal);
          return 'late';
        },
      },
      timeout: 1000,
    });

    const [result] = (await runInstantly(suite)).results;

    expect(result).toMatchObject({ output: '', error: 'Timed out after 1000ms', duration: 1000 });
    expect(seen?.aborted).toBe(true);
  });

  it('leave no timer to wait for once the target answered or stopped', async () => {
    await suiteOf({ dataset: oneCase, target: { fn: async () => 'at once' } }).run();
    expect(vi.getTimerCount()).toBe(0);

    const late = suiteOf({
      dataset: oneCase,
      target: {
        fn: async () => {
          await sleep(1500);
          return 'late';
        },
      },
      timeout: 1000,
    }).run();
    await vi.advanceTimersByTimeAsync(1500);
    await late;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('abort the agent run through the signal passed to cogitator.run', async () => {
    const signals: AbortSignal[] = [];
    const cogitator = {
      run: async (_agent: unknown, { signal }: { signal: AbortSignal }) => {
        signals.push(signal);
        await sleep(5000, signal);
        return { output: 'late' };
      },
    };

    const [result] = (
      await runInstantly(
        suiteOf({ dataset: oneCase, target: { agent: {}, cogitator }, timeout: 1000 })
      )
    ).results;

    expect(result.error).toBe('Timed out after 1000ms');
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it.each([
    ['honors the signal', true, 1000],
    ['ignores the signal', false, 1500],
  ])('retry a target that %s only once it stopped', async (_, honors, retriedAt) => {
    const start = Date.now();
    const startedAt: number[] = [];
    let live = 0;
    let peak = 0;
    const suite = suiteOf({
      dataset: oneCase,
      target: {
        fn: async (_input, { signal, attempt }) => {
          startedAt.push(Date.now() - start);
          peak = Math.max(peak, ++live);
          try {
            if (attempt === 0) await sleep(1500, honors ? signal : undefined);
            return 'second try';
          } finally {
            live--;
          }
        },
      },
      timeout: 1000,
      retries: 1,
      concurrency: 1,
    });

    const [result] = (await runInstantly(suite)).results;

    expect(peak).toBe(1);
    expect(startedAt).toEqual([0, retriedAt]);
    expect(result).toMatchObject({ output: 'second try', attempts: 2 });
    expect(result.error).toBeUndefined();
  });

  it('give up on a target that never stops after as long again', async () => {
    const suite = suiteOf({
      dataset: oneCase,
      target: { fn: () => new Promise<string>(() => {}) },
      timeout: 1000,
    });

    const [result] = (await runInstantly(suite)).results;

    expect(result).toMatchObject({ error: 'Timed out after 1000ms', duration: 2000 });
  });

  it('count what an attempt cost that finished after it timed out', async () => {
    const usage = (cost: number) => ({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cost,
      duration: 10,
    });
    let attempt = 0;
    const cogitator = {
      run: async () => {
        if (++attempt > 1) return { output: 'in time', usage: usage(0.01) };
        await sleep(1300);
        return { output: 'too late', usage: usage(0.03) };
      },
    };

    const { results, stats } = await runInstantly(
      suiteOf({ dataset: oneCase, target: { agent: {}, cogitator }, timeout: 1000, retries: 1 })
    );

    expect(results[0]).toMatchObject({ output: 'in time', attempts: 2 });
    expect(results[0].usage).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
      cost: 0.04,
      duration: 20,
    });
    expect(stats.targetCost).toBeCloseTo(0.04, 10);
  });

  it('start no further turn of a conversation, keeping the turns so far', async () => {
    const fn = vi.fn(async (input: string) => {
      await sleep(1100);
      return input;
    });
    const suite = suiteOf({
      dataset: Dataset.from([{ input: 'one', turns: ['two'] }]),
      target: { fn },
      timeout: 1000,
    });

    const [result] = (await runInstantly(suite)).results;

    expect(result.error).toBe('Timed out after 1000ms');
    expect(result.turns).toEqual([{ input: 'one', output: 'one' }]);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('run({ signal })', () => {
  it('aborts the attempts in flight, starts no other and rejects with the reason', async () => {
    const controller = new AbortController();
    const seen: AbortSignal[] = [];
    const suite = suiteOf({
      target: {
        fn: async (_input, { signal }) => {
          seen.push(signal);
          queueMicrotask(() => controller.abort(new Error('stop the suite')));
          await sleep(5000, signal);
          return 'late';
        },
      },
      retries: 2,
      concurrency: 1,
    });

    await expect(suite.run({ signal: controller.signal })).rejects.toThrow('stop the suite');
    expect(seen.map((signal) => signal.aborted)).toEqual([true]);
  });

  it('runs nothing when the signal is already aborted', async () => {
    const fn = vi.fn(async (input: string) => input);

    await expect(
      suiteOf({ target: { fn } }).run({ signal: AbortSignal.abort(new Error('never mind')) })
    ).rejects.toThrow('never mind');
    expect(fn).not.toHaveBeenCalled();
  });
});
