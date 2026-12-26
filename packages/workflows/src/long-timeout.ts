/** The longest delay one `setTimeout` takes: a longer one fires at once */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** A running timer of `startTimeout` */
export interface LongTimeout {
  clear(): void;
  /** Lets the process exit while the timer waits */
  unref(): void;
}

/**
 * `setTimeout` for any delay: one longer than a timer takes (about 24.8 days) waits in several
 * timers, and an infinite one never fires.
 */
export function startTimeout(callback: () => void, delayMs: number): LongTimeout {
  let timer: ReturnType<typeof setTimeout>;
  let referenced = true;

  const wait = (remaining: number): void => {
    timer =
      remaining > MAX_TIMER_DELAY_MS
        ? setTimeout(() => wait(remaining - MAX_TIMER_DELAY_MS), MAX_TIMER_DELAY_MS)
        : setTimeout(callback, remaining);
    if (!referenced) timer.unref?.();
  };
  wait(delayMs);

  return {
    clear: () => clearTimeout(timer),
    unref: () => {
      referenced = false;
      timer.unref?.();
    },
  };
}

/** Resolves after `delayMs`, or as soon as `signal` aborts */
export function sleep(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      timer.clear();
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = startTimeout(done, delayMs);
    signal?.addEventListener('abort', done, { once: true });
  });
}
