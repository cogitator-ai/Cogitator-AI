import type {
  GraphAdapter,
  GraphEdge,
  GraphNode,
  GraphPath,
  MemoryResult,
  TraversalOptions,
  TraversalResult,
} from '@cogitator-ai/types';
import { unwrap } from '../result';

interface Step {
  node: GraphNode;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

function pathOf({ nodes, edges }: Step): GraphPath {
  return {
    nodes,
    edges,
    totalWeight: edges.reduce((sum, edge) => sum + edge.weight, 0),
    length: edges.length,
  };
}

/**
 * Walks the graph from a node level by level, so every node is reached over the fewest edges and
 * none within `maxDepth` is missed. The paths are those to the nodes the walk goes no further
 * from. With `limit`, no more nodes of a level are followed than there are paths still wanted.
 */
export async function traverseGraph(
  graph: Pick<GraphAdapter, 'getNode' | 'getNeighbors'>,
  options: TraversalOptions
): Promise<MemoryResult<TraversalResult>> {
  const start = unwrap(await graph.getNode(options.startNodeId));
  if (!start) return { success: false, error: `Start node not found: ${options.startNodeId}` };

  const visitedNodes = new Map([[start.id, start]]);
  const visitedEdges = new Map<string, GraphEdge>();
  const paths: GraphPath[] = [];
  const limit = options.limit || Infinity;

  let level: Step[] = [{ node: start, nodes: [start], edges: [] }];
  for (let depth = 0; depth < options.maxDepth && level.length > 0; depth++) {
    const next: Step[] = [];
    for (const step of level.slice(0, limit - paths.length)) {
      const before = next.length;
      const neighbors = unwrap(await graph.getNeighbors(step.node.id, options.direction));
      for (const { node, edge } of neighbors) {
        if (options.edgeTypes && !options.edgeTypes.includes(edge.type)) continue;
        if (options.minEdgeWeight !== undefined && edge.weight < options.minEdgeWeight) continue;
        if (options.minConfidence !== undefined && edge.confidence < options.minConfidence) {
          continue;
        }
        if (!visitedEdges.has(edge.id)) visitedEdges.set(edge.id, edge);
        if (visitedNodes.has(node.id)) continue;
        visitedNodes.set(node.id, node);
        next.push({ node, nodes: [...step.nodes, node], edges: [...step.edges, edge] });
      }
      if (next.length === before && step.edges.length > 0) paths.push(pathOf(step));
    }
    level = next;
  }
  for (const step of level.slice(0, limit - paths.length)) {
    if (step.edges.length > 0) paths.push(pathOf(step));
  }

  return {
    success: true,
    data: {
      paths,
      visitedNodes: [...visitedNodes.values()],
      visitedEdges: [...visitedEdges.values()],
      depth: paths.reduce((deepest, path) => Math.max(deepest, path.length), 0),
    },
  };
}
