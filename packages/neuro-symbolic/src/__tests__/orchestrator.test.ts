import { describe, it, expect } from 'vitest';
import type { ActionSchema, Plan } from '@cogitator-ai/types';
import { createNeuroSymbolic } from '../orchestrator';
import { GraphQueryBuilder, MemoryGraphAdapter, variable } from '../knowledge-graph';
import { createAction } from '../planning';

const FAMILY = `
  parent(tom, bob).
  parent(bob, ann).
  grandparent(X, Z) :- parent(X, Y), parent(Y, Z).
`;

const switchOn: ActionSchema = {
  name: 'switch_on',
  parameters: [],
  preconditions: [],
  effects: [
    { type: 'assign', variable: 'light', value: true },
    { type: 'increment', variable: 'power', amount: 10 },
  ],
};

function lightPlan(actions = 0): Plan {
  return {
    id: 'p',
    initialState: { id: 's', variables: { power: 0 } },
    actions: Array.from({ length: actions }, () => createAction('switch_on', {})),
    goalConditions: [{ type: 'simple', variable: 'light', value: true }],
  };
}

async function peopleGraph(agentId = 'default') {
  const adapter = new MemoryGraphAdapter();
  const ids: string[] = [];
  for (const name of ['Alice', 'Bob', 'Carol']) {
    const node = await adapter.addNode({
      agentId,
      name,
      type: 'person',
      aliases: [],
      properties: {},
      confidence: 1,
      source: 'user',
    });
    if (!node.success) throw new Error(node.error);
    ids.push(node.data.id);
  }
  await adapter.addEdge({
    agentId,
    sourceNodeId: ids[0],
    targetNodeId: ids[1],
    type: 'knows',
    weight: 1,
    bidirectional: false,
    properties: {},
    confidence: 1,
    source: 'user',
  });
  return { adapter, ids };
}

const people = GraphQueryBuilder.select().where(variable('x'), 'a', 'person').build();

describe('logic', () => {
  it('answers a query over the loaded program, question mark or not', () => {
    const ns = createNeuroSymbolic();
    expect(ns.loadLogicProgram(FAMILY)).toEqual({ success: true, errors: [] });
    expect(ns.getLogicSolutions('grandparent(tom, X)?')).toBe('X = ann.');
    expect(ns.getLogicSolutions('grandparent(ann, tom)')).toBe('false.');
    expect(ns.queryLogic('parent(X, Y)', { maxSolutions: 1 }).data?.solutions).toHaveLength(1);
    expect(ns.proveLogic('grandparent(tom, ann)')).toMatchObject({ success: true, data: true });
    expect(ns.proveLogic('grandparent(ann, tom)')).toMatchObject({ success: false, data: false });
  });

  it('asserts values as terms: every string is an atom, a number must be finite', () => {
    const ns = createNeuroSymbolic();
    ns.assertFact('config', 'Big Name', [1, 2], true);
    expect(ns.getLogicSolutions('config(N, L, F)')).toBe("N = 'Big Name', L = [1, 2], F = true.");
    expect(() => ns.assertFact('bad', Infinity)).toThrow(/non-finite/);
  });

  it('gives the reason when a program or a query cannot be used', () => {
    const ns = createNeuroSymbolic({ config: { logic: { maxDepth: 10 } } });
    expect(ns.loadLogicProgram('not a program ###').errors[0]).toMatch(/line 1/);
    expect(ns.getLogicSolutions('p(')).toMatch(/^Error: Unexpected end of input/);
    ns.loadLogicProgram('loop :- loop.');
    expect(ns.queryLogic('loop')).toMatchObject({
      success: false,
      error: 'Search depth limit (10) reached',
    });
    expect(ns.getLogicSolutions('loop')).toBe('Error: Search depth limit (10) reached');
    expect(ns.getLogicSolutions('X = 1 ; loop')).toBe(
      'X = 1.\n% Search depth limit (10) reached, the answer may be incomplete'
    );
  });
});

