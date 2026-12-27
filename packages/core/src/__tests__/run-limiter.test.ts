import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@cogitator-ai/types';
import { RunLimiter } from '../cogitator/run-limiter';

const never = new AbortController().signal;
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('RunLimiter', () => {
  it('hands a freed slot to the run that waited longest', async () => {
    const limiter = new RunLimiter(2);
    const order: string[] = [];
    const take = async (name: string) => {
      const release = await limiter.acquire(never);
      order.push(name);
      return release;
    };
    const releaseA = await take('a');
    await take('b');
    const c = take('c');
    const d = take('d');

    await settle();
    expect(order).toEqual(['a', 'b']);
    expect([limiter.running, limiter.queued]).toEqual([2, 2]);

    releaseA();
    releaseA();
    await c;
    await settle();
    expect(order).toEqual(['a', 'b', 'c']);
    expect([limiter.running, limiter.queued]).toEqual([2, 1]);

    (await c)();
    await d;
    expect(order).toEqual(['a', 'b', 'c', 'd']);
  });

  it('drops a waiting run from the queue when it aborts, and no other', async () => {
    const limiter = new RunLimiter(1);
    const release = await limiter.acquire(never);
    const controller = new AbortController();
    const quitting = limiter.acquire(controller.signal);
    const patient = limiter.acquire(never);

    controller.abort(new Error('gave up'));
    await expect(quitting).rejects.toThrow('gave up');
    expect(limiter.queued).toBe(1);

    release();
    (await patient)();
    expect([limiter.running, limiter.queued]).toEqual([0, 0]);
  });

  it('gives no slot to a run that aborted before it asked', async () => {
    const limiter = new RunLimiter(1);

    await expect(limiter.acquire(AbortSignal.abort(new Error('too late')))).rejects.toThrow(
      'too late'
    );
    expect(limiter.running).toBe(0);
  });

  it.each([0, 1.5])('refuses a limit of %s', (max) => {
    expect(() => new RunLimiter(max)).toThrow(
      expect.objectContaining({
        code: ErrorCode.CONFIGURATION_ERROR,
        message: expect.stringContaining('maxConcurrentRuns'),
      })
    );
  });
});
