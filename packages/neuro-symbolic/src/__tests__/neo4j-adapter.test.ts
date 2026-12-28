import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { EdgeQuery, Evidence, GraphAdapter, NodeQuery } from '@cogitator-ai/types';
import { Neo4jGraphAdapter } from '../knowledge-graph';
import { AGENT, describeTraversal, graphOf, newEdge, newNode, unwrap } from './graph-fixture';

type Properties = Record<string, unknown>;
type Values = Record<string, unknown>;

interface StoredEdge {
  properties: Properties;
  sourceId: string;
  targetId: string;
}

/**
 * Just enough of Neo4j for single nodes and edges and for the steps between them: a null leaves a
 * property unset, and `SET x.key = $param` writes a parameter the same way
 */
const store = {
  nodes: new Map<string, Properties>(),
  edges: new Map<string, StoredEdge>(),
  queries: [] as { query: string; params: Properties }[],
  transaction: [] as { query: string; params?: Properties }[],
  sessions: { opened: 0, closed: 0 },
  drivers: { opened: 0, closed: 0 },
  plainIntegers: false,
  answer: null as ((query: string) => Values[] | undefined) | null,
};

/** The driver hands out integers as objects unless it is told not to */
const integer = (value: number) => (store.plainIntegers ? value : { low: value, high: 0 });

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();

