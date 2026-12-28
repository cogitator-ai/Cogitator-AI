import type {
  GraphAdapter,
  GraphNode,
  GraphEdge,
  NodeQuery,
  EdgeQuery,
  TraversalOptions,
  TraversalResult,
  GraphPath,
  GraphSemanticSearchOptions,
  GraphStats,
  TraversalDirection,
  EntityType,
  RelationType,
  MemoryResult,
  Evidence,
} from '@cogitator-ai/types';
import { nanoid } from 'nanoid';
import { cosineSimilarity } from '../utils';
import { mergeEvidence } from './evidence';

export class MemoryGraphAdapter implements GraphAdapter {
  private nodes = new Map<string, GraphNode>();
  private edges = new Map<string, GraphEdge>();
  private nodesByAgent = new Map<string, Set<string>>();
  private edgesByAgent = new Map<string, Set<string>>();
  private edgesBySource = new Map<string, Set<string>>();
  private edgesByTarget = new Map<string, Set<string>>();

  async addNode(
    node: Omit<GraphNode, 'id' | 'createdAt' | 'updatedAt' | 'lastAccessedAt' | 'accessCount'>
  ): Promise<MemoryResult<GraphNode>> {
    const id = nanoid();
    const now = new Date();

    const newNode: GraphNode = {
      ...node,
      id,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
      accessCount: 0,
    };

    this.nodes.set(id, newNode);

    if (!this.nodesByAgent.has(node.agentId)) {
      this.nodesByAgent.set(node.agentId, new Set());
    }
    this.nodesByAgent.get(node.agentId)!.add(id);

    return { success: true, data: newNode };
  }

  async getNode(nodeId: string): Promise<MemoryResult<GraphNode | null>> {
    const node = this.nodes.get(nodeId);
    if (node) {
      node.lastAccessedAt = new Date();
      node.accessCount++;
    }
    return { success: true, data: node ?? null };
  }

  async getNodeByName(agentId: string, name: string): Promise<MemoryResult<GraphNode | null>> {
    const agentNodes = this.nodesByAgent.get(agentId);
    if (!agentNodes) {
      return { success: true, data: null };
    }

    for (const nodeId of agentNodes) {
      const node = this.nodes.get(nodeId);
      if (node && (node.name === name || node.aliases.includes(name))) {
        node.lastAccessedAt = new Date();
        node.accessCount++;
        return { success: true, data: node };
      }
    }

    return { success: true, data: null };
  }

  async updateNode(
    nodeId: string,
    updates: Partial<
      Pick<
        GraphNode,
        | 'name'
        | 'aliases'
        | 'description'
        | 'properties'
        | 'confidence'
        | 'metadata'
        | 'embedding'
        | 'evidence'
      >
    >
  ): Promise<MemoryResult<GraphNode>> {
    const node = this.nodes.get(nodeId);
    if (!node) {
      return { success: false, error: `Node ${nodeId} not found` };
    }

    const updatedNode: GraphNode = {
      ...node,
      ...updates,
      updatedAt: new Date(),
    };

    this.nodes.set(nodeId, updatedNode);
    return { success: true, data: updatedNode };
  }

  async deleteNode(nodeId: string): Promise<MemoryResult<void>> {
    const node = this.nodes.get(nodeId);
    if (!node) {
      return { success: false, error: `Node ${nodeId} not found` };
    }

    const sourceEdges = this.edgesBySource.get(nodeId) ?? new Set();
    const targetEdges = this.edgesByTarget.get(nodeId) ?? new Set();

    for (const edgeId of [...sourceEdges, ...targetEdges]) {
      await this.deleteEdge(edgeId);
    }

    this.nodes.delete(nodeId);
    this.nodesByAgent.get(node.agentId)?.delete(nodeId);

    return { success: true, data: undefined };
  }

  async queryNodes(query: NodeQuery): Promise<MemoryResult<GraphNode[]>> {
    const results: GraphNode[] = [];
    const agentNodes = this.nodesByAgent.get(query.agentId);

    if (!agentNodes) {
      return { success: true, data: [] };
    }

    for (const nodeId of agentNodes) {
      const node = this.nodes.get(nodeId);
      if (!node) continue;

      if (query.types?.length && !query.types.includes(node.type)) continue;
      if (query.minConfidence && node.confidence < query.minConfidence) continue;
      if (query.namePattern) {
        if (query.namePattern.length > 200) continue;
        try {
          const pattern = new RegExp(query.namePattern, 'i');
          if (!pattern.test(node.name) && !node.aliases.some((a) => pattern.test(a))) {
            continue;
          }
        } catch {
          continue;
        }
      }

      const resultNode = query.includeEmbedding ? node : { ...node, embedding: undefined };
      results.push(resultNode);

      if (query.limit && results.length >= query.limit) break;
    }

    return { success: true, data: results };
  }

