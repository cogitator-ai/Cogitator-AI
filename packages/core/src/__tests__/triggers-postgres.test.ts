import { describe, expect, it } from 'vitest';
import type { InboxFilter, InboxItem } from '@cogitator-ai/types';
import { experimental_PostgresInboxStore } from '../triggers/inbox';
import { experimental_PostgresRoutineStore } from '../triggers/routine-stores';
import { createIfMissing, fromJson, tablePrefix, type TriggerStorePgClient } from '../triggers/pg';

type Rows = Array<Record<string, unknown>>;

/** A client that keeps what it was asked and answers with `reply` */
function client(reply: (sql: string, values: unknown[]) => Rows = () => []) {
  const calls: { sql: string; values: unknown[] }[] = [];
  const pg: TriggerStorePgClient = {
    query: async (text, values = []) => {
      const sql = text.replace(/\s+/g, ' ').trim();
      calls.push({ sql, values });
      return { rows: sql.startsWith('CREATE') ? [] : reply(sql, values) };
    },
  };
  const queries = () => calls.filter((call) => !call.sql.startsWith('CREATE'));
  return { pg, calls, queries };
}

const pgError = (code: string) => Object.assign(new Error(code), { code });

describe('tables of the Postgres stores', () => {
  it.each(['23505', '42P07', '42710'])(
    'are created again when another process made them at once (%s)',
    async (code) => {
      let tries = 0;
      const racing: TriggerStorePgClient = {
        query: async () => {
          if (++tries === 1) throw pgError(code);
          return { rows: [] };
        },
      };
      await createIfMissing(racing, 'CREATE TABLE IF NOT EXISTS t (id TEXT)');
      expect(tries).toBe(2);
    }
  );

  it('are not tried again on any other error', async () => {
    let tries = 0;
    const denied: TriggerStorePgClient = {
      query: async () => {
        tries++;
        throw pgError('42501');
      },
    };
    await expect(createIfMissing(denied, 'CREATE TABLE t (id TEXT)')).rejects.toThrow('42501');
    expect(tries).toBe(1);
  });

  it.each([
    [
      'routine',
      (pg: TriggerStorePgClient) => new experimental_PostgresRoutineStore({ client: pg }),
    ],
    ['inbox', (pg: TriggerStorePgClient) => new experimental_PostgresInboxStore({ client: pg })],
  ])('of the %s store are made once, and again after a failure', async (_name, create) => {
    let down = true;
    let created = 0;
    const store = create({
      query: async (text) => {
        if (!text.trim().startsWith('CREATE')) return { rows: [] };
        if (down) throw new Error('the database is down');
        created++;
        return { rows: [] };
      },
    });
    const use = () => ('releaseKey' in store ? store.releaseKey('x') : store.delete('x'));
    await expect(use()).rejects.toThrow('is down');
    down = false;
    await Promise.all([use(), use()]);
    const once = created;
    expect(once).toBeGreaterThan(0);
    await use();
    expect(created).toBe(once);
  });

  it.each(['_t1', 'app.routines'])('may be named %s', (name) => {
    expect(tablePrefix(name, 'inbox')).toBe(name);
  });

  it.each(['', '1a', 'a.b.c', 'a b', 'a;', 'a\n'])('may not be named %j', (name) => {
    expect(() => tablePrefix(name, 'inbox')).toThrow(/Invalid inbox table prefix/);
    const { pg } = client();
    if (name !== '') {
      expect(() => new experimental_PostgresInboxStore({ client: pg, table: name })).toThrow();
    }
  });

  it('read JSONB as an object or as its text', () => {
    expect(fromJson('{"a":1}')).toEqual({ a: 1 });
    expect(fromJson({ a: 1 })).toEqual({ a: 1 });
  });
});

