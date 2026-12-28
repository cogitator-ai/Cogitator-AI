import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PostgresGraphAdapter, SQLiteGraphAdapter } from '@cogitator-ai/memory';
import type {
  EntityType,
  GraphAdapter,
  GraphEdge,
  GraphNode,
  MemoryResult,
  RelationType,
} from '@cogitator-ai/types';

const postgresUrl = process.env.TEST_POSTGRES_URL;
const AGENT = 'agent-1';

/** What an operation gave, or that it failed: the two databases word their errors differently */
function given<T>(result: MemoryResult<T>): T | 'failed' {
  return result.success ? result.data : 'failed';
}

function must<T>(result: MemoryResult<T>): T {
  if (!result.success) throw new Error(result.error);
  return result.data;
}

/** The same graph in one of the databases, its nodes and edges known by name */
class World {
  private readonly names = new Map<string, string>();
  readonly ids: Record<string, string> = {};

  constructor(readonly graph: GraphAdapter) {}

  async node(name: string, over: Partial<GraphNode> = {}): Promise<void> {
    const added = must(
      await this.graph.addNode({
        agentId: AGENT,
        type: 'person',
        name,
        aliases: [],
        properties: {},
        confidence: 0.9,
        source: 'user',
        ...over,
      })
    );
    this.know(name, added.id);
  }

  async edge(name: string, from: string, to: string, over: Partial<GraphEdge> = {}): Promise<void> {
    const added = must(
      await this.graph.addEdge({
        agentId: AGENT,
        sourceNodeId: this.ids[from],
        targetNodeId: this.ids[to],
        type: 'knows',
        weight: 1,
        bidirectional: false,
        properties: {},
        confidence: 0.9,
        source: 'user',
        ...over,
      })
    );
    this.know(name, added.id);
  }

  private know(name: string, id: string): void {
    this.ids[name] = id;
    this.names.set(id, name);
  }

  /** The names behind a list of nodes or edges, sorted: the databases give them in any order */
  namesOf(list: Array<{ id: string }> | 'failed'): string[] | 'failed' {
    return list === 'failed' ? list : list.map(({ id }) => this.names.get(id) ?? id).sort();
  }

  /** `value` with ids as names, times as whether there is one, and numbers as SQL `real` keeps them */
  plain(value: unknown): unknown {
    if (typeof value === 'string') return this.names.get(value) ?? value;
    if (typeof value === 'number') return Number(value.toFixed(4));
    if (value instanceof Date) return value.getUTCFullYear() < 2020 ? value.toISOString() : 'now';
    if (Array.isArray(value)) return value.map((entry) => this.plain(entry));
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, this.plain(entry)])
    );
  }
}

const named = (list: Array<{ name: string }> | 'failed') =>
  list === 'failed' ? list : list.map((node) => node.name).sort();

async function build(world: World): Promise<World> {
  await world.node('Ann', {
    aliases: ['Annie', "O'Hara"],
    description: 'Leads "Atlas"',
    properties: { age: 30, tags: ['a', 'b'], nested: { ok: true, none: null } },
    metadata: { from: 'crm' },
    embedding: [1, 0, 0],
  });
  await world.node('Bob', { embedding: [0.9, 0.1, 0], confidence: 0.4 });
  await world.node('Cid', { embedding: [0, 1, 0] });
  await world.node('Дима', { aliases: ['Dima_1'], embedding: [0.6, 0.8, 0] });
  await world.node('Atlas 100%', { type: 'concept', confidence: 0.6 });
  await world.node('Eve');
  await world.node('Ann twin', { agentId: 'agent-2', embedding: [1, 0, 0] });

  await world.edge('ann-bob', 'Ann', 'Bob', {
    label: 'mentors',
    weight: 0.8,
    properties: { since: 2020 },
    validFrom: new Date('2019-01-02T03:04:05Z'),
    validUntil: new Date('2019-06-01T00:00:00Z'),
  });
  await world.edge('bob-cid', 'Bob', 'Cid', { bidirectional: true, weight: 0.5 });
  await world.edge('cid-dima', 'Cid', 'Дима', { confidence: 0.3 });
  await world.edge('ann-cid', 'Ann', 'Cid', { type: 'works_at', weight: 0.2 });
  await world.edge('ann-atlas', 'Ann', 'Atlas 100%', { type: 'created_by' });
  await world.edge('dima-ann', 'Дима', 'Ann');
  return world;
}

