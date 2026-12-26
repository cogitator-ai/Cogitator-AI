import { beforeEach, describe, expect, it } from 'vitest';
import type { GraphAdapter, GraphEdge, GraphNode, MemoryResult } from '@cogitator-ai/types';

export const AGENT = 'agent';

export type NewNode = Parameters<GraphAdapter['addNode']>[0];
export type NewEdge = Parameters<GraphAdapter['addEdge']>[0];

export function unwrap<T>(result: MemoryResult<T>): T {
  if (!result.success) throw new Error(result.error);
  return result.data;
}

export const newNode = (name: string, over: Partial<NewNode> = {}): NewNode => ({
  agentId: AGENT,
  type: 'person',
  name,
  aliases: [],
  properties: {},
  confidence: 1,
  source: 'user',
  ...over,
});

export const newEdge = (
  sourceNodeId: string,
  targetNodeId: string,
  over: Partial<NewEdge> = {}
): NewEdge => ({
  agentId: AGENT,
  sourceNodeId,
  targetNodeId,
  type: 'knows',
  weight: 1,
  bidirectional: false,
  properties: {},
  confidence: 1,
  source: 'user',
  ...over,
});

/** Adds nodes and edges by name and remembers the ids. */
export function graphOf(adapter: GraphAdapter) {
  const ids: Record<string, string> = {};
  return {
    adapter,
    ids,
    async node(name: string, over?: Partial<NewNode>): Promise<GraphNode> {
      const node = unwrap(await adapter.addNode(newNode(name, over)));
      ids[name] = node.id;
      return node;
    },
    async edge(from: string, to: string, over?: Partial<NewEdge>): Promise<GraphEdge> {
      return unwrap(await adapter.addEdge(newEdge(ids[from], ids[to], over)));
    },
  };
}

/** Bob and Alice know each other, Alice works at Acme, which is in Paris, which is in France. */
export async function companyGraph(adapter: GraphAdapter) {
  const graph = graphOf(adapter);
  await graph.node('Alice', { properties: { profile: { level: 3 } }, aliases: ['Ali'] });
  await graph.node('Bob', { properties: { profile: { level: 1 } } });
  await graph.node('Acme', { type: 'organization', confidence: 0.6 });
  await graph.node('Paris', { type: 'location' });
  await graph.node('France', { type: 'location' });
  await graph.edge('Alice', 'Acme', { type: 'works_at', label: 'engineer', confidence: 0.9 });
  await graph.edge('Acme', 'Paris', { type: 'located_in', weight: 2, confidence: 0.9 });
  await graph.edge('Paris', 'France', { type: 'located_in', weight: 3, confidence: 0.8 });
  await graph.edge('Alice', 'Bob', { bidirectional: true, confidence: 0.9 });
  return graph;
}

const names = (nodes: GraphNode[]) => nodes.map(({ name }) => name).join(' ');

