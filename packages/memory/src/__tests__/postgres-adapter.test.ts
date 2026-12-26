import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fact, MemoryFileVersion, MemoryItem, MemoryResult } from '@cogitator-ai/types';
import { MEMORY_FILE_CONFLICT } from '@cogitator-ai/types';
import { PostgresAdapter } from '../adapters/postgres';

/** How node-pg turns a JS parameter into the text it sends to the server. */
const { prepareValue } = createRequire(import.meta.url)('pg/lib/utils.js') as {
  prepareValue(value: unknown): unknown;
};

type Rows = Record<string, unknown>[];
interface Sent {
  sql: string;
  params: unknown[];
}

const server = vi.hoisted(() => ({
  sent: [] as { sql: string; params: unknown[] }[],
  timeouts: [] as (number | undefined)[],
  released: [] as (boolean | undefined)[],
  answer: (_sql: string, _params: unknown[]): Record<string, unknown>[] | Error => [],
}));

vi.mock('pg', () => {
  async function query(
    asked: string | { text: string; query_timeout?: number },
    params: unknown[] = []
  ) {
    if (typeof asked !== 'string') server.timeouts.push(asked.query_timeout);
    const sql = (typeof asked === 'string' ? asked : asked.text).replace(/\s+/g, ' ').trim();
    server.sent.push({ sql, params });
    const answer = server.answer(sql, params);
    if (answer instanceof Error) throw answer;
    return { rows: answer };
  }
  class Pool {
    query = query;
    connect = async () => {
      const answer = server.answer('connect', []);
      if (answer instanceof Error) throw answer;
      return { query, release: (destroy?: boolean) => void server.released.push(destroy) };
    };
    end = async () => {
      const answer = server.answer('end', []);
      if (answer instanceof Error) throw answer;
    };
  }
  return { default: { Pool }, Pool };
});

/** What a working database with pgvector answers, with a thread that has no entries yet */
function working(sql: string): Rows {
  if (sql.includes("to_regtype('vector')")) return [{ available: true }];
  if (sql.startsWith('SELECT active_leaf_id FROM')) return [{ active_leaf_id: null }];
  if (sql.includes('RETURNING seq')) return [{ seq: '1' }];
  return [];
}

function unwrap<T>(result: MemoryResult<T>): T {
  if (!result.success) throw new Error(result.error);
  return result.data;
}

/** The first query sent that holds `fragment`, its parameters as node-pg serializes them */
function sent(fragment: string): Sent {
  const found = server.sent.find(({ sql }) => sql.includes(fragment));
  if (!found) throw new Error(`No query containing ${fragment}`);
  return { sql: found.sql, params: found.params.map((param) => prepareValue(param)) };
}

/** Parses a JSONB parameter the way Postgres would, failing on anything that is not JSON text. */
function asJsonb(param: unknown): unknown {
  if (param === null) return null;
  if (typeof param !== 'string') throw new Error(`JSONB parameter sent as ${typeof param}`);
  return JSON.parse(param);
}

const newAdapter = (config: { schema?: string; dimensions?: number } = {}) =>
  new PostgresAdapter({
    provider: 'postgres',
    connectionString: 'postgresql://localhost:5432/test',
    ...config,
  });

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));

let adapter: PostgresAdapter;

beforeEach(async () => {
  server.answer = working;
  adapter = newAdapter();
  unwrap(await adapter.connect());
  forgetQueries();
});

afterEach(async () => {
  server.answer = working;
  await adapter.disconnect();
});

function forgetQueries() {
  server.sent = [];
  server.released = [];
  server.timeouts = [];
}

describe('PostgresAdapter setup', () => {
  it('keeps every table in the configured schema', async () => {
    const custom = newAdapter({ schema: 'custom_schema' });
    unwrap(await custom.connect());

    expect(server.sent.map(({ sql }) => sql)).toContain(
      'CREATE SCHEMA IF NOT EXISTS custom_schema'
    );
    expect(server.sent.filter(({ sql }) => sql.includes('cogitator.'))).toEqual([]);
  });

  it.each(['a.b', 'a b', 'a"b', 'a-b', '1a', ''])('refuses the schema name "%s"', (schema) => {
    expect(() => newAdapter({ schema })).toThrow('Invalid schema name');
  });

  it('refuses vector sizes that are not positive whole numbers', () => {
    for (const dimensions of [0, -1, 1.5, NaN]) {
      expect(() => newAdapter({ dimensions })).toThrow('Invalid vector dimensions');
    }
  });

  it('refuses another vector size once the table was made', () => {
    expect(() => adapter.setVectorDimensions(1536)).toThrow(
      'Cannot change vector dimensions after connecting'
    );
  });

  it('indexes threads in the order they are listed', async () => {
    unwrap(await newAdapter().connect());

    expect(sent('idx_threads_agent_updated').sql).toContain(
      `agent_id, (date_trunc('milliseconds', updated_at AT TIME ZONE 'UTC')), (id COLLATE "C")`
    );
  });

  describe('with facts written before memory items', () => {
    async function statements(tables: { facts: boolean; legacy: boolean }): Promise<string[]> {
      server.answer = (sql) =>
        sql.includes('AS facts, to_regclass') ? [{ ...tables }] : working(sql);
      const migrated = newAdapter();
      unwrap(await migrated.connect());
      return server.sent.map(({ sql }) => sql);
    }

    it('keeps the old table once its facts were moved into items', async () => {
      const ran = await statements({ facts: true, legacy: false });

      const move = ran.findIndex((sql) => sql.startsWith('INSERT INTO cogitator.memory_items'));
      expect(ran[move]).toContain('FROM cogitator.facts');
      expect(ran[move]).toMatch(/ON CONFLICT \(id\) DO NOTHING$/);
      expect(ran.indexOf('ALTER TABLE cogitator.facts RENAME TO facts_legacy')).toBeGreaterThan(
        move
      );
      expect(ran.filter((sql) => sql.startsWith('DROP TABLE'))).toEqual([]);
    });

    it('drops a facts table made again only after its rows are in facts_legacy', async () => {
      const ran = await statements({ facts: true, legacy: true });

      const move = ran.findIndex((sql) => sql.startsWith('INSERT INTO cogitator.memory_items'));
      const copy = ran.findIndex((sql) => sql.startsWith('INSERT INTO cogitator.facts_legacy'));
      expect(move).toBeGreaterThan(-1);
      expect(copy).toBeGreaterThan(move);
      expect(ran[copy]).toMatch(/FROM cogitator\.facts ON CONFLICT \(id\) DO NOTHING$/);
      expect(ran.indexOf('DROP TABLE cogitator.facts')).toBeGreaterThan(copy);
      expect(ran).not.toContain('ALTER TABLE cogitator.facts RENAME TO facts_legacy');
    });

    it('touches no facts when there is no such table', async () => {
      const ran = await statements({ facts: false, legacy: false });

      expect(ran.filter((sql) => /cogitator\.facts\b/.test(sql))).toEqual([]);
    });
  });
});