describe('experimental_PostgresRoutineStore', () => {
  it('wins a claim only with the row it wrote, and claims for at least a millisecond', async () => {
    const taken = client();
    expect(await new experimental_PostgresRoutineStore({ client: taken.pg }).claimKey('k', 0)).toBe(
      false
    );
    expect(taken.queries().at(-1)?.values).toEqual(['k', 1]);
  });

  it('claims even when the sweep of old claims fails, and sweeps again the next time', async () => {
    let sweeps = 0;
    const { pg } = client((sql) => {
      if (!sql.startsWith('DELETE')) return [{ key: 'k' }];
      sweeps++;
      throw new Error('deadlock');
    });
    const store = new experimental_PostgresRoutineStore({ client: pg });
    expect(await store.claimKey('a', 1_000)).toBe(true);
    expect(await store.claimKey('b', 1_000)).toBe(true);
    expect(sweeps).toBe(2);
  });

  it('keeps no secret as text', async () => {
    const { pg, calls } = client();
    const store = new experimental_PostgresRoutineStore({ client: pg });
    await expect(
      store.saveRoutine({
        id: 'r',
        prompt: 'p',
        target: { agent: 'a' },
        triggers: [{ kind: 'api', token: 'plain' }],
      })
    ).rejects.toThrow(/env/);
    expect(calls).toEqual([]);
  });

  it('trims the history of the routine it recorded, no other', async () => {
    const { pg, queries } = client();
    const store = new experimental_PostgresRoutineStore({ client: pg });
    await store.recordRun({
      id: 'evt',
      routineId: 'r',
      triggerId: 'r.cron',
      source: 'cron',
      at: 5,
      status: 'started',
    });
    const [insert, trim] = queries();
    expect(insert.values.slice(0, 3)).toEqual(['evt', 'r', 5]);
    expect(trim.sql).toMatch(/^DELETE FROM cogitator_routines_runs WHERE routine_id = \$1/);
    expect(trim.values).toEqual(['r', 200]);
  });

  it('lists the runs and trigger states of one routine or of all', async () => {
    const { pg, queries } = client(() => [{ data: '{"id":"x"}' }]);
    const store = new experimental_PostgresRoutineStore({ client: pg });
    expect(await store.listRuns({ routineId: 'r', limit: 3 })).toEqual([{ id: 'x' }]);
    await store.listRuns();
    await store.listTriggerStates('r');
    await store.listTriggerStates();
    expect(queries().map((call) => [call.sql.includes('routine_id = $1'), call.values])).toEqual([
      [true, ['r', 3]],
      [false, [50]],
      [true, ['r']],
      [false, []],
    ]);
  });
});

describe('experimental_PostgresInboxStore', () => {
  it.each<[InboxFilter | undefined, string, unknown[]]>([
    [undefined, '', [50]],
    [{ userId: null }, 'WHERE user_id IS NULL ', [50]],
    [{ status: ['unread', 'read'] }, 'WHERE status = ANY($1::text[]) ', [['unread', 'read'], 50]],
    [
      { kind: 'approval', routineId: 'r', userId: null, limit: 2 },
      'WHERE kind = ANY($1::text[]) AND routine_id = $2 AND user_id IS NULL ',
      [['approval'], 'r', 2],
    ],
    [{ before: 9 }, 'WHERE created_at < $1 ', [9, 50]],
    [
      { userId: 'u', before: 9, beforeId: 'i' },
      'WHERE user_id = $1 AND (created_at < $2 OR (created_at = $2 AND id COLLATE "C" < $3)) ',
      ['u', 9, 'i', 50],
    ],
  ])('lists by %j', async (filter, where, values) => {
    const { pg, queries } = client();
    await new experimental_PostgresInboxStore({ client: pg }).list(filter);
    const [select] = queries();
    expect(select.sql).toBe(
      `SELECT data FROM cogitator_inbox ${where}ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT $${values.length}`
    );
    expect(select.values).toEqual(values);
  });

  it('claims an answer in one statement that only an unanswered item passes', async () => {
    const answered = client();
    const store = new experimental_PostgresInboxStore({ client: answered.pg });
    expect(await store.claimAnswer('q', 7)).toBeNull();
    expect(answered.queries()).toHaveLength(1);
    expect(answered.queries()[0].sql).toContain("WHERE id = $1 AND NOT (data ? 'answeredAt')");
    expect(answered.queries()[0].values).toEqual(['q', 7]);
  });

  it('keeps the owner and the routine of an item in their columns', async () => {
    const { pg, queries } = client();
    const store = new experimental_PostgresInboxStore({ client: pg });
    const item: InboxItem = {
      id: 'i',
      kind: 'result',
      title: 't',
      summary: '',
      status: 'unread',
      createdAt: 1,
    };
    await store.add({ ...item, routineId: 'r', userId: 'u' });
    await store.add(item);
    expect(queries().map((call) => call.values.slice(0, 6))).toEqual([
      ['i', 'unread', 'result', 'r', 'u', 1],
      ['i', 'unread', 'result', null, null, 1],
    ]);
  });

  it('refuses a status it does not know before it asks the database to keep it', async () => {
    const { pg, queries } = client();
    const store = new experimental_PostgresInboxStore({ client: pg });
    await expect(store.update('i', { status: 'gone' as 'read' })).rejects.toThrow(/status/);
    expect(queries()).toEqual([]);
    await store.update('i', { metadata: { a: 1 } });
    expect(queries()[0].values).toEqual(['i', null, expect.any(Number), '{"a":1}']);
  });
});