const persons: EntityType[] = ['person'];
const knows: RelationType[] = ['knows'];

/** What is asked of both graphs, in turn: later ones find what earlier ones changed */
const asked: Record<string, (graph: GraphAdapter, world: World) => Promise<unknown>> = {
  'a node as it was stored': async (graph, { ids }) => given(await graph.getNode(ids.Ann)),
  'a node stored with the least': async (graph, { ids }) => given(await graph.getNode(ids.Eve)),
  'embeddings, when asked for': async (graph) => {
    const found = given(await graph.queryNodes({ agentId: AGENT, includeEmbedding: true }));
    return found === 'failed'
      ? found
      : Object.fromEntries(found.map(({ name, embedding }) => [name, embedding ?? 'none']));
  },
  'a node that is not there': async (graph) => given(await graph.getNode('nobody')),
  'a node by its name in another case': async (graph) =>
    given(await graph.getNodeByName(AGENT, 'ANN')),
  'a node by an alias with a quote': async (graph) =>
    given(await graph.getNodeByName(AGENT, "O'Hara")),
  'a name of another agent': async (graph) => given(await graph.getNodeByName(AGENT, 'Ann twin')),
  'an edge as it was stored': async (graph, { ids }) => given(await graph.getEdge(ids['ann-bob'])),
  'all nodes': async (graph) => named(given(await graph.queryNodes({ agentId: AGENT }))),
  'nodes of a type sure enough': async (graph) =>
    named(given(await graph.queryNodes({ agentId: AGENT, types: persons, minConfidence: 0.5 }))),
  'nodes by a part of the name': async (graph) => [
    named(given(await graph.queryNodes({ agentId: AGENT, namePattern: 'AN' }))),
    named(given(await graph.queryNodes({ agentId: AGENT, namePattern: 'дим' }))),
    named(given(await graph.queryNodes({ agentId: AGENT, namePattern: '0%' }))),
    named(given(await graph.queryNodes({ agentId: AGENT, namePattern: '_' }))),
  ],
  'no more nodes than the limit': async (graph) => {
    const found = given(await graph.queryNodes({ agentId: AGENT, limit: 2 }));
    return found.length;
  },
  'nodes close in meaning, the closest first': async (graph) => {
    const found = given(
      await graph.searchNodesSemantic({ agentId: AGENT, vector: [1, 0, 0], threshold: 0.5 })
    );
    return found === 'failed' ? found : found.map(({ name, score }) => [name, score]);
  },
  'edges by each filter': async (graph, world) => {
    const { ids } = world;
    const list = async (query: object) => {
      return world.namesOf(given(await graph.queryEdges({ agentId: AGENT, ...query })));
    };
    return [
      await list({}),
      await list({ types: knows }),
      await list({ sourceNodeId: ids.Ann }),
      await list({ targetNodeId: ids.Cid }),
      await list({ minWeight: 0.6 }),
      await list({ minConfidence: 0.5 }),
      await list({ bidirectionalOnly: true }),
    ];
  },
  'the edges between two nodes, either way': async (graph, { ids }) => [
    given(await graph.getEdgesBetween(ids.Bob, ids.Cid)),
    given(await graph.getEdgesBetween(ids.Cid, ids.Bob)),
    given(await graph.getEdgesBetween(ids.Bob, ids.Ann)),
  ],
  'the neighbors of a node by direction': async (graph, { ids }) => {
    const around = async (direction?: 'outgoing' | 'incoming' | 'both') => {
      const found = given(await graph.getNeighbors(ids.Cid, direction));
      return found === 'failed'
        ? found
        : found.map(({ node, edge }) => `${node.name} by ${edge.type}`).sort();
    };
    return [
      await around(),
      await around('outgoing'),
      await around('incoming'),
      await around('both'),
    ];
  },
  'what a walk reaches': async (graph, world) => {
    const { ids } = world;
    const walk = async (over: object) => {
      const found = given(
        await graph.traverse({
          agentId: AGENT,
          startNodeId: ids.Ann,
          maxDepth: 3,
          direction: 'outgoing',
          ...over,
        })
      );
      return found === 'failed'
        ? found
        : { nodes: named(found.visitedNodes), edges: world.namesOf(found.visitedEdges) };
    };
    return [
      await walk({}),
      await walk({ maxDepth: 1 }),
      await walk({ direction: 'incoming' }),
      await walk({ direction: 'both', edgeTypes: knows }),
      await walk({ minEdgeWeight: 0.6 }),
      await walk({ minConfidence: 0.5 }),
      await walk({ startNodeId: 'nobody' }),
    ];
  },
  'the shortest path': async (graph, { ids }) => {
    const path = async (from: string, to: string, depth?: number) => {
      const found = given(await graph.findShortestPath(AGENT, ids[from], ids[to], depth));
      return found === 'failed' || found === null
        ? found
        : { nodes: found.nodes.map((node) => node.name), weight: found.totalWeight };
    };
    return [
      await path('Ann', 'Дима'),
      await path('Ann', 'Дима', 1),
      await path('Cid', 'Bob'),
      await path('Bob', 'Ann'),
      await path('Ann', 'Ann'),
      await path('Ann', 'Eve'),
    ];
  },
  'what the graph holds': async (graph) => given(await graph.getGraphStats(AGENT)),
  'a node after an update': async (graph, { ids }) => {
    must(
      await graph.updateNode(ids.Ann, {
        aliases: ['Anna'],
        properties: { age: 31 },
        embedding: [0, 0, 1],
      })
    );
    return given(await graph.getNode(ids.Ann));
  },
  'an update of nothing': async (graph) => given(await graph.updateNode('nobody', { name: 'x' })),
  'an edge after an update': async (graph, { ids }) => {
    must(await graph.updateEdge(ids['bob-cid'], { weight: 0.75, metadata: { by: 'test' } }));
    return given(await graph.getEdge(ids['bob-cid']));
  },
  'an edge to a node that is not there': async (graph, { ids }) =>
    given(
      await graph.addEdge({
        agentId: AGENT,
        sourceNodeId: ids.Ann,
        targetNodeId: 'nobody',
        type: 'knows',
        weight: 1,
        bidirectional: false,
        properties: {},
        confidence: 1,
        source: 'user',
      })
    ),
  'the edges left after a merge': async (graph, world) => {
    const { ids } = world;
    must(await graph.updateNode(ids.Cid, { properties: { city: 'Lisbon' } }));
    must(await graph.updateNode(ids.Bob, { properties: { city: 'Porto', age: 40 } }));
    const merged = given(await graph.mergeNodes(ids.Cid, [ids.Bob]));
    const edges = given(await graph.queryEdges({ agentId: AGENT }));
    return {
      aliases: merged === 'failed' ? merged : merged.aliases,
      properties: merged === 'failed' ? merged : merged.properties,
      bob: given(await graph.getNode(ids.Bob)),
      edges:
        edges === 'failed'
          ? edges
          : edges
              .map((edge) => world.plain([edge.id, edge.sourceNodeId, edge.targetNodeId]))
              .map(String)
              .sort(),
    };
  },
  'a node that is gone, its edges with it': async (graph, world) => {
    must(await graph.deleteNode(world.ids['Дима']));
    return world.namesOf(given(await graph.queryEdges({ agentId: AGENT })));
  },
  'one agent cleared, the other whole': async (graph) => {
    must(await graph.clearGraph(AGENT));
    return [
      given(await graph.queryNodes({ agentId: AGENT })),
      named(given(await graph.queryNodes({ agentId: 'agent-2' }))),
    ];
  },
};

describe.skipIf(!postgresUrl)('a knowledge graph in Postgres answers as one in SQLite', () => {
  const schema = `graph_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  let pool: pg.Pool;
  let postgres: World;
  let sqlite: World;
  let sqliteGraph: SQLiteGraphAdapter;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: postgresUrl });
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
    await pool.query(`CREATE SCHEMA ${schema}`);
    const graph = new PostgresGraphAdapter({ pool, schema, vectorDimensions: 3 });
    await graph.initialize();
    postgres = await build(new World(graph));
    sqliteGraph = new SQLiteGraphAdapter({ path: ':memory:' });
    sqlite = await build(new World(sqliteGraph));
  });

  afterAll(async () => {
    await sqliteGraph?.close();
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
  });

  it.each(Object.entries(asked))('about %s', async (_what, ask) => {
    const expected = sqlite.plain(await ask(sqlite.graph, sqlite));

    expect(postgres.plain(await ask(postgres.graph, postgres))).toEqual(expected);
  });
});