describe('PostgresAdapter failures', () => {
  const version: MemoryFileVersion = {
    id: 'v1',
    path: 'notes.md',
    content: 'x',
    sha256: 'hash',
    sequence: 1,
    scope: { agentId: 'agent1' },
    previousId: null,
    author: 'user',
    createdAt: at(0),
  };
  const item: MemoryItem = {
    id: 'mem_1',
    kind: 'fact',
    content: 'x',
    status: 'active',
    trust: 'user',
    confidence: 1,
    scope: { agentId: 'agent1' },
    evidence: [],
    verified: false,
    saidAt: at(0),
    sessionAt: at(0),
    recordedAt: at(0),
  };
  const fact = {
    agentId: 'agent1',
    content: 'x',
    category: 'c',
    confidence: 1,
    source: 'user',
  } as const;
  const embedding = {
    sourceId: 's',
    sourceType: 'message' as const,
    vector: [1],
    content: 'x',
  };
  const entry = {
    threadId: 't',
    message: { role: 'user', content: 'x' },
    tokenCount: 1,
  } as const;

  const operations: [string, () => Promise<MemoryResult<unknown>>][] = [
    ['healthCheck', () => adapter.healthCheck()],
    ['createThread', () => adapter.createThread('agent1')],
    ['getThread', () => adapter.getThread('t')],
    ['listThreads', () => adapter.listThreads()],
    ['updateThread', () => adapter.updateThread('t', { a: 1 })],
    ['deleteThread', () => adapter.deleteThread('t')],
    ['addEntry', () => adapter.addEntry(entry)],
    ['getPath', () => adapter.getPath({ threadId: 't', leafId: 'e' })],
    ['checkout', () => adapter.checkout('t', 'e')],
    ['getEntries', () => adapter.getEntries({ threadId: 't' })],
    ['getEntry', () => adapter.getEntry('e')],
    ['deleteEntry', () => adapter.deleteEntry('e')],
    ['clearThread', () => adapter.clearThread('t')],
    ['putItem', () => adapter.putItem(item)],
    ['getItem', () => adapter.getItem('i')],
    ['findItems', () => adapter.findItems({ agentId: 'agent1' })],
    ['deleteItems', () => adapter.deleteItems(['i'])],
    ['countRetrieved', () => adapter.countRetrieved(['i'], at(0))],
    ['putFileVersions', () => adapter.putFileVersions([version])],
    ['findFileVersions', () => adapter.findFileVersions({ agentId: 'agent1' })],
    ['findFileHeads', () => adapter.findFileHeads({ agentId: 'agent1' })],
    ['withdrawFileVersions', () => adapter.withdrawFileVersions(['v'], at(0))],
    [
      'redactFileVersions',
      () => adapter.redactFileVersions(['v'], { content: '', sha256: 'h', at: at(0) }),
    ],
    ['deleteFileVersions', () => adapter.deleteFileVersions(['v'])],
    [
      'putEntity',
      () =>
        adapter.putEntity({
          id: 'ent_1',
          scope: { agentId: 'agent1' },
          name: 'Ana',
          aliases: [],
          firstSeenAt: at(0),
          lastSeenAt: at(0),
        }),
    ],
    ['findEntities', () => adapter.findEntities({ agentId: 'agent1' })],
    ['deleteEntities', () => adapter.deleteEntities(['e'])],
    ['addFact', () => adapter.addFact(fact)],
    ['getFacts', () => adapter.getFacts('agent1')],
    ['updateFact', () => adapter.updateFact('f', { content: 'y' })],
    ['deleteFact', () => adapter.deleteFact('f')],
    ['searchFacts', () => adapter.searchFacts('agent1', 'x')],
    ['addEmbedding', () => adapter.addEmbedding(embedding)],
    ['replaceBySource', () => adapter.replaceBySource(embedding)],
    ['search', () => adapter.search({ vector: [1] })],
    ['getBySources', () => adapter.getBySources(['s'])],
    ['deleteEmbedding', () => adapter.deleteEmbedding('e')],
    ['deleteBySource', () => adapter.deleteBySource('s')],
    ['deleteByFilter', () => adapter.deleteByFilter({ sourceType: 'message' })],
    ['keywordSearch', () => adapter.keywordSearch({ query: 'x' })],
  ];

  it.each(operations)('%s says why it failed instead of throwing', async (_name, call) => {
    server.answer = (sql) =>
      /^(BEGIN|ROLLBACK)$/.test(sql) ? [] : new Error('connection terminated');

    expect(await call()).toEqual({ success: false, error: 'connection terminated' });

    server.answer = working;
    unwrap(await adapter.disconnect());
    expect(await call()).toEqual({ success: false, error: 'Not connected' });
  });

  it('gives up its pool even when closing it fails', async () => {
    server.answer = () => new Error('pool already ended');

    expect(await adapter.disconnect()).toEqual({ success: false, error: 'pool already ended' });
    expect(await adapter.getThread('t')).toEqual({ success: false, error: 'Not connected' });
  });

  it.each([
    ['addEntry', () => adapter.addEntry(entry), 'INSERT INTO cogitator.entries'],
    ['replaceBySource', () => adapter.replaceBySource(embedding), 'INSERT INTO cogitator.embed'],
    ['deleteEntry', () => adapter.deleteEntry('e'), 'DELETE FROM cogitator.entries'],
    ['clearThread', () => adapter.clearThread('t'), 'UPDATE cogitator.threads'],
  ])('%s undoes what it did when a later step fails', async (_name, call, step) => {
    server.answer = (sql) => {
      if (sql.startsWith(step)) return new Error('disk full');
      if (sql.startsWith('SELECT thread_id')) return [{ thread_id: 't', parent_id: null }];
      return working(sql);
    };

    expect(await call()).toEqual({ success: false, error: 'disk full' });

    const ran = server.sent.map(({ sql }) => sql);
    expect(ran[0]).toBe('BEGIN');
    expect(ran.slice(-2)[0]).toContain(step);
    expect(ran.at(-1)).toBe('ROLLBACK');
    expect(server.released).toEqual([false]);
  });

  it('does not return a connection to the pool with a transaction it could not undo', async () => {
    server.answer = (sql) => (/^(connect|BEGIN)$/.test(sql) ? [] : new Error('connection lost'));

    expect(await adapter.addEntry(entry)).toEqual({ success: false, error: 'connection lost' });
    expect(await adapter.putFileVersions([version])).toEqual({
      success: false,
      error: 'connection lost',
    });
    expect(server.released).toEqual([true, true]);
  });

  it('tells a taken place in a file history from other failures, and writes none of them', async () => {
    server.answer = (sql) =>
      sql.startsWith('INSERT') && server.sent.length > 2
        ? Object.assign(new Error('duplicate key'), { code: '23505' })
        : [];

    expect(await adapter.putFileVersions([version, { ...version, id: 'v2' }])).toEqual({
      success: false,
      error: MEMORY_FILE_CONFLICT,
    });
    expect(server.sent.map(({ sql }) => sql.split(' ')[0])).toEqual([
      'BEGIN',
      'INSERT',
      'INSERT',
      'ROLLBACK',
    ]);
    expect(server.released).toHaveLength(1);
  });

  it('asks nothing of the database for no ids', async () => {
    for (const result of [
      await adapter.deleteItems([]),
      await adapter.countRetrieved([], at(0)),
      await adapter.putFileVersions([]),
      await adapter.withdrawFileVersions([], at(0)),
      await adapter.redactFileVersions([], { content: '', sha256: '', at: at(0) }),
      await adapter.deleteFileVersions([]),
      await adapter.deleteEntities([]),
      await adapter.getBySources([]),
    ]) {
      expect(result.success).toBe(true);
    }
    expect(server.sent).toEqual([]);
  });

  it('refuses bad limits and cursors without asking the database', async () => {
    for (const result of [
      await adapter.listThreads({ limit: 0 }),
      await adapter.listThreads({ cursor: 'nope' }),
      await adapter.getEntries({ threadId: 't', limit: -1 }),
      await adapter.getPath({ threadId: 't', limit: 1.5 }),
      await adapter.search({}),
    ]) {
      expect(result.success).toBe(false);
    }
    expect(server.sent).toEqual([]);
  });

  it('gives a health check three seconds', async () => {
    unwrap(await adapter.healthCheck());

    expect(server.timeouts).toEqual([3000]);
  });
});

