import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CausalGraph,
  CausalPattern,
  InterventionRecord,
  PredictedEffect,
  ThoughtBranch,
} from '@cogitator-ai/types';
import {
  CausalReasoner,
  InMemoryCausalGraphStore,
  InMemoryCausalPatternStore,
  InMemoryInterventionLog,
} from '../causal';
import { graphOf, idsOf, toolStep, traceOf } from './helpers/causal';
import { answer, scriptedBackend, userTexts, type ScriptedTurn } from './helpers/scripted-backend';

afterEach(() => {
  vi.useRealTimers();
});

const nothingExpected: PredictedEffect = {
  action: 'act',
  effects: [],
  sideEffects: [],
  confidence: 1,
  reasoning: '',
};

async function reasonerWith(
  turns: ScriptedTurn[],
  graph?: CausalGraph,
  config: ConstructorParameters<typeof CausalReasoner>[0]['config'] = {}
) {
  const { backend, requests } = scriptedBackend(turns);
  const graphStore = new InMemoryCausalGraphStore();
  const interventionLog = new InMemoryInterventionLog();
  if (graph) await graphStore.save({ ...graph.toData(), metadata: { agentId: 'a1' } });
  const options = { llmBackend: backend, model: 'm', config, graphStore, interventionLog };
  return { reasoner: new CausalReasoner(options), options, requests, interventionLog };
}

