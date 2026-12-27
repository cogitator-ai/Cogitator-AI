import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CogitatorError, ErrorCode } from '@cogitator-ai/types';
import { retryable, withRetry, type RetryOptions } from '../utils/retry';

function rateLimit(retryAfter?: number): CogitatorError {
  return new CogitatorError({
    message: 'rate limit',
    code: ErrorCode.LLM_RATE_LIMITED,
    retryable: true,
    retryAfter,
  });
}

/** Fails `failures` times with `error`, then answers, and keeps when it was called */
function flaky(failures: number, error: unknown = rateLimit()) {
  const calls: number[] = [];
  const start = Date.now();
  const fn = async (): Promise<string> => {
    calls.push(Date.now() - start);
    if (calls.length <= failures) throw error;
    return 'ok';
  };
  return { fn, calls };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('withRetry', () => {
  it.each<[string, RetryOptions, number[]]>([
    ['doubles the delay by default', {}, [0, 1000, 3000, 7000]],
    ['adds up a linear delay', { backoff: 'linear' }, [0, 1000, 3000, 6000]],
    ['keeps a constant delay', { backoff: 'constant' }, [0, 1000, 2000, 3000]],
    ['stops growing at maxDelay', { maxDelay: 1500 }, [0, 1000, 2500, 4000]],
  ])('%s', async (_name, options, expected) => {
    const { fn, calls } = flaky(3);
    const result = withRetry(fn, { jitter: 0, ...options });
    await vi.runAllTimersAsync();

    expect(await result).toBe('ok');
    expect(calls).toEqual(expected);
  });

  it('takes a setting given as undefined for one left out', async () => {
    const { fn, calls } = flaky(0);
    await withRetry(fn, { maxRetries: undefined, baseDelay: undefined, backoff: undefined });

    expect(calls).toHaveLength(1);
  });

  it('spreads the delay by the jitter', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const { fn, calls } = flaky(1);
    const result = withRetry(fn, { jitter: 0.5 });
    await vi.runAllTimersAsync();

    await result;
    expect(calls).toEqual([0, 1500]);
  });

  it('waits as long as the provider asked for', async () => {
    const { fn, calls } = flaky(1, rateLimit(12_000));
    const onRetry = vi.fn();
    const result = withRetry(fn, { onRetry });
    await vi.runAllTimersAsync();

    await result;
    expect(calls).toEqual([0, 12_000]);
    expect(onRetry.mock.calls).toEqual([[expect.any(CogitatorError), 1, 12_000]]);
  });

  it('gives up with the last error after maxRetries', async () => {
    const { fn, calls } = flaky(Infinity);
    const result = expect(withRetry(fn, { maxRetries: 2 })).rejects.toThrow('rate limit');
    await vi.runAllTimersAsync();

    await result;
    expect(calls).toHaveLength(3);
  });

  it('does not repeat a call whose error is not worth a retry', async () => {
    const refused = new CogitatorError({ message: 'bad key', code: ErrorCode.VALIDATION_ERROR });
    const { fn, calls } = flaky(Infinity, refused);

    await expect(withRetry(fn)).rejects.toBe(refused);
    expect(calls).toHaveLength(1);
  });

  it('lets retryIf decide instead', async () => {
    const { fn, calls } = flaky(Infinity, 'plain text');
    const seen: [string, number][] = [];
    const result = expect(
      withRetry(fn, {
        retryIf: (error, attempt) => {
          seen.push([error.message, attempt]);
          return attempt < 2;
        },
      })
    ).rejects.toThrow('plain text');
    await vi.runAllTimersAsync();

    await result;
    expect(calls).toHaveLength(2);
    expect(seen).toEqual([
      ['plain text', 1],
      ['plain text', 2],
    ]);
  });

  it('stops at once when aborted during a wait', async () => {
    const controller = new AbortController();
    const { fn, calls } = flaky(Infinity);
    const result = expect(withRetry(fn, { signal: controller.signal })).rejects.toThrow(
      'Retry aborted'
    );
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();

    await result;
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait when the call itself ended with the abort', async () => {
    const controller = new AbortController();
    const calls: number[] = [];
    const aborted = withRetry(
      async () => {
        calls.push(Date.now());
        controller.abort();
        throw rateLimit();
      },
      { signal: controller.signal }
    );

    await expect(aborted).rejects.toThrow('Retry aborted');
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never calls with a signal that is already aborted', async () => {
    const { fn, calls } = flaky(0);

    await expect(withRetry(fn, { signal: AbortSignal.abort() })).rejects.toThrow('Retry aborted');
    expect(calls).toEqual([]);
  });

  it('leaves no listener on a signal shared by many calls', async () => {
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, 'addEventListener');
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    const result = withRetry(flaky(2).fn, { signal: controller.signal });
    await vi.runAllTimersAsync();

    await result;
    expect(added).toHaveBeenCalledTimes(2);
    expect(removed.mock.calls.map((call) => call[1])).toEqual(
      added.mock.calls.map((call) => call[1])
    );
  });
});

describe('retryable', () => {
  it('passes the arguments to every attempt', async () => {
    const seen: number[][] = [];
    const add = retryable(async (a: number, b: number) => {
      seen.push([a, b]);
      if (seen.length === 1) throw rateLimit();
      return a + b;
    });
    const result = add(2, 3);
    await vi.runAllTimersAsync();

    expect(await result).toBe(5);
    expect(seen).toEqual([
      [2, 3],
      [2, 3],
    ]);
  });
});