describe('PostgresAdapter threads and entries', () => {
  it('lists threads by agent, metadata containment and update time, one past the page', async () => {
    unwrap(
      await adapter.listThreads({
        agentId: 'agent1',
        metadata: { userId: 'u1', archived: false },
        updatedAfter: at(0),
        limit: 10,
      })
    );

    const { sql, params } = sent('FROM cogitator.threads');
    expect(sql).toMatch(
      /WHERE agent_id = \$1 AND metadata @> \$2::jsonb AND .* >= \(\$3::timestamptz AT TIME ZONE 'UTC'\) ORDER BY .* DESC, id COLLATE "C" DESC LIMIT \$4$/
    );
    expect(params).toEqual([
      'agent1',
      '{"userId":"u1","archived":false}',
      at(0).toISOString(),
      '11',
    ]);
  });

  it.each([
    ['desc', '<', 'DESC'],
    ['asc', '>', 'ASC'],
  ] as const)(
    'continues a %s listing after its last thread at millisecond precision',
    async (order, after, direction) => {
      const row = (id: string, minute: number) => ({
        id,
        agent_id: 'agent1',
        metadata: null,
        created_at: at(minute).toISOString(),
        updated_at: at(minute).toISOString(),
      });
      server.answer = () => [row('b', 2), row('a', 1)];
      const first = unwrap(await adapter.listThreads({ limit: 1, order }));
      expect(first.threads).toEqual([
        { id: 'b', agentId: 'agent1', metadata: {}, createdAt: at(2), updatedAt: at(2) },
      ]);
      forgetQueries();

      await adapter.listThreads({ limit: 1, order, cursor: first.nextCursor });

      const { sql, params } = sent('FROM cogitator.threads');
      expect(sql).toContain(
        `(date_trunc('milliseconds', updated_at AT TIME ZONE 'UTC'), id COLLATE "C") ${after} ` +
          `($1::timestamptz AT TIME ZONE 'UTC', $2)`
      );
      expect(sql).toContain(`id COLLATE "C" ${direction} LIMIT $3`);
      expect(params).toEqual([at(2).toISOString(), 'b', '2']);
    }
  );

  it('sends message, tool calls, results and metadata as JSON text, not as array literals', async () => {
    const message = { role: 'assistant', content: '' } as const;
    const toolCalls = [{ id: 'call_1', name: 'book', arguments: { guests: 2 } }];
    const toolResults = [{ callId: 'call_1', name: 'book', result: { code: 'QX' } }];
    unwrap(
      await adapter.addEntry({
        threadId: 't',
        message,
        toolCalls,
        toolResults,
        tokenCount: 1,
        metadata: { tags: ['a'] },
      })
    );

    const { sql, params } = sent('INSERT INTO cogitator.entries');
    expect(sql).toMatch(/\$3::jsonb, \$4::jsonb, \$5::jsonb, \$6, \$7::jsonb/);
    expect([params[2], params[3], params[4], params[6]].map(asJsonb)).toEqual([
      message,
      toolCalls,
      toolResults,
      { tags: ['a'] },
    ]);
  });

  it.each([
    [
      'createThread',
      () => adapter.createThread('agent1', { tags: ['a'] }),
      'INSERT INTO cogitator.threads',
      2,
    ],
    [
      'updateThread',
      () => adapter.updateThread('t', { tags: ['a'] }),
      'SET metadata = COALESCE(metadata',
      1,
    ],
    [
      'addEmbedding',
      () =>
        adapter.addEmbedding({
          sourceId: 'doc_1',
          sourceType: 'document',
          vector: [0.1, 0.2],
          content: 'Doc',
          metadata: { tags: ['a'] },
        }),
      'INSERT INTO cogitator.embeddings',
      5,
    ],
  ])('%s sends metadata as JSON text cast to jsonb', async (_name, call, fragment, index) => {
    await call();

    const { sql, params } = sent(fragment);
    expect(sql).toContain(`$${index + 1}::jsonb`);
    expect(asJsonb(params[index])).toEqual({ tags: ['a'] });
  });

  it('appends after the leaf it read under a lock on the thread, then moves the leaf', async () => {
    server.answer = (sql) =>
      sql.startsWith('SELECT active_leaf_id') ? [{ active_leaf_id: 'leaf' }] : working(sql);

    const added = unwrap(
      await adapter.addEntry({
        threadId: 't',
        message: { role: 'user', content: 'x' },
        tokenCount: 1,
      })
    );

    expect(added).toMatchObject({ parentId: 'leaf', seq: 1 });
    const ran = server.sent.map(({ sql }) => sql);
    expect(ran[0]).toBe('BEGIN');
    expect(ran[1]).toMatch(/FROM cogitator\.threads WHERE id = \$1 FOR UPDATE$/);
    expect(ran[2]).toContain('INSERT INTO cogitator.entries');
    expect(ran[3]).toBe('UPDATE cogitator.threads SET active_leaf_id = $1 WHERE id = $2');
    expect(server.sent[3]?.params).toEqual([added.id, 't']);
    expect(ran[4]).toBe('COMMIT');
    expect(server.released).toEqual([false]);
  });

  it('looks for a parent and a leaf only in the thread they are asked for', async () => {
    const appended = await adapter.addEntry({
      threadId: 't',
      parentId: 'elsewhere',
      message: { role: 'user', content: 'x' },
      tokenCount: 1,
    });
    server.answer = (sql) =>
      sql.startsWith('SELECT 1 FROM cogitator.threads') ? [{ found: 1 }] : [];
    const moved = await adapter.checkout('t', 'elsewhere');

    expect([appended.success, moved.success]).toEqual([false, false]);
    const lookups = server.sent.filter(({ sql }) => sql.includes('FROM cogitator.entries'));
    expect(lookups.length).toBeGreaterThanOrEqual(1);
    for (const { sql, params } of lookups.filter(({ sql }) => sql.startsWith('SELECT 1'))) {
      expect(sql).toMatch(/WHERE id = \$1 AND thread_id = \$2$/);
      expect(params).toEqual(['elsewhere', 't']);
    }
    expect(server.sent.filter(({ sql }) => /^(INSERT|UPDATE)/.test(sql))).toEqual([]);
  });

  it('cuts to the newest entries, ties of creation time in the order they were added', async () => {
    unwrap(
      await adapter.getEntries({
        threadId: 't',
        after: at(1),
        before: at(9),
        limit: 5,
        types: 'all',
      })
    );

    expect(server.sent).toEqual([
      {
        sql:
          'SELECT * FROM (SELECT * FROM cogitator.entries WHERE thread_id = $1' +
          ' AND created_at < $2 AND created_at > $3' +
          ' ORDER BY created_at DESC, seq DESC NULLS LAST, (id COLLATE "C") DESC LIMIT $4) sub' +
          ' ORDER BY created_at ASC, seq ASC NULLS FIRST, (id COLLATE "C") ASC',
        params: ['t', at(9), at(1), 5],
      },
    ]);
  });

  it('leaves out of an entry the columns that hold NULL', async () => {
    server.answer = () => [
      {
        id: 'e',
        thread_id: 't',
        message: { role: 'user', content: 'Hello' },
        tool_calls: null,
        tool_results: null,
        token_count: 10,
        metadata: null,
        created_at: at(0).toISOString(),
        type: null,
        parent_id: null,
        seq: null,
        event: null,
        format_version: null,
      },
    ];

    const [entry] = unwrap(await adapter.getEntries({ threadId: 't', includeToolCalls: true }));

    expect(Object.entries(entry ?? {})).toEqual(
      Object.entries({
        id: 'e',
        threadId: 't',
        message: { role: 'user', content: 'Hello' },
        tokenCount: 10,
        createdAt: at(0),
        type: 'message',
        parentId: null,
        formatVersion: 1,
      })
    );
  });

  it('splices a deleted entry out of its own thread only, under a lock', async () => {
    server.answer = (sql) =>
      sql.startsWith('SELECT thread_id') ? [{ thread_id: 't', parent_id: 'p' }] : [];

    unwrap(await adapter.deleteEntry('e'));

    expect(server.sent.slice(2, -1)).toEqual([
      { sql: 'SELECT 1 FROM cogitator.threads WHERE id = $1 FOR UPDATE', params: ['t'] },
      {
        sql: 'SELECT thread_id, parent_id FROM cogitator.entries WHERE id = $1 FOR UPDATE',
        params: ['e'],
      },
      {
        sql: 'UPDATE cogitator.entries SET parent_id = $1 WHERE parent_id = $2 AND thread_id = $3',
        params: ['p', 'e', 't'],
      },
      {
        sql: 'UPDATE cogitator.threads SET active_leaf_id = $1 WHERE id = $2 AND active_leaf_id = $3',
        params: ['p', 't', 'e'],
      },
      { sql: 'DELETE FROM cogitator.entries WHERE id = $1', params: ['e'] },
    ]);
  });
});

