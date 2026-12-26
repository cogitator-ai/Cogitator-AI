import { mkdtempSync, rmSync } from 'node:fs';
import { readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect } from 'vitest';
import type { CheckpointStore, WorkflowCheckpoint } from '@cogitator-ai/types';
import {
  PostgresCheckpointStore,
  RedisCheckpointStore,
  type CheckpointPgClient,
  type CheckpointRedisClient,
} from '../checkpoint-stores';
import { WorkflowBuilder } from '../builder';
import { FileCheckpointStore, InMemoryCheckpointStore } from '../checkpoint';
import { WorkflowExecutor } from '../executor';
import { createWorkflowManager } from '../manager/index';

/** Enough of Redis for the store: strings and sorted sets. */
function fakeRedis(): CheckpointRedisClient {
  const strings = new Map<string, string>();
  const sets = new Map<string, Map<string, number>>();
  return {
    get: async (key) => strings.get(key) ?? null,
    set: async (key, value) => {
      strings.set(key, value);
      return 'OK';
    },
    del: async (...keys) => keys.filter((key) => strings.delete(key)).length,
    zadd: async (key, score, member) => {
      const set = sets.get(key) ?? new Map<string, number>();
      set.set(member, score);
      sets.set(key, set);
      return 1;
    },
    zrange: async (key) =>
      [...(sets.get(key) ?? new Map<string, number>()).entries()]
        .sort(([, a], [, b]) => a - b)
        .map(([member]) => member),
    zrem: async (key, ...members) => {
      for (const member of members) sets.get(key)?.delete(member);
      return members.length;
    },
    zrangebyscore: async (key, min, max) =>
      [...(sets.get(key) ?? new Map<string, number>()).entries()]
        .filter(([, score]) => {
          const bound = (value: number | string) =>
            value === '-inf' ? -Infinity : value === '+inf' ? Infinity : Number(value);
          return score >= bound(min) && score <= bound(max);
        })
        .map(([member]) => member),
  };
}

/** A table of checkpoint rows behind the SQL the store sends. */
function fakePostgres(): CheckpointPgClient & { statements: string[] } {
  const rows = new Map<string, { workflow_name: string; data: string; created_at: number }>();
  const statements: string[] = [];
  return {
    statements,
    query: async (text, values = []) => {
      statements.push(text.replace(/\s+/g, ' ').trim());
      if (text.includes('CREATE')) return { rows: [] };
      if (text.startsWith('INSERT')) {
        const [id, workflowName, data, createdAt] = values as [string, string, string, number];
        rows.set(id, { workflow_name: workflowName, data, created_at: createdAt });
        return { rows: [] };
      }
      if (text.startsWith('DELETE')) {
        rows.delete(values[0] as string);
        return { rows: [] };
      }
      if (text.includes('WHERE id')) {
        const row = rows.get(values[0] as string);
        return { rows: row ? [{ data: JSON.parse(row.data) as unknown }] : [] };
      }
      return {
        rows: [...rows.values()]
          .filter((row) => row.workflow_name === values[0])
          .sort((a, b) => b.created_at - a.created_at)
          .map((row) => ({ data: row.data })),
      };
    },
  };
}

const checkpoint = (id: string, workflowName: string, timestamp: number): WorkflowCheckpoint => ({
  id,
  workflowId: `wf_${id}`,
  workflowName,
  state: { step: id },
  completedNodes: ['a'],
  nodeResults: { a: { ok: true } },
  timestamp,
});