describe('constraints', () => {
  it('tells a proof of unsatisfiability from an error', async () => {
    const ns = createNeuroSymbolic({ config: { constraints: { solver: 'simple-sat' } } });
    const problem = ns.createConstraintProblem('flags');
    const flag = problem.bool('flag');
    problem.assert(flag);
    expect(await ns.solve(problem.build())).toMatchObject({
      success: true,
      data: { status: 'sat', model: { assignments: { flag: true } } },
    });

    problem.assert(flag.not());
    expect(await ns.solve(problem.build())).toMatchObject({
      success: true,
      data: { status: 'unsat' },
    });

    const twice = {
      ...problem.build(),
      variables: [...problem.build().variables, ...problem.build().variables],
    };
    expect(await ns.solve(twice)).toMatchObject({
      success: false,
      error: expect.stringMatching(/Duplicate/),
    });
  });
});

describe('knowledge graph', () => {
  it('queries, asks and finds paths for its own agent only', async () => {
    const { adapter, ids } = await peopleGraph('mine');
    const mine = createNeuroSymbolic({ config: { knowledgeGraph: { adapter } }, agentId: 'mine' });
    expect(await mine.queryGraph(people)).toMatchObject({ success: true, data: { count: 3 } });
    const byBuilder = mine.createGraphQuery().where(variable('x'), 'a', 'person').build();
    expect((await mine.queryGraph(byBuilder)).data?.count).toBe(3);
    expect(await mine.askGraph('Who knows Bob?')).toMatchObject({ success: true });
    expect(await mine.findPath(ids[0], ids[1])).toMatchObject({ success: true });
    expect(await mine.findPath(ids[1], ids[2])).toMatchObject({ success: false });

    const other = createNeuroSymbolic({ graphAdapter: adapter, agentId: 'other' });
    expect((await other.queryGraph(people)).data?.count).toBe(0);
  });

  it('caps a query without a limit of its own', async () => {
    const { adapter } = await peopleGraph();
    const ns = createNeuroSymbolic({
      graphAdapter: adapter,
      config: { knowledgeGraph: { defaultQueryLimit: 1 } },
    });
    expect((await ns.queryGraph(people)).data?.count).toBe(1);
    expect((await ns.queryGraph({ ...people, limit: 2 })).data?.count).toBe(2);
  });

  it('answers with an error, never a throw, when it cannot work', async () => {
    const bare = createNeuroSymbolic();
    const missing = { success: false, error: 'Graph adapter not configured' };
    expect(await bare.queryGraph(people)).toMatchObject(missing);
    expect(await bare.askGraph('Who?')).toMatchObject(missing);
    expect(await bare.findPath('a', 'b')).toMatchObject({
      success: false,
      error: 'Reasoning engine not configured',
    });

    const { adapter, ids } = await peopleGraph();
    const broken = async () => {
      throw new Error('connection reset');
    };
    Object.assign(adapter, {
      queryNodes: broken,
      queryEdges: broken,
      getNodeByName: broken,
      findShortestPath: broken,
      getNode: broken,
      getNeighbors: broken,
    });
    const ns = createNeuroSymbolic({ graphAdapter: adapter });
    const failed = { success: false, error: 'connection reset' };
    expect(await ns.queryGraph(people)).toMatchObject(failed);
    expect(await ns.askGraph('Who knows Bob?')).toMatchObject(failed);
    expect(await ns.findPath(ids[0], ids[1])).toMatchObject(failed);
  });

  it('does not take questions when natural language is off', async () => {
    const { adapter } = await peopleGraph();
    const ns = createNeuroSymbolic({ graphAdapter: adapter });
    ns.updateConfig({ knowledgeGraph: { enableNaturalLanguage: false } });
    expect(await ns.askGraph('Who knows Bob?')).toMatchObject({
      success: false,
      error: 'Natural language graph queries are disabled',
    });
  });
});

