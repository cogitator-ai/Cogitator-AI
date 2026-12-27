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
      const slot = await limiter.acquire(never);
      order.push(name);
      return slot;
    };
    const a = await take('a');
    await take('b');
    const c = take('c');
    const d = take('d');

    await settle();
    expect(order).toEqual(['a', 'b']);
    expect([limiter.running, limiter.queued]).toEqual([2, 2]);

    a.release();
    a.release();
    await c;
    await settle();
    expect(order).toEqual(['a', 'b', 'c']);
    expect([limiter.running, limiter.queued]).toEqual([2, 1]);

    (await c).release();
    await d;
    expect(order).toEqual(['a', 'b', 'c', 'd']);
  });

  it('drops a waiting run from the queue when it aborts, and no other', async () => {
    const limiter = new RunLimiter(1);
    const slot = await limiter.acquire(never);
    const controller = new AbortController();
    const quitting = limiter.acquire(controller.signal);
    const patient = limiter.acquire(never);

    controller.abort(new Error('gave up'));
    await expect(quitting).rejects.toThrow('gave up');
    expect(limiter.queued).toBe(1);

    slot.release();
    (await patient).release();
    expect([limiter.running, limiter.queued]).toEqual([0, 0]);
  });

  it('gives no slot to a run that aborted before it asked', async () => {
    const limiter = new RunLimiter(1);

    await expect(limiter.acquire(AbortSignal.abort(new Error('too late')))).rejects.toThrow(
      'too late'
    );
    expect(limiter.running).toBe(0);
  });

  it('lends the slot of a run to one run at a time that it waits for, when no other is free', async () => {
    const limiter = new RunLimiter(2);
    const parent = await limiter.acquire(never);
    const free = await limiter.acquire(never, parent);
    expect(limiter.running).toBe(2);

    const child = await limiter.acquire(never, parent);
    const grandchild = await limiter.acquire(never, child);
    const order: string[] = [];
    const next = limiter.acquire(never, parent).then((slot) => {
      order.push('next child');
      return slot;
    });
    const stranger = limiter.acquire(never).then((slot) => {
      order.push('stranger');
      return slot;
    });
    child.release();
    await settle();
    expect(order).toEqual([]);

    grandchild.release();
    await settle();
    expect(order).toEqual(['next child']);
    expect([limiter.running, limiter.queued]).toEqual([2, 1]);

    parent.release();
    await settle();
    expect(order).toEqual(['next child']);
    (await next).release();
    await settle();
    expect(order).toEqual(['next child', 'stranger']);

    free.release();
    (await stranger).release();
    expect([limiter.running, limiter.queued]).toEqual([0, 0]);
  });

  it('forgets a run that gave up waiting for the slot of the run that started it', async () => {
    const limiter = new RunLimiter(1);
    const parent = await limiter.acquire(never);
    const first = await limiter.acquire(never, parent);
    const controller = new AbortController();
    const quitting = limiter.acquire(controller.signal, parent);
    controller.abort(new Error('gave up'));
    await expect(quitting).rejects.toThrow('gave up');

    first.release();
    const second = await limiter.acquire(never, parent);
    second.release();
    parent.release();
    expect([limiter.running, limiter.queued]).toEqual([0, 0]);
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
