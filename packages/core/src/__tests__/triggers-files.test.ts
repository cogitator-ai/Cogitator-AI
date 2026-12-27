import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxItem } from '@cogitator-ai/types';
import { experimental_fileTriggerStores } from '../triggers/file-stores';
import { experimental_FileInboxStore } from '../triggers/inbox';
import { SharedJsonFile } from '../triggers/json-file';
import { experimental_FileRoutineStore } from '../triggers/routine-stores';
import { FileTimerStore } from '../triggers/timer-stores';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cogitator-trigger-files-'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

interface Counter {
  count: number;
}

const counter = (path: string) =>
  new SharedJsonFile<Counter>(path, { empty: () => ({ count: 0 }) });

describe('SharedJsonFile', () => {
  it('keeps every change of several writers, in a folder it makes, and leaves only the file', async () => {
    const path = join(dir, 'deep', 'state.json');
    const files = [counter(path), counter(path), counter(path)];
    expect(await files[0].read()).toEqual({ count: 0 });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) => files[index % 3].update((value) => ++value.count))
    );
    expect([...results].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(await files[1].read()).toEqual({ count: 12 });
    expect(readdirSync(join(dir, 'deep'))).toEqual(['state.json']);
  });

  it('writes nothing of a change that fails, and takes the next one', async () => {
    const path = join(dir, 'state.json');
    const file = counter(path);
    await file.update((value) => void (value.count = 1));
    await expect(
      file.update((value) => {
        value.count = 99;
        throw new Error('no');
      })
    ).rejects.toThrow('no');
    expect(await file.read()).toEqual({ count: 1 });
    expect(await file.update((value) => ++value.count)).toBe(2);
    expect(readdirSync(dir)).toEqual(['state.json']);
  });

  it('reads the file again only once it changed', async () => {
    const path = join(dir, 'state.json');
    const reads: unknown[] = [];
    const file = new SharedJsonFile<Counter>(path, {
      empty: () => ({ count: 0 }),
      parse: (value) => {
        reads.push(value);
        return value as Counter;
      },
    });
    writeFileSync(path, '{"count":1}');
    expect(await file.read()).toEqual({ count: 1 });
    expect(await file.read()).toEqual({ count: 1 });
    expect(reads).toHaveLength(1);
    writeFileSync(path, '{"count":10}');
    expect(await file.read()).toEqual({ count: 10 });
  });

  it('takes over the lock a dead process left, and waits for a live one', async () => {
    const path = join(dir, 'state.json');
    const lock = `${path}.lock`;
    writeFileSync(lock, '1');
    const old = Date.now() / 1000 - 31;
    utimesSync(lock, old, old);
    expect(await counter(path).update((value) => ++value.count)).toBe(1);
    expect(existsSync(lock)).toBe(false);

    writeFileSync(lock, '1');
    let done = false;
    const waiting = counter(path)
      .update((value) => ++value.count)
      .then((count) => {
        done = true;
        return count;
      });
    await new Promise((settle) => setTimeout(settle, 40));
    expect(done).toBe(false);
    expect(readFileSync(path, 'utf-8')).toContain('1');
    rmSync(lock);
    expect(await waiting).toBe(2);
  });

  it('makes a change again when its lock was taken over meanwhile, and leaves the other lock', async () => {
    const path = join(dir, 'state.json');
    const lock = `${path}.lock`;
    let turns = 0;
    const slow = counter(path).update(async (value) => {
      if (++turns === 1) {
        const old = Date.now() / 1000 - 31;
        utimesSync(lock, old, old);
        await counter(path).update((other) => {
          other.count = 10;
        });
        writeFileSync(lock, 'a third process');
        setTimeout(() => {
          expect(readFileSync(lock, 'utf8')).toBe('a third process');
          rmSync(lock);
        }, 20);
      }
      return ++value.count;
    });
    expect(await slow).toBe(11);
    expect(turns).toBe(2);
    expect(existsSync(lock)).toBe(false);
  });

  it('gives up on a lock that stays held after 10 seconds, without breaking it', async () => {
    const path = join(dir, 'state.json');
    const lock = `${path}.lock`;
    writeFileSync(lock, '1');
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ['Date'] });
    const waiting = expect(counter(path).update((value) => ++value.count)).rejects.toThrow(
      /held by another process/
    );
    await new Promise((settle) => setTimeout(settle, 30));
    vi.setSystemTime(start + 10_500);
    await waiting;
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(path)).toBe(false);
  });
});