describe('CausalReasoner', () => {
  const learned = answer(
    JSON.stringify({
      relationships: [
        {
          cause: { id: 'collect', name: 'Collect', type: 'treatment' },
          effect: { id: 'quality', name: 'Quality', type: 'outcome' },
          relationType: 'causes',
          strength: 0.8,
          confidence: 0.9,
        },
      ],
    })
  );

  it('learns a relation once, however many batches of a trace show it, and stores it', async () => {
    const { reasoner, options, requests } = await reasonerWith([learned], undefined, {
      discoveryBatchSize: 1,
    });
    const trace = traceOf([toolStep('a'), toolStep('b'), toolStep('c', null, 'failed')]);

    expect(await reasoner.learnFromTrace(trace, 'a1')).toEqual({
      nodesAdded: 2,
      edgesAdded: 1,
      patternsFound: 1,
    });
    expect(requests).toHaveLength(3);
    expect(requests[0].model).toBe('m');
    expect(await reasoner.learnFromTrace(trace, 'a1')).toMatchObject({
      nodesAdded: 0,
      edgesAdded: 0,
    });
    expect(reasoner.getStats()).toMatchObject({ graphNodes: 2, graphEdges: 1, patternsStored: 2 });

    const later = await new CausalReasoner(options).getGraph('a1');
    expect(idsOf(later.getNodes())).toEqual(['collect', 'quality']);
    expect((await reasoner.getGraph('a2')).getNodes()).toEqual([]);
  });

  it('asks no model for relations when discovery is off', async () => {
    const { reasoner, requests } = await reasonerWith([learned], undefined, {
      enableLLMDiscovery: false,
    });

    expect(await reasoner.learnFromTrace(traceOf([toolStep('a'), toolStep('b')]), 'a1')).toEqual({
      nodesAdded: 0,
      edgesAdded: 0,
      patternsFound: 0,
    });
    expect(requests).toEqual([]);
  });

  it.each<[string, number, boolean, number]>([
    ['more after it worked', 0.5, true, 0.6],
    ['at most fully', 0.95, true, 1],
    ['less after it failed', 0.5, false, 0.4],
    ['never not at all', 0.15, false, 0.1],
  ])('trusts a relation %s', async (_, confidence, success, trust) => {
    const graph = graphOf(`cache->speed:causes:0.8:${confidence} cache->cost:causes:0.8:0.5`);
    const { reasoner, options, interventionLog } = await reasonerWith([learned], graph);

    await reasoner.learnFromIntervention(
      { cache: true },
      { speed: 1, cost: 5 },
      { speed: 2, cost: 5, mood: 'good' },
      nothingExpected,
      success,
      'a1',
      't1'
    );

    const later = await new CausalReasoner(options).getGraph('a1');
    expect(later.getEdgeBetween('cache', 'speed')?.confidence).toBeCloseTo(trust);
    expect(later.getEdgeBetween('cache', 'cost')?.confidence).toBe(0.5);
    expect(later.getEdges()).toHaveLength(2);
    expect(await interventionLog.getHistory('a1', 5)).toMatchObject([
      { intervention: { cache: true }, actualEffect: { speed: 2 }, success, traceId: 't1' },
    ]);
  });

  it('adds what a validated hypothesis says to the graph, and nothing of a rejected one', async () => {
    const ideas = answer(
      JSON.stringify({
        hypotheses: ['cache', 'luck'].map((cause) => ({
          cause,
          effect: 'speed',
          relationType: 'enables',
          expectedStrength: 0.8,
        })),
      })
    );
    const verdict = (name: string) =>
      answer(JSON.stringify({ verdict: name, confidence: 0.9, adjustedStrength: 0.6 }));
    const { reasoner } = await reasonerWith([ideas, verdict('validated'), verdict('rejected')]);
    const context = { originalTrace: traceOf([]), forkResults: [] };

    const [cache, luck] = await reasoner.generateHypotheses('a1');
    expect(reasoner.getStats().hypothesesPending).toBe(2);
    expect(await reasoner.validateHypothesis(cache, context)).toEqual({
      validated: true,
      adjustedStrength: 0.6,
      adjustedConfidence: 0.9,
    });
    expect((await reasoner.validateHypothesis(luck, context)).validated).toBe(false);

    const graph = await reasoner.getGraph('a1');
    expect(idsOf(graph.getNodes())).toEqual(['cache', 'speed']);
    expect(graph.getEdges()).toMatchObject([
      { source: 'cache', relationType: 'enables', target: 'speed', strength: 0.6, confidence: 0.9 },
    ]);
    expect(reasoner.getStats()).toMatchObject({
      hypothesesPending: 0,
      hypothesesValidated: 1,
      hypothesesRejected: 1,
    });
  });

  const relations = (...pairs: Array<[string, string]>) =>
    answer(
      JSON.stringify({
        relationships: pairs.map(([cause, effect]) => ({
          cause: { id: cause },
          effect: { id: effect },
          strength: 0.9,
          confidence: 0.9,
        })),
      })
    );

  it('leaves out relations that would make a variable its own cause', async () => {
    const { reasoner } = await reasonerWith([
      relations(['a', 'b'], ['a', 'a'], ['b', 'c'], ['c', 'a']),
    ]);

    const { edgesAdded } = await reasoner.learnFromTrace(traceOf([toolStep('x')]), 'a1');

    const graph = await reasoner.getGraph('a1');
    expect(edgesAdded).toBe(2);
    expect(graph.getEdges().map((edge) => [edge.source, edge.target])).toEqual([
      ['a', 'b'],
      ['b', 'c'],
    ]);
    expect(graph.hasCycle()).toBe(false);
  });

  it('stores every validated hypothesis, two of one moment and none that closes a cycle', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
    const { reasoner, options } = await reasonerWith([
      answer('{"verdict":"validated","confidence":0.9,"adjustedStrength":0.8}'),
    ]);
    const context = { originalTrace: traceOf([]), forkResults: [] };
    const validate = (cause: string, effect: string) =>
      reasoner.validateHypothesis(
        {
          id: `${cause}-${effect}`,
          cause,
          effect,
          relationType: 'causes',
          strength: 0.8,
          confidence: 0.8,
          source: 'extraction',
          evidence: [],
          status: 'pending',
          createdAt: 0,
        },
        context
      );

    await validate('cache', 'speed');
    await validate('index', 'speed');
    await validate('speed', 'cache');

    const stored = await options.graphStore.loadForAgent('a1');
    expect(stored?.edges.map((edge) => [edge.source, edge.target])).toEqual([
      ['cache', 'speed'],
      ['index', 'speed'],
    ]);
  });

  it('makes hypotheses from the patterns it saw', async () => {
    const { reasoner, requests } = await reasonerWith([learned]);
    await reasoner.learnFromTrace(traceOf([toolStep('search'), toolStep('write')]), 'a1');

    await reasoner.generateHypotheses('a1', 'ship');

    expect(userTexts(requests[1])[0]).toContain('- "search({})" → "write({})"');
  });

  const toolCall = { id: 'c1', name: 'deploy', arguments: { env: 'prod' } };
  const risky = () => graphOf('deploy->error_rate deploy->data_loss');

  it('warns of a tool call whose effects in the graph are bad', async () => {
    const { reasoner, requests } = await reasonerWith([answer('{"confidence": 0.9}')], risky());

    const evaluation = await reasoner.evaluateToolCall(toolCall, 'a1', {
      observedVariables: { load: 7 },
    });

    expect(evaluation).toMatchObject({ isSafe: false, riskLevel: 'critical' });
    expect(evaluation.warnings).toHaveLength(2);
    expect(userTexts(requests[0])[0]).toContain('{"load":7}');
    expect((await reasoner.evaluateToolCall(toolCall, 'other')).isSafe).toBe(true);
  });

  it('checks no tool call when safety checks are off', async () => {
    const { reasoner, requests } = await reasonerWith([learned], risky(), {
      enableSafetyChecks: false,
    });

    expect(await reasoner.evaluateToolCall(toolCall, 'a1')).toMatchObject({
      isSafe: true,
      riskLevel: 'low',
    });
    expect(requests).toEqual([]);
  });

  it.each<[string, number, string, number]>([
    ['likely effects', 0.5, 'deploy->up:causes:0.5', 0.6],
    ['side effects', 0.5, 'deploy->up up->cost', 0.46],
    ['effects past the best score', 0.95, 'deploy->up', 1],
  ])('scores a branch with %s', async (_, confidence, edges, score) => {
    const { reasoner } = await reasonerWith(
      [answer(`{"confidence": ${confidence}}`)],
      graphOf(edges)
    );
    const branch: ThoughtBranch = {
      id: 'b1',
      parentId: null,
      thought: 'deploy',
      proposedAction: { type: 'response', content: '' },
      messagesSnapshot: [],
    };

    expect(await reasoner.scoreBranch(branch, 'a1')).toBeCloseTo(score);
  });

  it('explains, plans and predicts on the graph of the agent', async () => {
    const { reasoner } = await reasonerWith([answer('{"confidence": 0.9}')], graphOf('ads->sales'));

    expect((await reasoner.explainCause('sales', 5, 'a1')).rootCauses).toMatchObject([
      { variable: 'ads' },
    ]);
    expect((await reasoner.planForGoal('sales', 5, 'a1')).steps).toMatchObject([{ target: 'ads' }]);
    expect(
      (await reasoner.planForGoal('sales', 5, 'a1', undefined, { forbidden: ['ads'] })).steps
    ).toEqual([]);
    expect((await reasoner.predictEffect('more ads', 'a1')).effects).toMatchObject([
      { variable: 'sales' },
    ]);
    expect(
      (await reasoner.analyzeErrorCausally({ message: 'boom' }, traceOf([]), 'a1')).effectValue
    ).toBe('boom');
    expect(reasoner.getStats()).toMatchObject({ explanationsGenerated: 1, plansGenerated: 2 });
  });
});

