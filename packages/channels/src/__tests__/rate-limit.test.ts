import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { rateLimit } from '../middleware/rate-limit';
import { pass } from './access-helpers';

describe('RateLimitMiddleware', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops messages past the limit, telling the user once', async () => {
    const mw = rateLimit({ maxPerMinute: 2 });
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await pass(mw));

    expect(results.map((result) => result.passed)).toEqual([true, true, false, false, false]);
    expect(results.flatMap((result) => result.replies)).toEqual([
      'Rate limit exceeded. Please wait a moment before sending another message.',
    ]);
  });

  it('counts each user of each channel type apart', async () => {
    const mw = rateLimit({ maxPerMinute: 1 });
    await pass(mw);

    expect((await pass(mw, { userId: 'user_2' })).passed).toBe(true);
    expect((await pass(mw, { channelType: 'discord' })).passed).toBe(true);
    expect((await pass(mw)).passed).toBe(false);
  });

  it('frees a place a minute after each message, and tells the user again next time', async () => {
    const mw = rateLimit({ maxPerMinute: 2, message: 'Slow down!' });
    await pass(mw);
    vi.advanceTimersByTime(30_000);
    await pass(mw);
    expect((await pass(mw)).replies).toEqual(['Slow down!']);

    vi.advanceTimersByTime(30_000);
    expect((await pass(mw)).passed).toBe(true);
    expect(await pass(mw)).toEqual({ passed: false, replies: ['Slow down!'] });

    vi.advanceTimersByTime(120_000);
    expect((await pass(mw)).passed).toBe(true);
  });

  it.each([0, -1, 2.5, NaN, Infinity, '10', null, undefined])(
    'refuses the limit %j',
    (maxPerMinute) => {
      expect(() => rateLimit({ maxPerMinute: maxPerMinute as number })).toThrow(
        `Invalid maxPerMinute: ${String(maxPerMinute)}`
      );
    }
  );
});
