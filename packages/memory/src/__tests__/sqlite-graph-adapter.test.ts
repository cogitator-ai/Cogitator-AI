import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SQLiteGraphAdapter } from '../knowledge-graph/sqlite-graph-adapter';
import type {
  EdgeQuery,
  Evidence,
  GraphEdge,
  GraphNode,
  MemoryResult,
  NodeQuery,
  TraversalOptions,
} from '@cogitator-ai/types';

function ok<T>(result: MemoryResult<T>): T {
  if (!result.success) throw new Error(result.error);
  return result.data;
}

describe('SQLiteGraphAdapter', () => {
  let adapter: SQLiteGraphAdapter;

  beforeEach(() => {
    adapter = new SQLiteGraphAdapter({ path: ':memory:' });
  });

  afterEach(async () => {
    await adapter.close();
  });

  const makeNode = (
    overrides: Partial<
      Omit<GraphNode, 'id' | 'createdAt' | 'updatedAt' | 'lastAccessedAt' | 'accessCount'>
    > = {}
  ) => ({
    agentId: 'agent1',
    type: 'person' as const,
    name: 'Alice',
    aliases: ['ali'],
    description: 'A test person',
    properties: { age: 30 },
    confidence: 0.9,
    source: 'user' as const,
    metadata: { tag: 'test' },
    ...overrides,
  });

  const makeEdge = (
    sourceNodeId: string,
    targetNodeId: string,
    overrides: Partial<Omit<GraphEdge, 'id' | 'createdAt' | 'updatedAt'>> = {}
  ) => ({
    agentId: 'agent1',
    sourceNodeId,
    targetNodeId,
    type: 'knows' as const,
    label: 'friend of',
    weight: 1.0,
    bidirectional: false,
    properties: {},
    confidence: 0.95,
    source: 'user' as const,
    metadata: {},
    ...overrides,
  });

  const node = async (name: string, overrides: Parameters<typeof makeNode>[0] = {}) =>
    ok(await adapter.addNode(makeNode({ name, aliases: [], ...overrides })));

  const edge = async (
    from: GraphNode,
    to: GraphNode,
    overrides: Parameters<typeof makeEdge>[2] = {}
  ) => ok(await adapter.addEdge(makeEdge(from.id, to.id, overrides)));

  const names = (nodes: { name: string }[]) => nodes.map(({ name }) => name);

  describe('nodes', () => {
    it('gives back what was stored, counting each read', async () => {
      const added = ok(await adapter.addNode(makeNode({ embedding: [1, 0] })));

      const read = ok(await adapter.getNode(added.id));

      expect(read).toEqual({
        ...added,
        embedding: undefined,
        accessCount: 1,
        lastAccessedAt: expect.any(Date),
      });
      expect(ok(await adapter.getNode(added.id))?.accessCount).toBe(2);
      expect(ok(await adapter.getNode('node_missing'))).toBeNull();
    });

    it('finds a node of the agent by its name, else by an alias', async () => {
      await node('Robert', { aliases: ['Bob', 'Bobby'] });
      await node('Bobby', { type: 'concept' });
      await node('Eve', { agentId: 'agent2', aliases: ['E'] });

      const find = async (name: string) => ok(await adapter.getNodeByName('agent1', name));

      expect((await find('Bob'))?.name).toBe('Robert');
      expect((await find('Bobby'))?.name).toBe('Bobby');
      expect(await find('Eve')).toBeNull();
      expect(await find('E')).toBeNull();
    });

    it('changes only the fields an update names', async () => {
      const added = ok(await adapter.addNode(makeNode()));
      const updates = {
        name: 'Alicia',
        aliases: ['al'],
        description: '',
        properties: { age: 31 },
        confidence: 0,
        metadata: { tag: 'new' },
      };

      for (const [field, value] of Object.entries(updates)) {
        const before = ok(await adapter.getNode(added.id));
        const updated = ok(await adapter.updateNode(added.id, { [field]: value }));
        expect(updated).toEqual({ ...before, [field]: value, updatedAt: expect.any(Date) });
      }
      expect(await adapter.updateNode('node_missing', { name: 'X' })).toEqual({
        success: false,
        error: 'Node not found: node_missing',
      });
    });

    it('deletes a node with the edges to and from it', async () => {
      const [a, b, c] = [await node('A'), await node('B'), await node('C')];
      await edge(a, b);
      await edge(c, a);
      const kept = await edge(b, c);

      ok(await adapter.deleteNode(a.id));

      expect(ok(await adapter.getNode(a.id))).toBeNull();
      expect(ok(await adapter.queryEdges({ agentId: 'agent1' })).map(({ id }) => id)).toEqual([
        kept.id,
      ]);
    });

    it.each<[string, Omit<NodeQuery, 'agentId'>, string[]]>([
      ['all of the agent, most read first', {}, ['Acme', 'Alice', 'Alina']],
      ['no type as every type', { types: [] }, ['Acme', 'Alice', 'Alina']],
      ['types', { types: ['organization', 'event'] }, ['Acme']],
      ['part of a name, whatever its case', { namePattern: 'ALI' }, ['Alice', 'Alina']],
      ['confidence, the limit included', { minConfidence: 0.5 }, ['Acme', 'Alice']],
      ['every filter at once', { types: ['person'], namePattern: 'a', limit: 1 }, ['Alice']],
    ])('queries by %s', async (_name, query, expected) => {
      const acme = await node('Acme', { type: 'organization', confidence: 0.9 });
      const alice = await node('Alice', { confidence: 0.5 });
      await node('Alina', { confidence: 0.4 });
      await node('Alibaba', { agentId: 'agent2', type: 'organization' });
      for (const { id } of [acme, acme, alice]) await adapter.getNode(id);

      expect(names(ok(await adapter.queryNodes({ agentId: 'agent1', ...query })))).toEqual(
        expected
      );
    });

    it('gives embeddings only when asked for them', async () => {
      await node('A', { embedding: [0.5, 1] });
      const embedding = async (includeEmbedding?: boolean) =>
        ok(await adapter.queryNodes({ agentId: 'agent1', includeEmbedding }))[0]?.embedding;

      expect(await embedding()).toBeUndefined();
      expect(await embedding(true)).toEqual([0.5, 1]);
    });
  });

  describe('edges', () => {
    it('gives back what was stored', async () => {
      const [a, b] = [await node('A'), await node('B')];
      const full = await edge(a, b, {
        bidirectional: true,
        properties: { since: 2020 },
        metadata: { tag: 'x' },
        validFrom: new Date('2024-01-01'),
        validUntil: new Date('2025-01-01'),
      });
      const plain = await edge(b, a, { label: undefined });

      expect(ok(await adapter.getEdge(full.id))).toEqual(full);
      expect(ok(await adapter.getEdge(plain.id))).toEqual(plain);
      expect(ok(await adapter.getEdge('edge_missing'))).toBeNull();

      ok(await adapter.deleteEdge(full.id));
      expect(ok(await adapter.getEdge(full.id))).toBeNull();
      expect(ok(await adapter.getEdge(plain.id))).not.toBeNull();
    });

    it('changes only the fields an update names', async () => {
      const added = await edge(await node('A'), await node('B'));
      const updates = {
        weight: 0,
        label: '',
        properties: { since: 2021 },
        confidence: 0,
        validFrom: new Date('2024-01-01'),
        validUntil: new Date('2025-01-01'),
        metadata: { tag: 'new' },
      };

      for (const [field, value] of Object.entries(updates)) {
        const before = ok(await adapter.getEdge(added.id));
        const updated = ok(await adapter.updateEdge(added.id, { [field]: value }));
        expect(updated).toEqual({ ...before, [field]: value, updatedAt: expect.any(Date) });
      }
      expect(await adapter.updateEdge('edge_missing', { weight: 1 })).toEqual({
        success: false,
        error: 'Edge not found: edge_missing',
      });
    });

    it('finds the edges from one node to another, reversed only when they go both ways', async () => {
      const [a, b, c] = [await node('A'), await node('B'), await node('C')];
      const forward = await edge(a, b);
      const both = await edge(b, a, { bidirectional: true });
      await edge(b, a);
      await edge(a, c);

      expect(ok(await adapter.getEdgesBetween(a.id, b.id)).map(({ id }) => id)).toEqual([
        forward.id,
        both.id,
      ]);
    });

    it.each<[string, (nodes: GraphNode[]) => Omit<EdgeQuery, 'agentId'>, string[]]>([
      ['all of the agent, heaviest first', () => ({}), ['ab', 'cb', 'ac']],
      ['no type as every type', () => ({ types: [] }), ['ab', 'cb', 'ac']],
      ['source', ([a]) => ({ sourceNodeId: a!.id }), ['ab', 'ac']],
      ['target', ([, b]) => ({ targetNodeId: b!.id }), ['ab', 'cb']],
      ['types', () => ({ types: ['works_at', 'causes'] }), ['cb', 'ac']],
      ['weight, the limit included', () => ({ minWeight: 2 }), ['ab', 'cb']],
      ['confidence, the limit included', () => ({ minConfidence: 0.5 }), ['ab', 'ac']],
      ['both ways only', () => ({ bidirectionalOnly: true }), ['ac']],
      ['every filter at once', ([a]) => ({ sourceNodeId: a!.id, minWeight: 0, limit: 1 }), ['ab']],
    ])('queries by %s', async (_name, query, expected) => {
      const nodes = [await node('A'), await node('B'), await node('C')];
      const [a, b, c] = nodes as [GraphNode, GraphNode, GraphNode];
      await edge(a, c, {
        label: 'ac',
        type: 'causes',
        weight: 1,
        confidence: 0.5,
        bidirectional: true,
      });
      await edge(a, b, { label: 'ab', weight: 3 });
      await edge(c, b, { label: 'cb', type: 'works_at', weight: 2, confidence: 0.3 });
      await edge(a, b, { label: 'other agent', agentId: 'agent2', weight: 9 });

      const found = ok(await adapter.queryEdges({ agentId: 'agent1', ...query(nodes) }));

      expect(found.map(({ label }) => label)).toEqual(expected);
    });
  });

  it('gives the neighbors of a node by the way its edges go, with the edge to each', async () => {
    const [a, out, into, both] = [
      await node('A'),
      await node('Out'),
      await node('In'),
      await node('Both'),
    ];
    const toOut = await edge(a, out, {
      validFrom: new Date('2024-01-01'),
      validUntil: new Date('2025-01-01'),
    });
    await edge(into, a);
    const fromBoth = await edge(both, a, { bidirectional: true, label: undefined });
    await edge(out, into);

    const outgoing = ok(await adapter.getNeighbors(a.id, 'outgoing'));
    expect(outgoing).toEqual([
      { node: out, edge: toOut },
      { node: both, edge: fromBoth },
    ]);
    const incoming = ok(await adapter.getNeighbors(a.id, 'incoming'));
    expect(names(incoming.map((found) => found.node))).toEqual(['In', 'Both']);
    expect(names(ok(await adapter.getNeighbors(out.id, 'incoming')).map((n) => n.node))).toEqual([
      'A',
    ]);
    expect(names(ok(await adapter.getNeighbors(both.id, 'incoming')).map((n) => n.node))).toEqual([
      'A',
    ]);
    expect(names(ok(await adapter.getNeighbors(a.id)).map((n) => n.node))).toEqual([
      'Out',
      'In',
      'Both',
    ]);
  });

  describe('traversal', () => {
    const chain = async () => {
      const [a, b, c, d] = [await node('A'), await node('B'), await node('C'), await node('D')];
      await edge(a, b, { weight: 1 });
      await edge(b, c, { weight: 2, type: 'works_at', confidence: 0.4 });
      await edge(c, a, { weight: 4 });
      await edge(b, d, { weight: 5 });
      return a;
    };

    it.each<[string, Partial<TraversalOptions>, string[], string[], number]>([
      ['as deep as asked', { maxDepth: 1 }, ['A', 'B'], ['AB'], 1],
      ['round a loop once', { maxDepth: 5 }, ['A', 'B', 'C', 'D'], ['ABC', 'ABD'], 2],
      ['by type', { maxDepth: 5, edgeTypes: ['knows'] }, ['A', 'B', 'D'], ['ABD'], 2],
      [
        'by weight, the limit included',
        { maxDepth: 5, minEdgeWeight: 1 },
        ['A', 'B', 'C', 'D'],
        ['ABC', 'ABD'],
        2,
      ],
      ['by a weight over the first edge', { maxDepth: 5, minEdgeWeight: 2 }, ['A'], [], 0],
      ['by confidence', { maxDepth: 5, minConfidence: 0.5 }, ['A', 'B', 'D'], ['ABD'], 2],
    ])('goes %s', async (_name, options, visited, paths, depth) => {
      const start = await chain();

      const found = ok(
        await adapter.traverse({
          agentId: 'agent1',
          startNodeId: start.id,
          maxDepth: 1,
          direction: 'outgoing',
          ...options,
        })
      );

      expect(names(found.visitedNodes)).toEqual(visited);
      expect(found.paths.map((path) => names(path.nodes).join(''))).toEqual(paths);
      expect(found.depth).toBe(depth);
      for (const path of found.paths) {
        expect(path.length).toBe(path.edges.length);
        expect(path.totalWeight).toBe(path.edges.reduce((sum, { weight }) => sum + weight, 0));
      }
      expect(new Set(found.visitedEdges.map(({ id }) => id)).size).toBe(found.visitedEdges.length);
    });

    it('reaches every node within the depth, also those a longer path came to first', async () => {
      const [a, b, c, d] = [await node('A'), await node('B'), await node('C'), await node('D')];
      await edge(a, b);
      await edge(b, c);
      await edge(a, c);
      await edge(c, d);

      const found = ok(
        await adapter.traverse({
          agentId: 'agent1',
          startNodeId: a.id,
          maxDepth: 2,
          direction: 'outgoing',
        })
      );

      expect(names(found.visitedNodes)).toEqual(['A', 'B', 'C', 'D']);
      expect(found.paths.map((path) => names(path.nodes).join(''))).toEqual(['AB', 'ACD']);
    });

    it('gives as many paths as the limit says, still as deep as asked', async () => {
      const a = await node('A');
      for (const name of ['B', 'C', 'D']) {
        const near = await node(name);
        await edge(a, near);
        await edge(near, await node(`${name}2`));
      }

      const found = ok(
        await adapter.traverse({
          agentId: 'agent1',
          startNodeId: a.id,
          maxDepth: 2,
          direction: 'outgoing',
          limit: 2,
        })
      );

      expect(found.paths.map((path) => names(path.nodes))).toEqual([
        ['A', 'B', 'B2'],
        ['A', 'C', 'C2'],
      ]);
    });

    it('fails for a start that does not exist', async () => {
      expect(
        await adapter.traverse({
          agentId: 'agent1',
          startNodeId: 'node_missing',
          maxDepth: 3,
          direction: 'both',
        })
      ).toEqual({ success: false, error: 'Start node not found: node_missing' });
    });

    it('finds the path with the fewest edges, within the depth given', async () => {
      const [a, b, c, d, alone] = [
        await node('A'),
        await node('B'),
        await node('C'),
        await node('D'),
        await node('Alone'),
      ];
      const ab = await edge(a, b, { weight: 1 });
      const bc = await edge(b, c, { weight: 2 });
      await edge(c, d, { weight: 1 });
      const bd = await edge(b, d, { weight: 7 });
      const path = async (to: GraphNode, maxDepth?: number) =>
        ok(await adapter.findShortestPath('agent1', a.id, to.id, maxDepth));

      const found = await path(d);
      expect(names(found!.nodes)).toEqual(['A', 'B', 'D']);
      expect(found!.edges.map(({ id }) => id)).toEqual([ab.id, bd.id]);
      expect(found).toMatchObject({ totalWeight: 8, length: 2 });
      expect((await path(c, 2))?.edges.map(({ id }) => id)).toEqual([ab.id, bc.id]);
      expect(await path(c, 1)).toBeNull();
      expect(await path(alone)).toBeNull();
      expect(await path(a)).toMatchObject({ nodes: [{ name: 'A' }], edges: [], length: 0 });
    });

    it('follows an edge against its direction only when it goes both ways', async () => {
      const [alice, acme, bob] = [await node('Alice'), await node('Acme'), await node('Bob')];
      await edge(alice, acme);
      await edge(bob, acme);
      const path = async (from: GraphNode, to: GraphNode) =>
        ok(await adapter.findShortestPath('agent1', from.id, to.id));

      expect(await path(acme, alice)).toBeNull();
      expect(await path(alice, bob)).toBeNull();

      await edge(bob, alice, { bidirectional: true });
      expect(names((await path(alice, bob))!.nodes)).toEqual(['Alice', 'Bob']);
      expect(names((await path(bob, alice))!.nodes)).toEqual(['Bob', 'Alice']);
    });
  });

  it('ranks nodes of the agent by how close their embedding is, from 0.7 by default', async () => {
    await node('Near', { embedding: [2, 1] });
    await node('Same', { embedding: [3, 0], type: 'concept' });
    await node('Far', { embedding: [0, 1] });
    await node('Blank', { embedding: [0, 0] });
    await node('No embedding');
    await node('Other agent', { agentId: 'agent2', embedding: [1, 0] });
    const search = async (options: object = {}) =>
      ok(await adapter.searchNodesSemantic({ agentId: 'agent1', vector: [1, 0], ...options }));

    const found = await search();
    expect(names(found)).toEqual(['Same', 'Near']);
    expect(found[0]!.score).toBeCloseTo(1);
    expect(found[1]!.score).toBeCloseTo(2 / Math.sqrt(5));
    expect(names(await search({ limit: 1 }))).toEqual(['Same']);
    expect(names(await search({ entityTypes: ['person'] }))).toEqual(['Near']);
    expect(names(await search({ threshold: 0 })).sort()).toEqual(['Blank', 'Far', 'Near', 'Same']);

    const [far] = ok(await adapter.queryNodes({ agentId: 'agent1', namePattern: 'Far' }));
    ok(await adapter.updateNode(far!.id, { embedding: [1, 0] }));
    expect(names(await search({ threshold: 0.99 })).sort()).toEqual(['Far', 'Same']);
    expect(await adapter.searchNodesSemantic({ agentId: 'agent1' })).toEqual({
      success: false,
      error: 'searchNodesSemantic requires vector',
    });
  });

  it('merges nodes into one that answers to all their names and keeps their edges', async () => {
    const alice = await node('Alice', { aliases: ['Al'] });
    const ali = await node('Ali', { aliases: ['A', 'Al'] });
    const [bob, carol] = [await node('Bob'), await node('Carol')];
    await edge(ali, bob, { label: 'to Bob' });
    await edge(carol, ali, { label: 'from Carol' });
    await edge(alice, ali, { label: 'to itself' });

    const merged = ok(await adapter.mergeNodes(alice.id, [ali.id, 'node_missing']));

    expect(merged.aliases).toEqual(['Al', 'Ali', 'A']);
    expect(ok(await adapter.getNode(ali.id))).toBeNull();
    const edges = ok(await adapter.queryEdges({ agentId: 'agent1' }));
    expect(edges.map((e) => [e.label, e.sourceNodeId, e.targetNodeId])).toEqual([
      ['to Bob', alice.id, bob.id],
      ['from Carol', carol.id, alice.id],
    ]);
  });

  it('keeps the properties of the node others merge into, and takes what it lacks', async () => {
    const target = await node('Alice', { properties: { city: 'Lisbon', phone: null } });
    const first = await node('Ali', { properties: { city: 'Porto', phone: '1', age: 30 } });
    const second = await node('A.', { properties: { age: 31, team: 'Atlas' } });

    const merged = ok(await adapter.mergeNodes(target.id, [first.id, second.id]));

    const properties = { city: 'Lisbon', phone: null, age: 30, team: 'Atlas' };
    expect(merged.properties).toEqual(properties);
    expect(ok(await adapter.getNode(target.id))?.properties).toEqual(properties);
  });

  it('deletes nothing when it merges into a missing node or a node into itself', async () => {
    const alice = await node('Alice');
    const bob = await node('Bob');
    await edge(alice, bob);

    expect(await adapter.mergeNodes('node_missing', [alice.id])).toEqual({
      success: false,
      error: 'Target node not found: node_missing',
    });
    expect(ok(await adapter.mergeNodes(alice.id, [alice.id]))).toMatchObject({
      name: 'Alice',
      aliases: [],
    });
    expect(names(ok(await adapter.queryNodes({ agentId: 'agent1' }))).sort()).toEqual([
      'Alice',
      'Bob',
    ]);
    expect(ok(await adapter.queryEdges({ agentId: 'agent1' }))).toHaveLength(1);
  });

  it('finds names by a part of them in any case and any script', async () => {
    await node('Алиса Иванова');
    await node('ÉLODIE');
    const find = async (namePattern: string) =>
      names(ok(await adapter.queryNodes({ agentId: 'agent1', namePattern })));

    expect(await find('алиса')).toEqual(['Алиса Иванова']);
    expect(await find('élo')).toEqual(['ÉLODIE']);
    expect(await find('%')).toEqual([]);
  });

  it('counts and clears the graph of one agent only', async () => {
    const [a, b] = [await node('A'), await node('B', { type: 'organization' })];
    await edge(a, b, { type: 'works_at' });
    const [x, y] = [await node('X', { agentId: 'agent2' }), await node('Y', { agentId: 'agent2' })];
    await edge(x, y, { agentId: 'agent2' });
    const stats = async (agentId: string) => ok(await adapter.getGraphStats(agentId));

    expect(await stats('agent1')).toMatchObject({
      nodeCount: 2,
      edgeCount: 1,
      nodesByType: { person: 1, organization: 1 },
      edgesByType: { works_at: 1 },
      averageEdgesPerNode: 0.5,
    });

    ok(await adapter.clearGraph('agent1'));

    expect(await stats('agent1')).toMatchObject({
      nodeCount: 0,
      edgeCount: 0,
      averageEdgesPerNode: 0,
    });
    expect(await stats('agent2')).toMatchObject({ nodeCount: 2, edgeCount: 1 });
  });

  describe('database errors', () => {
    it('returns a failed result instead of throwing when a write violates a constraint', async () => {
      const res = await adapter.addEdge(makeEdge('node_missing_a', 'node_missing_b'));

      expect(res.success).toBe(false);
      if (!res.success) expect(res.error).toContain('FOREIGN KEY');
    });

    it('returns a failed result when the database cannot be opened', async () => {
      const broken = new SQLiteGraphAdapter({ path: '/nonexistent-dir/graph.db' });

      const res = await broken.getNode('node_1');

      expect(res.success).toBe(false);
    });
  });

  describe('evidence', () => {
    const evidence: Evidence[] = [
      { entryId: 'entry_1', quote: 'Alice knows Bob from school' },
      { toolCallId: 'call_1', fileRange: { path: 'people.md', start: 1, end: 4 }, quote: 'Bob' },
    ];

    it('keeps the evidence of nodes and edges and leaves it out where there is none', async () => {
      const alice = await adapter.addNode(makeNode({ evidence }));
      const bob = await adapter.addNode(makeNode({ name: 'Bob', aliases: [] }));
      if (!alice.success || !bob.success) throw new Error('nodes not added');
      const knows = await adapter.addEdge(makeEdge(alice.data.id, bob.data.id, { evidence }));
      const knownBy = await adapter.addEdge(makeEdge(bob.data.id, alice.data.id));
      if (!knows.success || !knownBy.success) throw new Error('edges not added');

      const nodes = await adapter.queryNodes({ agentId: 'agent1' });
      const byName = new Map(nodes.success ? nodes.data.map((n) => [n.name, n]) : []);
      expect(byName.get('Alice')?.evidence).toEqual(evidence);
      expect(byName.get('Bob')).not.toHaveProperty('evidence');

      const edge = await adapter.getEdge(knows.data.id);
      expect(edge.success && edge.data?.evidence).toEqual(evidence);
      const plain = await adapter.getEdge(knownBy.data.id);
      expect(plain.success && plain.data).not.toHaveProperty('evidence');

      const neighbors = await adapter.getNeighbors(bob.data.id, 'incoming');
      expect(neighbors.success && neighbors.data[0].node.evidence).toEqual(evidence);
      expect(neighbors.success && neighbors.data[0].edge.evidence).toEqual(evidence);
    });

    it('replaces evidence on update and keeps it when an update does not carry it', async () => {
      const alice = await adapter.addNode(makeNode());
      const bob = await adapter.addNode(makeNode({ name: 'Bob', aliases: [] }));
      if (!alice.success || !bob.success) throw new Error('nodes not added');
      const edge = await adapter.addEdge(makeEdge(alice.data.id, bob.data.id));
      if (!edge.success) throw new Error('edge not added');

      const node = await adapter.updateNode(alice.data.id, { evidence });
      expect(node.success && node.data.evidence).toEqual(evidence);
      const renamed = await adapter.updateNode(alice.data.id, { name: 'Alicia' });
      expect(renamed.success && renamed.data.evidence).toEqual(evidence);

      const updated = await adapter.updateEdge(edge.data.id, { evidence });
      expect(updated.success && updated.data.evidence).toEqual(evidence);
      const reweighed = await adapter.updateEdge(edge.data.id, { weight: 0.5 });
      expect(reweighed.success && reweighed.data.evidence).toEqual(evidence);
    });

    it('merges the evidence of merged nodes once each, the target first', async () => {
      const [a, b] = evidence;
      const c: Evidence = { entryId: 'entry_2', quote: 'Bob' };
      const target = await adapter.addNode(makeNode({ evidence: [a] }));
      const first = await adapter.addNode(makeNode({ name: 'Al', aliases: [], evidence: [b, a] }));
      const plain = await adapter.addNode(makeNode({ name: 'A.', aliases: [] }));
      const second = await adapter.addNode(
        makeNode({ name: 'Alice B.', aliases: [], evidence: [{ ...b }, c] })
      );
      if (!target.success || !first.success || !plain.success || !second.success) {
        throw new Error('nodes not added');
      }

      const merged = await adapter.mergeNodes(target.data.id, [
        first.data.id,
        plain.data.id,
        second.data.id,
      ]);

      expect(merged.success && merged.data.evidence).toEqual([a, b, c]);
      const stored = await adapter.getNode(target.data.id);
      expect(stored.success && stored.data?.evidence).toEqual([a, b, c]);
    });

    it('leaves evidence absent when no merged node has any', async () => {
      const target = await adapter.addNode(makeNode());
      const source = await adapter.addNode(makeNode({ name: 'Al', aliases: [] }));
      if (!target.success || !source.success) throw new Error('nodes not added');

      const merged = await adapter.mergeNodes(target.data.id, [source.data.id]);

      expect(merged.success).toBe(true);
      expect(merged.success && merged.data).not.toHaveProperty('evidence');
    });

    it('adds the evidence column to tables an earlier version created', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'graph-evidence-'));
      const path = join(dir, 'graph.db');
      const legacy = new Database(path);
      legacy.exec(`
        CREATE TABLE graph_nodes (
          id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
          aliases TEXT DEFAULT '[]', description TEXT, properties TEXT DEFAULT '{}',
          embedding TEXT, confidence REAL DEFAULT 1.0, source TEXT NOT NULL,
          metadata TEXT DEFAULT '{}', access_count INTEGER DEFAULT 0,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_accessed_at TEXT NOT NULL
        );
        CREATE TABLE graph_edges (
          id TEXT PRIMARY KEY,
          source_node_id TEXT NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
          target_node_id TEXT NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
          type TEXT NOT NULL, label TEXT, weight REAL DEFAULT 1.0, properties TEXT DEFAULT '{}',
          confidence REAL DEFAULT 1.0, source TEXT NOT NULL, bidirectional INTEGER DEFAULT 0,
          valid_from TEXT, valid_until TEXT, metadata TEXT DEFAULT '{}', agent_id TEXT NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO graph_nodes (id, agent_id, name, type, source, created_at, updated_at, last_accessed_at)
        VALUES ('node_old', 'agent1', 'Old', 'person', 'user', '2024-01-01', '2024-01-01', '2024-01-01');
      `);
      legacy.close();

      const upgraded = new SQLiteGraphAdapter({ path });
      try {
        await upgraded.initialize();
        await upgraded.initialize();

        const old = await upgraded.getNode('node_old');
        expect(old.success && old.data).not.toHaveProperty('evidence');
        const added = await upgraded.addNode(makeNode({ evidence }));
        if (!added.success) throw new Error(added.error);
        const stored = await upgraded.getNode(added.data.id);
        expect(stored.success && stored.data?.evidence).toEqual(evidence);
      } finally {
        await upgraded.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
