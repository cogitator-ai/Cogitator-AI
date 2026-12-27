import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronExpressionParser } from 'cron-parser';
import type { TimerEntry, TimerStore } from '@cogitator-ai/types';
import { experimental_createCronEngine } from '../triggers/cron';
import { experimental_TimerPoller, type TimerPollerOptions } from '../triggers/poller';
import {
  experimental_Scheduler,
  type ScheduleInput,
  type SchedulerOptions,
} from '../triggers/scheduler';
import { FileTimerStore, InMemoryTimerStore } from '../triggers/timer-stores';

const NOW = Date.parse('2026-03-02T09:30:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const cron = experimental_createCronEngine(CronExpressionParser);

const base = { workflowId: 'w', runId: 'r', nodeId: 'n', firesAt: NOW, type: 'fixed' as const };

beforeEach(() => {
  vi.useFakeTimers({
    now: NOW,
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cogitator-timer-stores-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe.each<[string, () => InMemoryTimerStore | FileTimerStore]>([
  ['InMemory', () => new InMemoryTimerStore()],
  ['File', () => new FileTimerStore(dir)],
])('%s timer store', (_name, create) => {
  let store: InMemoryTimerStore | FileTimerStore;
  beforeEach(() => {
    store = create();
  });

  it('gives what is due, oldest first, without what fired or was cancelled', async () => {
    const at = (firesAt: number) => store.schedule({ ...base, firesAt });
    const now = await at(NOW);
    const early = await at(NOW - 2);
    await at(NOW + 1);
    const cancelled = await at(NOW - 1);
    const fired = await at(NOW - 1);
    await store.cancel(cancelled);
    await store.markFired(fired);
    expect((await store.getOverdue()).map((timer) => timer.id)).toEqual([early, now]);
    expect((await store.getPending()).map((timer) => timer.firesAt)).toEqual([
      NOW - 2,
      NOW,
      NOW + 1,
    ]);
  });

  it('settles a timer once: a fired one is not cancelled, a cancelled one never fires', async () => {
    const heard: string[] = [];
    store.onFire(() => {
      throw new Error('a listener that fails');
    });
    const off = store.onFire((timer) => heard.push(timer.id));
    const fired = await store.schedule(base);
    const cancelled = await store.schedule(base);
    await store.cancel(cancelled);
    for (const id of [fired, fired, cancelled, 'missing']) await store.markFired(id);
    await store.cancel(fired);
    expect(heard).toEqual([fired]);
    expect(await store.get(fired)).toMatchObject({ fired: true, cancelled: false });
    expect(await store.get(cancelled)).toMatchObject({ fired: false, cancelled: true });
    off();
    await store.markFired(await store.schedule(base));
    expect(heard).toEqual([fired]);
  });

  it('patches a timer without changing its id, and none that is missing', async () => {
    const id = await store.schedule(base);
    await store.update(id, { id: 'other', firesAt: NOW + 5 });
    await store.update('missing', { firesAt: 1 });
    expect(await store.get(id)).toMatchObject({ id, firesAt: NOW + 5 });
    expect(await store.count()).toBe(1);
  });

  it('cleans up only settled timers older than asked', async () => {
    const old = await Promise.all([0, 1, 2].map(() => store.schedule(base)));
    await store.markFired(old[0]);
    await store.cancel(old[1]);
    vi.setSystemTime(NOW + DAY);
    const recent = await store.schedule(base);
    await store.markFired(recent);
    expect(await store.cleanup(2 * DAY)).toBe(0);
    expect(await store.cleanup(HOUR)).toBe(2);
    expect((await store.list()).map((timer) => timer.id).sort()).toEqual([old[2], recent].sort());
  });

  it('finds timers by what they belong to, their state and time, a page at a time', async () => {
    const add = (firesAt: number, extra: Partial<TimerEntry> = {}) =>
      store.schedule({ ...base, firesAt, ...extra });
    const a = await add(3, { workflowId: 'a', enabled: false });
    const b = await add(1, { runId: 'b', type: 'cron' });
    const c = await add(2, { nodeId: 'c' });
    await store.markFired(b);
    await store.cancel(c);
    const ids = async (options: Parameters<InMemoryTimerStore['query']>[0]) =>
      (await store.query(options)).map((timer) => timer.id);
    expect(await ids({})).toEqual([b, c, a]);
    expect(await ids({ status: 'pending' })).toEqual([a]);
    expect(await ids({ status: 'fired' })).toEqual([b]);
    expect(await ids({ status: 'cancelled' })).toEqual([c]);
    expect(await ids({ firesBefore: 2 })).toEqual([b, c]);
    expect(await ids({ firesAfter: 2 })).toEqual([c, a]);
    expect(await ids({ nodeId: 'c' })).toEqual([c]);
    expect(await ids({ offset: 1, limit: 1 })).toEqual([c]);
    expect((await store.getByWorkflow('a')).map((timer) => timer.id)).toEqual([a]);
    expect((await store.getByRun('b')).map((timer) => timer.id)).toEqual([b]);
    expect((await store.list({ enabled: true })).map((timer) => timer.id)).toEqual([b, c]);
    expect((await store.list({ enabled: false })).map((timer) => timer.id)).toEqual([a]);
    expect((await store.list({ type: 'cron' })).map((timer) => timer.id)).toEqual([b]);
    await store.clear();
    expect(await store.count()).toBe(0);
  });
});

/** A store that claims timers: `held` are the claims this worker has, in the order of `log` */
class ClaimingStore extends InMemoryTimerStore {
  readonly claimTtl = 30_000;
  readonly log: string[] = [];
  /** Timers another worker took */
  readonly taken = new Set<string>();
  broken = false;

  async renew(id: string): Promise<boolean> {
    if (this.broken) throw new Error('the store is down');
    this.log.push(`renew ${id}`);
    return !this.taken.has(id);
  }

  async release(id: string): Promise<void> {
    this.log.push(`release ${id}`);
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('claims of a worker', () => {
  let store: ClaimingStore;
  const lost: string[] = [];
  const errors: string[] = [];
  beforeEach(() => {
    store = new ClaimingStore();
    lost.length = 0;
    errors.length = 0;
  });
  const listeners = {
    onClaimLost: (entry: TimerEntry) => void lost.push(entry.id),
    onError: (error: Error) => void errors.push(error.message),
  };
  const scheduler = (fire: SchedulerOptions['fire'], extra: Partial<SchedulerOptions> = {}) =>
    new experimental_Scheduler({ store, cron, fire, ...listeners, ...extra });

  it('are renewed three times a lease while the work runs, and given back once it moved on', async () => {
    const work = deferred();
    const id = await store.schedule({ ...base, type: 'recurring', interval: HOUR });
    const running = scheduler(() => work.promise).processNow();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.log).toEqual(Array.from({ length: 4 }, () => `renew ${id}`));
    work.resolve();
    await running;
    expect(store.log.at(-1)).toBe(`release ${id}`);
    const settled = store.log.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.log).toHaveLength(settled);
    expect((await store.get(id))?.firesAt).toBe(NOW + HOUR);
  });

  it('lost before the work starts leave the timer to the other worker', async () => {
    const id = await store.schedule(base);
    store.taken.add(id);
    const fired: string[] = [];
    await scheduler(({ entry }) => void fired.push(entry.id)).processNow();
    expect(fired).toEqual([]);
    expect(lost).toEqual([id]);
    expect((await store.get(id))?.fired).toBe(false);
    expect(store.log).toEqual([`renew ${id}`]);
  });

  it('that cannot be confirmed start nothing', async () => {
    await store.schedule(base);
    store.broken = true;
    const fired: string[] = [];
    await scheduler(({ entry }) => void fired.push(entry.id)).processNow();
    expect(fired).toEqual([]);
    expect(errors).toEqual(['the store is down']);
    expect(lost).toEqual([]);
  });

  it('lost while the work runs abort it, once, and are not renewed again', async () => {
    const id = await store.schedule(base);
    const work = deferred();
    let signal: AbortSignal | undefined;
    const running = scheduler((fire) => {
      signal = fire.signal;
      return work.promise;
    }).processNow();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signal?.aborted).toBe(false);
    store.taken.add(id);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lost).toEqual([id]);
    expect(store.log).toHaveLength(3);
    work.resolve();
    await running;
  });

  it('survive a renewal the store failed once', async () => {
    const id = await store.schedule(base);
    const work = deferred();
    let signal: AbortSignal | undefined;
    const running = scheduler((fire) => {
      signal = fire.signal;
      return work.promise;
    }).processNow();
    await vi.advanceTimersByTimeAsync(0);
    store.broken = true;
    await vi.advanceTimersByTimeAsync(10_000);
    store.broken = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(errors).toEqual(['the store is down']);
    expect(signal?.aborted).toBe(false);
    expect(store.log).toEqual([`renew ${id}`, `renew ${id}`]);
    work.resolve();
    await running;
    expect((await store.get(id))?.fired).toBe(true);
  });

  it('past the batch of a poll are given back', async () => {
    const [first, second] = [await store.schedule(base), await store.schedule(base)];
    await scheduler(() => undefined, { batchSize: 1 }).processNow();
    expect(store.log).toEqual([`renew ${first}`, `release ${second}`]);
  });

  it('of paused timers and of those out of retries are given back', async () => {
    const paused = await store.schedule({ ...base, enabled: false });
    const spent = await store.schedule({ ...base, consecutiveErrors: 5 });
    await scheduler(() => undefined).processNow();
    expect(store.log).toEqual([`release ${paused}`, `release ${spent}`]);
  });

  it('are given back by a poll that stops before it reached them', async () => {
    const ids = [await store.schedule(base), await store.schedule({ ...base, firesAt: NOW })];
    const work = deferred();
    const fired: string[] = [];
    const s = scheduler(({ entry }) => {
      fired.push(entry.id);
      return work.promise;
    });
    await s.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = s.stop();
    work.resolve();
    await stopping;
    expect(fired).toEqual([ids[0]]);
    expect(store.log).toEqual([`renew ${ids[0]}`, `release ${ids[1]}`]);
    expect((await store.get(ids[1]))?.fired).toBe(false);
  });
});

describe('experimental_TimerPoller', () => {
  const store = (overdue: () => Promise<TimerEntry[]>): TimerStore =>
    Object.assign(new InMemoryTimerStore(), { getOverdue: overdue });
  const poller = (extra: Partial<TimerPollerOptions> & Pick<TimerPollerOptions, 'store'>) =>
    new experimental_TimerPoller({ process: async () => undefined, pollInterval: 1_000, ...extra });

  it('polls at once and each interval, never twice at a time, and not after it stopped', async () => {
    let polls = 0;
    let slow: Promise<void> | undefined;
    const p = poller({
      store: store(async () => {
        polls++;
        await slow;
        return [];
      }),
    });
    p.start();
    p.start();
    expect(polls).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(polls).toBe(2);
    const gate = deferred();
    slow = gate.promise;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(polls).toBe(3);
    expect(await p.poll()).toBe(0);
    let stopped = false;
    const stopping = p.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    gate.resolve();
    await stopping;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(polls).toBe(3);
  });

  it('waits an interval before its first poll when it is not immediate', async () => {
    let polls = 0;
    const p = poller({
      immediate: false,
      store: store(async () => {
        polls++;
        return [];
      }),
    });
    p.start();
    await vi.advanceTimersByTimeAsync(999);
    expect(polls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(polls).toBe(1);
    await p.stop();
  });

  it('goes on after a poll the store failed and a timer that failed', async () => {
    const errors: string[] = [];
    const ran: string[] = [];
    let polls = 0;
    const entry = (id: string): TimerEntry => ({
      ...base,
      id,
      cancelled: false,
      fired: false,
      createdAt: NOW,
    });
    const p = poller({
      store: store(async () => {
        if (++polls === 1) throw new Error('store');
        return polls === 2 ? [entry('bad'), entry('good')] : [];
      }),
      process: async ({ id }) => {
        if (id === 'bad') throw new Error('timer');
        ran.push(id);
      },
      onError: (error, failed) => void errors.push(`${error.message} ${failed?.id ?? '-'}`),
    });
    p.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(errors).toEqual(['store -', 'timer bad']);
    expect(ran).toEqual(['good']);
    await p.stop();
  });
});

describe('entries of the scheduler', () => {
  let store: InMemoryTimerStore;
  let fired: number[];
  beforeEach(() => {
    store = new InMemoryTimerStore();
    fired = [];
  });
  const scheduler = (extra: Partial<SchedulerOptions> = {}) =>
    new experimental_Scheduler({
      store,
      cron,
      fire: ({ occurrence }) => void fired.push(occurrence),
      ...extra,
    });
  const failing = () => {
    throw new Error('boom');
  };

  it.each<[string, ScheduleInput, Partial<TimerEntry>]>([
    ['a time', { at: NOW + 5 }, { firesAt: NOW + 5, type: 'fixed' }],
    ['a date', { at: new Date(NOW + 5) }, { firesAt: NOW + 5 }],
    ['a date as text', { at: '2026-03-02T10:00:00+01:00' }, { firesAt: NOW - 30 * MINUTE }],
    ['a delay', { delayMs: 5 }, { firesAt: NOW + 5, type: 'fixed' }],
    ['a delay in the past', { delayMs: -5 }, { firesAt: NOW }],
    [
      'cron in a time zone',
      { cron: ' 0  9 * * * ', timezone: 'America/New_York', catchUp: 'none', catchUpWindowMs: 1 },
      {
        firesAt: Date.parse('2026-03-02T14:00:00Z'),
        type: 'cron',
        cron: '0 9 * * *',
        timezone: 'America/New_York',
        catchUp: 'none',
        catchUpWindowMs: 1,
      },
    ],
  ])('are added by %s', async (_label, input, expected) => {
    expect(await scheduler().add(input)).toMatchObject(expected);
  });

  it.each<[string, ScheduleInput]>([
    ['nothing', {}],
    ['two times', { at: NOW, delayMs: 1 }],
    ['a date that is none', { at: 'tomorrow' }],
    ['no interval', { intervalMs: 0 }],
    ['an interval back in time', { intervalMs: -1 }],
    ['an interval that is no number', { intervalMs: NaN }],
    ['a cron expression that is none', { cron: '99 * * * *' }],
    ['a time zone nobody knows', { cron: '@daily', timezone: 'Nowhere/City' }],
  ])('are refused with %s', async (_label, input) => {
    await expect(scheduler().add(input)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await store.count()).toBe(0);
  });

  it('that repeat move on after a failure, and are skipped after five in a row until resumed', async () => {
    const s = scheduler({ fire: failing });
    const { id } = await s.add({ intervalMs: MINUTE });
    for (let failures = 1; failures <= 5; failures++) {
      vi.setSystemTime(NOW + failures * MINUTE);
      await s.processNow();
      expect(await store.get(id)).toMatchObject({
        consecutiveErrors: failures,
        lastRunStatus: 'error',
        lastError: 'boom',
        firesAt: NOW + (failures + 1) * MINUTE,
      });
    }
    vi.setSystemTime(NOW + 10 * MINUTE);
    await s.processNow();
    expect(await store.get(id)).toMatchObject({ lastRunStatus: 'skipped', consecutiveErrors: 5 });
    await s.resume(id);
    expect(await store.get(id)).toMatchObject({
      enabled: true,
      consecutiveErrors: 0,
      firesAt: NOW + 11 * MINUTE,
    });
  });

  it('forget their failures after a run that worked', async () => {
    const id = await store.schedule({
      ...base,
      type: 'recurring',
      interval: HOUR,
      consecutiveErrors: 4,
      lastError: 'old',
    });
    await scheduler().processNow();
    const entry = await store.get(id);
    expect(entry).toMatchObject({ consecutiveErrors: 0, lastRunStatus: 'ok', lastRunAt: NOW });
    expect(entry?.lastError).toBeUndefined();
  });

  it('that fire once stay due when resumed late, one ahead of time is left as it is', async () => {
    const s = scheduler();
    const late = await store.schedule({ ...base, firesAt: NOW - HOUR, enabled: false });
    const ahead = await store.schedule({
      ...base,
      firesAt: NOW + HOUR,
      type: 'recurring',
      interval: DAY,
      enabled: false,
    });
    await s.resume(late);
    await s.resume(ahead);
    await s.resume('missing');
    expect((await store.get(late))?.firesAt).toBe(NOW - HOUR);
    expect((await store.get(ahead))?.firesAt).toBe(NOW + HOUR);
    await s.processNow();
    expect(fired).toEqual([NOW - HOUR]);
  });

  it('whose work goes on wait until the time it holds them, their failures kept', async () => {
    const id = await store.schedule({ ...base, consecutiveErrors: 2 });
    const s = scheduler({ fire: () => ({ holdUntil: NOW + HOUR }) });
    await s.processNow();
    expect(await store.get(id)).toMatchObject({
      fired: false,
      firesAt: NOW + HOUR,
      consecutiveErrors: 2,
      lastRunAt: NOW,
      lastOccurrence: NOW,
    });
  });

  it.each<[number, boolean]>([
    [60_000, true],
    [60_001, false],
  ])('without catch-up fire %d ms late: %s', async (late, fires) => {
    const id = await store.schedule({
      ...base,
      firesAt: NOW - late,
      type: 'recurring',
      interval: DAY,
      catchUp: 'none',
    });
    await scheduler().processNow();
    expect(fired).toEqual(fires ? [NOW - late] : []);
    expect((await store.get(id))?.firesAt).toBe(NOW - late + DAY);
  });

  it('that were catching up stop at the occurrence that failed and go on from the next time', async () => {
    const id = await store.schedule({
      ...base,
      firesAt: NOW - 3 * MINUTE,
      type: 'recurring',
      interval: MINUTE,
      catchUp: 'all',
    });
    await scheduler({
      fire: ({ occurrence }) => {
        fired.push(occurrence);
        if (occurrence === NOW - 2 * MINUTE) failing();
      },
    }).processNow();
    expect(fired).toEqual([NOW - 3 * MINUTE, NOW - 2 * MINUTE]);
    expect(await store.get(id)).toMatchObject({
      lastOccurrence: NOW - 3 * MINUTE,
      firesAt: NOW + MINUTE,
    });
  });

  it('are run a batch per poll, a hundred by default', async () => {
    for (let index = 0; index < 101; index++) await store.schedule(base);
    const s = scheduler();
    expect(await s.processNow()).toBe(100);
    expect(await s.processNow()).toBe(1);
    expect(fired).toHaveLength(101);
  });

  it('that ended are cleaned up hourly, a week after they were made', async () => {
    const s = scheduler();
    const done = await store.schedule(base);
    await s.processNow();
    vi.setSystemTime(NOW + 7 * DAY);
    await s.processNow();
    expect(await store.get(done)).not.toBeNull();
    vi.setSystemTime(NOW + 7 * DAY + 30 * MINUTE);
    await s.processNow();
    expect(await store.get(done)).not.toBeNull();
    vi.setSystemTime(NOW + 7 * DAY + HOUR);
    await s.processNow();
    expect(await store.get(done)).toBeNull();
  });

  it.each<[SchedulerOptions['cleanup'], number[]]>([
    [undefined, [HOUR]],
    ['age', [HOUR]],
    ['cutoff', [NOW - HOUR]],
    [false, []],
  ])('are cleaned up as the store reads it: %s', async (cleanup, expected) => {
    const asked: number[] = [];
    store.cleanup = async (olderThan) => {
      asked.push(olderThan);
      return 0;
    };
    await scheduler({ retentionMs: HOUR, ...(cleanup !== undefined && { cleanup }) }).processNow();
    expect(asked).toEqual(expected);
  });

  it('are copied for their next time with all they carry, in append mode', async () => {
    const carried = {
      workflowId: 'heartbeat',
      runId: 'user',
      nodeId: 'reminder',
      type: 'cron' as const,
      cron: '0 * * * *',
      timezone: 'UTC',
      catchUp: 'latest' as const,
      catchUpWindowMs: DAY,
      trigger: { agent: 'worker' },
      metadata: { description: 'Drink water' },
      name: 'water',
    };
    const id = await store.schedule({ ...carried, firesAt: NOW - 30 * MINUTE });
    await scheduler({ reschedule: 'append', fire: failing }).processNow();
    const [next, ...others] = await store.getPending();
    expect(others).toEqual([]);
    expect(next.id).not.toBe(id);
    expect(next).toMatchObject({
      ...carried,
      firesAt: NOW + 30 * MINUTE,
      lastRunAt: NOW,
      lastRunStatus: 'error',
      lastError: 'boom',
      consecutiveErrors: 1,
    });
  });

  it.each<[string, (id: string) => Promise<void>, Array<boolean | undefined>]>([
    ['cancelled', (id) => store.cancel(id), []],
    ['paused', (id) => store.update(id, { enabled: false }), [false]],
  ])('%s while they run stay so in append mode', async (_label, act, expected) => {
    const id = await store.schedule({ ...base, type: 'recurring', interval: MINUTE });
    await scheduler({ reschedule: 'append', fire: async () => act(id) }).processNow();
    expect((await store.getPending()).map((entry) => entry.enabled)).toEqual(expected);
  });

  it('that fire once and failed stay due in append mode, best effort ones do not', async () => {
    const once = await store.schedule(base);
    const effort = await store.schedule({ ...base, metadata: { bestEffort: true } });
    await scheduler({ reschedule: 'append', fire: failing }).processNow();
    expect((await store.getPending()).map((entry) => entry.id)).toEqual([once]);
    expect(await store.get(effort)).toMatchObject({ fired: true, consecutiveErrors: 0 });
  });

  it('end when nextFire says there is no next time', async () => {
    const id = await store.schedule({ ...base, type: 'recurring', interval: MINUTE });
    await scheduler({ nextFire: () => null }).processNow();
    expect((await store.get(id))?.fired).toBe(true);
  });
});