describe('PostgresAdapter memory items', () => {
  const full: MemoryItem = {
    id: 'mem_1',
    kind: 'preference',
    content: 'Ana prefers window seats',
    subject: 'Ana',
    entityId: 'ent_1',
    attribute: 'seat',
    value: 'window',
    slot: 'ent_1:seat',
    status: 'active',
    trust: 'user',
    confidence: 0.9,
    scope: { agentId: 'agent1', userId: 'u1' },
    evidence: [{ entryId: 'e1', quote: 'window seat please' }],
    verified: true,
    saidAt: at(1),
    sessionAt: at(2),
    about: { text: 'last Friday', start: at(3), end: at(4), precision: 'day' },
    validFrom: at(5),
    validTo: at(6),
    recordedAt: at(7),
    expiredAt: at(8),
    supersedes: ['mem_0'],
    metadata: { note: 'x' },
  };

  it('stores the fields it filters by in columns and the whole item as JSON', async () => {
    const stored = await adapter.putItem(full);

    const { params } = sent('INSERT INTO cogitator.memory_items');
    expect(params.slice(0, 9)).toEqual([
      'mem_1',
      'agent1',
      'preference',
      'active',
      'ent_1:seat',
      'ent_1',
      'u1',
      null,
      null,
    ]);
    expect(new Date(String(params[9]))).toEqual(full.recordedAt);
    expect(new Date(String(params[10]))).toEqual(full.expiredAt);
    expect(asJsonb(params[11])).toEqual(JSON.parse(JSON.stringify(full)));
    expect(stored).toEqual({ success: true, data: full });
  });

  it('finds items by every filter, oldest recorded first, without expired ones by default', async () => {
    const filter = {
      agentId: 'agent1',
      ids: ['mem_1'],
      slots: ['s'],
      entityIds: ['ent_1'],
      kinds: ['fact' as const],
      statuses: ['active' as const],
    };
    unwrap(await adapter.findItems(filter));
    unwrap(await adapter.findItems({ agentId: 'agent1', includeExpired: true }));

    expect(server.sent).toEqual([
      {
        sql:
          'SELECT item FROM cogitator.memory_items WHERE agent_id = $1 AND id = ANY($2::text[]) ' +
          'AND slot = ANY($3::text[]) AND entity_id = ANY($4::text[]) AND kind = ANY($5::text[]) ' +
          'AND status = ANY($6::text[]) AND (expired_at IS NULL OR expired_at > NOW()) ' +
          'ORDER BY recorded_at, id COLLATE "C"',
        params: ['agent1', ['mem_1'], ['s'], ['ent_1'], ['fact'], ['active']],
      },
      {
        sql: 'SELECT item FROM cogitator.memory_items WHERE agent_id = $1 ORDER BY recorded_at, id COLLATE "C"',
        params: ['agent1'],
      },
    ]);
  });

  it('shows a scope the items of no user, project or thread, or of the same one', async () => {
    unwrap(
      await adapter.findItems({
        agentId: 'agent1',
        visibleTo: { agentId: 'agent1', userId: 'u1', threadId: 't1' },
      })
    );

    const { sql, params } = sent('FROM cogitator.memory_items');
    expect(sql).toContain(
      'WHERE agent_id = $1 AND (user_id IS NULL OR user_id = $2) AND project_id IS NULL AND ' +
        '(thread_id IS NULL OR thread_id = $3) AND (expired_at IS NULL'
    );
    expect(params).toEqual(['agent1', 'u1', 't1']);
  });

  it('finds items of exactly a scope', async () => {
    unwrap(
      await adapter.findItems({
        agentId: 'agent1',
        scope: { agentId: 'agent1', projectId: 'p1' },
      })
    );

    const { sql, params } = sent('FROM cogitator.memory_items');
    expect(sql).toContain(
      'WHERE agent_id = $1 AND user_id IS NULL AND project_id = $2 AND thread_id IS NULL AND (expired_at'
    );
    expect(params).toEqual(['agent1', 'p1']);
  });

  it('counts an item asked for twice once', async () => {
    unwrap(await adapter.countRetrieved(['a', 'b', 'a'], at(3)));

    expect(server.sent[0]?.params).toEqual([['a', 'b'], at(3).toISOString()]);
  });

  it('indexes an entity by every normalized name', async () => {
    unwrap(
      await adapter.putEntity({
        id: 'ent_1',
        scope: { agentId: 'agent1' },
        name: 'The Eiffel Tower',
        aliases: ['Tour  Eiffel'],
        firstSeenAt: at(1),
        lastSeenAt: at(2),
      })
    );
    unwrap(await adapter.findEntities({ agentId: 'agent1', ids: ['x'], names: ['eiffel tower'] }));

    expect(sent('INSERT INTO cogitator.memory_entities').params[2]).toBe(
      '{"eiffel tower","tour eiffel"}'
    );
    expect(server.sent[1]).toEqual({
      sql:
        'SELECT entity FROM cogitator.memory_entities WHERE agent_id = $1 ' +
        'AND id = ANY($2::text[]) AND names && $3::text[] ORDER BY id COLLATE "C"',
      params: ['agent1', ['x'], ['eiffel tower']],
    });
  });
});

