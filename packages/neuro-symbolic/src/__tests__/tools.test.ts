import { describe, it, expect } from 'vitest';
import type { ToolContext } from '@cogitator-ai/types';
import { MemoryGraphAdapter } from '../knowledge-graph';
import { createNeuroSymbolic } from '../orchestrator';
import { createNeuroSymbolicTools } from '../tools';
import { newEdge, unwrap } from './graph-fixture';

const as = (agentId = 'caller'): ToolContext => ({
  agentId,
  runId: 'run-1',
  signal: new AbortController().signal,
});

describe('logic tools', () => {
  it('load a program, add clauses and answer queries', async () => {
    const tools = createNeuroSymbolicTools();
    expect(await tools.loadProgram.execute({ program: 'pair(1, a). pair(2, b).' }, as())).toEqual({
      success: true,
      errors: [],
      knowledgeBaseStats: { factCount: 2, ruleCount: 0, predicateCount: 1 },
    });
    expect(
      await tools.assertFact.execute({ clause: 'swap(X, Y) :- pair(Y, X). ' }, as())
    ).toMatchObject({
      success: true,
      knowledgeBaseStats: { factCount: 2, ruleCount: 1, predicateCount: 2 },
    });
    expect(await tools.queryLogic.execute({ query: 'swap(X, _)' }, as())).toMatchObject({
      success: true,
      solutionCount: 2,
      solutions: [{ X: 'a' }, { X: 'b' }],
      formatted: 'X = a ;\nX = b.',
    });
    expect(
      await tools.queryLogic.execute({ query: 'pair(X, Y)', maxSolutions: 1 }, as())
    ).toMatchObject({ solutions: [{ X: '1', Y: 'a' }] });
  });

  it('replace the knowledge base only when asked to', async () => {
    const tools = createNeuroSymbolicTools();
    await tools.loadProgram.execute({ program: 'old(1).' }, as());
    await tools.loadProgram.execute({ program: 'new(1).' }, as());
    expect(await tools.queryLogic.execute({ query: 'old(1)' }, as())).toMatchObject({
      success: true,
    });
    await tools.loadProgram.execute({ program: 'new(2).', clearExisting: true }, as());
    expect(tools.instance.getKnowledgeBase().getPredicates()).toEqual(['new/1']);
    expect(await tools.queryLogic.execute({ query: 'old(1)' }, as())).toMatchObject({
      success: true,
      solutionCount: 0,
      solutions: [],
      formatted: 'false.',
    });
  });

  it('say when a search was cut off', async () => {
    const tools = createNeuroSymbolicTools();
    await tools.loadProgram.execute({ program: 'n(0). n(X) :- n(Y), X is Y + 1.' }, as());
    expect(await tools.queryLogic.execute({ query: 'findall(X, n(X), L)' }, as())).toMatchObject({
      success: true,
      note: expect.stringMatching(/may be incomplete/),
    });
  });

  it('say what is wrong with a clause or a query', async () => {
    const tools = createNeuroSymbolicTools();
    expect(await tools.assertFact.execute({ clause: 'likes(a, b)' }, as())).toMatchObject({
      success: false,
      errors: [expect.stringMatching(/must end with a period/)],
    });
    expect(await tools.assertFact.execute({ clause: 'likes(a b).' }, as())).toMatchObject({
      success: false,
      errors: [expect.stringMatching(/line 1/)],
    });
    expect(await tools.queryLogic.execute({ query: 'likes(' }, as())).toMatchObject({
      success: false,
      error: expect.stringMatching(/Unexpected end of input/),
    });
  });
});

