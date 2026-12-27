import type {
  CausalContext,
  CausalGraph,
  CausalNode,
  CausalRelationType,
  ExecutionStep,
  ExecutionTrace,
} from '@cogitator-ai/types';
import { CausalGraphImpl } from '../../causal';

/**
 * A graph from its edges, `A->B` or `A->B:prevents:0.8:0.9` with a relation, a strength and a
 * confidence. Nodes are observed variables unless `nodes` says more about them
 */
export function graphOf(
  edges: string,
  nodes: Record<string, Partial<CausalNode>> = {}
): CausalGraph {
  const graph = new CausalGraphImpl('g', 'Graph');
  const parsed = edges.split(' ').filter(Boolean);
  const ids = new Set([
    ...parsed.flatMap((edge) => edge.split(':')[0].split('->')),
    ...Object.keys(nodes),
  ]);
  for (const id of ids) graph.addNode({ id, name: id, variableType: 'observed', ...nodes[id] });
  for (const edge of parsed) {
    const [pair, relationType = 'causes', strength = '1', confidence = '1'] = edge.split(':');
    const [source, target] = pair.split('->');
    graph.addEdge({
      id: pair,
      source,
      target,
      relationType: relationType as CausalRelationType,
      strength: Number(strength),
      confidence: Number(confidence),
    });
  }
  return graph;
}

export const idsOf = (nodes: CausalNode[]): string[] => nodes.map((node) => node.id).sort();

export function causalContext(
  observedVariables: CausalContext['observedVariables'] = {}
): CausalContext {
  return {
    agentId: 'a1',
    observedVariables,
    activeInterventions: {},
    recentPatterns: [],
    timestamp: 0,
  };
}

/** A step that called tool `name`, which gave `result`, or failed with `error` */
export function toolStep(name: string, result: unknown = 'ok', error?: string): ExecutionStep {
  const id = `call_${name}`;
  return {
    index: 0,
    type: 'tool_call',
    timestamp: 0,
    duration: 1,
    toolCall: { id, name, arguments: {} },
    toolResult: { callId: id, name, result, ...(error && { error }) },
  };
}

export function traceOf(
  steps: ExecutionStep[],
  overrides: Partial<ExecutionTrace> = {}
): ExecutionTrace {
  return {
    id: 't1',
    runId: 'r1',
    agentId: 'a1',
    threadId: 'th1',
    input: 'in',
    output: 'out',
    steps: steps.map((step, index) => ({ ...step, index })),
    toolCalls: [],
    reflections: [],
    metrics: { success: true, toolAccuracy: 1, efficiency: 1, completeness: 1, coherence: 1 },
    score: 1,
    model: 'm',
    createdAt: new Date(0),
    duration: 1,
    usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
    isDemo: false,
    ...overrides,
  };
}