describe('PostgresAdapter memory files', () => {
  it.each(['findFileVersions', 'findFileHeads'] as const)(
    '%s asks only for files the scope sees, with a prefix taken as it is',
    async (method) => {
      unwrap(
        await adapter[method]({
          agentId: 'agent1',
          ids: ['v1'],
          paths: ['a.md'],
          prefix: '100%_📁/',
          visibleTo: { agentId: 'agent1', userId: 'u1' },
        })
      );

      const { sql, params } = sent('FROM cogitator.memory_file_versions');
      expect(sql).toContain(
        'WHERE agent_id = $1 AND id = ANY($2::text[]) AND path = ANY($3::text[]) ' +
          'AND left(path, $4) = $5 AND (user_id IS NULL OR user_id = $6) ' +
          'AND project_id IS NULL AND thread_id IS NULL'
      );
      expect(server.sent[0]?.params).toEqual(['agent1', ['v1'], ['a.md'], 7, '100%_📁/', 'u1']);
      expect(params[0]).toBe('agent1');
    }
  );

  it('keeps out of the heads of a place the versions written on other branches', async () => {
    unwrap(
      await adapter.findFileHeads({
        agentId: 'agent1',
        place: { threadId: 't', pathIds: ['e1', 'e2'] },
      })
    );

    const { sql } = sent('DISTINCT ON (file_key)');
    expect(sql).toContain(
      "version->'place'->>'threadId' <> $2 OR version->'place'->>'entryId' = ANY($3::text[])"
    );
    expect(sql).toContain("AND NOT (version ? 'withdrawn') ORDER BY file_key, sequence DESC");
    expect(server.sent[0]?.params).toEqual(['agent1', 't', ['e1', 'e2']]);
  });
});