describe('a store file that is broken', () => {
  const routine = { id: 'r', prompt: 'p', target: { agent: 'a' } };
  const item: InboxItem = {
    id: 'i',
    kind: 'result',
    title: 't',
    summary: '',
    status: 'unread',
    createdAt: 1,
  };
  const timer = {
    workflowId: 'w',
    runId: 'r',
    nodeId: 'n',
    firesAt: 1,
    type: 'fixed' as const,
  };

  it.each<[string, string, string, (path: string) => [Promise<unknown>, Promise<unknown>]]>([
    [
      'routines cut in the middle',
      'routines.json',
      '{"version":1,"routines":{"kept"',
      (path) => {
        const store = new experimental_FileRoutineStore(path);
        return [store.listRoutines(), store.saveRoutine(routine)];
      },
    ],
    [
      'routines of a newer version',
      'routines.json',
      '{"version":2,"routines":{}}',
      (path) => {
        const store = new experimental_FileRoutineStore(path);
        return [store.listRoutines(), store.claimKey('k', 1_000)];
      },
    ],
    [
      'an inbox that is no list',
      'inbox.json',
      '{"items":[]}',
      (path) => {
        const store = new experimental_FileInboxStore(path);
        return [store.list(), store.add(item)];
      },
    ],
    [
      'timers that are no list',
      'timers.json',
      'null',
      () => {
        const store = new FileTimerStore(dir);
        return [store.list(), store.schedule(timer)];
      },
    ],
  ])('is neither read as empty nor written over: %s', async (_label, name, contents, use) => {
    const path = join(dir, name);
    writeFileSync(path, contents);
    const [read, write] = await Promise.allSettled(use(path));
    expect([read.status, write.status]).toEqual(['rejected', 'rejected']);
    expect(readFileSync(path, 'utf-8')).toBe(contents);
    expect(readdirSync(dir)).toEqual([name]);
  });

  it('reads a routine file written before a field was added', async () => {
    const path = join(dir, 'routines.json');
    writeFileSync(path, JSON.stringify({ version: 1, routines: { r: routine } }));
    const store = new experimental_FileRoutineStore(path);
    expect(await store.listRoutines()).toEqual([routine]);
    expect(await store.listRuns()).toEqual([]);
    expect(await store.listActiveRuns()).toEqual([]);
    expect(await store.listTriggerStates()).toEqual([]);
    expect(await store.claimKey('k', 60_000)).toBe(true);
  });
});

describe('experimental_FileInboxStore', () => {
  it('drops archived items first, then the oldest, past maxItems', async () => {
    const store = new experimental_FileInboxStore(join(dir, 'inbox.json'), { maxItems: 3 });
    const add = (id: string, createdAt: number, status: InboxItem['status'] = 'unread') =>
      store.add({ id, kind: 'result', title: id, summary: '', status, createdAt });
    const ids = async () => (await store.list()).map((entry) => entry.id);
    await add('a', 1);
    await add('b', 2, 'archived');
    await add('c', 3);
    await add('c', 3);
    expect(await ids()).toEqual(['c', 'b', 'a']);
    await add('d', 4);
    expect(await ids()).toEqual(['d', 'c', 'a']);
    await add('e', 5);
    expect(await ids()).toEqual(['e', 'd', 'c']);
  });
});

describe('experimental_fileTriggerStores', () => {
  it('keeps the three stores apart in one folder, by default the one of the environment', async () => {
    vi.stubEnv('COGITATOR_TRIGGERS_DIR', join(dir, 'from-env'));
    const stores = experimental_fileTriggerStores();
    expect(stores.dir).toBe(resolve(dir, 'from-env'));
    await stores.store.claimKey('k', 1_000);
    await stores.inbox.add({
      id: 'i',
      kind: 'result',
      title: 't',
      summary: '',
      status: 'unread',
      createdAt: 1,
    });
    await stores.schedules.schedule({
      workflowId: 'w',
      runId: 'r',
      nodeId: 'n',
      firesAt: 1,
      type: 'fixed',
    });
    const files = ['inbox.json', 'routines.json', join('schedules', 'timers.json')];
    for (const file of files) {
      expect(statSync(join(stores.dir, file)).mode & 0o777).toBe(0o600);
    }
    mkdirSync(join(dir, 'other'));
    expect(experimental_fileTriggerStores(join(dir, 'other')).dir).toBe(join(dir, 'other'));
  });
});
