import { describe, it, expect, expectTypeOf, beforeEach, vi } from 'vitest';
import { InMemoryTaskStore } from '../task-store';
import { RedisTaskStore, type RedisClientLike } from '../redis-task-store';
import { TASK_OWNER_KEY } from '../ownership';
import type { A2ATask, TaskState, TaskStore } from '../types';

/** The commands every Redis client has, over a map. */
function mapRedis(): { client: RedisClientLike; data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    client: {
      get: async (key) => data.get(key) ?? null,
      set: async (key, value) => data.set(key, value),
      del: async (key) => data.delete(key),
      keys: async (pattern) =>
        [...data.keys()].filter((key) => key.startsWith(pattern.replace(/\*$/, ''))),
    },
  };
}

function createTask(id: string, overrides: Partial<A2ATask> = {}): A2ATask {
  return {
    kind: 'task',
    id,
    contextId: 'ctx_default',
    status: { state: 'working', timestamp: '2026-01-01T00:00:00.000Z' },
    history: [],
    artifacts: [],
    ...overrides,
  };
}

function at(id: string, day: number, state: TaskState = 'working'): A2ATask {
  return createTask(id, {
    status: { state, timestamp: `2026-01-0${day}T00:00:00.000Z` },
  });
}

const ids = async (tasks: Promise<A2ATask[]>) => (await tasks).map((task) => task.id);

const stores: Record<string, () => TaskStore> = {
  InMemoryTaskStore: () => new InMemoryTaskStore(),
  RedisTaskStore: () => new RedisTaskStore({ client: mapRedis().client }),
  'RedisTaskStore with MGET': () => {
    const { client, data } = mapRedis();
    return new RedisTaskStore({
      client: {
        ...client,
        get: async () => null,
        mget: async (...keys) => keys.map((key) => data.get(key) ?? null),
      },
    });
  },
};

describe.each(Object.keys(stores))('%s', (name) => {
  let store: TaskStore;

  beforeEach(() => {
    store = stores[name]();
  });

  it('lists the newest task first, a page at a time', async () => {
    for (const task of [at('old', 1), at('new', 3), at('mid', 2)]) await store.create(task);

    expect(await ids(store.list())).toEqual(['new', 'mid', 'old']);
    expect(await ids(store.list({ limit: 2 }))).toEqual(['new', 'mid']);
    expect(await ids(store.list({ offset: 1, limit: 1 }))).toEqual(['mid']);
    expect(await ids(store.list({ offset: 1 }))).toEqual(['mid', 'old']);
    expect(await ids(store.list({ limit: 0 }))).toEqual([]);
  });

  it('filters by context and state before it pages', async () => {
    await store.create({ ...at('a1', 1), contextId: 'a' });
    await store.create({ ...at('a2', 2, 'completed'), contextId: 'a' });
    await store.create({ ...at('b1', 3), contextId: 'b' });

    expect(await ids(store.list({ contextId: 'a' }))).toEqual(['a2', 'a1']);
    expect(await ids(store.list({ state: 'working' }))).toEqual(['b1', 'a1']);
    expect(await ids(store.list({ contextId: 'a', state: 'working', limit: 1 }))).toEqual(['a1']);
    expect(await ids(store.list({ contextId: 'nobody' }))).toEqual([]);
  });

  it('lists only the tasks a caller may see', async () => {
    await store.create({ ...at('ada', 1), metadata: { [TASK_OWNER_KEY]: 'ada' } });
    await store.create({ ...at('bob', 2), metadata: { [TASK_OWNER_KEY]: 'bob' } });
    await store.create(at('shared', 3));

    expect(await ids(store.list({ visibleTo: 'ada' }))).toEqual(['shared', 'ada']);
    expect(await ids(store.list({ visibleTo: null }))).toEqual(['shared']);
    expect(await ids(store.list())).toHaveLength(3);
  });

  it('puts a task without a readable time last', async () => {
    await store.create(createTask('undated', { status: { state: 'working', timestamp: 'soon' } }));
    await store.create(at('dated', 1));

    expect(await ids(store.list())).toEqual(['dated', 'undated']);
  });
});

