import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CogitatorError, ErrorCode } from '@cogitator-ai/types';
import {
  CircuitBreaker,
  CircuitBreakerRegistry,
  type CircuitBreakerOptions,
} from '../utils/circuit-breaker';

const overloaded = new CogitatorError({
  message: 'overloaded',
  code: ErrorCode.LLM_RATE_LIMITED,
  retryable: true,
});

const ok = async (): Promise<string> => 'ok';

async function fail(breaker: CircuitBreaker, error: Error = overloaded): Promise<void> {
  await expect(breaker.execute(() => Promise.reject(error))).rejects.toBe(error);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A breaker that opened after one failure and may be tried again after 100 ms */
async function openBreaker(options: CircuitBreakerOptions = {}): Promise<CircuitBreaker> {
  const breaker = new CircuitBreaker({ failureThreshold: 1, resetTimeout: 100, ...options });
  await fail(breaker);
  expect(breaker.getState()).toBe('open');
  return breaker;
}

describe('CircuitBreaker', () => {
  it('opens at the threshold of failures in a row and then calls nothing', async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 2 });
    await fail(breaker);
    await breaker.execute(ok);
    await fail(breaker);
    expect(breaker.getState()).toBe('closed');
    await fail(breaker);
    expect(breaker.getState()).toBe('open');

    const fn = vi.fn(ok);
    await expect(breaker.execute(fn)).rejects.toMatchObject({ code: ErrorCode.CIRCUIT_OPEN });
    expect(fn).not.toHaveBeenCalled();
  });

  it('takes a setting given as undefined for one left out', async () => {
    const breaker = new CircuitBreaker({
      failureThreshold: undefined,
      resetTimeout: undefined,
      halfOpenRequests: undefined,
    });
    const fail = () => breaker.execute(async () => Promise.reject(new Error('ECONNRESET')));
    for (let i = 0; i < 5; i++) {
      expect(breaker.getState()).toBe('closed');
      await expect(fail()).rejects.toThrow('ECONNRESET');
    }
    expect(breaker.getState()).toBe('open');

    vi.setSystemTime(Date.now() + 30_000);
    await breaker.execute(async () => 'ok');
    expect(breaker.getState()).toBe('half-open');
  });

  it('does not count an error that says nothing about the health of the service', async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1 });
    await fail(
      breaker,
      new CogitatorError({ message: 'bad input', code: ErrorCode.VALIDATION_ERROR })
    );
    expect(breaker.getState()).toBe('closed');
  });

  it('counts what isFailure says instead', async () => {
    const breaker = new CircuitBreaker({
      failureThreshold: 1,
      isFailure: (e) => e.name === 'Mine',
    });
    await fail(breaker);
    expect(breaker.getState()).toBe('closed');
    await fail(breaker, Object.assign(new Error('mine'), { name: 'Mine' }));
    expect(breaker.getState()).toBe('open');
  });

  it('closes again after enough good calls past the reset time', async () => {
    const changes: string[] = [];
    const breaker = await openBreaker({
      halfOpenRequests: 2,
      onStateChange: (from, to) => changes.push(`${from} > ${to}`),
    });
    vi.advanceTimersByTime(99);
    await expect(breaker.execute(ok)).rejects.toThrow('Circuit breaker is open');

    vi.advanceTimersByTime(1);
    expect(await breaker.execute(ok)).toBe('ok');
    expect(breaker.getState()).toBe('half-open');
    await breaker.execute(ok);
    expect(breaker.getState()).toBe('closed');
    expect(changes).toEqual(['closed > open', 'open > half-open', 'half-open > closed']);
  });

  it('opens for another full reset time when the trial call fails', async () => {
    const breaker = await openBreaker();
    vi.advanceTimersByTime(100);
    await fail(breaker);
    expect(breaker.getState()).toBe('open');

    vi.advanceTimersByTime(99);
    await expect(breaker.execute(ok)).rejects.toThrow('Circuit breaker is open');
    vi.advanceTimersByTime(1);
    expect(await breaker.execute(ok)).toBe('ok');
  });

  it('starts the count of failures anew once it closed', async () => {
    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      resetTimeout: 100,
      halfOpenRequests: 1,
    });
    await fail(breaker);
    await fail(breaker);
    vi.advanceTimersByTime(100);
    await breaker.execute(ok);
    expect(breaker.getState()).toBe('closed');

    await fail(breaker);
    expect(breaker.getState()).toBe('closed');
  });

  it('opens and closes by hand', async () => {
    const breaker = new CircuitBreaker();
    breaker.open();
    await expect(breaker.execute(ok)).rejects.toThrow('Circuit breaker is open');
    breaker.close();
    expect(await breaker.execute(ok)).toBe('ok');
  });
});

describe('CircuitBreakerRegistry', () => {
  it('keeps a breaker of its own for each name', async () => {
    const registry = new CircuitBreakerRegistry({ failureThreshold: 1 });
    await registry.get('a').execute(ok);
    await fail(registry.get('b'));

    expect(registry.getAllStats()).toEqual({
      a: {
        state: 'closed',
        failures: 0,
        successes: 1,
        totalRequests: 1,
        lastSuccess: expect.any(Date),
        lastFailure: undefined,
      },
      b: {
        state: 'open',
        failures: 1,
        successes: 0,
        totalRequests: 1,
        lastSuccess: undefined,
        lastFailure: expect.any(Date),
      },
    });
  });

  it('closes every breaker on resetAll', async () => {
    const registry = new CircuitBreakerRegistry({ failureThreshold: 1 });
    await fail(registry.get('a'));
    registry.resetAll();

    expect(await registry.get('a').execute(ok)).toBe('ok');
    expect(registry.getAllStats().a).toMatchObject({ failures: 0, totalRequests: 1 });
  });
});
