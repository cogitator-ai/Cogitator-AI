import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  executeMap,
  executeReduce,
  executeMapReduce,
  parallelMap,
  sequentialMap,
  batchedMap,
  collect,
  sum,
  count,
  first,
  last,
  groupBy,
  partition,
  flatMap,
  stats,
  MapItemTimeoutError,
  type MapItemContext,
  type MapItemResult,
  type MapNodeConfig,
  type MapProgressEvent,
} from '../patterns/index';

interface TestState {
  items: number[];
}

type Mapper<T> = (item: number, ctx: MapItemContext) => Promise<T> | T;

const mapping = <T>(
  mapper: Mapper<T>,
  config: Partial<MapNodeConfig<TestState, T>> = {}
): MapNodeConfig<TestState, T> => ({
  name: 'map',
  items: (state) => state.items,
  mapper: (item, _index, _state, ctx) => mapper(item as number, ctx),
  ...config,
});

const map = <T>(
  items: number[],
  mapper: Mapper<T>,
  config?: Partial<MapNodeConfig<TestState, T>>
) => executeMap({ items }, mapping(mapper, config));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A mapper that takes `item` ms, and the most of them that ran at once. */
function timed() {
  const seen = { running: 0, peak: 0 };
  return {
    seen,
    mapper: async (item: unknown) => {
      seen.peak = Math.max(seen.peak, ++seen.running);
      await sleep(item as number);
      seen.running--;
      return (item as number) * 2;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('executeMap', () => {
  it.each([
    ['all at once by default', undefined, 4],
    ['two at a time', 2, 2],
    ['one at a time', 1, 1],
    ['one at a time when the limit makes no sense', 0, 1],
  ])('maps %s and keeps the order of the items', async (_name, concurrency, peak) => {
    const { mapper, seen } = timed();
    const run = map([40, 30, 20, 10], mapper, { concurrency });
    await vi.runAllTimersAsync();

    expect((await run).map((r) => [r.index, r.item, r.result, r.success])).toEqual([
      [0, 40, 80, true],
      [1, 30, 60, true],
      [2, 20, 40, true],
      [3, 10, 20, true],
    ]);
    expect(seen.peak).toBe(peak);
  });

  it.each([
    ['parallelMap', parallelMap, 6],
    ['sequentialMap', sequentialMap, 1],
    [
      'batchedMap',
      (...[state, items, mapper]: Parameters<typeof parallelMap<TestState, number>>) =>
        batchedMap(state, items, mapper, 2),
      2,
    ],
  ])('%s runs its share at once', async (_name, helper, peak) => {
    const { mapper, seen } = timed();
    const run = helper({ items: [1, 2, 3, 4, 5, 6] }, (s: TestState) => s.items, mapper);
    await vi.runAllTimersAsync();

    expect((await run).map((r) => r.result)).toEqual([2, 4, 6, 8, 10, 12]);
    expect(seen.peak).toBe(peak);
  });

  it('keeps going after a failure with continueOnError', async () => {
    const results = await map(
      [1, 2, 3],
      (item) => {
        if (item === 2) throw new Error('skip 2');
        return item;
      },
      { continueOnError: true }
    );
    expect(results).toMatchObject([
      { success: true, result: 1 },
      { success: false, item: 2, error: { message: 'skip 2' } },
      { success: true, result: 3 },
    ]);
  });

  it('reports progress as items start and finish', async () => {
    const events: MapProgressEvent<number>[] = [];
    await map(
      [1, 2],
      (item) => {
        if (item === 2) throw new Error('two');
        return item;
      },
      { concurrency: 1, continueOnError: true, onProgress: (event) => events.push(event) }
    );

    const total = { total: 2, running: 0 };
    expect(events).toMatchObject([
      { ...total, completed: 0, successful: 0, failed: 0, pending: 2 },
      { ...total, completed: 1, successful: 1, failed: 0, pending: 1, currentItem: { index: 0 } },
      { ...total, completed: 2, successful: 1, failed: 1, pending: 0, currentItem: { index: 1 } },
    ]);
  });

  it('filters the items, then transforms each before it is mapped', async () => {
    const results = await map([1, 2, 3, 4], (item) => item, {
      filter: (item) => (item as number) % 2 === 0,
      transform: (item, index, state) => (item as number) * 100 + index + state.items.length,
    });
    expect(results.map((r) => [r.item, r.result])).toEqual([
      [2, 204],
      [4, 405],
    ]);
  });

  it.each([
    ['linear', { delay: 10 }, [0, 10, 30, 60]],
    ['exponential', { delay: 10, backoff: 'exponential' as const }, [0, 10, 30, 70]],
    ['the default', {}, [0, 1000, 3000, 6000]],
  ])('retries an item with %s delays', async (_name, retry, expected) => {
    const start = Date.now();
    const attempts: number[] = [];
    const run = map(
      [1],
      (_item, ctx) => {
        attempts.push(Date.now() - start);
        if (ctx.attempt < 4) throw new Error('not yet');
        return ctx.attempt;
      },
      { retry: { maxAttempts: 5, ...retry } }
    );
    await vi.runAllTimersAsync();

    expect(await run).toMatchObject([{ success: true, result: 4, duration: expected.at(-1) }]);
    expect(attempts).toEqual(expected);
  });

  it('fails an item that runs past its timeout', async () => {
    const run = map([10, 30], (item) => sleep(item), { timeout: 20, continueOnError: true });
    await vi.runAllTimersAsync();

    const [quick, slow] = await run;
    expect(quick.success).toBe(true);
    expect(slow.error).toBeInstanceOf(MapItemTimeoutError);
    expect(slow.error).toMatchObject({ index: 1, timeoutMs: 20 });
    expect(slow.duration).toBe(20);
  });

  it('ends the wait before a retry when the map is cancelled', async () => {
    const controller = new AbortController();
    const start = Date.now();
    let attempts = 0;
    const run = executeMap(
      { items: [1] },
      mapping(
        () => {
          attempts++;
          throw new Error('not yet');
        },
        { retry: { maxAttempts: 3, delay: 10_000 } }
      ),
      { signal: controller.signal }
    );
    const failure = expect(run).rejects.toThrow('stop');
    await vi.advanceTimersByTimeAsync(5);
    controller.abort(new Error('stop'));
    await failure;

    expect(attempts).toBe(1);
    expect(Date.now() - start).toBe(5);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('executeMapReduce', () => {
  const failTwo: Mapper<number> = async (item) => {
    await sleep(100 - item);
    if (item === 2) throw new Error('two fails');
    return item * 10;
  };

  it.each([
    ['at the end', false, undefined, [1, 3]],
    ['at the end, failures included', false, false, [1, 2, 3]],
    ['as items finish', true, undefined, [1, 3]],
    ['as items finish, failures included', true, false, [1, 2, 3]],
  ])('reduces %s, in the order of the items', async (_name, streaming, successOnly, expected) => {
    const onProgress = vi.fn();
    const reducer = vi.fn((acc: number[], item: MapItemResult<unknown>) => [
      ...acc,
      item.item as number,
    ]);
    const run = executeMapReduce(
      { items: [1, 2, 3] },
      {
        name: 'mr',
        map: mapping(failTwo, { continueOnError: true, onProgress }),
        reduce: {
          initial: (state) => [state.items.length],
          reducer,
          finalize: (result, state) => [...result, -state.items.length],
          streaming,
          successOnly,
        },
      }
    );
    await vi.runAllTimersAsync();

    const result = await run;
    expect(result.reduced).toEqual([3, ...expected, -3]);
    expect(result.stats).toEqual({
      total: 3,
      successful: 2,
      failed: 1,
      duration: 99,
      avgItemDuration: 98,
    });
    expect(onProgress).toHaveBeenCalledTimes(4);
    expect(reducer).toHaveBeenCalledTimes(expected.length);
  });

  it('reduces as items finish from a plain initial value', async () => {
    const run = executeMapReduce(
      { items: [1, 3] },
      { name: 'mr', map: mapping((item) => item * 2), reduce: { ...sum(), streaming: true } }
    );
    await vi.runAllTimersAsync();
    expect((await run).reduced).toBe(8);
  });

  it('reduces no items to the initial value', async () => {
    const result = await executeMapReduce(
      { items: [] },
      { name: 'mr', map: mapping(failTwo), reduce: sum() }
    );
    expect(result).toMatchObject({ reduced: 0, results: [], stats: { avgItemDuration: 0 } });
  });
});

describe('reducer helpers', () => {
  const results = <T>(items: T[]): MapItemResult<T>[] =>
    items.map((result, index) => ({ index, item: result, result, success: true, duration: 1 }));
  const numbers = (config: unknown, items: number[]) =>
    executeReduce(
      results(items),
      {},
      {
        name: 'reduce',
        ...(config as ReturnType<typeof collect<number>>),
      }
    );

  it.each([
    ['collect', collect<number>(), [1, 2, 3], []],
    ['sum', sum(), 6, 0],
    ['count', count(), 3, 0],
    ['first', first<number>(), 1, undefined],
    ['last', last<number>(), 3, undefined],
    [
      'groupBy',
      groupBy<number, string>((n) => (n % 2 ? 'odd' : 'even')),
      { odd: [1, 3], even: [2] },
      {},
    ],
    [
      'groupBy with the names objects have already',
      groupBy<number, string>((n) => ['constructor', 'toString', '__proto__'][n - 1]),
      Object.fromEntries([
        ['constructor', [1]],
        ['toString', [2]],
        ['__proto__', [3]],
      ]),
      {},
    ],
    [
      'partition',
      partition<number>((n) => n > 1),
      { pass: [2, 3], fail: [1] },
      { pass: [], fail: [] },
    ],
    [
      'stats',
      stats(),
      { count: 3, sum: 6, avg: 2, min: 1, max: 3 },
      { count: 0, sum: 0, avg: 0, min: 0, max: 0 },
    ],
  ])('%s folds results, or none', (_name, config, some, none) => {
    expect(numbers(config, [1, 2, 3])).toEqual(some);
    expect(numbers(config, [])).toEqual(none);
  });

  it('flatMap joins the lists the items returned', () => {
    const joined = executeReduce(
      results([[1, 10], [], [3]]),
      {},
      {
        name: 'reduce',
        ...flatMap<number>(),
      }
    );
    expect(joined).toEqual([1, 10, 3]);
  });
});