describe.each(['InMemoryTaskStore', 'RedisTaskStore'])('a task in %s', (name) => {
  let store: TaskStore;

  beforeEach(() => {
    store = stores[name]();
  });

  it('is stored, changed field by field and deleted', async () => {
    const task = createTask('t1', { metadata: { kept: true } });
    await store.create(task);
    expect(await store.get('t1')).toEqual(task);

    const status = { state: 'completed' as const, timestamp: '2026-01-02T00:00:00.000Z' };
    await store.update('t1', { status });
    expect(await store.get('t1')).toEqual({ ...task, status });

    await store.delete('t1');
    expect(await store.get('t1')).toBeNull();
  });

  it('is not created by an update', async () => {
    await store.update('nope', { status: { state: 'completed' } });

    expect(await store.get('nope')).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it('is not shared with the objects that went in or came out', async () => {
    const task = createTask('t1');
    await store.create(task);
    task.status.state = 'failed';
    (await store.get('t1'))!.status.state = 'failed';
    (await store.list())[0].status.state = 'failed';

    expect((await store.get('t1'))?.status.state).toBe('working');
  });
});

describe('InMemoryTaskStore eviction', () => {
  it('evicts finished tasks before active ones, the oldest first', async () => {
    const store = new InMemoryTaskStore({ maxSize: 3 });
    await store.create(at('active-old', 1));
    await store.create(at('done-new', 3, 'completed'));
    await store.create(at('done-old', 2, 'failed'));
    await store.create(at('active-new', 4));
    expect(await ids(store.list())).toEqual(['active-new', 'done-new', 'active-old']);

    await store.create(at('active-newer', 5));
    expect(await ids(store.list())).toEqual(['active-newer', 'active-new', 'active-old']);
  });

  it('evicts the oldest task when every task is still active', async () => {
    const store = new InMemoryTaskStore({ maxSize: 2 });
    for (const task of [at('b', 2), at('a', 1), at('c', 3)]) await store.create(task);

    expect(await ids(store.list())).toEqual(['c', 'b']);
  });
});

describe('RedisTaskStore commands', () => {
  it('keeps tasks under the key prefix', async () => {
    const { client, data } = mapRedis();
    data.set('other:x', 'not a task');
    await new RedisTaskStore({ client }).create(createTask('t1'));
    await new RedisTaskStore({ client, keyPrefix: 'custom:' }).create(createTask('t2'));

    expect([...data.keys()]).toEqual(['other:x', 'a2a:task:t1', 'custom:t2']);
    expect(await ids(new RedisTaskStore({ client }).list())).toEqual(['t1']);
  });

  it('refreshes the ttl on every write, and needs SETEX for it', async () => {
    const { client, data } = mapRedis();
    const setex = vi.fn(async (key: string, _seconds: number, value: string) =>
      data.set(key, value)
    );
    const store = new RedisTaskStore({ client: { ...client, setex }, ttl: 1800 });
    await store.create(createTask('t1'));
    await store.update('t1', { status: { state: 'completed' } });

    expect(setex.mock.calls.map(([key, seconds]) => [key, seconds])).toEqual([
      ['a2a:task:t1', 1800],
      ['a2a:task:t1', 1800],
    ]);
    expect((await store.get('t1'))?.status.state).toBe('completed');
    expect(() => new RedisTaskStore({ client, ttl: 3600 })).toThrow(
      'ttl requires client.setex support'
    );
  });

  it('writes without a ttl when none is set, though the client has SETEX', async () => {
    const { client, data } = mapRedis();
    const setex = vi.fn();
    const store = new RedisTaskStore({ client: { ...client, setex } });
    await store.create(createTask('t1'));
    await store.update('t1', { status: { state: 'completed' } });

    expect(setex).not.toHaveBeenCalled();
    expect(data.get('a2a:task:t1')).toContain('completed');
  });

  it('updates in one script with the ttl, and restores empty arrays Lua encodes as {}', async () => {
    const { client, data } = mapRedis();
    const evaluate = vi.fn(
      async (_script: string, _keys: number, key: string, update: string, _ttl: string) => {
        const merged = {
          ...(JSON.parse(data.get(key) ?? '{}') as object),
          ...(JSON.parse(update) as object),
        };
        data.set(key, JSON.stringify(merged).replaceAll('[]', '{}'));
        return 1;
      }
    );
    const store = new RedisTaskStore({
      client: { ...client, setex: vi.fn(), eval: evaluate as RedisClientLike['eval'] },
    });
    const task = createTask('t1', { metadata: { empty: {} } });
    data.set('a2a:task:t1', JSON.stringify(task));
    await store.update('t1', { status: { state: 'completed' } });

    expect(evaluate.mock.calls[0].slice(1)).toEqual([
      1,
      'a2a:task:t1',
      '{"status":{"state":"completed"}}',
      '0',
    ]);
    const expected = { ...task, status: { state: 'completed' } };
    expect(await store.get('t1')).toEqual(expected);
    expect(await store.list()).toEqual([expected]);
  });

  it('follows the SCAN cursor across pages and lists a key SCAN repeats once', async () => {
    const { client } = mapRedis();
    const pages: Record<string, [string, string[]]> = {
      '0': ['17', ['a2a:task:t1']],
      '17': ['0', ['a2a:task:t1', 'a2a:task:t2']],
    };
    const scan = vi.fn(async (cursor: number | string) => pages[String(cursor)]);
    const keys = vi.fn(client.keys);
    const store = new RedisTaskStore({ client: { ...client, scan, keys } });
    await store.create(at('t1', 1));
    await store.create(at('t2', 2));

    expect(await ids(store.list())).toEqual(['t2', 't1']);
    expect(scan).toHaveBeenLastCalledWith('17', 'MATCH', 'a2a:task:*', 'COUNT', 100);
    expect(keys).not.toHaveBeenCalled();
  });

  it('skips a task that expired between listing the keys and reading them', async () => {
    const { client } = mapRedis();
    const keys = async () => ['a2a:task:gone', 'a2a:task:t1'];
    const store = new RedisTaskStore({ client: { ...client, keys } });
    await store.create(createTask('t1'));
    expect(await ids(store.list())).toEqual(['t1']);

    const batched = new RedisTaskStore({
      client: { ...client, keys, mget: async (...all) => Promise.all(all.map(client.get)) },
    });
    expect(await ids(batched.list())).toEqual(['t1']);
  });

  it('accepts the overloaded scan() of ioredis', () => {
    type Callback<T> = (err?: Error | null, result?: T) => void;
    type ScanReply = [cursor: string, elements: string[]];
    interface IoredisScan {
      scan(cursor: number | string, callback?: Callback<ScanReply>): Promise<ScanReply>;
      scan(
        cursor: number | string,
        countToken: 'COUNT',
        count: number | string,
        callback?: Callback<ScanReply>
      ): Promise<ScanReply>;
      scan(
        cursor: number | string,
        patternToken: 'MATCH',
        pattern: string,
        callback?: Callback<ScanReply>
      ): Promise<ScanReply>;
      scan(
        cursor: number | string,
        patternToken: 'MATCH',
        pattern: string,
        countToken: 'COUNT',
        count: number | string,
        callback?: Callback<ScanReply>
      ): Promise<ScanReply>;
    }

    expectTypeOf<IoredisScan['scan']>().toExtend<NonNullable<RedisClientLike['scan']>>();
  });
});