describe('solve_constraints', () => {
  const { solveConstraints } = createNeuroSymbolicTools({
    config: { constraints: { solver: 'simple-sat' } },
  });
  const bool = (name: string) => ({ name, type: 'bool' as const });
  const int = (name: string, min?: number, max?: number) => ({
    name,
    type: 'int' as const,
    min,
    max,
  });

  it('finds the optimum for the variables it is given', async () => {
    expect(
      await solveConstraints.execute(
        {
          variables: [int('x', 0, 9), int('y', 0, 9)],
          constraints: [
            { left: 'x', op: 'lt', right: 'y' },
            { left: ' y ', op: 'lte', right: '7' },
            { left: 'x', op: 'neq', right: '6' },
          ],
          objective: { type: 'maximize', variable: 'x' },
        },
        as()
      )
    ).toMatchObject({ status: 'sat', satisfiable: true, model: { x: 5 }, objectiveValue: 5 });
    expect(
      await solveConstraints.execute(
        {
          variables: [int('x')],
          constraints: [
            { left: 'x', op: 'gt', right: '2' },
            { left: 'x', op: 'gte', right: '3' },
          ],
          objective: { type: 'minimize', variable: 'x' },
        },
        as()
      )
    ).toMatchObject({ status: 'sat', model: { x: 3 } });
  });

  it('knows reals, negative numbers and the least value', async () => {
    const real = { name: 'r', type: 'real' as const, min: -2, max: -1 };
    const result = await createNeuroSymbolicTools().solveConstraints.execute(
      {
        variables: [real, int('n', -5, 5)],
        constraints: [
          { left: 'r', op: 'gt', right: '-1.5' },
          { left: 'n', op: 'neq', right: '-5' },
        ],
        objective: { type: 'minimize', variable: 'n' },
      },
      as()
    );
    expect(result).toMatchObject({ status: 'sat', model: { n: -4 } });
    const { r } = (result as unknown as { model: { r: number } }).model;
    expect(r).toBeGreaterThan(-1.5);
    expect(r).toBeLessThanOrEqual(-1);
  });

  it.each([
    [{ left: 'p', op: 'eq', right: 'true' }, true],
    [{ left: 'p', op: 'eq', right: 'false' }, false],
    [{ left: 'p', op: 'and', right: 'q' }, false],
    [{ left: 'p', op: 'or', right: 'q' }, true],
    [{ left: 'p', op: 'implies', right: 'q' }, false],
    [{ left: 'q', op: 'implies', right: 'p' }, true],
  ] as const)('with p true and q false %j is %s', async (constraint, holds) => {
    expect(
      await solveConstraints.execute(
        {
          variables: [bool('p'), bool('q')],
          constraints: [
            { left: 'p', op: 'neq', right: 'q' },
            { left: 'p', op: 'or', right: 'false' },
            constraint,
          ],
        },
        as()
      )
    ).toMatchObject(
      holds ? { status: 'sat', satisfiable: true } : { status: 'unsat', satisfiable: false }
    );
  });

  it('gives a number without bounds the range 0 to 100', async () => {
    const outside = (right: string, op: 'lt' | 'gt') =>
      solveConstraints.execute(
        { variables: [int('x')], constraints: [{ left: 'x', op, right }] },
        as()
      );
    expect(await outside('0', 'lt')).toMatchObject({ status: 'unsat' });
    expect(await outside('100', 'gt')).toMatchObject({ status: 'unsat' });
  });

  it('does not pass "no answer" off as an answer', async () => {
    const tools = createNeuroSymbolicTools({
      config: { constraints: { solver: 'simple-sat', timeout: -1 } },
    });
    expect(
      await tools.solveConstraints.execute({ variables: [bool('p')], constraints: [] }, as())
    ).toMatchObject({ status: 'timeout', satisfiable: null });
  });

  it.each([
    [
      'a name declared twice',
      { variables: [int('x'), bool('x')], constraints: [] },
      /already declared/,
    ],
    [
      'an operand nobody declared',
      { variables: [int('x')], constraints: [{ left: 'x', op: 'eq' as const, right: 'ghost' }] },
      /Unknown operand 'ghost'/,
    ],
    [
      'an empty operand',
      { variables: [int('x')], constraints: [{ left: 'x', op: 'eq' as const, right: ' ' }] },
      /Unknown operand ''/,
    ],
    [
      'an objective nobody declared',
      {
        variables: [int('x')],
        constraints: [],
        objective: { type: 'maximize' as const, variable: 'y' },
      },
      /Objective variable 'y'/,
    ],
  ])('refuses %s', async (_what, input, message) => {
    expect(await solveConstraints.execute(input, as())).toMatchObject({
      status: 'error',
      error: expect.stringMatching(message),
    });
  });
});

