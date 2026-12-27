import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getEventListeners } from 'node:events';
import { sleep } from '../tools/sleep';
import { createToolContext } from './helpers/tool-context';

describe('sleep', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ends after the time asked for, and leaves no listener on the run', async () => {
    const { signal } = new AbortController();
    let ended = false;
    const result = Promise.resolve(sleep.execute({ ms: 100 }, createToolContext({ signal }))).then(
      (value) => {
        ended = true;
        return value;
      }
    );

    await vi.advanceTimersByTimeAsync(99);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ slept: 100, requested: 100 });
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });

  it('ends with the run, and leaves no timer behind', async () => {
    const controller = new AbortController();
    const result = sleep.execute({ ms: 60_000 }, createToolContext({ signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(40);
    controller.abort();
    expect(await result).toEqual({ error: 'Sleep aborted', slept: 40, requested: 60_000 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start in a run that has ended', async () => {
    const signal = AbortSignal.abort();
    expect(await sleep.execute({ ms: 60_000 }, createToolContext({ signal }))).toEqual({
      error: 'Sleep aborted',
      slept: 0,
      requested: 60_000,
    });
  });
});
