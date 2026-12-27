import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CogitatorError, ErrorCode } from '@cogitator-ai/types';
import {
  createLLMFallbackExecutor,
  withFallback,
  withGracefulDegradation,
} from '../utils/fallback';
import { CircuitBreakerRegistry } from '../utils/circuit-breaker';

const rateLimited = new CogitatorError({
  message: 'rate limited',
  code: ErrorCode.LLM_RATE_LIMITED,
  retryable: true,
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Operations that keep the order they were called in and answer or fail as told */
function operations(outcomes: Record<string, string | Error>) {
  const order: string[] = [];
  const op = (name: string) => ({
    name,
    fn: async () => {
      order.push(name);
      const outcome = outcomes[name];
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  return { order, op };
}

describe('withFallback', () => {
  it('leaves the fallbacks alone while the primary works', async () => {
    const { order, op } = operations({ primary: 'primary', backup: 'backup' });
    const result = await withFallback({ primary: op('primary').fn, fallbacks: [op('backup')] });

    expect(result).toBe('primary');
    expect(order).toEqual(['primary']);
  });

  it('goes down the list until one works, telling each step', async () => {
    const { order, op } = operations({
      primary: new Error('p down'),
      first: new Error('f down'),
      second: 'ok',
      third: 'never',
    });
    const steps: string[] = [];
    const result = await withFallback({
      primary: op('primary').fn,
      fallbacks: [op('first'), op('second'), op('third')],
      onFallback: (from, to, error) => steps.push(`${from} > ${to}: ${error.message}`),
    });

    expect(result).toBe('ok');
    expect(order).toEqual(['primary', 'first', 'second']);
    expect(steps).toEqual(['primary > first: p down', 'first > second: f down']);
  });

  it('throws with the last error and what was tried when all fail', async () => {
    const last = new Error('b-fail');
    const { op } = operations({ primary: new Error('p-fail'), backup: last });
    const steps: string[] = [];

    await expect(
      withFallback({
        primary: op('primary').fn,
        fallbacks: [op('backup')],
        onFallback: (from, to) => steps.push(`${from} > ${to}`),
      })
    ).rejects.toMatchObject({
      message: 'All fallback options exhausted: b-fail',
      cause: last,
      details: { triedOperations: ['primary', 'backup'] },
    });
    expect(steps).toEqual(['primary > backup']);
  });

  it('skips a primary whose circuit is open', async () => {
    const { order, op } = operations({ primary: rateLimited, backup: 'backup' });
    const circuitBreakers = new CircuitBreakerRegistry({ failureThreshold: 1 });
    const run = () =>
      withFallback({ primary: op('primary').fn, fallbacks: [op('backup')], circuitBreakers });

    expect(await run()).toBe('backup');
    expect(await run()).toBe('backup');
    expect(order).toEqual(['primary', 'backup', 'backup']);
  });
});

describe('withFallback with retries and breakers', () => {
  it('goes to the next operation at once when a breaker is open, whatever retryIf says', async () => {
    const { order, op } = operations({ primary: rateLimited, backup: 'backup' });
    const circuitBreakers = new CircuitBreakerRegistry();
    circuitBreakers.get('primary').open();
    const start = Date.now();

    for (const retryIf of [undefined, () => true]) {
      const result = await withFallback({
        primary: op('primary').fn,
        fallbacks: [op('backup')],
        retry: { maxRetries: 2, retryIf },
        circuitBreakers,
      });
      expect(result).toBe('backup');
    }

    expect(order).toEqual(['backup', 'backup']);
    expect(Date.now()).toBe(start);
  });
});

describe('withGracefulDegradation', () => {
  it('returns the result while the operation works', async () => {
    const result = await withGracefulDegradation(async () => 'data', { defaultValue: 'fallback' });
    expect(result).toBe('data');
  });

  it('answers with the default once the retries are used up', async () => {
    const onDegraded = vi.fn();
    const fn = vi.fn().mockRejectedValue(rateLimited);
    const result = withGracefulDegradation(fn, {
      defaultValue: 'cached',
      retry: { maxRetries: 2 },
      onDegraded,
    });
    await vi.runAllTimersAsync();

    expect(await result).toBe('cached');
    expect(fn).toHaveBeenCalledTimes(3);
    expect(onDegraded.mock.calls).toEqual([[rateLimited]]);
  });
});

describe('createLLMFallbackExecutor', () => {
  it('moves to the next model after two retries of the first', async () => {
    const executor = createLLMFallbackExecutor(
      {
        providers: [
          { provider: 'openai', model: 'gpt-4' },
          { provider: 'anthropic', model: 'claude-3' },
        ],
      },
      new CircuitBreakerRegistry()
    );
    const calls: string[] = [];
    const result = executor(async (provider, model) => {
      calls.push(`${provider}:${model}`);
      if (provider === 'openai') throw rateLimited;
      return `response from ${provider}`;
    });
    await vi.runAllTimersAsync();

    expect(await result).toBe('response from anthropic');
    expect(calls).toEqual(['openai:gpt-4', 'openai:gpt-4', 'openai:gpt-4', 'anthropic:claude-3']);
  });

  it('keeps a breaker for each model by its name, so executors can share a registry', async () => {
    const breakers = new CircuitBreakerRegistry({ failureThreshold: 1 });
    const executor = (provider: string, model: string) =>
      createLLMFallbackExecutor({ providers: [{ provider, model }] }, breakers);
    const failing = executor(
      'openai',
      'a'
    )(async () => {
      throw rateLimited;
    });
    const failed = expect(failing).rejects.toThrow('All fallback options exhausted');
    await vi.runAllTimersAsync();
    await failed;

    expect(await executor('anthropic', 'b')(async () => 'ok')).toBe('ok');
    expect(Object.keys(breakers.getAllStats())).toEqual(['openai:a', 'anthropic:b']);
    expect(breakers.get('openai:a').getState()).toBe('open');
  });

  it('refuses an empty list of models', async () => {
    const executor = createLLMFallbackExecutor({ providers: [] }, new CircuitBreakerRegistry());
    await expect(executor(async () => 'x')).rejects.toThrow('At least one provider');
  });
});