describe('planning tools', () => {
  async function doorTools() {
    const tools = createNeuroSymbolicTools();
    await tools.registerAction.execute(
      {
        name: 'unlock',
        parameters: [],
        preconditions: [],
        effects: [{ variable: 'unlocked', value: true }],
      },
      as()
    );
    const registered = await tools.registerAction.execute(
      {
        name: 'open',
        parameters: [
          { name: 'speed', type: 'number' },
          { name: 'note', type: 'string', required: false },
        ],
        preconditions: [{ variable: 'unlocked', value: true }],
        effects: [{ variable: 'open', value: true }],
      },
      as()
    );
    expect(registered).toEqual({
      success: true,
      registeredAction: 'open',
      totalActions: 2,
      actionNames: ['unlock', 'open'],
    });
    return tools;
  }

  const plan = (...names: string[]) => ({
    plan: {
      actions: names.map((name) => ({
        name,
        parameters: name === 'open' ? { speed: 1 } : ({} as Record<string, unknown>),
      })),
      initialState: {},
      goals: ['open'],
    },
  });

  it('accept a plan that reaches its goals', async () => {
    const tools = await doorTools();
    expect(await tools.validatePlan.execute(plan('unlock', 'open'), as())).toMatchObject({
      valid: true,
      errors: [],
      unsatisfiedGoals: [],
      stateCount: 3,
    });
  });

  it('name the step and the reason when a plan fails', async () => {
    const tools = await doorTools();
    expect(await tools.validatePlan.execute(plan('open'), as())).toMatchObject({
      valid: false,
      errors: expect.arrayContaining([
        expect.objectContaining({ action: 'open', actionIndex: 0, message: expect.any(String) }),
      ]),
    });
    const missing = plan('unlock', 'open');
    missing.plan.actions[1].parameters = {};
    expect(await tools.validatePlan.execute(missing, as())).toMatchObject({
      valid: false,
      errors: expect.arrayContaining([
        expect.objectContaining({ message: expect.stringMatching(/speed/) }),
      ]),
    });
  });

  it('repair a plan that misses a step', async () => {
    const tools = await doorTools();
    expect(await tools.repairPlan.execute(plan('open'), as())).toMatchObject({
      success: true,
      repairedPlan: {
        actions: [
          { name: 'unlock', parameters: {} },
          { name: 'open', parameters: { speed: 1 } },
        ],
      },
      suggestions: expect.arrayContaining([
        expect.objectContaining({ action: { name: 'unlock', parameters: {} } }),
      ]),
    });
  });

  it('do not repair when the instance forbids it', async () => {
    const tools = createNeuroSymbolicTools({ config: { planning: { enableRepair: false } } });
    expect(await tools.repairPlan.execute(plan('open'), as())).toEqual({
      success: false,
      error: 'Plan repair is disabled',
    });
  });
});