describe('PostgresAdapter facts', () => {
  const evidence = [{ entryId: 'entry_1', quote: 'I take my coffee black' }];

  const firstItem = (fields: Partial<MemoryItem> = {}): MemoryItem => ({
    id: 'fact_1',
    kind: 'fact',
    content: 'User likes coffee',
    attribute: 'drinks',
    slot: 'fact:fact_1',
    status: 'active',
    trust: 'model',
    confidence: 0.9,
    scope: { agentId: 'agent1' },
    evidence: [],
    verified: false,
    saidAt: at(0),
    sessionAt: at(0),
    validFrom: at(0),
    recordedAt: at(0),
    metadata: { source: 'chat', category: 'drinks' },
    ...fields,
  });

  let table: Map<string, Record<string, unknown>>;

  /** Keeps items as the table would: writes replace by id, lookups go by status, user and expiry */
  function store(...items: MemoryItem[]) {
    table = new Map(
      items.map((item) => [item.id, JSON.parse(JSON.stringify(item)) as Record<string, unknown>])
    );
    server.answer = (sql, params) => {
      if (sql.startsWith('INSERT INTO cogitator.memory_items')) {
        table.set(String(params[0]), asJsonb(prepareValue(params[11])) as Record<string, unknown>);
      }
      if (sql.startsWith('DELETE FROM cogitator.memory_items')) {
        for (const id of params[0] as string[]) table.delete(id);
      }
      if (sql.includes('FROM cogitator.memory_items WHERE id = $1')) {
        const item = table.get(String(params[0]));
        return item ? [{ item }] : [];
      }
      if (sql.includes('FROM cogitator.memory_items WHERE agent_id')) {
        const wanted = /status = ANY\(\$(\d+)/.exec(sql);
        const owner = /AND user_id = \$(\d+)/.exec(sql);
        const ends = (item: Record<string, unknown>) =>
          item.expiredAt === undefined ? Infinity : Date.parse(String(item.expiredAt));
        return [...table.values()]
          .filter(
            (item) =>
              (!wanted || (params[Number(wanted[1]) - 1] as unknown[]).includes(item.status)) &&
              (!owner ||
                (item.scope as MemoryItem['scope']).userId === params[Number(owner[1]) - 1]) &&
              (!sql.includes('expired_at') || ends(item) > Date.now())
          )
          .map((item) => ({ item }));
      }
      return working(sql);
    };
  }

  it('keeps a new fact as the first active item of its own slot', async () => {
    store();

    const fact = unwrap(
      await adapter.addFact({
        agentId: 'agent1',
        content: 'Prefers dark mode',
        category: 'ui',
        confidence: 0.9,
        source: 'inferred',
        metadata: { userId: 'alice' },
        evidence,
        expiresAt: at(9),
      })
    );

    expect([...table.values()]).toEqual([
      {
        id: fact.id,
        kind: 'fact',
        content: 'Prefers dark mode',
        attribute: 'ui',
        slot: `fact:${fact.id}`,
        status: 'active',
        trust: 'model',
        confidence: 0.9,
        scope: { agentId: 'agent1', userId: 'alice' },
        evidence,
        verified: true,
        saidAt: fact.createdAt.toISOString(),
        sessionAt: fact.createdAt.toISOString(),
        validFrom: fact.createdAt.toISOString(),
        recordedAt: fact.createdAt.toISOString(),
        expiredAt: at(9).toISOString(),
        metadata: { userId: 'alice', category: 'ui' },
      },
    ]);
  });

  it.each([
    ['user', 'user'],
    ['system', 'system'],
    ['inferred', 'model'],
  ] as const)('trusts a fact from %s as %s, and reads the source back', async (source, trust) => {
    store();
    await adapter.addFact({ agentId: 'a', content: 'c', category: 'g', confidence: 1, source });
    const [item] = [...table.values()];
    expect(item).toMatchObject({ trust, evidence: [], verified: false });

    server.answer = () => [{ item, created_at: at(0) }];
    expect(unwrap(await adapter.getFacts('a'))[0]?.source).toBe(source);
  });

  it('reads the current facts of an agent, a fact dated from its first item', async () => {
    const current = firstItem({
      id: 'mem_2',
      content: 'User likes tea',
      evidence,
      recordedAt: at(5),
      expiredAt: at(9),
    });
    server.answer = () => [{ item: JSON.parse(JSON.stringify(current)), created_at: at(0) }];

    const facts = unwrap(await adapter.getFacts('agent1', 'drinks'));

    expect(facts).toEqual([
      {
        id: 'fact_1',
        agentId: 'agent1',
        content: 'User likes tea',
        category: 'drinks',
        confidence: 0.9,
        source: 'inferred',
        metadata: { source: 'chat' },
        evidence,
        createdAt: at(0),
        updatedAt: at(5),
        expiresAt: at(9),
      },
    ] satisfies Fact[]);
    const { sql, params } = sent('SELECT latest.item');
    expect(sql).toContain(
      "WHERE latest.agent_id = $1 AND latest.kind = 'fact' AND latest.status = 'active' " +
        "AND latest.slot LIKE 'fact:%' AND NOT latest.item ? 'validTo' " +
        'AND (latest.expired_at IS NULL OR latest.expired_at > NOW()) ' +
        "AND latest.item->>'attribute' = $2 ORDER BY"
    );
    expect(params).toEqual(['agent1', 'drinks']);
  });

  it('searches facts for wildcards as they are', async () => {
    unwrap(await adapter.searchFacts('agent1', '100%_\\off'));

    const { sql, params } = sent('SELECT latest.item');
    expect(sql).toContain("latest.item->>'content' ILIKE $2");
    expect(params).toEqual(['agent1', '%100\\%\\_\\\\off%']);
  });

  it('keeps what a fact said before when it says something new, with a stopped clock too', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: at(0) });
    try {
      store(firstItem({ evidence, verified: true, expiredAt: at(9) }));

      const updated = unwrap(await adapter.updateFact('fact_1', { content: 'User likes tea' }));

      expect(updated).toMatchObject({
        id: 'fact_1',
        content: 'User likes tea',
        category: 'drinks',
        metadata: { source: 'chat' },
        evidence,
        createdAt: at(0),
        expiresAt: at(9),
      });
      expect(updated.updatedAt.getTime()).toBeGreaterThan(at(0).getTime());
      const [before, after] = [...table.values()];
      expect(before).toMatchObject({
        id: 'fact_1',
        content: 'User likes coffee',
        status: 'superseded',
        supersededBy: after?.id,
        validTo: after?.validFrom,
      });
      expect(after).toMatchObject({
        content: 'User likes tea',
        slot: 'fact:fact_1',
        status: 'active',
        supersedes: ['fact_1'],
        verified: true,
        expiredAt: at(9).toISOString(),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the current item also when it expired, or when the fact goes to another user', async () => {
    for (const [was, updates] of [
      [{ expiredAt: at(1) }, { content: 'User likes tea' }],
      [
        { scope: { agentId: 'agent1', userId: 'alice' } },
        { content: 'User likes tea', metadata: { userId: 'bob' } },
      ],
    ] as const) {
      store(firstItem(was));

      unwrap(await adapter.updateFact('fact_1', updates));

      const [before, after] = [...table.values()];
      expect(table.size).toBe(2);
      expect(before).toMatchObject({ status: 'superseded', supersededBy: after?.id });
      expect(after).toMatchObject({ status: 'active', supersedes: ['fact_1'] });
      expect(after?.scope).toEqual(before?.scope);
    }
  });

  it('corrects the current item when the statement stays', async () => {
    store(firstItem({ evidence, verified: true }));

    unwrap(
      await adapter.updateFact('fact_1', {
        content: 'user likes  COFFEE',
        confidence: 0.5,
        category: 'taste',
        metadata: { userId: 'bob' },
        evidence: [],
        expiresAt: at(9),
      })
    );

    expect([...table.values()]).toEqual([
      expect.objectContaining({
        id: 'fact_1',
        status: 'active',
        confidence: 0.5,
        attribute: 'taste',
        scope: { agentId: 'agent1', userId: 'bob' },
        metadata: { userId: 'bob', category: 'taste' },
        evidence: [],
        verified: false,
        expiredAt: at(9).toISOString(),
      }),
    ]);
  });

  it('deletes a fact with its history', async () => {
    store(firstItem({ status: 'superseded' }), firstItem({ id: 'mem_2' }));

    unwrap(await adapter.deleteFact('fact_1'));

    expect(table.size).toBe(0);
  });

  it('takes no item of another slot for a fact', async () => {
    store(firstItem({ id: 'mem_9', slot: 'ana:city' }));

    expect(await adapter.updateFact('mem_9', { content: 'x' })).toEqual({
      success: false,
      error: 'Fact not found: mem_9',
    });
    unwrap(await adapter.deleteFact('mem_9'));
    expect(table.get('mem_9')).toMatchObject({ content: 'User likes coffee' });
  });
});

describe('PostgresAdapter embeddings', () => {
  it.each([
    ['0.8.0', 100, true],
    ['0.7.4', 100, false],
    ['0.8.5', 3, true],
    ['0.8.5', 5000, true],
  ])(
    'with pgvector %s asks the index for enough candidates for %i rows, in one transaction',
    async (version, limit, iterative) => {
      server.answer = (sql) =>
        sql.includes('pg_extension') ? [{ extversion: version }] : working(sql);
      const fresh = newAdapter();
      unwrap(await fresh.connect());
      forgetQueries();

      unwrap(await fresh.search({ vector: [0.1, 0.2], limit, threshold: 0 }));

      const [begin, settings, search, commit] = server.sent;
      expect([begin?.sql, commit?.sql]).toEqual(['BEGIN', 'COMMIT']);
      expect(settings?.params).toEqual([String(Math.min(1000, Math.max(40, limit)))]);
      expect(settings?.sql.includes("'hnsw.iterative_scan', 'strict_order'")).toBe(iterative);
      expect(search?.sql).toMatch(
        /ORDER BY vector <=> \$1 LIMIT \$3 \) nearest ORDER BY score DESC, id LIMIT \$4$/
      );
      expect(search?.params).toEqual(['[0.1,0.2]', 0, Math.max(40, limit), limit]);
    }
  );

  it('searches only what every filter lets through, a user also what belongs to no one', async () => {
    const filter = {
      sourceTypes: ['message' as const, 'fact' as const],
      agentId: 'agent1',
      threadId: 't',
      userId: 'alice',
      metadata: { lang: 'en' },
    };
    unwrap(await adapter.search({ vector: [1], limit: 50, filter }));
    unwrap(await adapter.keywordSearch({ query: 'x', filter }));

    const conditions = (first: number) =>
      ` AND source_type = ANY($${first}::text[]) AND metadata->>'agentId' = $${first + 1}` +
      ` AND metadata->>'threadId' = $${first + 2}` +
      ` AND (metadata->>'userId' = $${first + 3} OR metadata->>'userId' IS NULL)` +
      ` AND metadata @> $${first + 4}::jsonb ORDER BY`;
    const values = [['message', 'fact'], 'agent1', 't', 'alice', '{"lang":"en"}'];
    const [, , search, , keyword] = server.sent;
    expect(search?.sql).toContain(conditions(3));
    expect(search?.params).toEqual(['[1]', 0.7, ...values, 50, 50]);
    expect(keyword?.sql).toContain(conditions(2));
    expect(keyword?.params).toEqual(['x', ...values, 10]);
  });

  it('replaces the embedding of a source under a lock on that source', async () => {
    unwrap(
      await adapter.replaceBySource({
        sourceId: 's',
        sourceType: 'message',
        vector: [1, 2],
        content: 'x',
      })
    );

    expect(server.sent.map(({ sql }) => sql.split(' (')[0])).toEqual([
      'BEGIN',
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      'DELETE FROM cogitator.embeddings WHERE source_id = $1',
      'INSERT INTO cogitator.embeddings',
      'COMMIT',
    ]);
    expect(server.sent[1]?.params).toEqual(['cogitator.embeddings:s']);
  });
});