const directories: string[] = [];
function checkpointDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cogitator-checkpoints-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe.each<[string, () => CheckpointStore]>([
  ['InMemoryCheckpointStore', () => new InMemoryCheckpointStore()],
  ['FileCheckpointStore', () => new FileCheckpointStore(join(checkpointDirectory(), 'new', 'dir'))],
  ['RedisCheckpointStore', () => new RedisCheckpointStore({ client: fakeRedis() })],
  ['PostgresCheckpointStore', () => new PostgresCheckpointStore({ client: fakePostgres() })],
])('%s', (_name, createStore) => {
  it('saves, loads, lists newest first per workflow and deletes', async () => {
    const store = createStore();
    await store.save(checkpoint('c1', 'orders', 100));
    await store.save(checkpoint('c2', 'orders', 300));
    await store.save(checkpoint('c3', 'billing', 200));

    expect(await store.load('c2')).toEqual(checkpoint('c2', 'orders', 300));
    expect((await store.list('orders')).map((c) => c.id)).toEqual(['c2', 'c1']);
    expect((await store.list('billing')).map((c) => c.id)).toEqual(['c3']);

    await store.delete('c2');
    expect(await store.load('c2')).toBeNull();
    expect((await store.list('orders')).map((c) => c.id)).toEqual(['c1']);
    expect(await store.load('missing')).toBeNull();
    await expect(store.delete('missing')).resolves.toBeUndefined();
    expect(await store.list('unknown')).toEqual([]);
  });

  it('is not changed through a checkpoint it was given or handed out', async () => {
    const store = createStore();
    const given = checkpoint('c1', 'orders', 100);
    await store.save(given);
    given.completedNodes.push('sneaky');
    (await store.load('c1'))?.completedNodes.push('sneaky');
    (await store.list('orders'))[0].completedNodes.push('sneaky');

    expect(await store.load('c1')).toEqual(checkpoint('c1', 'orders', 100));
  });

  it('overwrites a checkpoint saved again under the same id', async () => {
    const store = createStore();
    await store.save(checkpoint('c1', 'orders', 100));
    await store.save({ ...checkpoint('c1', 'refunds', 500), completedNodes: ['a', 'b'] });

    expect((await store.load('c1'))?.completedNodes).toEqual(['a', 'b']);
    expect(await store.list('orders')).toEqual([]);
    expect((await store.list('refunds')).map((c) => c.id)).toEqual(['c1']);
  });
});

it('InMemoryCheckpointStore forgets everything once cleared', async () => {
  const store = new InMemoryCheckpointStore();
  await store.save(checkpoint('c1', 'orders', 1));
  store.clear();
  expect(await store.list('orders')).toEqual([]);
});

describe('FileCheckpointStore', () => {
  it('keeps an id that looks like a path inside its directory', async () => {
    const outside = checkpointDirectory();
    const directory = join(outside, 'store');
    const store = new FileCheckpointStore(directory);
    await store.save(checkpoint('../../escaped', 'orders', 1));

    expect(await readdir(outside)).toEqual(['store']);
    expect(await readdir(directory)).toEqual(['escaped.json']);
    expect((await store.load('../../escaped'))?.id).toBe('../../escaped');
  });

  it('lists the checkpoints it can read, but does not hide a broken one that is asked for', async () => {
    const directory = checkpointDirectory();
    const store = new FileCheckpointStore(directory);
    await store.save(checkpoint('c1', 'orders', 1));
    await writeFile(join(directory, 'torn.json'), '{"id":"torn","workflowName":"ord');
    await writeFile(join(directory, 'notes.txt'), 'not a checkpoint');

    expect((await store.list('orders')).map((c) => c.id)).toEqual(['c1']);
    await expect(store.load('torn')).rejects.toThrow(SyntaxError);
  });
});

describe('RedisCheckpointStore ttl', () => {
  it('sets the ttl on the checkpoint and its workflow index at every save', async () => {
    const expired: [string, number][] = [];
    const client: CheckpointRedisClient = {
      ...fakeRedis(),
      expire: async (key, seconds) => {
        expired.push([key, seconds]);
        return 1;
      },
    };
    const store = new RedisCheckpointStore({ client, keyPrefix: 'p', ttl: 60 });

    await store.save(checkpoint('c1', 'orders', Date.now()));

    expect(expired).toEqual([
      ['p:checkpoint:c1', 60],
      ['p:workflow:orders', 60],
    ]);
  });

  it('drops the index entries of checkpoints older than the ttl', async () => {
    const client: CheckpointRedisClient = { ...fakeRedis(), expire: async () => 1 };
    const store = new RedisCheckpointStore({ client, keyPrefix: 'p', ttl: 60 });
    await client.zadd('p:workflow:orders', Date.now() - 120_000, 'gone');

    await store.save(checkpoint('c1', 'orders', Date.now()));

    expect(await client.zrange('p:workflow:orders', 0, -1)).toEqual(['c1']);
  });

  it('refuses a ttl without expire on the client, or one that is not whole seconds', () => {
    const { expire: _expire, ...withoutExpire } = { ...fakeRedis(), expire: async () => 1 };
    expect(() => new RedisCheckpointStore({ client: withoutExpire, ttl: 60 })).toThrow('expire');
    const client = { ...fakeRedis(), expire: async () => 1 };
    expect(() => new RedisCheckpointStore({ client, ttl: 0 })).toThrow('positive');
    expect(() => new RedisCheckpointStore({ client, ttl: 1.5 })).toThrow('positive');
  });
});

