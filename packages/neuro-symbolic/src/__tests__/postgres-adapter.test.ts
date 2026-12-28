import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { EdgeQuery, Evidence, GraphAdapter, NodeQuery } from '@cogitator-ai/types';
import { PostgresGraphAdapter } from '../knowledge-graph';
import { AGENT, describeTraversal, newEdge, newNode, unwrap } from './graph-fixture';

type Row = Record<string, unknown>;

interface QueryResult {
  rows: Row[];
}

type Query = (text: string, values?: unknown[]) => Promise<QueryResult>;

const database = {
  existingIndex: null as string | null,
  pgvectorVersion: '0.8.5' as string | null,
  searchRows: [] as Row[],
  nodes: new Map<string, Row>(),
  edges: [] as Row[],
};

const poolQuery = vi.fn<Query>();
const clientQuery = vi.fn<Query>();
const release = vi.fn<(destroy?: boolean) => void>();
const end = vi.fn(async () => undefined);
const connectClient = vi.fn(async () => ({ query: clientQuery, release }));

/** The row an INSERT writes, read from its column list and its VALUES list. */
function insertedRow(text: string, values: unknown[]): Row {
  const [columns, slots] = [...text.matchAll(/\(([^()]*)\)/g)].map(([, list]) =>
    list.split(',').map((part) => part.trim())
  );
  return Object.fromEntries(
    columns.map((column, i) => {
      const position = /^\$(\d+)(::jsonb)?$/.exec(slots[i]);
      const value = position ? values[Number(position[1]) - 1] : Number(slots[i]);
      return [column, position?.[2] && typeof value === 'string' ? JSON.parse(value) : value];
    })
  );
}

function neighborRows(text: string, nodeId: unknown): Row[] {
  const outgoing = text.includes('ON e.target_node_id = n.id');
  const [from, to] = outgoing
    ? ['source_node_id', 'target_node_id']
    : ['target_node_id', 'source_node_id'];
  return database.edges
    .filter((edge) => edge[from] === nodeId && (outgoing || edge[to] !== nodeId))
    .filter((edge) => !text.includes('e.bidirectional = true') || edge.bidirectional === true)
    .map((edge) => {
      const node = database.nodes.get(edge[to] as string) ?? {};
      const prefixed = (prefix: string, row: Row) =>
        Object.entries(row).map(([key, value]) => [`${prefix}_${key}`, value]);
      return Object.fromEntries([
        ...Object.entries(edge),
        ...prefixed('e', edge),
        ...prefixed('n', node),
      ]) as Row;
    });
}

/** Just enough of Postgres to add nodes and edges, read a node by id and join its neighbors. */
function answer(text: string, values: unknown[] = []): QueryResult {
  if (text.includes('FROM pg_indexes')) {
    return { rows: database.existingIndex ? [{ indexdef: database.existingIndex }] : [] };
  }
  if (text.includes('FROM pg_extension')) {
    return { rows: database.pgvectorVersion ? [{ extversion: database.pgvectorVersion }] : [] };
  }
  if (text.includes(' as score')) return { rows: database.searchRows };
  if (text.includes('INSERT INTO kg.graph_nodes')) {
    const row = insertedRow(text, values);
    database.nodes.set(row.id as string, row);
  }
  if (text.includes('INSERT INTO kg.graph_edges')) database.edges.push(insertedRow(text, values));
  if (text.includes('access_count = access_count + 1') && text.includes('WHERE id = $1')) {
    const row = database.nodes.get(values[0] as string);
    return { rows: row ? [row] : [] };
  }
  if (text.includes('JOIN kg.graph_nodes n')) return { rows: neighborRows(text, values[0]) };
  return { rows: [] };
}

vi.mock('pg', () => {
  class Pool {
    query = poolQuery;
    connect = connectClient;
    end = end;
  }
  return { default: { Pool } };
});

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
const poolStatements = () => poolQuery.mock.calls.map(([text]) => normalize(text));
const clientStatements = () => clientQuery.mock.calls.map(([text]) => normalize(text));
const lastCall = () => {
  const [text, values] = poolQuery.mock.lastCall ?? [''];
  return [normalize(text), values];
};

