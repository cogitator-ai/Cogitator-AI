import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../client/http-error.js';
import { isRetryableError, withRetry } from '../client/retry.js';

const network = () => new Error('network error');

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('isRetryableError', () => {
  it.each([
    ...[408, 429, 502, 503, 504].map((status) => new HttpError(status, 'x')),
    new TypeError('Load failed'),
    new Error('Network unreachable'),
    new Error('fetch failed'),
    new Error('Timeout'),
    new Error('HTTP 503 Service Unavailable'),
  ])('retries %s', (error) => {
    expect(isRetryableError(error)).toBe(true);
  });

  it.each([
    ...[400, 401, 404, 500].map(
      (status) => new HttpError(status, `Request failed: ${status} - fetch blew up`)
    ),
    new Error('validation failed'),
    new DOMException('fetch aborted', 'AbortError'),
    'network error',
  ])('does not retry %s', (error) => {
    expect(isRetryableError(error)).toBe(false);
  });
});

describe('withRetry', () => {
  it.each([
    ['doubles the wait by default', undefined, [100, 200, 400]],
    ['adds one delay per attempt with linear backoff', 'linear' as const, [100, 200, 300]],
  ])('%s, and throws the last error', async (_name, backoff, waits) => {
    const calls: number[] = [];
    const fn = vi.fn(async () => {
      calls.push(Date.now());
      throw network();
    });
    const failed = expect(
      withRetry(fn, { maxRetries: 3, delay: 100, ...(backoff && { backoff }) })
    ).rejects.toThrow('network error');
    await vi.runAllTimersAsync();
    await failed;
    expect(calls.slice(1).map((time, i) => time - calls[i])).toEqual(waits);
  });

  it('returns the first answer that comes', async () => {
    const fn = vi.fn().mockRejectedValueOnce(network()).mockResolvedValue('ok');
    const result = withRetry(fn, { maxRetries: 3, delay: 100 });
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['without a config', network(), undefined],
    ['with a maxRetries that is no number', network(), { maxRetries: Number.NaN }],
    ['on an error another try cannot help', new Error('validation failed'), { maxRetries: 3 }],
  ])('tries once %s', async (_name, error, config) => {
    const fn = vi.fn().mockRejectedValue(error);
    await expect(withRetry(fn, config)).rejects.toBe(error);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('stops waiting when aborted, and does not try again once it is', async () => {
    const controller = new AbortController();
    const fn = vi.fn().mockRejectedValue(network());
    const waiting = withRetry(fn, { maxRetries: 3, delay: 10_000 }, controller.signal);
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    await expect(withRetry(fn, { maxRetries: 3 }, controller.signal)).rejects.toThrow('network');
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