function created(query: string, params: Properties): Properties {
  const properties: Properties = {};
  for (const [, key, param] of query.matchAll(/(\w+): (?:datetime\()?\$(\w+)/g)) {
    if (params[param] !== null && params[param] !== undefined) properties[key] = params[param];
  }
  return properties;
}

function applySets(target: Properties, alias: string, query: string, params: Properties): void {
  for (const [, key, param] of query.matchAll(new RegExp(`${alias}\\.(\\w+) = \\$(\\w+)`, 'g'))) {
    if (params[param] === null) delete target[key];
    else target[key] = params[param];
  }
}

const record = (values: Values) => ({ get: (key: string) => values[key], toObject: () => values });

const edgeValues = ({ properties, sourceId, targetId }: StoredEdge): Values => ({
  r: { properties },
  sourceId,
  targetId,
});

function answer(query: string, params: Properties): Values[] {
  if (query.startsWith('CREATE (n:GraphNode')) {
    const node = { ...created(query, params), accessCount: 0 };
    store.nodes.set(params.id as string, node);
    return [{ n: { properties: node } }];
  }
  if (query.includes('CREATE (s)-[r:RELATION')) {
    const [sourceId, targetId] = [params.sourceNodeId as string, params.targetNodeId as string];
    if (!store.nodes.has(sourceId) || !store.nodes.has(targetId)) return [];
    const body = query.slice(query.indexOf('CREATE'));
    const edge = { properties: created(body, params), sourceId, targetId };
    store.edges.set(params.id as string, edge);
    return [edgeValues(edge)];
  }
  if (query.startsWith('MATCH (n:GraphNode {id: $nodeId}) SET')) {
    const node = store.nodes.get(params.nodeId as string);
    if (!node) return [];
    applySets(node, 'n', query, params);
    return [{ n: { properties: node } }];
  }
  if (query.startsWith('MATCH (s:GraphNode)-[r:RELATION {id: $edgeId}]')) {
    const edge = store.edges.get(params.edgeId as string);
    if (!edge) return [];
    applySets(edge.properties, 'r', query, params);
    return [edgeValues(edge)];
  }
  if (query.includes('{id: $nodeId})')) return neighbors(query, params.nodeId as string);
  if (query.includes('s.id IN $frontier')) return nextLevel(query, params);
  return [];
}

function neighbors(query: string, nodeId: string): Values[] {
  const outgoing = query.startsWith('MATCH (s:GraphNode {id: $nodeId})');
  return [...store.edges.values()]
    .filter((edge) =>
      outgoing ? edge.sourceId === nodeId : edge.targetId === nodeId && edge.sourceId !== nodeId
    )
    .filter(
      ({ properties }) =>
        !query.includes('r.bidirectional = true') || properties.bidirectional === true
    )
    .map((edge) => ({
      ...edgeValues(edge),
      [outgoing ? 't' : 's']: {
        properties: store.nodes.get(outgoing ? edge.targetId : edge.sourceId),
      },
    }));
}

/** The edges out of the frontier, against their direction only as far as the query allows it */
function nextLevel(query: string, params: Properties): Values[] {
  const frontier = params.frontier as string[];
  const visited = params.visited as string[];
  const reverse = query.includes('(startNode(r) = s OR r.bidirectional = true)');
  return [...store.edges.values()]
    .flatMap((edge) => [
      { edge, fromId: edge.sourceId, toId: edge.targetId, allowed: true },
      {
        edge,
        fromId: edge.targetId,
        toId: edge.sourceId,
        allowed: !reverse || edge.properties.bidirectional === true,
      },
    ])
    .filter(
      ({ edge, fromId, toId, allowed }) =>
        allowed &&
        frontier.includes(fromId) &&
        !visited.includes(toId) &&
        edge.properties.agentId === params.agentId &&
        store.nodes.get(toId)?.agentId === params.agentId
    )
    .map(({ edge, fromId, toId }) => ({
      ...edgeValues(edge),
      t: { properties: store.nodes.get(toId) },
      fromId,
    }));
}

async function run(text: string, params: Properties = {}) {
  const query = normalize(text);
  store.queries.push({ query, params });
  return { records: (store.answer?.(query) ?? answer(query, params)).map(record) };
}

vi.mock('neo4j-driver', () => ({
  default: {
    auth: { basic: () => ({}) },
    driver: (_uri: string, _auth: unknown, config?: { disableLosslessIntegers?: boolean }) => {
      store.drivers.opened++;
      store.plainIntegers = config?.disableLosslessIntegers === true;
      return {
        session: () => {
          store.sessions.opened++;
          return {
            run,
            executeWrite: async (work: (tx: { run: typeof run }) => Promise<unknown>) =>
              work({
                run: async (query, params) => {
                  store.transaction.push({ query: normalize(query), params });
                  return { records: [] };
                },
              }),
            close: async () => {
              store.sessions.closed++;
            },
          };
        },
        close: async () => {
          store.drivers.closed++;
        },
      };
    },
  },
}));

const newAdapter = () =>
  new Neo4jGraphAdapter({ uri: 'bolt://localhost:7687', username: 'u', password: 'p' });

async function connected(): Promise<Neo4jGraphAdapter> {
  const adapter = newAdapter();
  unwrap(await adapter.connect());
  store.queries = [];
  return adapter;
}

beforeEach(() => {
  Object.assign(store, {
    nodes: new Map(),
    edges: new Map(),
    queries: [],
    transaction: [],
    sessions: { opened: 0, closed: 0 },
    drivers: { opened: 0, closed: 0 },
    answer: null,
  });
});

const expectClosedSessions = () =>
  afterEach(() => {
    expect(store.sessions.closed).toBe(store.sessions.opened);
  });

describeTraversal('Neo4jGraphAdapter', connected);

describe('Neo4jGraphAdapter connection', () => {
  it('reports a server that does not answer', async () => {
    store.answer = () => {
      throw new Error('ServiceUnavailable');
    };
    expect(await newAdapter().connect()).toEqual({
      success: false,
      error: 'Neo4j connection failed: ServiceUnavailable',
    });
    expect(store.sessions.closed).toBe(1);
  });

  it('is not connected after a failed attempt', async () => {
    const adapter = newAdapter();
    store.answer = () => {
      throw new Error('ServiceUnavailable');
    };
    await adapter.connect();
    expect(await adapter.getNode('x')).toEqual({ success: false, error: 'Not connected' });
    expect(store.drivers).toEqual({ opened: 1, closed: 1 });
  });

  it('connects when it may not create constraints and indexes', async () => {
    store.answer = (query) => {
      if (query.startsWith('CREATE')) throw new Error('forbidden');
      return undefined;
    };
    expect((await newAdapter().connect()).success).toBe(true);
    expect(store.queries).toHaveLength(4);
  });

  it.each<[string, (adapter: GraphAdapter) => Promise<unknown>]>([
    ['addNode', (db) => db.addNode(newNode('a'))],
    ['getNode', (db) => db.getNode('a')],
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
    ['findShortestPath', (db) => db.findShortestPath(AGENT, 'a', 'b')],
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

describe('Neo4jGraphAdapter storage', () => {
  expectClosedSessions();
  let adapter: Neo4jGraphAdapter;
  let graph: ReturnType<typeof graphOf>;

  beforeEach(async () => {
    adapter = await connected();
    graph = graphOf(adapter);
  });

  const lastQuery = () => {
    const last = store.queries.at(-1);
    return [last?.query, last?.params];
  };

  it('reads back what it stored', async () => {
    const details = {
      type: 'event' as const,
      aliases: ['A2'],
      description: 'd',
      properties: { deep: { n: [1] } },
      embedding: [1, 0],
      confidence: 0.4,
      source: 'inferred' as const,
      metadata: { m: 1 },
    };
    const { id } = await graph.node('A', details);
    expect(unwrap(await adapter.getNode(id))).toMatchObject({
      id,
      name: 'A',
      agentId: AGENT,
      ...details,
    });
    await graph.node('B');
    const link = {
      type: 'causes' as const,
      label: 'l',
      weight: 0.5,
      bidirectional: true,
      properties: { p: [1] },
      confidence: 0.3,
      validFrom: new Date(1000),
      validUntil: new Date(2000),
      metadata: { m: 2 },
    };
    const edge = await graph.edge('A', 'B', link);
    expect(unwrap(await adapter.getEdge(edge.id))).toMatchObject({
      sourceNodeId: graph.ids.A,
      targetNodeId: graph.ids.B,
      ...link,
    });
  });

  it.each([
    ['of the driver', { toStandardDate: () => new Date(1000) }],
    ['as a Date', new Date(1000)],
    ['as text', '1970-01-01T00:00:01.000Z'],
  ])('reads a date %s', async (_kind, createdAt) => {
    store.answer = () => [{ n: { properties: { id: 'a', name: 'A', createdAt } } }];
    expect(unwrap(await adapter.getNode('a'))?.createdAt).toEqual(new Date(1000));
  });

  it('updates the fields it is given and leaves the others', async () => {
    const { id } = await graph.node('A', { description: 'old', metadata: { m: 1 } });
    const all = {
      name: 'n',
      aliases: ['x'],
      description: 'd',
      properties: { p: 1 },
      confidence: 0,
      metadata: { m: 2 },
      embedding: [1, 2],
    };
    expect(unwrap(await adapter.updateNode(id, all))).toMatchObject(all);
    expect(unwrap(await adapter.updateNode(id, { confidence: 1 }))).toMatchObject({
      ...all,
      confidence: 1,
    });

    await graph.node('B');
    const edge = await graph.edge('A', 'B');
    const fields = {
      weight: 0,
      label: 'l',
      properties: { p: 1 },
      confidence: 0,
      validFrom: new Date(1000),
      validUntil: new Date(2000),
      metadata: { m: 3 },
    };
    expect(unwrap(await adapter.updateEdge(edge.id, fields))).toMatchObject(fields);
    expect(unwrap(await adapter.updateEdge(edge.id, { weight: 2 }))).toMatchObject({
      ...fields,
      weight: 2,
    });
  });

  it('tells a missing item from a changed one', async () => {
    const missing = (what: string) => ({ success: false, error: `${what} x not found` });
    expect(unwrap(await adapter.getNode('x'))).toBeNull();
    expect(unwrap(await adapter.getEdge('x'))).toBeNull();
    expect(await adapter.updateNode('x', { name: 'n' })).toEqual(missing('Node'));
    expect(await adapter.updateEdge('x', { weight: 1 })).toEqual(missing('Edge'));
    expect(await adapter.mergeNodes('x', [])).toEqual(missing('Target node'));
    expect(await adapter.addEdge(newEdge('x', 'y'))).toEqual({
      success: false,
      error: 'Source node x or target node y not found',
    });
    store.answer = (query) => (query.includes('DELETE') ? [{ deleted: integer(0) }] : undefined);
    expect(await adapter.deleteNode('x')).toEqual(missing('Node'));
    expect(await adapter.deleteEdge('x')).toEqual(missing('Edge'));
    store.answer = (query) => (query.includes('DELETE') ? [{ deleted: integer(1) }] : undefined);
    expect((await adapter.deleteNode('x')).success).toBe(true);
    expect((await adapter.deleteEdge('x')).success).toBe(true);
  });

  it('looks a name up within the agent', async () => {
    expect(unwrap(await adapter.getNodeByName(AGENT, 'Ali'))).toBeNull();
    const [query, params] = lastQuery();
    expect(query).toMatch(
      /^MATCH \(n:GraphNode \{agentId: \$agentId\}\) WHERE n\.name = \$name OR \$name IN n\.aliases /
    );
    expect(params).toEqual({ agentId: AGENT, name: 'Ali' });
    const { id } = await graph.node('A');
    store.answer = () => [{ n: { properties: store.nodes.get(id) } }];
    expect(unwrap(await adapter.getNodeByName(AGENT, 'A'))?.id).toBe(id);
  });

  it.each<[Partial<NodeQuery>, string, Properties]>([
    [{}, ' RETURN n', {}],
    [{ types: [] }, ' RETURN n', {}],
    [
      { types: ['person'], minConfidence: 0, namePattern: 'A.*', limit: 5 },
      ' AND n.type IN $types AND n.confidence >= $minConfidence AND (n.name =~ $namePattern OR any(a IN n.aliases WHERE a =~ $namePattern)) RETURN n LIMIT toInteger($queryLimit)',
      {
        types: ['person'],
        minConfidence: 0,
        namePattern: '(?i)[\\s\\S]*(?:A.*)[\\s\\S]*',
        queryLimit: 5,
      },
    ],
  ])('asks for the nodes of %j', async (query, where, params) => {
    unwrap(await adapter.queryNodes({ agentId: AGENT, ...query }));
    expect(lastQuery()).toEqual([
      `MATCH (n:GraphNode) WHERE n.agentId = $agentId${where}`,
      { agentId: AGENT, ...params },
    ]);
  });

  it('refuses an overlong pattern and hands out embeddings only when asked', async () => {
    expect(await adapter.queryNodes({ agentId: AGENT, namePattern: 'x'.repeat(201) })).toEqual({
      success: false,
      error: 'namePattern exceeds maximum length of 200 characters',
    });
    const { id } = await graph.node('A', { embedding: [1, 0] });
    store.answer = () => [{ n: { properties: store.nodes.get(id) } }];
    expect(unwrap(await adapter.queryNodes({ agentId: AGENT }))[0].embedding).toBeUndefined();
    const [full] = unwrap(await adapter.queryNodes({ agentId: AGENT, includeEmbedding: true }));
    expect(full.embedding).toEqual([1, 0]);
  });

  it.each<[Partial<EdgeQuery>, string, string, Properties]>([
    [{}, '(s:GraphNode)-[r:RELATION]->(t:GraphNode)', '', {}],
    [{ types: [] }, '(s:GraphNode)-[r:RELATION]->(t:GraphNode)', '', {}],
    [
      { sourceNodeId: 'a' },
      '(s:GraphNode {id: $sourceNodeId})-[r:RELATION]->(t:GraphNode)',
      '',
      { sourceNodeId: 'a' },
    ],
    [
      { targetNodeId: 'b' },
      '(s:GraphNode)-[r:RELATION]->(t:GraphNode {id: $targetNodeId})',
      '',
      { targetNodeId: 'b' },
    ],
    [
      {
        sourceNodeId: 'a',
        targetNodeId: 'b',
        types: ['knows'],
        minWeight: 0,
        minConfidence: 0,
        bidirectionalOnly: true,
      },
      '(s:GraphNode {id: $sourceNodeId})-[r:RELATION]->(t:GraphNode {id: $targetNodeId})',
      ' AND r.type IN $types AND r.weight >= $minWeight AND r.confidence >= $minConfidence AND r.bidirectional = true',
      { sourceNodeId: 'a', targetNodeId: 'b', types: ['knows'], minWeight: 0, minConfidence: 0 },
    ],
  ])('asks for the edges of %j', async (query, match, where, params) => {
    const rest = 'RETURN r, s.id as sourceId, t.id as targetId';
    unwrap(await adapter.queryEdges({ agentId: AGENT, ...query }));
    expect(lastQuery()).toEqual([
      `MATCH ${match} WHERE r.agentId = $agentId${where} ${rest}`,
      { agentId: AGENT, ...params },
    ]);
    unwrap(await adapter.queryEdges({ agentId: AGENT, ...query, limit: 3 }));
    expect(lastQuery()[0]).toMatch(/targetId LIMIT toInteger\(\$queryLimit\)$/);
    expect(lastQuery()[1]).toMatchObject({ queryLimit: 3 });
  });

  it('reads the edges it finds', async () => {
    await graph.node('A');
    await graph.node('B');
    const edge = await graph.edge('A', 'B');
    store.answer = () => [...store.edges.values()].map(edgeValues);
    const ends = { id: edge.id, sourceNodeId: graph.ids.A, targetNodeId: graph.ids.B };
    expect(unwrap(await adapter.queryEdges({ agentId: AGENT }))).toMatchObject([ends]);
    expect(unwrap(await adapter.getEdgesBetween(graph.ids.A, graph.ids.B))).toMatchObject([ends]);
  });

  it('clears and counts the graph of one agent', async () => {
    unwrap(await adapter.clearGraph(AGENT));
    expect(lastQuery()).toEqual([
      'MATCH (n:GraphNode {agentId: $agentId}) DETACH DELETE n',
      { agentId: AGENT },
    ]);
    store.queries = [];
    store.answer = (query) =>
      query.includes('RELATION')
        ? [
            { type: 'knows', count: integer(5) },
            { type: 'likes', count: 1 },
          ]
        : [
            { type: 'person', count: integer(3) },
            { type: 'robot', count: 1 },
          ];
    const stats = unwrap(await adapter.getGraphStats(AGENT));
    expect(stats).toMatchObject({ nodeCount: 4, edgeCount: 6, averageEdgesPerNode: 1.5 });
    expect(stats.nodesByType).toMatchObject({ person: 3, event: 0 });
    expect(stats.nodesByType).not.toHaveProperty('robot');
    expect(stats.edgesByType).toMatchObject({ knows: 5, causes: 0 });
    expect(stats.edgesByType).not.toHaveProperty('likes');
    for (const { query, params } of store.queries) {
      expect(query).toContain('(n:GraphNode {agentId: $agentId})');
      expect(params).toEqual({ agentId: AGENT });
    }
    store.answer = () => [];
    expect(unwrap(await adapter.getGraphStats(AGENT)).averageEdgesPerNode).toBe(0);
  });

  it('asks once for each level of a path search', async () => {
    for (const name of ['A', 'B', 'C', 'D']) await graph.node(name);
    await graph.edge('A', 'B');
    await graph.edge('A', 'C');
    await graph.edge('B', 'D', { agentId: 'other' });
    store.queries = [];
    expect(unwrap(await adapter.findShortestPath(AGENT, graph.ids.A, graph.ids.D))).toBeNull();
    expect(store.queries.filter(({ query }) => query.includes('$frontier'))).toHaveLength(2);

    store.answer = () => {
      throw new Error('session expired');
    };
    await expect(adapter.queryNodes({ agentId: AGENT })).rejects.toThrow('session expired');
  });
});

describe('Neo4jGraphAdapter semantic search', () => {
  expectClosedSessions();
  const search = async (failure: string | null, over: object = {}) => {
    const adapter = await connected();
    const graph = graphOf(adapter);
    await graph.node('far', { embedding: [0, 1] });
    await graph.node('near', { embedding: [2, 0.2] });
    await graph.node('same', { embedding: [3, 0] });
    await graph.node('flat', { embedding: [1] });
    await graph.node('bare');
    store.queries = [];
    store.answer = (query) => {
      const nodes = [...store.nodes.values()].map((properties) => ({ n: { properties } }));
      if (!query.includes('gds.similarity')) return nodes;
      if (failure) throw new Error(failure);
      return [{ ...nodes[2], score: 0.9 }];
    };
    const result = await adapter.searchNodesSemantic({ agentId: AGENT, vector: [1, 0], ...over });
    return unwrap(result).map(({ name, score }) => `${name} ${score.toFixed(1)}`);
  };

  it('lets the server score the nodes of the agent', async () => {
    expect(await search(null, { entityTypes: ['person'] })).toEqual(['same 0.9']);
    expect(store.queries[0].query).toContain(
      'WHERE n.agentId = $agentId AND n.embedding IS NOT NULL AND n.type IN $types WITH'
    );
    expect(store.queries[0].params).toEqual({
      agentId: AGENT,
      queryVector: [1, 0],
      threshold: 0.7,
      types: ['person'],
      queryLimit: 10,
    });
    expect(await search(null, { vector: undefined })).toEqual([]);
  });

  it.each(["Unknown function 'gds.similarity.cosine'", 'no gds.graph here'])(
    'scores them itself when the server says %s',
    async (failure) => {
      expect(await search(failure, { entityTypes: ['person'] })).toEqual([
        'same 1.0',
        'near 1.0',
        'far 0.0',
      ]);
      expect(store.queries[1].params).toEqual({ agentId: AGENT, types: ['person'] });
      expect(await search(failure, { threshold: 0.5, limit: 1 })).toEqual(['same 1.0']);
      expect(await search(failure, { threshold: 0.5 })).toEqual(['same 1.0', 'near 1.0']);
    }
  );

  it('does not hide another failure', async () => {
    await expect(search('session expired')).rejects.toThrow('session expired');
  });
});

describe('Neo4jGraphAdapter evidence and merging', () => {
  expectClosedSessions();
  const [first, second]: Evidence[] = [
    { entryId: 'entry_1', quote: 'Alice works at Acme' },
    { toolCallId: 'call_1', fileRange: { path: 'staff.csv', start: 2, end: 2 }, quote: 'Acme' },
  ];
  const evidence = [first, second];
  let adapter: Neo4jGraphAdapter;
  let graph: ReturnType<typeof graphOf>;

  beforeEach(async () => {
    adapter = await connected();
    graph = graphOf(adapter);
  });

  it('stores evidence as a JSON string and leaves the property unset without it', async () => {
    const alice = await graph.node('Alice', { evidence });
    const acme = await graph.node('Acme');
    expect(store.nodes.get(alice.id)?.evidence).toBe(JSON.stringify(evidence));
    expect(store.nodes.get(acme.id)).not.toHaveProperty('evidence');
    expect(unwrap(await adapter.getNode(alice.id))?.evidence).toEqual(evidence);
    expect(unwrap(await adapter.getNode(acme.id))).not.toHaveProperty('evidence');

    const full = await graph.edge('Alice', 'Acme', { evidence });
    const bare = await graph.edge('Acme', 'Alice');
    expect(unwrap(await adapter.getEdge(full.id))?.evidence).toEqual(evidence);
    expect(unwrap(await adapter.getEdge(bare.id))).not.toHaveProperty('evidence');
  });

  it('replaces evidence on update and keeps it when an update does not carry it', async () => {
    const { id } = await graph.node('Alice');
    await graph.node('Acme');
    const edge = await graph.edge('Alice', 'Acme');
    unwrap(await adapter.updateNode(id, { evidence }));
    expect(unwrap(await adapter.updateNode(id, { name: 'Alicia' })).evidence).toEqual(evidence);
    unwrap(await adapter.updateEdge(edge.id, { evidence }));
    expect(unwrap(await adapter.updateEdge(edge.id, { weight: 0.5 })).evidence).toEqual(evidence);
  });

  it('moves the edges of every source in one transaction and gives the target the rest', async () => {
    const extra: Evidence = { entryId: 'entry_5', quote: 'Acme' };
    const { id: target } = await graph.node('Alice', {
      aliases: ['Al'],
      properties: { own: 1 },
      evidence: [first],
    });
    const { id: ali } = await graph.node('Ali', {
      aliases: ['A2'],
      properties: { size: 2, own: 'of the duplicate' },
      evidence: [second, first],
    });
    const { id: plain } = await graph.node('A.');
    const { id: last } = await graph.node('Alice S.', {
      properties: { size: 3, last: true },
      evidence: [{ ...second }, extra],
    });
    const { id: foreign } = await graph.node('Eve', {
      agentId: 'other',
      properties: { leaked: 1 },
    });

    const merged = unwrap(
      await adapter.mergeNodes(target, [ali, target, ali, 'missing', foreign, plain, last])
    );

    expect(merged.aliases).toEqual(['Al', 'Ali', 'A2', 'A.', 'Alice S.']);
    expect(merged.properties).toEqual({ own: 1, size: 2, last: true });
    expect(merged.evidence).toEqual([first, second, extra]);
    expect(JSON.parse(store.nodes.get(target)?.evidence as string)).toEqual(merged.evidence);
    expect(store.transaction.map(({ params }) => params)).toEqual(
      [ali, plain, last].flatMap((sourceId) => [
        { sourceId, targetId: target },
        { sourceId, targetId: target },
        { sourceId, targetId: target },
        { sourceId },
      ])
    );
    const [own, outgoing, incoming, remove] = store.transaction.map(({ query }) => query);
    expect(own).toContain('MATCH (s:GraphNode {id: $sourceId})-[r:RELATION]->(s)');
    expect(own).toContain('CREATE (target)-[r2:RELATION]->(target) SET r2 = properties(r)');
    expect(outgoing).toContain('WHERE t.id <> $targetId');
    expect(outgoing).toContain('CREATE (target)-[r2:RELATION]->(t) SET r2 = properties(r)');
    expect(incoming).toContain('WHERE s.id <> $targetId');
    expect(incoming).toContain('CREATE (s)-[r2:RELATION]->(target) SET r2 = properties(r)');
    expect(remove).toBe('MATCH (n:GraphNode {id: $sourceId}) DETACH DELETE n');
  });

  it('leaves evidence absent when no merged node has any', async () => {
    const target = await graph.node('Alice');
    const source = await graph.node('Ali');
    expect(unwrap(await adapter.mergeNodes(target.id, [source.id]))).not.toHaveProperty('evidence');
    expect(store.nodes.get(target.id)).not.toHaveProperty('evidence');
  });
});