describe('InMemoryCausalGraphStore', () => {
  const saved = (id: string, agentId?: string) => ({
    ...graphOf('X->Y', {
      X: {
        equation: { type: 'linear', coefficients: { Z: 1 }, noiseParams: { std: 1 } },
        domain: { type: 'discrete', values: [1] },
      },
    }).toData(),
    id,
    ...(agentId && { metadata: { agentId } }),
  });

  it('is not changed through what was saved or loaded', async () => {
    const store = new InMemoryCausalGraphStore();
    const original = saved('g1');
    original.edges[0].conditions = ['at night'];
    await store.save(original);

    const spoil = (data: ReturnType<typeof saved>) => {
      data.nodes[0].name = 'changed';
      data.nodes[0].equation!.coefficients!.Z = 9;
      data.nodes[0].domain!.values!.push(9);
      data.edges[0].strength = 9;
      data.edges[0].conditions!.push('changed');
    };
    spoil(original);
    spoil((await store.load('g1'))!);
    spoil((await store.list())[0]);

    expect(await store.load('g1')).toMatchObject({
      nodes: [
        { name: 'X', equation: { coefficients: { Z: 1 } }, domain: { values: [1] } },
        { name: 'Y' },
      ],
      edges: [{ strength: 1, conditions: ['at night'] }],
    });
  });

  it('finds the latest graph of an agent, also after that one is deleted', async () => {
    const store = new InMemoryCausalGraphStore();
    await store.save(saved('g1', 'a1'));
    await store.save(saved('g2', 'a1'));
    await store.save(saved('g2', 'a1'));
    await store.save(saved('g3', 'a2'));
    await store.save(saved('g4'));

    expect((await store.loadForAgent('a1'))?.id).toBe('g2');
    expect((await store.list('a1')).map((g) => g.id)).toEqual(['g1', 'g2']);
    expect(await store.list()).toHaveLength(4);

    await store.delete('g2');
    expect((await store.loadForAgent('a1'))?.id).toBe('g1');
    expect(await store.load('g2')).toBeNull();
    await store.delete('g1');
    expect(await store.loadForAgent('a1')).toBeNull();
    expect((await store.loadForAgent('a2'))?.id).toBe('g3');
    expect(await store.list('nobody')).toEqual([]);
    store.clear();
    expect(await store.list()).toEqual([]);
    expect(await store.loadForAgent('a2')).toBeNull();
  });
});