describe('planning', () => {
  it('refuses a plan longer than maxPlanLength', () => {
    const ns = createNeuroSymbolic({ config: { planning: { maxPlanLength: 1 } } });
    ns.registerActions([switchOn]);
    expect(ns.validatePlan(lightPlan(1)).data?.valid).toBe(true);
    expect(ns.validatePlan(lightPlan(2)).data?.valid).toBe(false);
    expect(ns.repairPlan(lightPlan(2)).success).toBe(false);
    ns.updateConfig({ planning: { maxPlanLength: 2 } });
    expect(ns.repairPlan(lightPlan(2)).success).toBe(true);
  });

  it('repairs a plan, or says why not and keeps the suggestions', () => {
    const ns = createNeuroSymbolic();
    expect(ns.repairPlan(lightPlan())).toMatchObject({
      success: false,
      data: { success: false, suggestions: expect.any(Array) },
      error: expect.stringMatching(/Could not fully repair/),
    });
    ns.registerAction(switchOn);
    const repaired = ns.repairPlan(lightPlan());
    expect(repaired.success).toBe(true);
    expect(repaired.data?.repairedPlan?.actions.map((a) => a.schemaName)).toEqual(['switch_on']);
  });

  it('leaves a plan alone when repair is off', async () => {
    const ns = createNeuroSymbolic({ config: { planning: { enableRepair: false } } });
    ns.registerAction(switchOn);
    expect(ns.repairPlan(lightPlan())).toMatchObject({
      success: false,
      error: 'Plan repair is disabled',
    });
    const result = await ns.validateAndRepair(lightPlan());
    expect(result.success).toBe(false);
    expect(result.data).toMatchObject({ repair: undefined, finalPlan: { actions: [] } });
  });

  it('holds the repaired plan to the safety properties', async () => {
    const ns = createNeuroSymbolic();
    ns.registerAction(switchOn);
    ns.addSafetyProperty({
      id: 'power-cap',
      name: 'power stays below 5',
      type: 'invariant',
      condition: { type: 'comparison', variable: 'power', operator: 'lt', value: 5 },
    });
    ns.addSafetyProperty({
      id: 'power-floor',
      name: 'power is never negative',
      type: 'invariant',
      condition: { type: 'comparison', variable: 'power', operator: 'gte', value: 0 },
    });
    expect(ns.checkInvariants(lightPlan(0)).success).toBe(true);
    expect(ns.checkInvariants(lightPlan(1)).success).toBe(false);

    const unsafe = await ns.validateAndRepair(lightPlan());
    expect(unsafe.data?.finalPlan.actions).toHaveLength(1);
    expect(unsafe.data?.invariants?.[0].satisfied).toBe(false);
    expect(unsafe.success).toBe(false);

    ns.updateConfig({ planning: { verifyInvariants: false } });
    expect(await ns.validateAndRepair(lightPlan())).toMatchObject({
      success: true,
      data: { invariants: undefined },
    });
  });
});

describe('configuration', () => {
  it('fills in the documented defaults around what it is given', () => {
    expect(createNeuroSymbolic({ config: { logic: { maxDepth: 7 } } }).getConfig()).toEqual({
      logic: {
        maxDepth: 7,
        maxSolutions: 10,
        timeout: 5000,
        enableCut: true,
        enableNegation: true,
        traceExecution: false,
      },
      constraints: { timeout: 10000, solver: 'z3', enableOptimization: true, randomSeed: 42 },
      planning: { maxPlanLength: 100, enableRepair: true, verifyInvariants: true },
      knowledgeGraph: { enableNaturalLanguage: true, defaultQueryLimit: 100 },
    });
  });

  it('hands out a copy and applies an update to the next query', () => {
    const ns = createNeuroSymbolic();
    ns.loadLogicProgram('n(1). n(2).');
    ns.getConfig().logic.maxSolutions = 1;
    expect(ns.queryLogic('n(X)').data?.solutions).toHaveLength(2);
    ns.updateConfig({ logic: { maxSolutions: 1 }, constraints: { solver: 'simple-sat' } });
    expect(ns.queryLogic('n(X)').data?.solutions).toHaveLength(1);
    expect(ns.getConfig()).toMatchObject({
      logic: { maxSolutions: 1, maxDepth: 50 },
      constraints: { solver: 'simple-sat', timeout: 10000 },
    });
  });

  it('forgets facts and actions on reset, not the configuration', () => {
    const ns = createNeuroSymbolic({ config: { logic: { maxDepth: 7 } } });
    ns.loadLogicProgram(FAMILY);
    ns.registerAction(switchOn);
    ns.reset();
    expect(ns.proveLogic('parent(tom, bob)').data).toBe(false);
    expect(ns.getRegisteredActions()).toEqual([]);
    expect(ns.validatePlan(lightPlan(1)).data?.valid).toBe(false);
    expect(ns.getConfig().logic.maxDepth).toBe(7);

    ns.loadLogicProgram(FAMILY);
    ns.registerAction(switchOn);
    ns.clearKnowledgeBase();
    expect(ns.proveLogic('parent(tom, bob)').data).toBe(false);
    expect(ns.getRegisteredActions()).toHaveLength(1);
  });
});