describe('PostgresCheckpointStore', () => {
  it('creates its table once, before the first query', async () => {
    const client = fakePostgres();
    const store = new PostgresCheckpointStore({ client, table: 'app.checkpoints' });

    await store.save(checkpoint('c1', 'orders', 1));
    await store.load('c1');

    const creates = client.statements.filter((sql) => sql.startsWith('CREATE'));
    expect(creates).toHaveLength(2);
    expect(creates[0]).toContain('CREATE TABLE IF NOT EXISTS app.checkpoints');
  });

  it('creates its table at the next query when Postgres was not up at the first', async () => {
    const { query, statements } = fakePostgres();
    let up = false;
    const client: CheckpointPgClient = {
      query: (...args) => (up ? query(...args) : Promise.reject(new Error('connection refused'))),
    };
    const store = new PostgresCheckpointStore({ client });
    await expect(store.load('c1')).rejects.toThrow('connection refused');
    up = true;
    expect(await store.load('c1')).toBeNull();
    expect(statements[0]).toContain('CREATE TABLE IF NOT EXISTS');
  });

  it('refuses table names that are not plain identifiers', () => {
    expect(
      () => new PostgresCheckpointStore({ client: fakePostgres(), table: 'x; DROP TABLE y' })
    ).toThrow('Invalid checkpoint table name');
  });
});

describe('resuming from a checkpoint', () => {
  it('runs only what is left and hands finished outputs to the next node', async () => {
    const runs: string[] = [];
    let emailWorks = false;
    const workflow = new WorkflowBuilder<{ sent?: string }>('orders')
      .initialState({})
      .addNode('charge', async () => {
        runs.push('charge');
        return { output: 'receipt-1' };
      })
      .addNode(
        'ship',
        async (ctx) => {
          runs.push('ship');
          return { output: `parcel for ${String(ctx.input)}` };
        },
        { after: ['charge'] }
      )
      .addNode(
        'email',
        async (ctx) => {
          runs.push('email');
          if (!emailWorks) throw new Error('mail server down');
          return { state: { sent: String(ctx.input) } };
        },
        { after: ['ship'] }
      )
      .build();
    const store = new InMemoryCheckpointStore();
    const executor = new WorkflowExecutor({} as never, store);

    await executor.execute(workflow, undefined, {
      checkpoint: true,
      checkpointStrategy: 'per-node',
    });
    const [latest] = await store.list('orders');
    emailWorks = true;
    const resumed = await executor.resume(workflow, latest.id);

    expect(runs).toEqual(['charge', 'ship', 'email', 'email']);
    expect(resumed.state.sent).toBe('parcel for receipt-1');
  });
});

describe('replaying a run from a node', () => {
  it('runs that node and everything after it again, keeping what came before', async () => {
    const runs: string[] = [];
    const workflow = new WorkflowBuilder<{ total?: string }>('pipeline')
      .initialState({})
      .addNode('fetch', async () => {
        runs.push('fetch');
        return { output: 'data' };
      })
      .addNode(
        'clean',
        async (ctx) => {
          runs.push('clean');
          return { output: `clean ${String(ctx.input)}` };
        },
        { after: ['fetch'] }
      )
      .addNode(
        'report',
        async (ctx) => {
          runs.push('report');
          return { state: { total: String(ctx.input) } };
        },
        { after: ['clean'] }
      )
      .build();
    const manager = createWorkflowManager({
      cogitator: {} as never,
      checkpointStore: new InMemoryCheckpointStore(),
    });

    await manager.execute(workflow);
    const [run] = await manager.listRuns({ workflowName: 'pipeline' });
    runs.length = 0;
    const replayed = await manager.replay(workflow, run.id, 'clean');

    expect(runs).toEqual(['clean', 'report']);
    expect(replayed.state.total).toBe('clean data');
    manager.dispose();
  });
});