describe('InMemoryCausalPatternStore', () => {
  const pattern = (
    id: string,
    trigger: string,
    effect: string,
    more: Partial<CausalPattern> = {}
  ): CausalPattern => ({
    id,
    agentId: 'a1',
    pattern: { trigger, effect, conditions: [] },
    occurrences: 1,
    successRate: 1,
    avgStrength: 1,
    lastSeen: 0,
    createdAt: 0,
    ...more,
  });
  const ids = (patterns: CausalPattern[]) => patterns.map((p) => p.id);

  it('finds patterns by trigger and effect, the most proven first', async () => {
    const store = new InMemoryCausalPatternStore();
    await store.save(pattern('rare', 'Search docs', 'timeout'));
    await store.save(pattern('often', 'search docs', 'found', { occurrences: 4 }));
    await store.save(
      pattern('unsure', 'summarize docs', 'found', { occurrences: 9, successRate: 0.2 })
    );
    await store.save(pattern('other', 'search docs', 'found', { agentId: 'a2' }));

    expect(ids(await store.findRelevant('a1', {}, 10))).toEqual(['often', 'unsure', 'rare']);
    expect(ids(await store.findRelevant('a1', { trigger: 'SEARCH' }, 10))).toEqual([
      'often',
      'rare',
    ]);
    expect(ids(await store.findRelevant('a1', { effect: 'found' }, 1))).toEqual(['often']);
    expect(
      ids(await store.findRelevant('a1', { trigger: 'summarize', effect: 'timeout' }, 10))
    ).toEqual([]);
    expect(await store.getStats('a1')).toMatchObject({
      totalPatterns: 3,
      avgSuccessRate: expect.closeTo(2.2 / 3),
      topPatterns: [{ id: 'often' }, { id: 'unsure' }, { id: 'rare' }],
    });
    expect((await store.getStats('nobody')).totalPatterns).toBe(0);
  });

  it('prunes what is too old and then the least proven', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
    const store = new InMemoryCausalPatternStore();
    await store.save(pattern('old', 'a', 'b', { lastSeen: 499, occurrences: 99 }));
    await store.save(pattern('used', 'a', 'b', { lastSeen: 499 }));
    await store.save(pattern('strong', 'a', 'b', { lastSeen: 500, occurrences: 3 }));
    await store.save(pattern('weak', 'a', 'b', { lastSeen: 900, occurrences: 1 }));
    await store.save(pattern('other', 'a', 'b', { agentId: 'a2' }));
    await store.markUsed('used');

    expect(await store.prune('a1', 500, 2)).toBe(2);

    expect(ids(await store.findRelevant('a1', {}, 10))).toEqual(['strong', 'used']);
    expect(ids(await store.findRelevant('a2', {}, 10))).toEqual(['other']);
    store.clear('a1');
    expect(await store.findRelevant('a1', {}, 10)).toEqual([]);
    expect(await store.findRelevant('a2', {}, 10)).toHaveLength(1);
    store.clear();
    expect(await store.findRelevant('a2', {}, 10)).toEqual([]);
  });

  it('shows its five most proven patterns and is not changed through them', async () => {
    const store = new InMemoryCausalPatternStore();
    for (const strength of [1, 6, 2, 5, 3, 4]) {
      const saved = pattern(`p${strength}`, 'a', 'b', { avgStrength: strength / 10 });
      saved.pattern.conditions.push('kept');
      await store.save(saved);
      saved.pattern.conditions.push('changed');
    }

    const { topPatterns } = await store.getStats('a1');
    topPatterns[0].pattern.conditions.push('changed');

    expect(ids(topPatterns)).toEqual(['p6', 'p5', 'p4', 'p3', 'p2']);
    expect((await store.findRelevant('a1', {}, 1))[0].pattern.conditions).toEqual(['kept']);
  });
});