function answerWith(fragment: string, rows: Row[]): void {
  poolQuery.mockImplementation(async (text, values) =>
    text.includes(fragment) ? { rows } : answer(text, values)
  );
}

function nodeRow(id: string, over: Row = {}): Row {
  return {
    id,
    agent_id: AGENT,
    type: 'person',
    name: id,
    aliases: [],
    description: null,
    properties: {},
    embedding: '[1,0]',
    confidence: 1,
    source: 'user',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    last_accessed_at: '2026-01-03T00:00:00.000Z',
    access_count: 0,
    metadata: {},
    ...over,
  };
}

function edgeRow(over: Row = {}): Row {
  return {
    id: 'edge_1',
    agent_id: AGENT,
    source_node_id: 'a',
    target_node_id: 'b',
    type: 'related_to',
    label: null,
    weight: 1,
    bidirectional: false,
    properties: {},
    confidence: 1,
    source: 'user',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    valid_from: null,
    valid_until: null,
    metadata: {},
    ...over,
  };
}

const newAdapter = (over: { vectorDimensions?: number; schema?: string } = {}) =>
  new PostgresGraphAdapter({
    connectionString: 'postgresql://localhost:5432/test',
    schema: 'kg',
    vectorDimensions: 2,
    ...over,
  });

async function connected(over?: Parameters<typeof newAdapter>[0]): Promise<PostgresGraphAdapter> {
  const adapter = newAdapter(over);
  unwrap(await adapter.connect());
  return adapter;
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(database, {
    existingIndex: null,
    pgvectorVersion: '0.8.5',
    searchRows: [],
    nodes: new Map(),
    edges: [],
  });
  poolQuery.mockImplementation(async (text, values) => answer(text, values));
  clientQuery.mockImplementation(async (text, values) => answer(text, values));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describeTraversal('PostgresGraphAdapter', () => connected());

describe('PostgresGraphAdapter connection', () => {
  it.each(['kg; DROP SCHEMA public', 'kg.other', '1kg', ''])(
    'refuses %j as a schema, which goes into the SQL as it is',
    (schema) => {
      expect(() => newAdapter({ schema })).toThrow('Invalid schema name');
    }
  );

  it('takes a schema of letters, digits and underscores', async () => {
    unwrap(await (await connected({ schema: '_Agent_2' })).getNode('x'));
    expect(lastCall()[0]).toContain(' _Agent_2.graph_nodes ');
  });

  it.each([0, -1, 1.5, NaN])('refuses %d vector dimensions', (vectorDimensions) => {
    expect(() => newAdapter({ vectorDimensions })).toThrow('Invalid vector dimensions');
  });

  it('closes the pool and reports when the database cannot be reached', async () => {
    connectClient.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const adapter = newAdapter();
    expect(await adapter.connect()).toEqual({
      success: false,
      error: 'Postgres connection failed: ECONNREFUSED',
    });
    expect(end).toHaveBeenCalledTimes(1);
    expect(await adapter.getNode('a')).toEqual({ success: false, error: 'Not connected' });
  });

  it.each<[string, (adapter: GraphAdapter) => Promise<unknown>]>([
    ['addNode', (db) => db.addNode(newNode('a'))],
    ['getNodeByName', (db) => db.getNodeByName(AGENT, 'a')],
    ['updateNode', (db) => db.updateNode('a', {})],
    ['deleteNode', (db) => db.deleteNode('a')],
    ['queryNodes', (db) => db.queryNodes({ agentId: AGENT })],
    ['searchNodesSemantic', (db) => db.searchNodesSemantic({ agentId: AGENT, vector: [1, 0] })],
    ['addEdge', (db) => db.addEdge(newEdge('a', 'b'))],
    ['getEdge', (db) => db.getEdge('e')],
    ['getEdgesBetween', (db) => db.getEdgesBetween('a', 'b')],
    ['updateEdge', (db) => db.updateEdge('e', {})],
    ['deleteEdge', (db) => db.deleteEdge('e')],
    ['queryEdges', (db) => db.queryEdges({ agentId: AGENT })],
    ['getNeighbors', (db) => db.getNeighbors('a')],
    ['mergeNodes', (db) => db.mergeNodes('a', ['b'])],
    ['clearGraph', (db) => db.clearGraph(AGENT)],
    ['getGraphStats', (db) => db.getGraphStats(AGENT)],
  ])('%s says it is not connected after disconnect', async (_name, call) => {
    const adapter = await connected();
    await adapter.disconnect();
    expect(await call(adapter)).toEqual({ success: false, error: 'Not connected' });
  });
});

describe('PostgresGraphAdapter vector index', () => {
  const vectorIndex = () => poolStatements().filter((text) => /USING|DROP INDEX/.test(text));

  it('indexes node embeddings with HNSW, which keeps full recall on a table indexed while empty', async () => {
    await connected();
    expect(vectorIndex()).toEqual([
      'CREATE INDEX IF NOT EXISTS idx_graph_nodes_embedding ON kg.graph_nodes USING hnsw (embedding vector_cosine_ops)',
    ]);
  });

  it('replaces the IVFFlat index earlier versions built', async () => {
    database.existingIndex =
      "CREATE INDEX idx_graph_nodes_embedding ON kg.graph_nodes USING ivfflat (embedding vector_cosine_ops) WITH (lists='100')";
    await connected();
    expect(vectorIndex()).toEqual([
      'DROP INDEX IF EXISTS kg.idx_graph_nodes_embedding',
      expect.stringContaining('USING hnsw'),
    ]);
  });

  it('keeps an HNSW index that already exists', async () => {
    database.existingIndex =
      'CREATE INDEX idx_graph_nodes_embedding ON kg.graph_nodes USING hnsw (embedding vector_cosine_ops)';
    await connected();
    expect(vectorIndex()).toEqual([]);
  });

  it.each([
    [2000, '0.8.5', 'embedding vector_cosine_ops', 'embedding <=> $1'],
    [
      2001,
      '0.7.0',
      '(embedding::halfvec(2001)) halfvec_cosine_ops',
      '(embedding::halfvec(2001)) <=> $1::halfvec(2001)',
    ],
    [
      4000,
      '1.0.0',
      '(embedding::halfvec(4000)) halfvec_cosine_ops',
      '(embedding::halfvec(4000)) <=> $1::halfvec(4000)',
    ],
    [2001, '0.6.2', null, 'embedding <=> $1'],
    [2001, null, null, 'embedding <=> $1'],
    [4001, '0.8.5', null, 'embedding <=> $1'],
  ])(
    'searches %d dimensions on pgvector %s with the expression it indexed',
    async (vectorDimensions, version, indexed, distance) => {
      database.pgvectorVersion = version;
      const adapter = await connected({ vectorDimensions });
      expect(vectorIndex()).toEqual(indexed ? [expect.stringContaining(`hnsw (${indexed})`)] : []);
      unwrap(await adapter.searchNodesSemantic({ agentId: AGENT, vector: [1, 0] }));
      expect(normalize(clientQuery.mock.calls[2][0])).toContain(`ORDER BY ${distance} LIMIT`);
    }
  );

  it('works without an index when the database cannot build one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    poolQuery.mockImplementation(async (text, values) => {
      if (/USING hnsw|CREATE EXTENSION/.test(text)) throw new Error('permission denied');
      return answer(text, values);
    });
    await connected();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('PostgresGraphAdapter semantic search', () => {
  it('sizes the HNSW candidate list to the limit inside one transaction', async () => {
    const adapter = await connected();
    database.searchRows = [
      nodeRow('b', { score: 0.9 }),
      nodeRow('a', { score: 0.9 }),
      nodeRow('c', { score: 0.5 }),
    ];

    const found = unwrap(
      await adapter.searchNodesSemantic({
        agentId: AGENT,
        vector: [1, 0],
        limit: 60,
        threshold: 0.1,
        entityTypes: ['person'],
      })
    );

    expect(found.map(({ id, score, embedding }) => [id, score, embedding])).toEqual([
      ['b', 0.9, [1, 0]],
      ['a', 0.9, [1, 0]],
      ['c', 0.5, [1, 0]],
    ]);
    expect(clientStatements()).toEqual([
      'BEGIN',
      "SELECT set_config('hnsw.ef_search', $1, true), set_config('hnsw.iterative_scan', 'strict_order', true)",
      'SELECT * FROM ( SELECT *, 1 - (embedding <=> $1) as score FROM kg.graph_nodes ' +
        'WHERE agent_id = $2 AND embedding IS NOT NULL AND 1 - (embedding <=> $1) >= $3 AND type = ANY($4) ' +
        'ORDER BY embedding <=> $1 LIMIT $5 ) nearest ORDER BY score DESC, id LIMIT $6',
      'COMMIT',
    ]);
    expect(clientQuery.mock.calls[1][1]).toEqual(['60']);
    expect(clientQuery.mock.calls[2][1]).toEqual(['[1,0]', AGENT, 0.1, ['person'], 60, 60]);
    expect(release).toHaveBeenLastCalledWith(false);
  });

  it('fetches at least the default candidate list so a small limit is a prefix of a large one', async () => {
    database.pgvectorVersion = '0.7.4';
    const adapter = await connected();
    await adapter.searchNodesSemantic({ agentId: AGENT, vector: [1, 0], limit: 3 });
    expect(clientStatements()[1]).toBe("SELECT set_config('hnsw.ef_search', $1, true)");
    expect(clientQuery.mock.calls[1][1]).toEqual(['40']);
    expect(clientQuery.mock.calls[2][1]).toEqual(['[1,0]', AGENT, 0.7, 40, 3]);
  });

  it('stays within the largest candidate list pgvector takes', async () => {
    const adapter = await connected();
    await adapter.searchNodesSemantic({ agentId: AGENT, vector: [1, 0], limit: 5000 });
    expect(clientQuery.mock.calls[1][1]).toEqual(['1000']);
    expect(clientQuery.mock.calls[2][1]).toEqual(['[1,0]', AGENT, 0.7, 5000, 5000]);
  });

  it('asks the database nothing without a vector', async () => {
    const adapter = await connected();
    expect(unwrap(await adapter.searchNodesSemantic({ agentId: AGENT }))).toEqual([]);
    expect(clientQuery).not.toHaveBeenCalled();
  });

  it.each([
    ['puts the connection back after a rollback', false],
    ['throws the connection away when the rollback fails too', true],
  ])('reports a failed search and %s', async (_what, broken) => {
    const adapter = await connected();
    clientQuery.mockImplementation(async (text, values) => {
      if (text.includes('as score')) throw new Error('statement timeout');
      if (broken && text === 'ROLLBACK') throw new Error('connection lost');
      return answer(text, values);
    });
    expect(await adapter.searchNodesSemantic({ agentId: AGENT, vector: [1, 0] })).toEqual({
      success: false,
      error: 'statement timeout',
    });
    expect(clientStatements().at(-1)).toBe('ROLLBACK');
    expect(release).toHaveBeenLastCalledWith(broken);
  });
});

describe('PostgresGraphAdapter statements', () => {
  let adapter: PostgresGraphAdapter;

  beforeEach(async () => {
    adapter = await connected();
  });

  it('looks for a path against an edge only when the edge goes both ways', async () => {
    const { id } = unwrap(await adapter.addNode(newNode('a')));
    poolQuery.mockClear();
    expect(unwrap(await adapter.findShortestPath(AGENT, id, 'b'))).toBeNull();
    const [forward, backward] = poolStatements().filter((text) => text.includes('graph_edges e'));
    expect(forward).toMatch(/WHERE e\.source_node_id = \$1$/);
    expect(backward).toMatch(/WHERE e\.target_node_id = \$1 .*AND e\.bidirectional = true$/);
  });

  it('looks a name up within the agent', async () => {
    answerWith('access_count = access_count + 1', [nodeRow('a')]);
    expect(unwrap(await adapter.getNodeByName(AGENT, 'Ali'))?.id).toBe('a');
    const [text, values] = lastCall();
    expect(text).toContain('WHERE agent_id = $1 AND (name = $2 OR $2 = ANY(aliases))');
    expect(values).toEqual([AGENT, 'Ali']);
    answerWith('access_count = access_count + 1', []);
    expect(unwrap(await adapter.getNodeByName(AGENT, 'Ali'))).toBeNull();
  });

  it.each<[Partial<NodeQuery>, string, unknown[]]>([
    [{}, '', []],
    [{ types: [] }, '', []],
    [
      { types: ['person'], minConfidence: 0, namePattern: '^A', limit: 5 },
      ' AND type = ANY($2) AND confidence >= $3 AND (name ~* $4 OR EXISTS (SELECT 1 FROM unnest(aliases) a WHERE a ~* $4)) LIMIT $5',
      [['person'], 0, '^A', 5],
    ],
    [{ minConfidence: 0.5, limit: 1 }, ' AND confidence >= $2 LIMIT $3', [0.5, 1]],
  ])('asks for the nodes of %j', async (query, where, values) => {
    unwrap(await adapter.queryNodes({ agentId: AGENT, ...query }));
    expect(lastCall()).toEqual([
      `SELECT * FROM kg.graph_nodes WHERE agent_id = $1${where}`,
      [AGENT, ...values],
    ]);
  });

  it('refuses an overlong pattern and hands out embeddings only when asked', async () => {
    expect(await adapter.queryNodes({ agentId: AGENT, namePattern: 'x'.repeat(201) })).toEqual({
      success: false,
      error: 'namePattern exceeds maximum length of 200 characters',
    });
    answerWith('SELECT * FROM kg.graph_nodes', [nodeRow('a')]);
    expect(unwrap(await adapter.queryNodes({ agentId: AGENT }))[0].embedding).toBeUndefined();
    const [full] = unwrap(await adapter.queryNodes({ agentId: AGENT, includeEmbedding: true }));
    expect(full.embedding).toEqual([1, 0]);
  });

  it.each<[Partial<EdgeQuery>, string, unknown[]]>([
    [{}, '', []],
    [{ types: [] }, '', []],
    [{ targetNodeId: 'b', limit: 2 }, ' AND target_node_id = $2 LIMIT $3', ['b', 2]],
    [
      {
        sourceNodeId: 'a',
        targetNodeId: 'b',
        types: ['knows'],
        minWeight: 0,
        minConfidence: 0.5,
        bidirectionalOnly: true,
        limit: 9,
      },
      ' AND source_node_id = $2 AND target_node_id = $3 AND type = ANY($4) AND weight >= $5 AND confidence >= $6 AND bidirectional = true LIMIT $7',
      ['a', 'b', ['knows'], 0, 0.5, 9],
    ],
  ])('asks for the edges of %j', async (query, where, values) => {
    answerWith('SELECT * FROM kg.graph_edges', [edgeRow()]);
    expect(unwrap(await adapter.queryEdges({ agentId: AGENT, ...query }))).toHaveLength(1);
    expect(lastCall()).toEqual([
      `SELECT * FROM kg.graph_edges WHERE agent_id = $1${where}`,
      [AGENT, ...values],
    ]);
  });

  it('updates the fields it is given, each with its own parameter', async () => {
    answerWith('UPDATE kg.', [{ ...nodeRow('a'), ...edgeRow() }]);
    const evidence: Evidence[] = [{ entryId: 'e', quote: 'q' }];
    const from = new Date(1);
    const until = new Date(2);
    unwrap(
      await adapter.updateNode('a', {
        name: 'n',
        aliases: ['x'],
        description: 'd',
        properties: { p: 1 },
        confidence: 0,
        metadata: { m: 1 },
        embedding: [1, 2],
        evidence,
      })
    );
    expect(lastCall()).toEqual([
      'UPDATE kg.graph_nodes SET updated_at = NOW(), name = $1, aliases = $2, description = $3, properties = $4, confidence = $5, metadata = $6, embedding = $7, evidence = $8::jsonb WHERE id = $9 RETURNING *',
      ['n', ['x'], 'd', { p: 1 }, 0, { m: 1 }, '[1,2]', JSON.stringify(evidence), 'a'],
    ]);
    unwrap(await adapter.updateNode('a', { confidence: 1 }));
    expect(lastCall()).toEqual([
      'UPDATE kg.graph_nodes SET updated_at = NOW(), confidence = $1 WHERE id = $2 RETURNING *',
      [1, 'a'],
    ]);
    unwrap(await adapter.updateNode('a', { name: 'n' }));
    expect(lastCall()).toEqual([
      'UPDATE kg.graph_nodes SET updated_at = NOW(), name = $1 WHERE id = $2 RETURNING *',
      ['n', 'a'],
    ]);
    unwrap(
      await adapter.updateEdge('e', {
        weight: 0,
        label: 'l',
        properties: { p: 1 },
        confidence: 0,
        validFrom: from,
        validUntil: until,
        metadata: { m: 1 },
        evidence,
      })
    );
    expect(lastCall()).toEqual([
      'UPDATE kg.graph_edges SET updated_at = NOW(), weight = $1, label = $2, properties = $3, confidence = $4, valid_from = $5, valid_until = $6, metadata = $7, evidence = $8::jsonb WHERE id = $9 RETURNING *',
      [0, 'l', { p: 1 }, 0, from, until, { m: 1 }, JSON.stringify(evidence), 'e'],
    ]);
    unwrap(await adapter.updateEdge('e', { label: 'x' }));
    expect(lastCall()).toEqual([
      'UPDATE kg.graph_edges SET updated_at = NOW(), label = $1 WHERE id = $2 RETURNING *',
      ['x', 'e'],
    ]);
    unwrap(await adapter.updateEdge('e', { weight: 2 }));
    expect(lastCall()).toEqual([
      'UPDATE kg.graph_edges SET updated_at = NOW(), weight = $1 WHERE id = $2 RETURNING *',
      [2, 'e'],
    ]);
  });

  it('tells a missing row from a changed one', async () => {
    const missing = (what: string) => ({ success: false, error: `${what} x not found` });
    expect(await adapter.updateNode('x', { name: 'n' })).toEqual(missing('Node'));
    expect(await adapter.deleteNode('x')).toEqual(missing('Node'));
    expect(await adapter.updateEdge('x', { weight: 1 })).toEqual(missing('Edge'));
    expect(await adapter.deleteEdge('x')).toEqual(missing('Edge'));
    expect(await adapter.mergeNodes('x', [])).toEqual(missing('Target node'));
    expect(unwrap(await adapter.getEdge('x'))).toBeNull();

    answerWith('DELETE FROM kg.', [{ id: 'x' }]);
    unwrap(await adapter.deleteNode('x'));
    expect(lastCall()).toEqual(['DELETE FROM kg.graph_nodes WHERE id = $1 RETURNING id', ['x']]);
    unwrap(await adapter.deleteEdge('x'));
    expect(lastCall()).toEqual(['DELETE FROM kg.graph_edges WHERE id = $1 RETURNING id', ['x']]);
  });

  it('reads the dates of a row', async () => {
    answerWith('SELECT * FROM kg.graph_edges', [
      edgeRow({ valid_from: '2026-02-01T00:00:00.000Z', valid_until: '2026-03-01T00:00:00.000Z' }),
      edgeRow(),
    ]);
    const [dated, open] = unwrap(await adapter.getEdgesBetween('a', 'b'));
    expect(dated).toMatchObject({
      createdAt: new Date('2026-01-01'),
      validFrom: new Date('2026-02-01'),
      validUntil: new Date('2026-03-01'),
    });
    expect([open.validFrom, open.validUntil]).toEqual([undefined, undefined]);
  });

  it('clears and counts the graph of one agent', async () => {
    unwrap(await adapter.clearGraph(AGENT));
    expect(lastCall()).toEqual(['DELETE FROM kg.graph_nodes WHERE agent_id = $1', [AGENT]]);

    poolQuery.mockClear();
    poolQuery.mockImplementation(async (text) => ({
      rows: text.includes('graph_nodes')
        ? [
            { type: 'person', count: '3' },
            { type: 'robot', count: '1' },
          ]
        : [
            { type: 'knows', count: '5' },
            { type: 'likes', count: '1' },
          ],
    }));
    const stats = unwrap(await adapter.getGraphStats(AGENT));
    expect(stats).toMatchObject({ nodeCount: 4, edgeCount: 6, averageEdgesPerNode: 1.5 });
    expect(stats.nodesByType).toMatchObject({ person: 3, event: 0 });
    expect(stats.nodesByType).not.toHaveProperty('robot');
    expect(stats.edgesByType).toMatchObject({ knows: 5, causes: 0 });
    expect(stats.edgesByType).not.toHaveProperty('likes');
    for (const [text, values] of poolQuery.mock.calls) {
      expect(text).toContain('WHERE agent_id = $1 GROUP BY type');
      expect(values).toEqual([AGENT]);
    }
    poolQuery.mockResolvedValue({ rows: [] });
    expect(unwrap(await adapter.getGraphStats(AGENT)).averageEdgesPerNode).toBe(0);
  });
});

describe('PostgresGraphAdapter evidence', () => {
  const evidence: Evidence[] = [
    { entryId: 'entry_1', quote: 'Alice manages the Berlin team' },
    { fileRange: { path: 'teams.md', start: 5, end: 7 }, quote: 'Berlin' },
  ];
  let adapter: PostgresGraphAdapter;

  beforeEach(async () => {
    adapter = await connected();
  });

  it('adds the evidence column to new and existing tables', () => {
    const statements = poolStatements();
    for (const table of ['graph_nodes', 'graph_edges']) {
      expect(statements).toContainEqual(
        expect.stringMatching(
          new RegExp(`CREATE TABLE IF NOT EXISTS kg\\.${table} \\(.*evidence JSONB`)
        )
      );
      expect(statements).toContain(
        `ALTER TABLE kg.${table} ADD COLUMN IF NOT EXISTS evidence JSONB`
      );
    }
  });

  it('is sent as JSON text and as NULL for items without it', async () => {
    const a = unwrap(await adapter.addNode(newNode('a', { evidence })));
    const b = unwrap(await adapter.addNode(newNode('b')));
    unwrap(await adapter.addEdge(newEdge(a.id, b.id, { evidence: evidence.slice(1) })));
    const plain = unwrap(await adapter.addEdge(newEdge(b.id, a.id)));

    const sent = (table: string) =>
      poolQuery.mock.calls
        .filter(([text]) => text.includes(`INSERT INTO kg.${table}`))
        .map(([, values]) => values?.at(-1));
    expect(sent('graph_nodes')).toEqual([JSON.stringify(evidence), null]);
    expect(sent('graph_edges')).toEqual([JSON.stringify(evidence.slice(1)), null]);
    expect(b).not.toHaveProperty('evidence');
    expect(plain).not.toHaveProperty('evidence');

    expect(unwrap(await adapter.getNode(a.id))?.evidence).toEqual(evidence);
    expect(unwrap(await adapter.getNode(b.id))).not.toHaveProperty('evidence');
    const [neighbor] = unwrap(await adapter.getNeighbors(b.id, 'incoming'));
    expect(neighbor.node.evidence).toEqual(evidence);
    expect(neighbor.edge.evidence).toEqual(evidence.slice(1));
  });

  it('is read from a stored edge and left out of one without it', async () => {
    answerWith('SELECT * FROM kg.graph_edges', [
      edgeRow({ evidence }),
      edgeRow({ evidence: null }),
    ]);
    const [full, bare] = unwrap(await adapter.getEdgesBetween('a', 'b'));
    expect(full.evidence).toEqual(evidence);
    expect(bare).not.toHaveProperty('evidence');
  });
});

describe('PostgresGraphAdapter mergeNodes', () => {
  const [first, second]: Evidence[] = [
    { entryId: 'entry_1', quote: 'Alice manages the Berlin team' },
    { fileRange: { path: 'teams.md', start: 5, end: 7 }, quote: 'Berlin' },
  ];
  const extra: Evidence = { toolCallId: 'call_4', quote: 'Berlin team' };
  let adapter: PostgresGraphAdapter;

  const put = (id: string, over: Row = {}) => database.nodes.set(id, nodeRow(id, over));

  beforeEach(async () => {
    adapter = await connected();
    poolQuery.mockImplementation(async (text, values = []) => {
      if (!text.includes('UPDATE kg.graph_nodes SET updated_at = NOW()'))
        return answer(text, values);
      const row = { ...database.nodes.get(values.at(-1) as string) };
      for (const [, column, position, json] of text.matchAll(/(\w+) = \$(\d+)(::jsonb)?/g)) {
        const value = values[Number(position) - 1];
        if (column !== 'id') row[column] = json ? JSON.parse(value as string) : value;
      }
      return { rows: [row] };
    });
  });

  it('moves the edges of every source in one transaction and gives the target the rest', async () => {
    put('t', { aliases: ['T'], properties: { own: 1 }, evidence: [first] });
    put('a', {
      aliases: ['A2'],
      properties: { size: 2, own: 'of the duplicate' },
      evidence: [second, first],
    });
    put('b');
    put('c', { properties: { size: 3, last: true }, evidence: [{ ...second }, extra] });
    put('foreign', { agent_id: 'other', properties: { leaked: true } });

    const merged = unwrap(
      await adapter.mergeNodes('t', ['a', 't', 'a', 'missing', 'foreign', 'b', 'c'])
    );

    expect(merged).toMatchObject({
      aliases: ['T', 'a', 'A2', 'b', 'c'],
      properties: { own: 1, size: 2, last: true },
      evidence: [first, second, extra],
    });
    expect(merged.properties).not.toHaveProperty('leaked');
    const forSource = (id: string) => [
      [
        'UPDATE kg.graph_edges SET source_node_id = CASE WHEN source_node_id = $2 THEN $1 ELSE source_node_id END, target_node_id = CASE WHEN target_node_id = $2 THEN $1 ELSE target_node_id END WHERE $2 IN (source_node_id, target_node_id) AND $1 NOT IN (source_node_id, target_node_id)',
        ['t', id],
      ],
      ['DELETE FROM kg.graph_nodes WHERE id = $1', [id]],
    ];
    expect(clientQuery.mock.calls.map(([text, values]) => [normalize(text), values])).toEqual([
      ['BEGIN', undefined],
      ...['a', 'b', 'c'].flatMap(forSource),
      ['COMMIT', undefined],
    ]);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('leaves evidence absent when no merged node has any', async () => {
    put('t');
    put('a');
    expect(unwrap(await adapter.mergeNodes('t', ['a']))).not.toHaveProperty('evidence');
    expect(poolStatements().some((text) => text.includes('evidence = $'))).toBe(false);
  });

  it('undoes a merge that fails halfway and leaves the target as it was', async () => {
    put('t');
    put('a');
    clientQuery.mockImplementation(async (text) => {
      if (text.includes('DELETE')) throw new Error('deadlock detected');
      return { rows: [] };
    });
    await expect(adapter.mergeNodes('t', ['a'])).rejects.toThrow('deadlock detected');
    expect(clientStatements().at(-1)).toBe('ROLLBACK');
    expect(clientStatements()).not.toContain('COMMIT');
    expect(release).toHaveBeenCalledTimes(2);
    expect(poolStatements().some((text) => text.includes('SET updated_at'))).toBe(false);
  });
});