/** How every adapter must walk a graph: by direction, within limits, and never into another agent. */
export function describeTraversal(adapterName: string, connect: () => Promise<GraphAdapter>): void {
  describe(`${adapterName} walks the graph`, () => {
    let graph: Awaited<ReturnType<typeof companyGraph>>;

    const walk = async (from: string, over: object = {}) => {
      const result = await graph.adapter.traverse({
        agentId: AGENT,
        startNodeId: graph.ids[from],
        maxDepth: 5,
        direction: 'outgoing',
        ...over,
      });
      return unwrap(result).paths.map((path) => names(path.nodes));
    };

    const route = async (from: string, to: string, maxDepth?: number) => {
      const { adapter, ids } = graph;
      const path = unwrap(await adapter.findShortestPath(AGENT, ids[from], ids[to], maxDepth));
      return path && names(path.nodes);
    };

    beforeEach(async () => {
      graph = await companyGraph(await connect());
    });

    it('lists the neighbors on each side of an edge', async () => {
      const neighbors = async (name: string, direction?: 'outgoing' | 'incoming') => {
        const found = await graph.adapter.getNeighbors(graph.ids[name], direction);
        return unwrap(found).map(({ node, edge }) => `${node.name} ${edge.type}`);
      };
      expect(await neighbors('Acme')).toEqual(['Paris located_in', 'Alice works_at']);
      expect(await neighbors('Acme', 'outgoing')).toEqual(['Paris located_in']);
      expect(await neighbors('Acme', 'incoming')).toEqual(['Alice works_at']);
      expect(await neighbors('Bob', 'outgoing')).toEqual(['Alice knows']);
      expect(await neighbors('Alice', 'incoming')).toEqual(['Bob knows']);
    });

    it('lists an edge from a node to itself once', async () => {
      await graph.edge('France', 'France', { bidirectional: true });
      const found = unwrap(await graph.adapter.getNeighbors(graph.ids.France, 'both'));
      expect(found.map(({ node }) => node.name)).toEqual(['France', 'Paris']);
    });

    it('gives every path from the start with its weight', async () => {
      const result = unwrap(
        await graph.adapter.traverse({
          agentId: AGENT,
          startNodeId: graph.ids.Alice,
          maxDepth: 2,
          direction: 'outgoing',
        })
      );
      expect(
        result.paths.map((p) => [names(p.nodes), p.edges.length, p.length, p.totalWeight])
      ).toEqual([
        ['Alice Bob', 1, 1, 1],
        ['Alice Acme Paris', 2, 2, 3],
      ]);
      expect(names(result.visitedNodes)).toBe('Alice Acme Bob Paris');
      expect(result.visitedEdges).toHaveLength(3);
    });

    it('goes no further than the depth, the limit and the filters allow', async () => {
      expect(await walk('Alice', { maxDepth: 1 })).toEqual(['Alice Acme', 'Alice Bob']);
      expect(await walk('Alice', { maxDepth: 1, limit: 1 })).toEqual(['Alice Acme']);
      expect(await walk('Alice', { edgeTypes: ['works_at'] })).toEqual(['Alice Acme']);
      expect(await walk('Acme', { minEdgeWeight: 3 })).toEqual(['Acme']);
      expect(await walk('Acme', { minEdgeWeight: 2 })).toEqual(['Acme Paris France']);
      expect(await walk('Acme', { minConfidence: 0.9 })).toEqual(['Acme Paris']);
    });

    it('walks against the edges when asked to', async () => {
      expect(await walk('Paris', { direction: 'incoming' })).toEqual(['Paris Acme Alice Bob']);
      expect(await walk('Paris', { direction: 'both', maxDepth: 1 })).toEqual([
        'Paris France',
        'Paris Acme',
      ]);
    });

    it('finds the way with the fewest edges, within the depth given', async () => {
      expect(await route('Bob', 'Paris')).toBe('Bob Alice Acme Paris');
      expect(await route('Bob', 'Paris', 2)).toBeNull();
      await graph.edge('Bob', 'Paris', { weight: 9 });
      const { adapter, ids } = graph;
      expect(unwrap(await adapter.findShortestPath(AGENT, ids.Bob, ids.France))).toMatchObject({
        length: 2,
        totalWeight: 12,
        edges: [{ weight: 9 }, { weight: 3 }],
      });
      expect(await route('Bob', 'Bob')).toBe('Bob');
    });

    it('follows an edge against its direction only when it goes both ways', async () => {
      expect(await route('Acme', 'Alice')).toBeNull();
      expect(await route('Paris', 'Bob')).toBeNull();
      expect(await route('Bob', 'Acme')).toBe('Bob Alice Acme');
    });

    it('never leaves the agent', async () => {
      const { adapter, ids } = graph;
      await graph.node('Spy', { agentId: 'other' });
      await graph.edge('France', 'Spy');
      await graph.edge('Spy', 'Bob');
      await graph.edge('France', 'Bob', { agentId: 'other' });

      expect(await walk('Paris')).toEqual(['Paris France']);
      expect(await route('Paris', 'Spy')).toBeNull();
      expect(await route('Paris', 'Bob')).toBeNull();
      const refused = { success: false, error: 'Start node not found' };
      for (const startNodeId of [ids.Spy, 'missing']) {
        expect(await adapter.findShortestPath(AGENT, startNodeId, ids.Bob)).toEqual(refused);
        expect(
          await adapter.traverse({ agentId: AGENT, startNodeId, maxDepth: 1, direction: 'both' })
        ).toEqual(refused);
      }
    });
  });
}
