import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { TimerEntry } from '@cogitator-ai/types';
import {
  AbortError,
  calculateTimerDelay,
  createTimerNodeHelpers,
  cronWaitNode,
  delayNode,
  dynamicDelayNode,
  executeTimerNode,
  InMemoryTimerStore,
  parseDuration,
  formatDuration,
  RecurringTimerScheduler,
  TimerManager,
  untilNode,
  type TimerManagerConfig,
} from '../timers/index';

const NOW = Date.parse('2026-01-01T10:07:00Z');
const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('durations', () => {
  it.each([
    ['500ms', 500],
    ['5s', 5000],
    ['2m', 120_000],
    ['1h', 3_600_000],
    ['1d', 86_400_000],
    ['1w', 604_800_000],
    ['2.5h', 9_000_000],
    ['3 S', 3000],
  ])('parses %s', (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each(['invalid', '5sec', '1h 30m', '1000', '-5s', ''])('refuses "%s"', (text) => {
    expect(() => parseDuration(text)).toThrow(`Invalid duration format: ${text}`);
  });

  it.each([
    [999, '999ms'],
    [1000, '1.0s'],
    [60_000, '1.0m'],
    [90_000, '1.5m'],
    [3_600_000, '1.0h'],
    [86_400_000, '1.0d'],
  ])('formats %s ms', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe('calculateTimerDelay', () => {
  const state = { wait: 42, at: NOW + 5000 };

  it.each([
    ['a fixed delay', delayNode('n', 10), 10],
    ['a delay from the state', dynamicDelayNode<typeof state>('n', (s) => s.wait), 42],
    ['the next cron occurrence', cronWaitNode('n', '*/15 * * * *'), 8 * MINUTE],
    [
      'a cron occurrence in a time zone',
      cronWaitNode('n', '0 9 * * *', { timezone: 'America/New_York' }),
      (3 * 60 + 53) * MINUTE,
    ],
    ['a moment as a number', untilNode<typeof state>('n', (s) => s.at), 5000],
    ['a moment as a date', untilNode<typeof state>('n', (s) => new Date(s.at)), 5000],
    ['a moment that has passed', untilNode<typeof state>('n', () => NOW - 1), 0],
  ])('waits for %s', (_name, node, delay) => {
    expect(calculateTimerDelay(node, state)).toBe(delay);
  });

  it('refuses a cron node with a bad expression when it is made', () => {
    expect(() => cronWaitNode('n', 'every day')).toThrow('Invalid cron expression: every day');
  });
});

describe('executeTimerNode', () => {
  let store: InMemoryTimerStore;
  const context = (signal?: AbortSignal) => ({
    workflowId: 'wf',
    runId: 'run',
    nodeId: 'wait',
    timerStore: store,
    signal,
  });

  beforeEach(() => {
    store = new InMemoryTimerStore();
  });

  it('waits out the delay and keeps nothing in the store unless asked to', async () => {
    let done = false;
    const waiting = executeTimerNode(delayNode('wait', 1000), {}, context());
    void waiting.then(() => (done = true));

    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(waiting).resolves.toMatchObject({
      scheduledAt: NOW,
      firesAt: NOW + 1000,
      waited: 1000,
      cancelled: false,
    });
    expect(await store.getByRun('run')).toEqual([]);
  });

  it('waits out a delay longer than one timer can take', async () => {
    const DAY = 24 * 60 * 60_000;
    let done = false;
    const waiting = executeTimerNode(delayNode('wait', 60 * DAY), {}, context());
    void waiting.then(() => (done = true));

    await vi.advanceTimersByTimeAsync(60 * DAY - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).resolves.toMatchObject({ firesAt: NOW + 60 * DAY });

    const controller = new AbortController();
    const forever = executeTimerNode(delayNode('wait', Infinity), {}, context(controller.signal));
    const stopped = expect(forever).rejects.toBeInstanceOf(AbortError);
    await vi.advanceTimersByTimeAsync(60 * DAY);
    controller.abort();
    await stopped;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('records a persisted timer and marks it fired once the wait is over', async () => {
    const onScheduled = vi.fn();
    const onFired = vi.fn();
    const helpers = createTimerNodeHelpers(store);
    const waiting = helpers.executeTimerNode(
      helpers.untilNode('wait', () => NOW + 1000, { onScheduled, onFired }),
      {},
      context()
    );
    await vi.advanceTimersByTimeAsync(999);
    const [pending] = await store.getByRun('run');
    expect(pending).toMatchObject({
      workflowId: 'wf',
      nodeId: 'wait',
      type: 'fixed',
      firesAt: NOW + 1000,
      fired: false,
      metadata: { nodeType: 'until', delay: 1000 },
    });
    expect(onScheduled).toHaveBeenCalledWith(expect.objectContaining({ id: pending.id }));
    expect(onFired).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).resolves.toMatchObject({ timerId: pending.id });
    expect(onFired).toHaveBeenCalledWith(expect.objectContaining({ id: pending.id, fired: true }));
  });

  it('rejects at once when the run was already aborted', async () => {
    await expect(
      executeTimerNode(delayNode('wait', 1000), {}, context(AbortSignal.abort()))
    ).rejects.toBeInstanceOf(AbortError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops on an abort, and a resumed run waits only for what was left', async () => {
    const onCancelled = vi.fn();
    const onFired = vi.fn();
    const node = delayNode('wait', 5000, { persist: true, onCancelled, onFired });
    const controller = new AbortController();
    const interrupted = executeTimerNode(node, {}, context(controller.signal));
    interrupted.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(2000);
    controller.abort();

    await expect(interrupted).rejects.toBeInstanceOf(AbortError);
    const [timer] = await store.getByRun('run');
    expect(timer).toMatchObject({
      cancelled: true,
      fired: false,
      metadata: { interrupted: true },
    });
    expect(onCancelled).toHaveBeenCalledTimes(1);
    expect(onFired).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    const other = executeTimerNode(
      delayNode('other', 100, { persist: true }),
      {},
      {
        ...context(),
        nodeId: 'other',
      }
    );
    const resumed = executeTimerNode(node, {}, context());
    await vi.advanceTimersByTimeAsync(100);
    await expect(other).resolves.toMatchObject({ waited: 100 });
    await vi.advanceTimersByTimeAsync(1900);
    await expect(resumed).resolves.toMatchObject({ firesAt: NOW + 5000, waited: 2000 });

    const again = executeTimerNode(node, {}, context());
    await vi.advanceTimersByTimeAsync(5000);
    await expect(again).resolves.toMatchObject({ waited: 5000 });
  });

  it('reports a timer cancelled through its store, which the next execution does not take over', async () => {
    const onCancelled = vi.fn();
    const onFired = vi.fn();
    const cancelled = executeTimerNode(
      delayNode('wait', 1000, {
        persist: true,
        onCancelled,
        onFired,
        onScheduled: (entry) => void store.cancel(entry.id),
      }),
      {},
      context()
    );
    await vi.advanceTimersByTimeAsync(1000);
    await expect(cancelled).resolves.toMatchObject({ cancelled: true });
    expect(onCancelled).toHaveBeenCalledTimes(1);
    expect(onFired).not.toHaveBeenCalled();

    const next = executeTimerNode(delayNode('wait', 60, { persist: true }), {}, context());
    await vi.advanceTimersByTimeAsync(60);
    await expect(next).resolves.toMatchObject({ waited: 60, cancelled: false });
  });
});

describe('TimerManager', () => {
  let store: InMemoryTimerStore;
  let manager: TimerManager;
  const handled: string[] = [];

  const managing = (config: TimerManagerConfig = {}) => {
    manager = new TimerManager(store, config);
    manager.setDefaultHandler((entry) => void handled.push(entry.nodeId));
    return manager;
  };
  const schedule = (nodeId: string, firesAt: number, overrides: Partial<TimerEntry> = {}) =>
    store.schedule({
      workflowId: 'wf',
      runId: 'run',
      nodeId,
      firesAt,
      type: 'fixed',
      ...overrides,
    });

  beforeEach(() => {
    handled.length = 0;
    store = new InMemoryTimerStore();
  });

  afterEach(async () => {
    await manager.stop();
  });

  it('fires the timers missed while it was down, then each one when it is due', async () => {
    const onTimerMissed = vi.fn();
    const missed = await schedule('missed', NOW - 5000);
    await schedule('due', NOW + 3000);
    await managing({ onTimerMissed }).start();

    expect(handled).toEqual(['missed']);
    expect(onTimerMissed).toHaveBeenCalledWith(expect.objectContaining({ id: missed }), 5000);

    await vi.advanceTimersByTimeAsync(2000);
    expect(handled).toEqual(['missed']);
    await vi.advanceTimersByTimeAsync(2000);
    expect(handled).toEqual(['missed', 'due']);
    expect(await manager.getStats()).toMatchObject({
      running: true,
      processedTotal: 2,
      overdueProcessed: 1,
      errorTotal: 0,
      activeTimers: 0,
    });
  });

  it('fires nothing more once stopped', async () => {
    await schedule('due', NOW + 1000);
    await managing().start();
    await manager.stop();

    await vi.advanceTimersByTimeAsync(5000);
    expect(handled).toEqual([]);
    expect(manager.isRunning()).toBe(false);
  });

  it('hands a timer to the handler of its workflow until that is removed', async () => {
    const own: string[] = [];
    const remove = managing().registerHandler('wf', (entry) => void own.push(entry.nodeId));

    await schedule('first', NOW - 1);
    await schedule('foreign', NOW - 1, { workflowId: 'other' });
    expect(await manager.processNow()).toBe(2);
    remove();
    await schedule('second', NOW - 1);
    await manager.processNow();

    expect(own).toEqual(['first']);
    expect(handled).toEqual(['foreign', 'second']);
  });

  it('tries a failing timer again until maxRetries, then gives it up', async () => {
    const onDeadLetter = vi.fn();
    const onError = vi.fn();
    const id = await schedule('broken', NOW - 1);
    managing({ maxRetries: 2, onDeadLetter, onError }).setDefaultHandler(async () => {
      throw new Error('no route');
    });

    await manager.processNow();
    expect(await store.get(id)).toMatchObject({
      fired: false,
      consecutiveErrors: 1,
      lastError: 'no route',
    });
    expect(onDeadLetter).not.toHaveBeenCalled();

    await manager.processNow();
    expect(await store.get(id)).toMatchObject({ fired: true, consecutiveErrors: 2 });
    expect(onDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({ id }),
      expect.objectContaining({ message: 'no route' })
    );
    expect(await manager.processNow()).toBe(0);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('cancels only what is still pending of a run or a workflow', async () => {
    managing();
    await store.markFired(await schedule('fired', NOW));
    await schedule('a', NOW + 1000);
    await schedule('b', NOW + 1000, { runId: 'other-run' });
    await schedule('c', NOW + 1000, { runId: 'third-run' });
    await schedule('d', NOW + 1000, { workflowId: 'other' });

    expect(await manager.cancelRun('run')).toBe(2);
    expect(await manager.cancelWorkflow('wf')).toBe(2);
    expect((await manager.getPendingTimers()).map((entry) => entry.nodeId)).toEqual([]);
  });

  it('drops finished timers past their age on its own schedule', async () => {
    await store.markFired(await schedule('old', NOW));
    await managing({ cleanupMaxAge: 30_000, cleanupInterval: MINUTE }).start();

    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(await manager.getRunTimers('run')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await manager.getRunTimers('run')).toEqual([]);
    expect((await manager.getStats()).cleanedUpTotal).toBe(1);
  });

  it('schedules a recurring timer again after each run until it is cancelled', async () => {
    const recurring = new RecurringTimerScheduler(managing());
    manager.setDefaultHandler(async (entry) => {
      handled.push(entry.nodeId);
      await recurring.scheduleNext(String(entry.metadata?.recurringId), entry.runId);
    });
    await recurring.scheduleRecurring('beat', {
      workflowId: 'wf',
      runId: 'run',
      nodeId: 'beat',
      interval: 10_000,
      startImmediately: true,
    });
    await manager.start();
    expect(handled).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(handled).toHaveLength(2);

    await recurring.cancelRecurring('beat');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(handled).toHaveLength(2);
    expect(await recurring.scheduleNext('beat', 'run')).toBeNull();
  });
});
