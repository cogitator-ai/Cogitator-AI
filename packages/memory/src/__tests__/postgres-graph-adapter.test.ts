import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Evidence, GraphEdge, GraphNode } from '@cogitator-ai/types';
import { PostgresGraphAdapter } from '../knowledge-graph/graph-adapter';

type QueryResult = { rows: Record<string, unknown>[] };

const nodeRow = (id: string, name: string): Record<string, unknown> => ({
  id,
  agent_id: 'agent1',
  type: 'person',
  name,
  aliases: [],
  description: null,
  properties: {},
  confidence: 1,
  source: 'user',
  created_at: '2024-01-01T00:00:00.000Z',
  updated_at: '2024-01-01T00:00:00.000Z',
  last_accessed_at: '2024-01-01T00:00:00.000Z',
  access_count: 0,
  metadata: {},
});

const newNode: Omit<
  GraphNode,
  'id' | 'createdAt' | 'updatedAt' | 'lastAccessedAt' | 'accessCount'
> = {
  agentId: 'agent1',
  type: 'person',
  name: 'Alice',
  aliases: [],
  properties: {},
  confidence: 1,
  source: 'user',
};

describe('PostgresGraphAdapter', () => {
  const query = vi.fn<(text: string, values?: unknown[]) => Promise<QueryResult>>();
  let adapter: PostgresGraphAdapter;

  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
    adapter = new PostgresGraphAdapter({
      pool: { query, connect: vi.fn(), end: vi.fn() },
    });
  });

  it('indexes node embeddings with HNSW, which works on the empty table', async () => {
    await adapter.initialize();

    const statements = query.mock.calls.map(([text]) => text.replace(/\s+/g, ' ').trim());
    expect(statements).toContain(
      'CREATE INDEX IF NOT EXISTS idx_graph_nodes_embedding ON cogitator.graph_nodes USING hnsw (embedding vector_cosine_ops)'
    );
    expect(statements.some((text) => /ivfflat/i.test(text))).toBe(false);
  });

  it('returns a failed result when schema initialization fails', async () => {
    query.mockRejectedValueOnce(new Error('permission denied for schema cogitator'));

    const res = await adapter.addNode(newNode);

    expect(res).toEqual({ success: false, error: 'permission denied for schema cogitator' });
  });

  it('tries the schema again after it failed', async () => {
    query.mockRejectedValueOnce(new Error('starting up'));

    expect((await adapter.addNode(newNode)).success).toBe(false);
    expect((await adapter.addNode(newNode)).success).toBe(true);
  });

  it.each([
    ['schema', { schema: 'public; DROP TABLE users' }, 'Invalid schema name'],
    ['schema', { schema: '1st' }, 'Invalid schema name'],
    ['vectorDimensions', { vectorDimensions: 0 }, 'Invalid vectorDimensions'],
    ['vectorDimensions', { vectorDimensions: 1.5 }, 'Invalid vectorDimensions'],
  ])('refuses a %s that would go into SQL as it is: %j', (_name, config, message) => {
    expect(
      () =>
        new PostgresGraphAdapter({
          pool: { query, connect: vi.fn(), end: vi.fn() },
          ...config,
        })
    ).toThrow(message);
  });

  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  const last = () => {
    const [text, values] = query.mock.calls.at(-1)!;
    return [flat(text), values];
  };

  it.each<[string, () => Promise<unknown>, string, unknown[]]>([
    [
      'queryNodes',
      () =>
        adapter.queryNodes({
          agentId: 'agent1',
          types: ['person'],
          namePattern: '50%_\\',
          minConfidence: 0,
          limit: 5,
        }),
      'SELECT * FROM cogitator.graph_nodes WHERE agent_id = $1 AND type = ANY($2) AND name ILIKE $3 AND confidence >= $4 ORDER BY access_count DESC, updated_at DESC LIMIT $5',
      ['agent1', ['person'], '%50\\%\\_\\\\%', 0, 5],
    ],
    [
      'queryNodes without filters',
      () => adapter.queryNodes({ agentId: 'agent1', types: [] }),
      'SELECT * FROM cogitator.graph_nodes WHERE agent_id = $1 ORDER BY access_count DESC, updated_at DESC',
      ['agent1'],
    ],
    [
      'queryEdges',
      () =>
        adapter.queryEdges({
          agentId: 'agent1',
          sourceNodeId: 'a',
          targetNodeId: 'b',
          types: ['knows'],
          minWeight: 0,
          minConfidence: 0,
          bidirectionalOnly: true,
          limit: 5,
        }),
      'SELECT * FROM cogitator.graph_edges WHERE agent_id = $1 AND source_node_id = $2 AND target_node_id = $3 AND type = ANY($4) AND weight >= $5 AND confidence >= $6 AND bidirectional = TRUE ORDER BY weight DESC, confidence DESC LIMIT $7',
      ['agent1', 'a', 'b', ['knows'], 0, 0, 5],
    ],
    [
      'queryEdges without filters',
      () => adapter.queryEdges({ agentId: 'agent1', types: [] }),
      'SELECT * FROM cogitator.graph_edges WHERE agent_id = $1 ORDER BY weight DESC, confidence DESC',
      ['agent1'],
    ],
    [
      'getNodeByName',
      () => adapter.getNodeByName('agent1', 'Bob'),
      'SELECT * FROM cogitator.graph_nodes WHERE agent_id = $1 AND (name = $2 OR $2 = ANY(aliases))',
      ['agent1', 'Bob'],
    ],
    [
      'deleteNode',
      () => adapter.deleteNode('node_1'),
      'DELETE FROM cogitator.graph_nodes WHERE id = $1',
      ['node_1'],
    ],
    [
      'deleteEdge',
      () => adapter.deleteEdge('edge_1'),
      'DELETE FROM cogitator.graph_edges WHERE id = $1',
      ['edge_1'],
    ],
    [
      'clearGraph',
      () => adapter.clearGraph('agent1'),
      'DELETE FROM cogitator.graph_nodes WHERE agent_id = $1',
      ['agent1'],
    ],
    [
      'updateNode',
      () =>
        adapter.updateNode('node_1', {
          name: 'A',
          aliases: ['a'],
          description: '',
          properties: { x: 1 },
          confidence: 0,
          metadata: {},
          embedding: [1, 2],
        }),
      'UPDATE cogitator.graph_nodes SET updated_at = NOW(), name = $1, aliases = $2, description = $3, properties = $4, confidence = $5, metadata = $6, embedding = $7 WHERE id = $8 RETURNING *',
      ['A', ['a'], '', { x: 1 }, 0, {}, '[1,2]', 'node_1'],
    ],
    [
      'updateEdge',
      () =>
        adapter.updateEdge('edge_1', {
          weight: 0,
          label: '',
          properties: { x: 1 },
          confidence: 0,
          validFrom: new Date(1),
          validUntil: new Date(2),
          metadata: {},
        }),
      'UPDATE cogitator.graph_edges SET updated_at = NOW(), weight = $1, label = $2, properties = $3, confidence = $4, valid_from = $5, valid_until = $6, metadata = $7 WHERE id = $8 RETURNING *',
      [0, '', { x: 1 }, 0, new Date(1), new Date(2), {}, 'edge_1'],
    ],
  ])('%s sends its filters and values as parameters', async (_name, call, text, values) => {
    await call();

    expect(last()).toEqual([text, values]);
  });

  it('finds the edges from one node to another, and back along those that go both ways', async () => {
    query.mockResolvedValue({
      rows: [
        {
          id: 'edge_1',
          agent_id: 'agent1',
          source_node_id: 'a',
          target_node_id: 'b',
          type: 'knows',
          weight: 0.5,
          bidirectional: false,
          properties: {},
          confidence: 1,
          source: 'user',
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
          metadata: {},
        },
      ],
    });

    expect(await adapter.getEdgesBetween('a', 'b')).toMatchObject({
      success: true,
      data: [{ id: 'edge_1', sourceNodeId: 'a', targetNodeId: 'b', type: 'knows', weight: 0.5 }],
    });
    expect(last()).toEqual([
      'SELECT * FROM cogitator.graph_edges WHERE (source_node_id = $1 AND target_node_id = $2) OR (bidirectional = TRUE AND source_node_id = $2 AND target_node_id = $1)',
      ['a', 'b'],
    ]);

    query.mockResolvedValue({ rows: [nodeRow('a', 'Alice')] });
    expect(await adapter.queryNodes({ agentId: 'agent1' })).toMatchObject({
      success: true,
      data: [{ id: 'a', agentId: 'agent1', type: 'person', name: 'Alice' }],
    });
  });

  it('searches the vectors of one agent, closest first, from 0.7 by default', async () => {
    query.mockImplementation(async (text) =>
      text.includes('as score') ? { rows: [{ ...nodeRow('n1', 'A'), score: 0.9 }] } : { rows: [] }
    );

    const found = await adapter.searchNodesSemantic({ agentId: 'agent1', vector: [1, 2] });
    expect(found).toMatchObject({ success: true, data: [{ name: 'A', score: 0.9 }] });
    const [text, values] = last();
    expect(text).toMatch(/WHERE agent_id = \$2 AND embedding IS NOT NULL AND .* >= \$3 ORDER BY/);
    expect(text).toMatch(/LIMIT \$4$/);
    expect(values).toEqual(['[1,2]', 'agent1', 0.7, 10]);

    await adapter.searchNodesSemantic({
      agentId: 'agent1',
      vector: [1, 2],
      entityTypes: ['person'],
      threshold: 0,
      limit: 3,
    });
    expect(last()[0]).toMatch(/AND type = ANY\(\$4\) ORDER BY .* LIMIT \$5$/);
    expect(last()[1]).toEqual(['[1,2]', 'agent1', 0, ['person'], 3]);
    expect((await adapter.searchNodesSemantic({ agentId: 'agent1' })).success).toBe(false);
  });

  it('reads the path Postgres found node by node, in its order', async () => {
    query.mockImplementation(async (text, values = []) => {
      if (text.includes('path_search')) {
        return { rows: [{ path: ['a', 'b'], edge_ids: ['e1'], total_weight: 2 }] };
      }
      if (text.includes('SELECT * FROM cogitator.graph_nodes')) {
        return { rows: [nodeRow(String(values[0]), `Node ${values[0]}`)] };
      }
      if (text.includes('SELECT * FROM cogitator.graph_edges')) {
        return { rows: [{ id: values[0], valid_from: '2024-01-01', valid_until: '2025-01-01' }] };
      }
      return { rows: [] };
    });

    const path = await adapter.findShortestPath('agent1', 'a', 'b');

    expect(path).toMatchObject({
      success: true,
      data: {
        nodes: [{ name: 'Node a' }, { name: 'Node b' }],
        edges: [
          { id: 'e1', validFrom: new Date('2024-01-01'), validUntil: new Date('2025-01-01') },
        ],
        totalWeight: 2,
        length: 1,
      },
    });
    const search = query.mock.calls.find(([text]) => text.includes('path_search'))!;
    expect(search[1]).toEqual(['agent1', 'a', 'b', 5]);
    expect(await adapter.findShortestPath('agent1', 'a', 'a')).toMatchObject({
      data: { nodes: [{ name: 'Node a' }], edges: [], length: 0 },
    });
  });

  it('counts the graph of an agent from the numbers Postgres sends as text', async () => {
    query.mockImplementation(async (text) => {
      if (!text.includes('COUNT(*)')) return { rows: [] };
      const nodes = text.includes('graph_nodes');
      if (!text.includes('GROUP BY')) return { rows: [{ count: nodes ? '4' : '10' }] };
      return { rows: [{ type: nodes ? 'person' : 'knows', count: nodes ? '4' : '10' }] };
    });

    expect(await adapter.getGraphStats('agent1')).toEqual({
      success: true,
      data: {
        nodeCount: 4,
        edgeCount: 10,
        nodesByType: { person: 4 },
        edgesByType: { knows: 10 },
        averageEdgesPerNode: 2.5,
        maxDepth: 0,
      },
    });
  });

  it.each([
    ['getNode', () => adapter.getNode('x'), { success: true, data: null }],
    ['getEdge', () => adapter.getEdge('x'), { success: true, data: null }],
    ['getNodeByName', () => adapter.getNodeByName('a', 'x'), { success: true, data: null }],
    [
      'findShortestPath',
      () => adapter.findShortestPath('a', 'x', 'y'),
      { success: true, data: null },
    ],
    [
      'updateNode',
      () => adapter.updateNode('x', { name: 'y' }),
      { success: false, error: 'Node not found: x' },
    ],
    [
      'updateEdge',
      () => adapter.updateEdge('x', { weight: 1 }),
      { success: false, error: 'Edge not found: x' },
    ],
  ])('%s says when there is no such row', async (_name, call, expected) => {
    expect(await call()).toEqual(expected);
  });

  it('returns a failed result when a query fails', async () => {
    await adapter.initialize();
    query.mockRejectedValueOnce(new Error('connection terminated'));

    expect(await adapter.queryNodes({ agentId: 'agent1' })).toEqual({
      success: false,
      error: 'connection terminated',
    });
  });

  it('walks the edges a filter lets through, once each, down to the depth asked for', async () => {
    const edges = [
      ['a', 'b', 'knows', 2, 1],
      ['b', 'c', 'knows', 3, 1],
      ['c', 'a', 'knows', 1, 1],
      ['a', 'd', 'knows', 0.1, 1],
      ['a', 'e', 'knows', 1, 0.1],
      ['a', 'f', 'works_at', 1, 1],
    ] as const;
    query.mockImplementation(async (text, values) => {
      const id = String(values?.[0]);
      if (text.includes('JOIN')) {
        return {
          rows: edges
            .filter(([from]) => from === id)
            .map(([from, to, type, weight, confidence]) => ({
              ...nodeRow(to, to),
              edge_id: `${from}${to}`,
              source_node_id: from,
              target_node_id: to,
              edge_type: type,
              weight,
              edge_confidence: confidence,
            })),
        };
      }
      return { rows: text.includes('SELECT * FROM') && id !== 'missing' ? [nodeRow(id, id)] : [] };
    });
    const walk = (startNodeId: string, maxDepth: number) =>
      adapter.traverse({
        agentId: 'agent1',
        startNodeId,
        maxDepth,
        direction: 'outgoing',
        edgeTypes: ['knows'],
        minEdgeWeight: 1,
        minConfidence: 1,
      });
    const seen = async (maxDepth: number) => {
      const result = await walk('a', maxDepth);
      if (!result.success) throw new Error(result.error);
      const { paths, visitedNodes, visitedEdges, depth } = result.data;
      return {
        nodes: visitedNodes.map(({ id }) => id),
        edges: visitedEdges.map(({ id }) => id),
        paths: paths.map((path) => [
          path.nodes.map(({ id }) => id).join(''),
          path.edges.map(({ id }) => id).join(' '),
          path.totalWeight,
          path.length,
        ]),
        depth,
      };
    };

    expect(await seen(1)).toEqual({
      nodes: ['a', 'b'],
      edges: ['ab'],
      paths: [['ab', 'ab', 2, 1]],
      depth: 1,
    });
    expect(await seen(5)).toEqual({
      nodes: ['a', 'b', 'c'],
      edges: ['ab', 'bc', 'ca'],
      paths: [['abc', 'ab bc', 5, 2]],
      depth: 2,
    });
    expect(await walk('missing', 1)).toEqual({
      success: false,
      error: 'Start node not found: missing',
    });
  });

  it.each([
    ['outgoing', 'target', 'source'],
    ['incoming', 'source', 'target'],
  ] as const)(
    'follows %s edges, and back along those that go both ways',
    async (direction, far, near) => {
      await adapter.getNeighbors('a', direction);

      const [text, values] = last();
      const [first, second] = String(text).split('UNION ALL');
      expect(values).toEqual(['a']);
      expect(first).toMatch(new RegExp(`n.id = e.${far}_node_id WHERE e.${near}_node_id = \\$1 $`));
      expect(second).toMatch(
        new RegExp(
          `n.id = e.${near}_node_id WHERE e.${far}_node_id = \\$1 AND e.bidirectional = TRUE$`
        )
      );
    }
  );

  it('traverse reports a neighbor lookup failure instead of a partial result', async () => {
    await adapter.initialize();
    query.mockImplementation(async (text) => {
      if (text.includes('JOIN')) throw new Error('connection terminated');
      if (text.includes('SELECT * FROM')) return { rows: [nodeRow('node_1', 'Alice')] };
      return { rows: [] };
    });

    const res = await adapter.traverse({
      agentId: 'agent1',
      startNodeId: 'node_1',
      maxDepth: 2,
      direction: 'both',
    });

    expect(res).toEqual({ success: false, error: 'connection terminated' });
  });

  it('merges nothing into a node that is missing', async () => {
    await adapter.initialize();
    query.mockClear();

    expect(await adapter.mergeNodes('missing', ['node_2'])).toEqual({
      success: false,
      error: 'Target node not found: missing',
    });
    expect(query.mock.calls.filter(([text]) => /^\s*DELETE/.test(text))).toEqual([]);
  });

  it('mergeNodes reports a failed source delete', async () => {
    await adapter.initialize();
    query.mockImplementation(async (text) => {
      if (text.startsWith('DELETE FROM') && text.includes('graph_nodes')) {
        throw new Error('deadlock detected');
      }
      if (text.includes('SELECT * FROM')) return { rows: [nodeRow('node_2', 'Bob')] };
      return { rows: [] };
    });

    const res = await adapter.mergeNodes('node_1', ['node_2']);

    expect(res).toEqual({ success: false, error: 'deadlock detected' });
  });

  describe('evidence', () => {
    const evidence: Evidence[] = [
      { entryId: 'entry_1', quote: 'Alice runs the Lisbon office' },
      { fileRange: { path: 'org.md', start: 10, end: 14 }, quote: 'Lisbon' },
    ];

    const newEdge: Omit<GraphEdge, 'id' | 'createdAt' | 'updatedAt'> = {
      agentId: 'agent1',
      sourceNodeId: 'node_1',
      targetNodeId: 'node_2',
      type: 'works_at',
      weight: 1,
      bidirectional: false,
      properties: {},
      confidence: 1,
      source: 'user',
    };

    const edgeRow = (stored: Evidence[] | null): Record<string, unknown> => ({
      id: 'edge_1',
      agent_id: 'agent1',
      source_node_id: 'node_1',
      target_node_id: 'node_2',
      type: 'works_at',
      label: null,
      weight: 1,
      bidirectional: false,
      properties: {},
      confidence: 1,
      source: 'user',
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
      valid_from: null,
      valid_until: null,
      metadata: {},
      evidence: stored,
    });

    const sent = (fragment: string) => {
      const call = query.mock.calls.find(([text]) => text.includes(fragment));
      if (!call) throw new Error(`No query containing ${fragment}`);
      return { text: call[0], values: call[1] ?? [] };
    };

    it('adds the evidence column to new and existing tables', async () => {
      await adapter.initialize();

      const statements = query.mock.calls.map(([text]) => text.replace(/\s+/g, ' ').trim());
      for (const table of ['graph_nodes', 'graph_edges']) {
        expect(
          statements.some((text) =>
            new RegExp(`CREATE TABLE IF NOT EXISTS cogitator\\.${table} \\(.*evidence JSONB`).test(
              text
            )
          )
        ).toBe(true);
        expect(statements).toContain(
          `ALTER TABLE cogitator.${table} ADD COLUMN IF NOT EXISTS evidence JSONB`
        );
      }
    });

    it.each([
      [
        'addNode',
        () => adapter.addNode({ ...newNode, evidence }),
        'INSERT INTO cogitator.graph_nodes',
        13,
      ],
      [
        'addEdge',
        () => adapter.addEdge({ ...newEdge, evidence }),
        'INSERT INTO cogitator.graph_edges',
        16,
      ],
    ])('%s sends evidence as JSON text cast to jsonb', async (_name, add, fragment, position) => {
      const res = await add();

      const { text, values } = sent(fragment);
      expect(text).toContain(`$${position}::jsonb`);
      expect(JSON.parse(values[position - 1] as string)).toEqual(evidence);
      expect(res.success && res.data.evidence).toEqual(evidence);
    });

    it.each([
      ['addNode', () => adapter.addNode(newNode), 'INSERT INTO cogitator.graph_nodes', 13],
      ['addEdge', () => adapter.addEdge(newEdge), 'INSERT INTO cogitator.graph_edges', 16],
    ])('%s stores NULL for an item without evidence', async (_name, add, fragment, position) => {
      const res = await add();

      expect(sent(fragment).values[position - 1]).toBeNull();
      expect(res.success && res.data).not.toHaveProperty('evidence');
    });

    it('reads the evidence of neighbors and of the edges to them', async () => {
      await adapter.initialize();
      query.mockImplementation(async (text) =>
        text.includes('JOIN')
          ? {
              rows: [
                {
                  ...nodeRow('node_2', 'Bob'),
                  evidence,
                  edge_id: 'edge_1',
                  edge_agent_id: 'agent1',
                  edge_type: 'knows',
                  source_node_id: 'node_1',
                  target_node_id: 'node_2',
                  weight: 1,
                  bidirectional: false,
                  edge_properties: {},
                  edge_confidence: 1,
                  edge_source: 'user',
                  edge_metadata: {},
                  edge_evidence: evidence.slice(1),
                  edge_created_at: '2024-01-01T00:00:00.000Z',
                  edge_updated_at: '2024-01-01T00:00:00.000Z',
                },
              ],
            }
          : { rows: [] }
      );

      const res = await adapter.getNeighbors('node_1');

      expect(sent('JOIN').text).toMatch(/n\.evidence,[\s\S]*e\.evidence as edge_evidence/);
      expect(res.success).toBe(true);
      if (!res.success) return;
      expect(res.data[0].node.evidence).toEqual(evidence);
      expect(res.data[0].edge.evidence).toEqual(evidence.slice(1));
    });

    it.each([
      [
        'updateNode',
        () => adapter.updateNode('node_1', { evidence }),
        'UPDATE cogitator.graph_nodes SET',
        { ...nodeRow('node_1', 'Alice'), evidence },
      ],
      [
        'updateEdge',
        () => adapter.updateEdge('edge_1', { evidence }),
        'UPDATE cogitator.graph_edges SET',
        edgeRow(evidence),
      ],
    ])('%s replaces the evidence', async (_name, update, fragment, stored) => {
      await adapter.initialize();
      query.mockImplementation(async (text) =>
        text.includes(fragment) ? { rows: [stored] } : { rows: [] }
      );

      const res = await update();

      const { text, values } = sent(fragment);
      expect(text).toContain('evidence = $1::jsonb');
      expect(JSON.parse(values[0] as string)).toEqual(evidence);
      expect(res.success && res.data.evidence).toEqual(evidence);
    });

    describe('mergeNodes', () => {
      const extra: Evidence = { toolCallId: 'call_9', quote: 'Lisbon office' };
      const stored = new Map<string, Record<string, unknown>>();

      beforeEach(async () => {
        await adapter.initialize();
        stored.clear();
        query.mockImplementation(async (text, values = []) => {
          if (text.includes('SELECT * FROM cogitator.graph_nodes WHERE id = $1')) {
            const row = stored.get(values[0] as string);
            return { rows: row ? [row] : [] };
          }
          if (text.startsWith('DELETE FROM cogitator.graph_nodes WHERE id = $1')) {
            stored.delete(values[0] as string);
            return { rows: [] };
          }
          if (text.startsWith('UPDATE cogitator.graph_nodes SET') && text.includes('RETURNING *')) {
            const id = values.at(-1) as string;
            const row = { ...stored.get(id) };
            for (const [, column, position, json] of text.matchAll(
              /(properties|evidence) = \$(\d+)(::jsonb)?/g
            )) {
              const value = values[Number(position) - 1];
              row[column] = json ? JSON.parse(value as string) : value;
            }
            stored.set(id, row);
            return { rows: [row] };
          }
          return { rows: [] };
        });
      });

      const put = (id: string, own?: Evidence[], properties: Record<string, unknown> = {}) =>
        stored.set(id, { ...nodeRow(id, id), properties, ...(own ? { evidence: own } : {}) });

      it('keeps the properties of the target and takes from the sources those it lacks', async () => {
        put('node_t', undefined, { city: 'Lisbon' });
        put('node_a', undefined, { city: 'Porto', age: 30 });
        put('node_b', undefined, { age: 31, team: 'Atlas' });

        const res = await adapter.mergeNodes('node_t', ['node_a', 'node_b']);

        const properties = { city: 'Lisbon', age: 30, team: 'Atlas' };
        expect(res.success && res.data.properties).toEqual(properties);
        expect(stored.get('node_t')?.properties).toEqual(properties);
      });

      it('gives the target its own evidence and that of every source once, in order', async () => {
        put('node_t', [evidence[0]]);
        put('node_a', [evidence[1], evidence[0]]);
        put('node_b');
        put('node_c', [{ ...evidence[1] }, extra]);

        const res = await adapter.mergeNodes('node_t', ['node_a', 'node_b', 'node_c']);

        expect(res.success && res.data.evidence).toEqual([evidence[0], evidence[1], extra]);
        expect(stored.get('node_t')?.evidence).toEqual([evidence[0], evidence[1], extra]);
      });

      it('leaves evidence absent when no merged node has any', async () => {
        put('node_t');
        put('node_a');

        const res = await adapter.mergeNodes('node_t', ['node_a']);

        expect(res.success).toBe(true);
        expect(res.success && res.data).not.toHaveProperty('evidence');
        expect(query.mock.calls.some(([text]) => text.includes('evidence = $'))).toBe(false);
      });
    });
  });
});
