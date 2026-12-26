import { describe, it, expect } from 'vitest';
import type { InferredEdge } from '@cogitator-ai/types';
import {
  MemoryGraphAdapter,
  createReasoningEngine,
  type ReasoningConfig,
} from '../knowledge-graph';
import { AGENT, companyGraph, graphOf } from './graph-fixture';

type Graph = Awaited<ReturnType<typeof companyGraph>>;

function reader({ ids }: Graph) {
  const nameOf = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
  return (edges: InferredEdge[]) =>
    edges.map(
      (e) =>
        `${nameOf.get(e.sourceNodeId)} ${e.type} ${nameOf.get(e.targetNodeId)} ${Math.round(e.confidence * 1000) / 1000} ${e.ruleId}`
    );
}

const engineOf = (graph: Graph, config: Partial<ReasoningConfig> = {}) =>
  createReasoningEngine(graph.adapter, AGENT, config);

describe('ReasoningEngine', () => {
  it('explains a path step by step and multiplies its confidence', async () => {
    const graph = await companyGraph(new MemoryGraphAdapter());
    const { ids } = graph;
    const result = await engineOf(graph).findPath(ids.Alice, ids.France);
    expect(result.steps.map((step) => step.description)).toEqual([
      'Alice --[engineer]--> Acme',
      'Acme --[located_in]--> Paris',
      'Paris --[located_in]--> France',
    ]);
    expect(result.confidence).toBeCloseTo(0.9 * 0.9 * 0.8);
    expect((await engineOf(graph).findPath(ids.Alice, ids.Alice)).confidence).toBe(1);
    expect(await engineOf(graph, { maxHops: 2 }).findPath(ids.Alice, ids.France)).toEqual({
      paths: [],
      inferences: [],
      confidence: 0,
      steps: [],
    });
  });

  it('follows a chain of relations', async () => {
    const graph = await companyGraph(new MemoryGraphAdapter());
    const { ids } = graph;
    await graph.node('Lyon', { type: 'location' });
    await graph.edge('Acme', 'Lyon', { type: 'located_in', weight: 0.5, confidence: 0.5 });
    const engine = engineOf(graph);

    const found = await engine.multiHopQuery(ids.Alice, ['works_at', 'located_in']);
    expect(
      found.paths.map((p) => [p.nodes.map((n) => n.name).join(' '), p.length, p.totalWeight])
    ).toEqual([
      ['Alice Acme Paris', 2, 2],
      ['Alice Acme Lyon', 2, 0.5],
    ]);
    expect(found.confidence).toBeCloseTo(0.81);
    expect(found.steps).toHaveLength(3);
    expect((await engine.multiHopQuery(ids.Alice, ['works_at', 'causes'])).paths).toEqual([]);
    expect((await engine.multiHopQuery('missing', ['works_at'])).paths).toEqual([]);
  });

  it('never hands out a node of another agent', async () => {
    const graph = await companyGraph(new MemoryGraphAdapter());
    const { ids } = graph;
    await graph.node('Spy', { agentId: 'other' });
    await graph.edge('Alice', 'Spy');
    const engine = engineOf(graph);
    expect((await engine.multiHopQuery(ids.Spy, [])).paths).toEqual([]);
    const { paths, steps } = await engine.multiHopQuery(ids.Alice, ['knows']);
    expect(paths.map((path) => path.nodes.at(-1)?.name)).toEqual(['Bob']);
    expect(steps.map((step) => step.toNode)).toEqual([ids.Bob]);
  });

  it('infers transitive, inverse and composed relations', async () => {
    const graph = await companyGraph(new MemoryGraphAdapter());
    const read = reader(graph);
    const engine = engineOf(graph);
    const transitive = ['Acme located_in France 0.72 transitive'];
    const inverse = ['Acme custom Alice 0.855 inverse'];
    const composed = ['Alice located_in Paris 0.72 composition'];
    expect(read(await engine.inferTransitive())).toEqual(transitive);
    expect(read(await engine.inferInverse())).toEqual(inverse);
    expect(read(await engine.inferComposed())).toEqual(composed);

    const all = await engine.infer();
    expect(read(all)).toEqual([...transitive, ...inverse, ...composed]);
    expect(all[0]).toMatchObject({
      agentId: AGENT,
      source: 'inferred',
      weight: 2,
      bidirectional: false,
    });
    expect(all[0].supportingPath).toHaveLength(2);
  });

  it('does not infer what is known, what goes in a circle or the same thing twice', async () => {
    const graph = graphOf(new MemoryGraphAdapter());
    for (const name of ['a', 'b', 'c', 'd']) await graph.node(name);
    const part = { type: 'part_of' as const };
    await graph.edge('a', 'b', part);
    await graph.edge('a', 'c', part);
    await graph.edge('b', 'd', part);
    await graph.edge('c', 'd', part);
    await graph.edge('d', 'a', part);
    const engine = engineOf(graph, { enableInverse: false });
    expect(reader(graph)(await engine.infer())).toEqual([
      'a part_of d 0.9 transitive',
      'b part_of a 0.9 transitive',
      'c part_of a 0.9 transitive',
      'd part_of b 0.9 transitive',
      'd part_of c 0.9 transitive',
    ]);
    await graph.edge('a', 'd', { type: 'causes' });
    expect(reader(graph)(await engine.infer())).toContain('a part_of d 0.9 transitive');
    await graph.edge('a', 'd', part);
    expect(reader(graph)(await engine.infer())).not.toContain('a part_of d 0.9 transitive');
  });

  it('adds an inverse only when the edge back is not there yet', async () => {
    const graph = graphOf(new MemoryGraphAdapter());
    for (const name of ['a', 'b', 'c', 'd']) await graph.node(name);
    await graph.edge('a', 'b');
    await graph.edge('b', 'a');
    await graph.edge('c', 'd');
    await graph.edge('a', 'd', { bidirectional: true });
    await graph.edge('b', 'c', { type: 'works_at' });
    await graph.edge('c', 'b', { type: 'custom', label: 'supplier' });
    const read = reader(graph);
    const engine = engineOf(graph);
    expect(read(await engine.inferInverse())).toEqual([
      'c custom b 0.95 inverse',
      'd knows c 0.95 inverse',
    ]);
    await graph.edge('c', 'b', { type: 'custom', label: 'Inferred: inverse of works_at' });
    expect(read(await engine.inferInverse())).toEqual(['d knows c 0.95 inverse']);
  });

  it('composes two relations into a third, once, unless it is known', async () => {
    const graph = graphOf(new MemoryGraphAdapter());
    for (const name of ['a', 'b', 'c', 'd']) await graph.node(name);
    const first = await graph.edge('a', 'b', { weight: 3, confidence: 0.8 });
    const second = await graph.edge('b', 'd', { weight: 2, confidence: 0.6 });
    await graph.edge('a', 'c');
    await graph.edge('c', 'd');
    await graph.edge('b', 'a');
    const read = reader(graph);
    const engine = engineOf(graph, { minConfidence: 0 });
    const composed = await engine.inferComposed();
    expect(read(composed)).toEqual([
      'a related_to d 0.3 composition',
      'b related_to c 0.5 composition',
    ]);
    expect(composed[0]).toMatchObject({
      weight: 2,
      bidirectional: false,
      supportingPath: [first.id, second.id],
    });
    engine.updateConfig({ maxInferences: 1 });
    expect(await engine.inferComposed()).toHaveLength(1);
    engine.updateConfig({ maxInferences: 9, minConfidence: 0.5 });
    expect(read(await engine.inferComposed())).toEqual([
      'a related_to d 0.5 composition',
      'b related_to c 0.5 composition',
    ]);
    engine.updateConfig({ minConfidence: 0 });

    await graph.edge('a', 'd', { type: 'causes' });
    expect(await engine.inferComposed()).toHaveLength(2);
    await graph.edge('a', 'd', { type: 'related_to' });
    expect(read(await engine.inferComposed())).toEqual(['b related_to c 0.5 composition']);
  });

  it('stays within the limits and the switches', async () => {
    const graph = await companyGraph(new MemoryGraphAdapter());
    const read = reader(graph);
    const engine = engineOf(graph, { minConfidence: 0.73 });
    expect(read(await engine.infer())).toEqual(['Acme custom Alice 0.855 inverse']);
    engine.updateConfig({ minConfidence: 0, maxInferences: 2 });
    expect(await engine.infer()).toHaveLength(2);
    engine.updateConfig({ maxInferences: 1 });
    expect(read(await engine.infer())).toEqual(['Acme located_in France 0.72 transitive']);
    await graph.edge('Bob', 'Acme', { type: 'works_at' });
    await graph.node('Europe', { type: 'location' });
    await graph.edge('France', 'Europe', { type: 'located_in' });
    expect(await engine.inferTransitive()).toHaveLength(1);
    expect(await engine.inferInverse()).toHaveLength(1);
    engine.updateConfig({ maxInferences: 9, minConfidence: 0.9 });
    expect(read(await engine.inferInverse())).toEqual(['Acme custom Bob 0.95 inverse']);
    engine.updateConfig({
      maxInferences: 9,
      enableTransitivity: false,
      enableInverse: false,
      enableComposition: false,
    });
    expect(await engine.infer()).toEqual([]);
  });

  it('infers nothing from the edges of another agent', async () => {
    const { adapter } = await companyGraph(new MemoryGraphAdapter());
    expect(await createReasoningEngine(adapter, 'other').infer()).toEqual([]);
  });
});
