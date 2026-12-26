import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getNextCronMs } from '../cron';
import { SimpleTimerStore } from '../simple-timer-store';

const base = { workflowId: 'w', runId: 'r', nodeId: 'n' } as const;

describe('getNextCronMs', () => {
  it('keeps the wall-clock time of a time zone across a DST transition', () => {
    const from = Date.parse('2026-03-07T15:00:00Z');
    expect(getNextCronMs('0 9 * * *', from, 'America/New_York')).toBe(
      Date.parse('2026-03-08T13:00:00Z')
    );
  });

  it('reads the local time without a time zone', () => {
    const from = new Date(2026, 0, 1, 10, 0, 0).getTime();
    expect(getNextCronMs('  0 9 * * *  ', from)).toBe(new Date(2026, 0, 2, 9, 0, 0).getTime());
  });

  it('throws for an invalid expression', () => {
    expect(() => getNextCronMs('not a cron')).toThrow();
  });
});

describe('SimpleTimerStore', () => {
  let dir: string;
  let persistPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'timers-'));
    persistPath = join(dir, 'state', 'timers.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('takes the first time of a cron entry from the resolver, of others as given', async () => {
    const store = new SimpleTimerStore({
      resolveCronFiresAt: (cron, timezone) => (cron === '0 9 * * *' && timezone === 'UTC' ? 99 : 0),
    });
    const cron = await store.schedule({
      ...base,
      firesAt: 1,
      type: 'cron',
      cron: '0 9 * * *',
      timezone: 'UTC',
    });
    const once = await store.schedule({ ...base, firesAt: 42, type: 'fixed' });

    expect((await store.get(cron))?.firesAt).toBe(99);
    expect((await store.get(once))?.firesAt).toBe(42);
  });

  it('keeps every change over a restart, and gives new entries ids of their own', async () => {
    const store = new SimpleTimerStore({ persistPath });
    const add = () => store.schedule({ ...base, firesAt: Date.now() - 1, type: 'fixed' });
    const [due, fired, cancelled, paused] = [await add(), await add(), await add(), await add()];
    await store.markFired(fired);
    await store.cancel(cancelled);
    await store.update(paused, { enabled: false });

    const reloaded = new SimpleTimerStore({ persistPath });
    expect((await reloaded.getOverdue()).map((entry) => entry.id)).toEqual([due, paused]);
    expect((await reloaded.list({ enabled: false })).map((entry) => entry.id)).toEqual([paused]);
    const next = await reloaded.schedule({ ...base, firesAt: 0, type: 'fixed' });
    expect(await new SimpleTimerStore({ persistPath }).list()).toHaveLength(5);
    expect([due, fired, cancelled, paused]).not.toContain(next);
  });

  it('starts empty from a file it cannot read', async () => {
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{ half a fi');
    expect(await new SimpleTimerStore({ persistPath: broken }).list()).toEqual([]);
  });

  it('cleans up only finished entries created before the cutoff', async () => {
    const store = new SimpleTimerStore({ persistPath });
    const add = () => store.schedule({ ...base, firesAt: 0, type: 'fixed' });
    const [waiting, fired, cancelled] = [await add(), await add(), await add()];
    await store.markFired(fired);
    await store.cancel(cancelled);

    expect(await store.cleanup(Date.now() - 1000)).toBe(0);
    expect(await store.cleanup(Date.now() + 1)).toBe(2);
    const saved = JSON.parse(readFileSync(persistPath, 'utf-8')) as { id: string }[];
    expect(saved.map((entry) => entry.id)).toEqual([waiting]);
  });

  it('tells its listeners about a fired entry until they unsubscribe', async () => {
    const store = new SimpleTimerStore();
    const seen: string[] = [];
    const unsubscribe = store.onFire((entry) => seen.push(entry.id));
    const first = await store.schedule({ ...base, firesAt: 0, type: 'fixed' });
    const second = await store.schedule({ ...base, firesAt: 0, type: 'fixed' });
    await store.markFired(first);
    unsubscribe();
    await store.markFired(second);
    expect(seen).toEqual([first]);
  });
});