  async searchNodesSemantic(
    options: GraphSemanticSearchOptions
  ): Promise<MemoryResult<(GraphNode & { score: number })[]>> {
    if (!options.vector) {
      return { success: true, data: [] };
    }

    const nodesResult = await this.queryNodes({
      agentId: options.agentId,
      types: options.entityTypes,
      includeEmbedding: true,
    });

    if (!nodesResult.success) {
      return { success: false, error: nodesResult.error };
    }

    const scored = nodesResult.data
      .filter((n) => n.embedding?.length === options.vector!.length)
      .map((node) => ({
        ...node,
        score: cosineSimilarity(node.embedding!, options.vector!),
      }))
      .filter((n) => !options.threshold || n.score >= options.threshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, options.limit ?? 10);

    return { success: true, data: scored };
  }

  async addEdge(
    edge: Omit<GraphEdge, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<MemoryResult<GraphEdge>> {
    if (!this.nodes.has(edge.sourceNodeId)) {
      return { success: false, error: `Source node ${edge.sourceNodeId} not found` };
    }
    if (!this.nodes.has(edge.targetNodeId)) {
      return { success: false, error: `Target node ${edge.targetNodeId} not found` };
    }

    const id = nanoid();
    const now = new Date();

    const newEdge: GraphEdge = {
      ...edge,
      id,
      createdAt: now,
      updatedAt: now,
    };

    this.edges.set(id, newEdge);

    if (!this.edgesByAgent.has(edge.agentId)) {
      this.edgesByAgent.set(edge.agentId, new Set());
    }
    this.edgesByAgent.get(edge.agentId)!.add(id);

    if (!this.edgesBySource.has(edge.sourceNodeId)) {
      this.edgesBySource.set(edge.sourceNodeId, new Set());
    }
    this.edgesBySource.get(edge.sourceNodeId)!.add(id);

    if (!this.edgesByTarget.has(edge.targetNodeId)) {
      this.edgesByTarget.set(edge.targetNodeId, new Set());
    }
    this.edgesByTarget.get(edge.targetNodeId)!.add(id);

    return { success: true, data: newEdge };
  }

  async getEdge(edgeId: string): Promise<MemoryResult<GraphEdge | null>> {
    return { success: true, data: this.edges.get(edgeId) ?? null };
  }

  async getEdgesBetween(
    sourceNodeId: string,
    targetNodeId: string
  ): Promise<MemoryResult<GraphEdge[]>> {
    const sourceEdges = this.edgesBySource.get(sourceNodeId) ?? new Set();
    const results: GraphEdge[] = [];

    for (const edgeId of sourceEdges) {
      const edge = this.edges.get(edgeId);
      if (edge?.targetNodeId === targetNodeId) {
        results.push(edge);
      }
    }

    return { success: true, data: results };
  }

  async updateEdge(
    edgeId: string,
    updates: Partial<
      Pick<
        GraphEdge,
        | 'weight'
        | 'label'
        | 'properties'
        | 'confidence'
        | 'validFrom'
        | 'validUntil'
        | 'metadata'
        | 'evidence'
      >
    >
  ): Promise<MemoryResult<GraphEdge>> {
    const edge = this.edges.get(edgeId);
    if (!edge) {
      return { success: false, error: `Edge ${edgeId} not found` };
    }

    const updatedEdge: GraphEdge = {
      ...edge,
      ...updates,
      updatedAt: new Date(),
    };

    this.edges.set(edgeId, updatedEdge);
    return { success: true, data: updatedEdge };
  }

  async deleteEdge(edgeId: string): Promise<MemoryResult<void>> {
    const edge = this.edges.get(edgeId);
    if (!edge) {
      return { success: false, error: `Edge ${edgeId} not found` };
    }

    this.edges.delete(edgeId);
    this.edgesByAgent.get(edge.agentId)?.delete(edgeId);
    this.edgesBySource.get(edge.sourceNodeId)?.delete(edgeId);
    this.edgesByTarget.get(edge.targetNodeId)?.delete(edgeId);

    return { success: true, data: undefined };
  }

  async queryEdges(query: EdgeQuery): Promise<MemoryResult<GraphEdge[]>> {
    const results: GraphEdge[] = [];
    const agentEdges = this.edgesByAgent.get(query.agentId);

    if (!agentEdges) {
      return { success: true, data: [] };
    }

    for (const edgeId of agentEdges) {
      const edge = this.edges.get(edgeId);
      if (!edge) continue;
      if (query.sourceNodeId && edge.sourceNodeId !== query.sourceNodeId) continue;
      if (query.targetNodeId && edge.targetNodeId !== query.targetNodeId) continue;
      if (query.types?.length && !query.types.includes(edge.type)) continue;
      if (query.minWeight && edge.weight < query.minWeight) continue;
      if (query.minConfidence && edge.confidence < query.minConfidence) continue;
      if (query.bidirectionalOnly && !edge.bidirectional) continue;

      results.push(edge);
      if (query.limit && results.length >= query.limit) break;
    }

    return { success: true, data: results };
  }

  async traverse(options: TraversalOptions): Promise<MemoryResult<TraversalResult>> {
    const visitedNodes = new Map<string, GraphNode>();
    const visitedEdges = new Map<string, GraphEdge>();
    const paths: GraphPath[] = [];

    const startNodeResult = await this.getNode(options.startNodeId);
    if (!startNodeResult.success || !startNodeResult.data) {
      return { success: false, error: 'Start node not found' };
    }

    const queue: { nodeId: string; path: GraphPath; depth: number }[] = [
      {
        nodeId: options.startNodeId,
        path: {
          nodes: [startNodeResult.data],
          edges: [],
          totalWeight: 0,
          length: 0,
        },
        depth: 0,
      },
    ];

    if (startNodeResult.data.agentId !== options.agentId) {
      return { success: false, error: 'Start node not found' };
    }

    visitedNodes.set(options.startNodeId, startNodeResult.data);

    while (queue.length > 0) {
      if (options.limit && paths.length >= options.limit) break;
      const current = queue.shift()!;

      if (current.depth >= options.maxDepth) {
        paths.push(current.path);
        continue;
      }

      const neighbors = await this.getNeighbors(current.nodeId, options.direction);
      if (!neighbors.success) continue;

      let hasChildren = false;
      for (const { node, edge } of neighbors.data) {
        if (visitedNodes.has(node.id)) continue;
        if (node.agentId !== options.agentId || edge.agentId !== options.agentId) continue;
        if (options.edgeTypes && !options.edgeTypes.includes(edge.type)) continue;
        if (options.minEdgeWeight && edge.weight < options.minEdgeWeight) continue;
        if (options.minConfidence && edge.confidence < options.minConfidence) continue;

        visitedNodes.set(node.id, node);
        visitedEdges.set(edge.id, edge);
        hasChildren = true;

        queue.push({
          nodeId: node.id,
          path: {
            nodes: [...current.path.nodes, node],
            edges: [...current.path.edges, edge],
            totalWeight: current.path.totalWeight + edge.weight,
            length: current.path.length + 1,
          },
          depth: current.depth + 1,
        });
      }

      if (!hasChildren) {
        paths.push(current.path);
      }
    }

    return {
      success: true,
      data: {
        paths: options.limit ? paths.slice(0, options.limit) : paths,
        visitedNodes: Array.from(visitedNodes.values()),
        visitedEdges: Array.from(visitedEdges.values()),
        depth: options.maxDepth,
      },
    };
  }

  async findShortestPath(
    agentId: string,
    startNodeId: string,
    endNodeId: string,
    maxDepth = 10
  ): Promise<MemoryResult<GraphPath | null>> {
    const visited = new Set<string>();
    const queue: { nodeId: string; path: GraphPath }[] = [];

    const startNodeResult = await this.getNode(startNodeId);
    if (!startNodeResult.success || !startNodeResult.data) {
      return { success: false, error: 'Start node not found' };
    }
    if (startNodeResult.data.agentId !== agentId) {
      return { success: false, error: 'Start node not found' };
    }

    queue.push({
      nodeId: startNodeId,
      path: {
        nodes: [startNodeResult.data],
        edges: [],
        totalWeight: 0,
        length: 0,
      },
    });

    visited.add(startNodeId);

    while (queue.length > 0) {
      const current = queue.shift()!;

      if (current.nodeId === endNodeId) {
        return { success: true, data: current.path };
      }

      if (current.path.length >= maxDepth) continue;

      const neighbors = await this.getNeighbors(current.nodeId, 'outgoing');
      if (!neighbors.success) continue;

      for (const { node, edge } of neighbors.data) {
        if (visited.has(node.id)) continue;
        if (node.agentId !== agentId || edge.agentId !== agentId) continue;

        visited.add(node.id);
        queue.push({
          nodeId: node.id,
          path: {
            nodes: [...current.path.nodes, node],
            edges: [...current.path.edges, edge],
            totalWeight: current.path.totalWeight + edge.weight,
            length: current.path.length + 1,
          },
        });
      }
    }

    return { success: true, data: null };
  }

  async getNeighbors(
    nodeId: string,
    direction: TraversalDirection = 'both'
  ): Promise<MemoryResult<{ node: GraphNode; edge: GraphEdge }[]>> {
    const results: { node: GraphNode; edge: GraphEdge }[] = [];

    for (const edgeId of this.edgesBySource.get(nodeId) ?? []) {
      const edge = this.edges.get(edgeId);
      if (!edge) continue;
      if (direction === 'incoming' && !edge.bidirectional) continue;
      const node = this.nodes.get(edge.targetNodeId);
      if (node) results.push({ node, edge });
    }

    for (const edgeId of this.edgesByTarget.get(nodeId) ?? []) {
      const edge = this.edges.get(edgeId);
      if (!edge || edge.sourceNodeId === nodeId) continue;
      if (direction === 'outgoing' && !edge.bidirectional) continue;
      const node = this.nodes.get(edge.sourceNodeId);
      if (node) results.push({ node, edge });
    }

    return { success: true, data: results };
  }

  async mergeNodes(
    targetNodeId: string,
    sourceNodeIds: string[]
  ): Promise<MemoryResult<GraphNode>> {
    const targetNode = this.nodes.get(targetNodeId);
    if (!targetNode) {
      return { success: false, error: `Target node ${targetNodeId} not found` };
    }

    const allAliases = new Set(targetNode.aliases);
    let allProperties = targetNode.properties;
    const sourceEvidence: (Evidence[] | undefined)[] = [];

    for (const sourceId of sourceNodeIds) {
      if (sourceId === targetNodeId) continue;
      const sourceNode = this.nodes.get(sourceId);
      if (sourceNode?.agentId !== targetNode.agentId) continue;
      sourceEvidence.push(sourceNode.evidence);

      allAliases.add(sourceNode.name);
      sourceNode.aliases.forEach((a) => allAliases.add(a));
      allProperties = { ...sourceNode.properties, ...allProperties };

      const edgesToRepoint: Omit<GraphEdge, 'id' | 'createdAt' | 'updatedAt'>[] = [];

      const merged = (nodeId: string) => (nodeId === sourceId ? targetNodeId : nodeId);
      const edgeIds = new Set([
        ...(this.edgesBySource.get(sourceId) ?? []),
        ...(this.edgesByTarget.get(sourceId) ?? []),
      ]);
      for (const edgeId of edgeIds) {
        const edge = this.edges.get(edgeId);
        if (!edge || edge.sourceNodeId === targetNodeId || edge.targetNodeId === targetNodeId) {
          continue;
        }
        edgesToRepoint.push({
          ...edge,
          sourceNodeId: merged(edge.sourceNodeId),
          targetNodeId: merged(edge.targetNodeId),
        });
      }

      await this.deleteNode(sourceId);

      for (const edge of edgesToRepoint) {
        await this.addEdge(edge);
      }
    }

    const evidence = mergeEvidence(targetNode.evidence, sourceEvidence);
    const updatedNode: GraphNode = {
      ...targetNode,
      aliases: Array.from(allAliases),
      properties: allProperties,
      ...(evidence ? { evidence } : {}),
      updatedAt: new Date(),
    };

    this.nodes.set(targetNodeId, updatedNode);
    return { success: true, data: updatedNode };
  }

  async clearGraph(agentId: string): Promise<MemoryResult<void>> {
    const agentNodes = this.nodesByAgent.get(agentId);
    if (agentNodes) {
      for (const nodeId of [...agentNodes]) {
        await this.deleteNode(nodeId);
      }
    }
    return { success: true, data: undefined };
  }

  async getGraphStats(agentId: string): Promise<MemoryResult<GraphStats>> {
    const nodesByType: Record<EntityType, number> = {
      person: 0,
      organization: 0,
      location: 0,
      concept: 0,
      event: 0,
      object: 0,
      custom: 0,
    };

    const edgesByType: Record<RelationType, number> = {
      knows: 0,
      works_at: 0,
      located_in: 0,
      part_of: 0,
      related_to: 0,
      created_by: 0,
      belongs_to: 0,
      associated_with: 0,
      causes: 0,
      precedes: 0,
      custom: 0,
    };

    let nodeCount = 0;
    let edgeCount = 0;

    const agentNodes = this.nodesByAgent.get(agentId) ?? new Set();
    for (const nodeId of agentNodes) {
      const node = this.nodes.get(nodeId);
      if (node) {
        nodeCount++;
        nodesByType[node.type] = (nodesByType[node.type] ?? 0) + 1;
      }
    }

    const agentEdges = this.edgesByAgent.get(agentId) ?? new Set();
    for (const edgeId of agentEdges) {
      const edge = this.edges.get(edgeId);
      if (edge) {
        edgeCount++;
        edgesByType[edge.type] = (edgesByType[edge.type] ?? 0) + 1;
      }
    }

    return {
      success: true,
      data: {
        nodeCount,
        edgeCount,
        nodesByType,
        edgesByType,
        averageEdgesPerNode: nodeCount > 0 ? edgeCount / nodeCount : 0,
        maxDepth: 0,
      },
    };
  }
}

export function createMemoryGraphAdapter(): MemoryGraphAdapter {
  return new MemoryGraphAdapter();
}
