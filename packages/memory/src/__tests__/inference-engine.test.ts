import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  EntityType,
  GraphEdge,
  GraphNode,
  InferenceRule,
  InferredEdge,
  MemoryResult,
  RelationType,
} from '@cogitator-ai/types';
import { GraphInferenceEngine } from '../knowledge-graph/inference-engine';
import { SQLiteGraphAdapter } from '../knowledge-graph/sqlite-graph-adapter';

const agentId = 'agent1';

function ok<T>(result: MemoryResult<T>): T {
  if (!result.success) throw new Error(result.error);
  return result.data;
}

describe('GraphInferenceEngine', () => {
  let graph: SQLiteGraphAdapter;
  let engine: GraphInferenceEngine;
  let nodes: Map<string, GraphNode>;

  beforeEach(() => {
    graph = new SQLiteGraphAdapter({ path: ':memory:' });
    engine = new GraphInferenceEngine(graph);
    nodes = new Map();
  });

  afterEach(async () => {
    await graph.close();
  });

  const node = async (name: string, type: EntityType) => {
    const known = nodes.get(name);
    if (known) return known;
    const added = ok(
      await graph.addNode({
        agentId,
        type,
        name,
        aliases: [],
        properties: {},
        confidence: 1,
        source: 'user',
      })
    );
    nodes.set(name, added);
    return added;
  };

  /** Adds an edge between nodes made on first use, `[name, type]` each */
  const edge = async (
    from: [string, EntityType],
    type: RelationType,
    to: [string, EntityType],
    fields: Partial<GraphEdge> = {}
  ) =>
    ok(
      await graph.addEdge({
        agentId,
        sourceNodeId: (await node(...from)).id,
        targetNodeId: (await node(...to)).id,
        type,
        weight: 1,
        bidirectional: false,
        properties: {},
        confidence: 1,
        source: 'user',
        ...fields,
      })
    );

  const said = (edges: Pick<InferredEdge, 'sourceNodeId' | 'targetNodeId' | 'type'>[]) => {
    const nameOf = new Map([...nodes.values()].map(({ id, name }) => [id, name]));
    return edges.map(
      (e) => `${nameOf.get(e.sourceNodeId)} ${e.type} ${nameOf.get(e.targetNodeId)}`
    );
  };

  it('takes people of one organization for colleagues, each pair once', async () => {
    await edge(['Alice', 'person'], 'works_at', ['Acme', 'organization'], { weight: 3 });
    await edge(['Bob', 'person'], 'works_at', ['Acme', 'organization'], { weight: 2 });
    await edge(['Carol', 'person'], 'works_at', ['Acme', 'organization']);
    await edge(['Dan', 'person'], 'works_at', ['Globex', 'organization']);
    await edge(['Eve', 'person'], 'works_at', ['Remote', 'concept']);
    await edge(['Fay', 'person'], 'works_at', ['Remote', 'concept']);

    const inferred = await engine.infer(agentId);

    expect(said(inferred)).toEqual([
      'Alice associated_with Bob',
      'Alice associated_with Carol',
      'Bob associated_with Carol',
    ]);
    expect(inferred.map(({ weight }) => weight)).toEqual([2, 1, 1]);
    expect(inferred[0]).toMatchObject({
      label: 'colleague',
      bidirectional: true,
      confidence: 0.8,
      source: 'inferred',
    });

    expect(await new GraphInferenceEngine(graph, false).infer(agentId)).toEqual([]);
  });

  it('follows causes forward only, multiplying their weights', async () => {
    const rain = await edge(['Rain', 'event'], 'causes', ['Flood', 'event'], { weight: 0.5 });
    const flood = await edge(['Flood', 'event'], 'causes', ['Delay', 'event'], {
      weight: 0.5,
      confidence: 0.6,
    });
    await edge(['Storm', 'event'], 'causes', ['Flood', 'event'], { confidence: 0.2 });

    const inferred = await engine.infer(agentId, { minConfidence: 0.5 });

    expect(said(inferred)).toEqual(['Rain causes Delay']);
    expect(inferred[0]).toMatchObject({
      weight: 0.25,
      confidence: 0.6,
      supportingPath: [rain.id, flood.id],
    });
    expect(await engine.infer(agentId, { minConfidence: 0.7 })).toEqual([]);
    expect(said(await engine.infer(agentId)).sort()).toEqual([
      'Rain causes Delay',
      'Storm causes Delay',
    ]);
    expect(await engine.infer(agentId, { nodeFilter: [nodes.get('Flood')!.id] })).toEqual([]);
    expect(await engine.infer('agent2')).toEqual([]);
  });

  it('puts a place or a part inside what holds the one around it, not inside its neighbor', async () => {
    const city = (name: string): [string, EntityType] => [name, 'location'];
    await edge(city('Paris'), 'located_in', city('France'));
    await edge(city('Lyon'), 'located_in', city('France'));
    await edge(city('France'), 'located_in', city('Europe'));
    await edge(['Wheel', 'object'], 'part_of', ['Car', 'object']);
    await edge(['Door', 'object'], 'part_of', ['Car', 'object']);
    await edge(['Hub', 'object'], 'part_of', ['Wheel', 'object']);

    expect(said(await engine.infer(agentId)).sort()).toEqual([
      'Hub part_of Car',
      'Lyon located_in Europe',
      'Paris located_in Europe',
    ]);
  });

  it('takes only people for colleagues, at both ends', async () => {
    await edge(['Alice', 'person'], 'works_at', ['Acme', 'organization']);
    await edge(['Robot', 'object'], 'works_at', ['Acme', 'organization']);
    expect(await engine.infer(agentId)).toEqual([]);
  });

  it('adds nothing the graph says already or that leads back to where it started', async () => {
    await edge(['Rain', 'event'], 'causes', ['Flood', 'event']);
    await edge(['Flood', 'event'], 'causes', ['Rain', 'event']);
    await edge(['Flood', 'event'], 'causes', ['Delay', 'event']);
    expect(said(await engine.infer(agentId))).toEqual(['Rain causes Delay']);

    const stored = ok(await engine.materialize(await engine.infer(agentId)));

    expect(await engine.infer(agentId)).toEqual([]);
    const [kept] = ok(await graph.queryEdges({ agentId })).filter((e) => e.source === 'inferred');
    expect(kept).toEqual(stored[0]);
    expect(kept?.metadata).toEqual({
      inferredBy: engine.getRules().find(({ name }) => name === 'causality_chain')!.id,
      supportingPath: [expect.any(String), expect.any(String)],
    });
  });

  it('stops at maxInferences', async () => {
    for (const name of ['A', 'B', 'C']) {
      await edge([name, 'person'], 'works_at', ['Acme', 'organization']);
    }

    expect(await engine.infer(agentId, { maxInferences: 2 })).toHaveLength(2);
  });

  describe('with rules of its own', () => {
    const rule = (fields: Partial<InferenceRule['conclusion']> = {}) => ({
      name: 'chain',
      description: 'A before B before C',
      pattern: {
        edgeTypes: ['precedes', 'precedes'] satisfies RelationType[],
        minPathLength: 2,
        maxPathLength: 2,
        allowReverseTraversal: false,
      },
      conclusion: {
        edgeType: 'precedes' as const,
        weightFormula: 'min' as const,
        bidirectional: false,
        ...fields,
      },
      confidence: 0.5,
      enabled: true,
    });

    beforeEach(async () => {
      engine = new GraphInferenceEngine(graph, false);
      await edge(['A', 'event'], 'precedes', ['B', 'event'], { weight: 2 });
      await edge(['B', 'event'], 'precedes', ['C', 'event'], { weight: 4 });
    });

    it.each([
      ['min', 2],
      ['max', 4],
      ['average', 3],
      ['product', 8],
    ] as const)('weighs what it infers by the %s of the path', async (weightFormula, weight) => {
      engine.registerRule(rule({ weightFormula }));

      expect((await engine.infer(agentId)).map((e) => e.weight)).toEqual([weight]);
    });

    it('starts only from nodes of the types a rule asks for', async () => {
      await edge(['X', 'person'], 'precedes', ['B', 'event']);
      const chain = rule();
      engine.registerRule({
        ...chain,
        pattern: { ...chain.pattern, nodeTypeConstraints: { 0: ['event'] } },
      });

      expect(said(await engine.infer(agentId))).toEqual(['A precedes C']);
    });

    it('runs the enabled rules, or those asked for', async () => {
      const id = engine.registerRule(rule());
      const other = engine.registerRule(rule({ edgeType: 'related_to' }));

      engine.disableRule(id);
      expect(said(await engine.infer(agentId))).toEqual(['A related_to C']);
      expect(said(await engine.infer(agentId, { ruleIds: [id] }))).toEqual(['A precedes C']);
      engine.enableRule(id);
      expect(said(await engine.infer(agentId))).toEqual(['A precedes C', 'A related_to C']);
      engine.removeRule(other);
      expect(said(await engine.infer(agentId))).toEqual(['A precedes C']);
    });
  });
});