describe('graph tools', () => {
  function graphTools(options: { agentId?: string } = {}) {
    const adapter = new MemoryGraphAdapter();
    const tools = createNeuroSymbolicTools({ graphAdapter: adapter, ...options });
    return {
      adapter,
      add: (name: string, agentId?: string) =>
        tools.addGraphNode!.execute({ name, type: 'person' }, as(agentId)),
      link: (sourceNode: string, targetNode: string, agentId?: string) =>
        tools.addGraphEdge!.execute(
          { sourceNode, targetNode, type: 'knows', label: 'met' },
          as(agentId)
        ),
      path: (startNode: string, endNode: string, agentId?: string, maxHops?: number) =>
        tools.findPath!.execute({ startNode, endNode, maxHops }, as(agentId)),
      query: (
        input: Parameters<NonNullable<typeof tools.queryGraph>['execute']>[0],
        agentId?: string
      ) => tools.queryGraph!.execute(input, as(agentId)),
    };
  }

  it('exist only with a graph', () => {
    const names = (options = {}) => createNeuroSymbolicTools(options).all.map((t) => t.name);
    const base = [
      'query_logic',
      'assert_fact',
      'load_logic_program',
      'solve_constraints',
      'validate_plan',
      'repair_plan',
      'register_action',
    ];
    expect(names()).toEqual(base);
    const instance = createNeuroSymbolic({ graphAdapter: new MemoryGraphAdapter() });
    expect(names({ instance })).toEqual([
      ...base,
      'find_graph_path',
      'query_graph',
      'add_graph_node',
      'add_graph_edge',
    ]);
  });

  it.each([
    ['find_graph_path', { startNode: 'a', endNode: 'b' }, { maxHops: 10 }, { maxHops: 11 }],
    ['find_graph_path', { startNode: 'a', endNode: 'b' }, { maxHops: 1 }, { maxHops: 0 }],
    ['query_graph', {}, { limit: 100 }, { limit: 101 }],
    ['query_graph', {}, { limit: 1 }, { limit: 0 }],
    ['query_graph', {}, { namePattern: 'a'.repeat(200) }, { namePattern: 'a'.repeat(201) }],
    ['query_logic', { query: 'p' }, { maxSolutions: 100 }, { maxSolutions: 101 }],
    ['query_logic', { query: 'p' }, { maxSolutions: 1 }, { maxSolutions: 0 }],
    [
      'add_graph_edge',
      { sourceNode: 'a', targetNode: 'b', type: 'knows' },
      { weight: 1 },
      { weight: 1.1 },
    ],
    [
      'add_graph_edge',
      { sourceNode: 'a', targetNode: 'b', type: 'knows' },
      { weight: 0 },
      { weight: -0.1 },
    ],
  ])('%s with %j takes %j and refuses %j', (name, base, allowed, refused) => {
    const tools = createNeuroSymbolicTools({ graphAdapter: new MemoryGraphAdapter() });
    const { parameters } = tools.all.find((tool) => tool.name === name)!;
    expect(parameters.safeParse({ ...base, ...allowed }).success).toBe(true);
    expect(parameters.safeParse({ ...base, ...refused }).success).toBe(false);
  });

  it('fill in what a new node and a new edge leave out', async () => {
    const { adapter, add, link } = graphTools();
    expect(await add('Alice')).toMatchObject({ success: true });
    await add('Bob');
    await link('Alice', 'Bob');
    expect(unwrap(await adapter.getNodeByName('caller', 'Alice'))).toMatchObject({
      aliases: [],
      properties: {},
    });
    expect(unwrap(await adapter.queryEdges({ agentId: 'caller' }))).toMatchObject([
      { weight: 1, bidirectional: false },
    ]);
  });

  it('build a graph and find a path by name', async () => {
    const { add, link, path } = graphTools();
    for (const name of ['Alice', 'Bob', 'Carol']) await add(name);
    expect(await link('Alice', 'Bob')).toMatchObject({
      success: true,
      from: 'Alice',
      to: 'Bob',
      type: 'knows',
    });
    await link('Bob', 'Carol');

    expect(await path('Alice', 'Carol')).toMatchObject({
      found: true,
      pathLength: 2,
      nodes: [{ name: 'Alice' }, { name: 'Bob' }, { name: 'Carol' }],
      pathDescription: 'Alice -[knows: met]-> Bob -[knows: met]-> Carol',
    });
    expect(await path('Alice', 'Carol', undefined, 1)).toEqual({
      found: false,
      message: 'No path found from "Alice" to "Carol" within 1 hops',
    });
    expect(await path('Carol', 'Alice')).toMatchObject({ found: false });
  });

  it('list nodes with their relations in both directions', async () => {
    const { add, link, query } = graphTools();
    for (const name of ['Alice', 'Bob', 'Carol']) await add(name);
    await link('Alice', 'Bob');
    await link('Bob', 'Carol');

    expect(await query({ namePattern: '^Bob$', includeEdges: true })).toMatchObject({
      success: true,
      count: 1,
      nodes: [
        {
          name: 'Bob',
          edges: expect.arrayContaining([
            { direction: 'incoming', type: 'knows', targetNode: 'Alice' },
            { direction: 'outgoing', type: 'knows', targetNode: 'Carol' },
          ]),
        },
      ],
    });
    expect(await query({ nodeTypes: ['event'] })).toMatchObject({ count: 0 });
    expect(await query({ nodeTypes: [] })).toMatchObject({ count: 3 });
    expect(await query({ limit: 2 })).toMatchObject({ count: 2 });
  });

  it('do not name a neighbor that belongs to another agent', async () => {
    const { adapter, add, query } = graphTools();
    const mine = (await add('Alice', 'one')) as { nodeId: string };
    const foreign = (await add('Spy', 'two')) as { nodeId: string };
    unwrap(await adapter.addEdge(newEdge(mine.nodeId, foreign.nodeId, { agentId: 'one' })));
    expect(await query({ includeEdges: true }, 'one')).toMatchObject({
      nodes: [{ name: 'Alice', edges: [] }],
    });
  });

  it('keep the graphs of two agents apart, by name and by id', async () => {
    const { add, link, path, query } = graphTools();
    const mine = await add('Alice', 'one');
    await add('Bob', 'one');
    await add('Bob', 'two');
    await link('Alice', 'Bob', 'one');
    const id = (mine as { nodeId: string }).nodeId;

    expect(await query({}, 'two')).toMatchObject({ count: 1, nodes: [{ name: 'Bob' }] });
    for (const alice of ['Alice', id]) {
      expect(await path(alice, 'Bob', 'one')).toMatchObject({ found: true });
      expect(await path(alice, 'Bob', 'two')).toEqual({
        found: false,
        error: `Start node "${alice}" not found`,
      });
      expect(await path('Bob', alice, 'two')).toEqual({
        found: false,
        error: `End node "${alice}" not found`,
      });
      expect(await link(alice, 'Bob', 'two')).toEqual({
        success: false,
        error: `Source node "${alice}" not found`,
      });
      expect(await link('Bob', alice, 'two')).toEqual({
        success: false,
        error: `Target node "${alice}" not found`,
      });
    }
  });

  it('share one graph when an agent id is configured', async () => {
    const { add, query } = graphTools({ agentId: 'kb' });
    await add('Alice', 'one');
    expect(await query({}, 'two')).toMatchObject({ count: 1 });
  });

  it('report the error of the graph', async () => {
    const { adapter, add, link, path, query } = graphTools();
    await add('Alice');
    await add('Bob');
    const down = async () => ({ success: false as const, error: 'graph is down' });
    Object.assign(adapter, {
      addNode: down,
      addEdge: down,
      queryNodes: down,
      findShortestPath: down,
    });
    const failed = { success: false, error: 'graph is down' };
    expect(await add('Carol')).toEqual(failed);
    expect(await link('Alice', 'Bob')).toEqual(failed);
    expect(await query({})).toEqual(failed);
    expect(await path('Alice', 'Bob')).toEqual({ found: false, error: 'graph is down' });
  });
});