describe('InMemoryInterventionLog', () => {
  const record = (id: string, overrides: Partial<InterventionRecord> = {}): InterventionRecord => ({
    id,
    agentId: 'a1',
    intervention: { cache: 1 },
    observedBefore: {},
    observedAfter: {},
    expectedEffect: nothingExpected,
    actualEffect: {},
    success: true,
    timestamp: Number(id),
    ...overrides,
  });
  const expecting = (values: Record<string, number | string | boolean>): PredictedEffect => ({
    ...nothingExpected,
    effects: Object.entries(values).map(([variable, expectedValue]) => ({
      variable,
      expectedValue,
      probability: 1,
      mechanism: '',
    })),
  });

  it('gives the latest records first and is not changed through them', async () => {
    const log = new InMemoryInterventionLog();
    const first = record('1', { expectedEffect: expecting({ speed: 1 }) });
    await log.log(first);
    await log.log(record('2'));
    await log.log(record('3', { agentId: 'a2' }));
    await log.log(record('4'));
    first.expectedEffect.effects[0].expectedValue = 9;
    (await log.getHistory('a1', 10))[2].intervention.cache = 9;

    expect((await log.getHistory('a1', 2)).map((r) => r.id)).toEqual(['4', '2']);
    expect((await log.getHistory('a1', 10))[2]).toMatchObject({
      intervention: { cache: 1 },
      expectedEffect: { effects: [{ expectedValue: 1 }] },
    });
  });

  it('finds interventions on the same variable, the latest ten first', async () => {
    const log = new InMemoryInterventionLog();
    await log.log(record('99', { intervention: { queue: 1 } }));
    for (let i = 1; i <= 11; i++) await log.log(record(String(i)));

    const similar = await log.findSimilar('a1', { cache: 5, other: 1 });

    expect(similar.map((r) => r.timestamp)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    expect(await log.findSimilar('a2', { cache: 5 })).toEqual([]);
  });

  it.each<[number | string | boolean, number | string | boolean, number]>([
    [true, true, 1],
    [true, false, 0],
    [true, 'true', 1],
    [10, 8, 0.8],
    [10, -10, 0],
    [0.5, 0, 0.5],
    [10, '10', 1],
    ['ok', 'ok', 1],
    ['ok', 'down', 0],
  ])('takes an effect of %j that turned out %j for %d right', async (expected, actual, share) => {
    const log = new InMemoryInterventionLog();
    await log.log(
      record('1', { expectedEffect: expecting({ x: expected }), actualEffect: { x: actual } })
    );

    expect((await log.getStats('a1')).avgEffectAccuracy).toBeCloseTo(share);
  });

  it('measures how close the expected effects were', async () => {
    const log = new InMemoryInterventionLog();
    await log.log(
      record('1', { expectedEffect: expecting({ n: 10 }), actualEffect: { n: 8 }, success: false })
    );
    await log.log(
      record('2', {
        expectedEffect: expecting({ up: true, state: 'ok', unseen: 1 }),
        actualEffect: { up: false, state: 'ok' },
      })
    );
    await log.log(record('3', { actualEffect: { n: 1 } }));

    const stats = await log.getStats('a1');

    expect(stats.totalInterventions).toBe(3);
    expect(stats.successRate).toBeCloseTo(2 / 3);
    expect(stats.avgEffectAccuracy).toBeCloseTo((0.8 + 0.5) / 2);
    log.clear('a1');
    expect(await log.getStats('a1')).toEqual({
      totalInterventions: 0,
      successRate: 0,
      avgEffectAccuracy: 0,
    });
    await log.log(record('4'));
    log.clear();
    expect(await log.getHistory('a1', 5)).toEqual([]);
  });
});
