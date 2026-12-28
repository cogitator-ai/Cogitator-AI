import { describe, it, expect, beforeEach } from 'vitest';
import type { EdgeQuery, Evidence, NodeQuery } from '@cogitator-ai/types';
import { MemoryGraphAdapter } from '../knowledge-graph';
import {
  AGENT,
  companyGraph,
  describeTraversal,
  graphOf,
  newEdge,
  newNode,
  unwrap,
} from './graph-fixture';

describeTraversal('MemoryGraphAdapter', async () => new MemoryGraphAdapter());

describe('MemoryGraphAdapter', () => {
  let graph: Awaited<ReturnType<typeof companyGraph>>;
  let adapter: MemoryGraphAdapter;
  let ids: Record<string, string>;

  beforeEach(async () => {
    adapter = new MemoryGraphAdapter();
    graph = await companyGraph(adapter);
    ids = graph.ids;
  });

  const missing = (what: string) => ({ success: false, error: `${what} missing not found` });

  it('finds a node by id, name or alias and counts the reads', async () => {
    expect(unwrap(await adapter.getNode(ids.Alice))).toMatchObject({
      name: 'Alice',
      accessCount: 1,
    });
    for (const name of ['Alice', 'Ali']) {
      expect(unwrap(await adapter.getNodeByName(AGENT, name))?.id).toBe(ids.Alice);
    }
    expect(unwrap(await adapter.getNode(ids.Alice))?.accessCount).toBe(4);
    expect(unwrap(await adapter.getNode('missing'))).toBeNull();
    expect(unwrap(await adapter.getNodeByName(AGENT, 'Nobody'))).toBeNull();
    expect(unwrap(await adapter.getNodeByName('other', 'Alice'))).toBeNull();
  });

  it('updates only the fields it is given', async () => {
    unwrap(await adapter.updateNode(ids.Alice, { name: 'Alicia' }));
    expect(unwrap(await adapter.getNode(ids.Alice))).toMatchObject({
      name: 'Alicia',
      aliases: ['Ali'],
    });
    expect(await adapter.updateNode('missing', { name: 'x' })).toEqual(missing('Node'));

    const edge = await graph.edge('Bob', 'Acme', { label: 'visitor', weight: 1 });
    unwrap(await adapter.updateEdge(edge.id, { weight: 5 }));
    expect(unwrap(await adapter.getEdge(edge.id))).toMatchObject({ weight: 5, label: 'visitor' });
    expect(await adapter.updateEdge('missing', { weight: 1 })).toEqual(missing('Edge'));
  });

  it('refuses an edge to a node that is not there', async () => {
    expect(await adapter.addEdge(newEdge('missing', ids.Bob))).toEqual(missing('Source node'));
    expect(await adapter.addEdge(newEdge(ids.Bob, 'missing'))).toEqual(missing('Target node'));
  });

  it('deletes an edge, and a node together with its edges', async () => {
    const between = async () => unwrap(await adapter.getEdgesBetween(ids.Alice, ids.Bob));
    const [edge] = await between();
    unwrap(await adapter.deleteEdge(edge.id));
    expect(await between()).toEqual([]);
    expect(unwrap(await adapter.getEdge(edge.id))).toBeNull();
    expect(await adapter.deleteEdge('missing')).toEqual(missing('Edge'));

    unwrap(await adapter.deleteNode(ids.Acme));
    expect(unwrap(await adapter.getNode(ids.Acme))).toBeNull();
    expect(unwrap(await adapter.queryEdges({ agentId: AGENT }))).toHaveLength(1);
    expect(unwrap(await adapter.queryNodes({ agentId: AGENT }))).toHaveLength(4);
    expect(await adapter.deleteNode('missing')).toEqual(missing('Node'));
  });

  it.each<[Partial<NodeQuery>, string[]]>([
    [{}, ['Alice', 'Bob', 'Acme', 'Paris', 'France']],
    [{ types: ['location', 'organization'] }, ['Acme', 'Paris', 'France']],
    [{ types: [] }, ['Alice', 'Bob', 'Acme', 'Paris', 'France']],
    [{ minConfidence: 0.7 }, ['Alice', 'Bob', 'Paris', 'France']],
    [{ minConfidence: 0.6 }, ['Alice', 'Bob', 'Acme', 'Paris', 'France']],
    [{ namePattern: '^a' }, ['Alice', 'Acme']],
    [{ namePattern: '^ali$' }, ['Alice']],
    [{ namePattern: '(' }, []],
    [{ namePattern: `Alice|${'x'.repeat(200)}` }, []],
    [{ limit: 2 }, ['Alice', 'Bob']],
    [{ agentId: 'other' }, []],
  ])('finds the nodes of %j', async (query, found) => {
    const nodes = unwrap(await adapter.queryNodes({ agentId: AGENT, ...query }));
    expect(nodes.map(({ name }) => name)).toEqual(found);
  });

  it.each<[(ids: Record<string, string>) => Partial<EdgeQuery>, string[]]>([
    [() => ({}), ['works_at', 'located_in', 'located_in', 'knows']],
    [({ Alice }) => ({ sourceNodeId: Alice }), ['works_at', 'knows']],
    [({ Paris }) => ({ targetNodeId: Paris }), ['located_in']],
    [() => ({ types: ['knows', 'works_at'] }), ['works_at', 'knows']],
    [() => ({ minWeight: 2 }), ['located_in', 'located_in']],
    [() => ({ minConfidence: 0.9 }), ['works_at', 'located_in', 'knows']],
    [() => ({ bidirectionalOnly: true }), ['knows']],
    [() => ({ limit: 1 }), ['works_at']],
    [() => ({ agentId: 'other' }), []],
  ])('finds the edges of a query (%#)', async (query, found) => {
    const edges = unwrap(await adapter.queryEdges({ agentId: AGENT, ...query(ids) }));
    expect(edges.map(({ type }) => type)).toEqual(found);
  });

  it('ranks nodes by similarity and hands out embeddings only when asked', async () => {
    const space = graphOf(new MemoryGraphAdapter());
    await space.node('far', { embedding: [0, 1] });
    await space.node('near', { embedding: [2, 0.2], type: 'concept' });
    await space.node('same', { embedding: [3, 0] });
    await space.node('flat', { embedding: [1] });
    await space.node('bare');
    await space.node('foreign', { embedding: [1, 0], agentId: 'other' });
    const search = async (over: object) =>
      unwrap(
        await space.adapter.searchNodesSemantic({ agentId: AGENT, vector: [1, 0], ...over })
      ).map(({ name }) => name);

    expect(await search({})).toEqual(['same', 'near', 'far']);
    expect(await search({ threshold: 0.5 })).toEqual(['same', 'near']);
    expect(await search({ threshold: 1 })).toEqual(['same']);
    expect(await search({ limit: 1 })).toEqual(['same']);
    expect(await search({ entityTypes: ['concept'] })).toEqual(['near']);
    expect(await search({ vector: undefined })).toEqual([]);

    const embedding = async (includeEmbedding?: boolean) =>
      unwrap(await space.adapter.queryNodes({ agentId: AGENT, includeEmbedding, limit: 1 }))[0]
        .embedding;
    expect(await embedding()).toBeUndefined();
    expect(await embedding(true)).toEqual([0, 1]);
  });

  it('merges nodes: names, properties and edges move to the target', async () => {
    unwrap(await adapter.updateNode(ids.Acme, { properties: { city: 'Lisbon', ceo: null } }));
    await graph.node('ACME Inc', {
      aliases: ['Acme Corp'],
      properties: { size: 9, city: 'Porto', ceo: 'Bob' },
    });
    await graph.node('Foreign', { agentId: 'other' });
    await graph.edge('ACME Inc', 'France', { type: 'located_in', weight: 4 });
    await graph.edge('Bob', 'ACME Inc', { type: 'works_at', weight: 5 });
    await graph.edge('ACME Inc', 'Acme', { type: 'related_to' });
    await graph.edge('Acme', 'ACME Inc', { type: 'related_to' });

    const merged = unwrap(
      await adapter.mergeNodes(ids.Acme, [ids.Acme, ids['ACME Inc'], ids.Foreign, 'missing'])
    );

    expect(merged).toMatchObject({
      id: ids.Acme,
      aliases: ['ACME Inc', 'Acme Corp'],
      properties: { size: 9, city: 'Lisbon', ceo: null },
    });
    expect(unwrap(await adapter.getNode(ids['ACME Inc']))).toBeNull();
    expect(unwrap(await adapter.getNode(ids.Foreign))).not.toBeNull();
    const around = unwrap(await adapter.getNeighbors(ids.Acme));
    expect(around.map(({ node, edge }) => [node.name, edge.type, edge.weight])).toEqual([
      ['Paris', 'located_in', 2],
      ['France', 'located_in', 4],
      ['Alice', 'works_at', 1],
      ['Bob', 'works_at', 5],
    ]);

    await graph.edge('Bob', 'Bob', { type: 'causes', weight: 7 });
    unwrap(await adapter.mergeNodes(ids.Alice, [ids.Bob]));
    const own = unwrap(await adapter.getEdgesBetween(ids.Alice, ids.Alice));
    expect(own.map((edge) => [edge.type, edge.weight])).toEqual([['causes', 7]]);
    expect(await adapter.mergeNodes('missing', [ids.Alice])).toEqual(missing('Target node'));
    expect(unwrap(await adapter.getNode(ids.Alice))).not.toBeNull();
  });

  it('clears and counts the graph of one agent', async () => {
    await graph.node('Spy', { agentId: 'other' });
    expect(unwrap(await adapter.getGraphStats(AGENT))).toMatchObject({
      nodeCount: 5,
      edgeCount: 4,
      nodesByType: { person: 2, organization: 1, location: 2, event: 0 },
      edgesByType: { located_in: 2, works_at: 1, knows: 1, causes: 0 },
      averageEdgesPerNode: 0.8,
    });
    unwrap(await adapter.clearGraph(AGENT));
    expect(unwrap(await adapter.getGraphStats(AGENT))).toMatchObject({
      nodeCount: 0,
      edgeCount: 0,
      averageEdgesPerNode: 0,
    });
    expect(unwrap(await adapter.getGraphStats('other')).nodeCount).toBe(1);
    unwrap(await adapter.clearGraph('nobody'));
  });

  describe('evidence', () => {
    const a: Evidence = { entryId: 'e1', quote: 'Ann leads design' };
    const b: Evidence = { toolCallId: 'c1', quote: 'design lead' };
    const c: Evidence = { fileRange: { path: 'team.md', start: 1, end: 2 }, quote: 'Ann' };
    const near: Evidence[] = [
      { entryId: 'e2', quote: a.quote },
      { toolCallId: 'c2', quote: b.quote },
      { fileRange: { path: 'team.md', start: 1, end: 3 }, quote: 'Ann' },
      { fileRange: { path: 'team.md', start: 0, end: 2 }, quote: 'Ann' },
      { fileRange: { path: 'staff.md', start: 1, end: 2 }, quote: 'Ann' },
      { entryId: 'e1', quote: 'Ann' },
    ];

    const add = async (evidence?: Evidence[]) =>
      unwrap(await adapter.addNode(newNode('Ann', evidence ? { evidence } : {}))).id;

    it('survives an update that does not carry it', async () => {
      const ann = await add([a]);
      unwrap(await adapter.updateNode(ann, { name: 'Anna' }));
      expect(unwrap(await adapter.getNode(ann))?.evidence).toEqual([a]);
    });

    it('is merged once each, the target first', async () => {
      const target = await add([a, b]);
      const sources = [await add([b, c]), await add(), await add([{ ...c }, ...near, a])];
      const merged = unwrap(await adapter.mergeNodes(target, sources));
      expect(merged.evidence).toEqual([a, b, c, ...near]);
      expect(unwrap(await adapter.getNode(target))?.evidence).toEqual([a, b, c, ...near]);
    });

    it('stays absent when nobody has any, and comes from the sources when only they do', async () => {
      const bare = await add();
      expect(unwrap(await adapter.mergeNodes(bare, [await add()]))).not.toHaveProperty('evidence');
      expect(unwrap(await adapter.mergeNodes(bare, [await add([c, c])])).evidence).toEqual([c]);
      const own = await add([a, a]);
      expect(unwrap(await adapter.mergeNodes(own, [await add()])).evidence).toEqual([a, a]);
    });
  });
});
