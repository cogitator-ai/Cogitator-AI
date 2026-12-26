import { describe, it, expect } from 'vitest';
import type { ActionSchema, Effect, Plan, PlanState, Precondition } from '@cogitator-ai/types';
import {
  ActionRegistry,
  ActionSchemaBuilder,
  PlanValidator,
  applyAction,
  createAction,
  evaluatePrecondition,
  formatValidationResult,
  schemaToString,
  simulatePlan,
  validatePlan,
} from '../planning';

const state = (variables: Record<string, unknown>): PlanState => ({ id: 's', variables });

const compare = (
  variable: string,
  operator: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in',
  value: unknown
): Precondition => ({ type: 'comparison', variable, operator, value });

const is = (variable: string, value: unknown): Precondition => ({
  type: 'simple',
  variable,
  value,
});

const set = (variable: string, value: unknown): Effect => ({ type: 'assign', variable, value });

const schema = (
  name: string,
  preconditions: Precondition[],
  effects: Effect[],
  parameters: ActionSchema['parameters'] = []
): ActionSchema => ({ name, parameters, preconditions, effects });

function registryOf(...schemas: ActionSchema[]): ActionRegistry {
  const registry = new ActionRegistry();
  schemas.forEach((s) => registry.register(s));
  return registry;
}

const text = (name: string, required = true) => ({ name, type: 'string', required });

const robot = registryOf(
  schema('move', [is('at', '?from')], [set('at', '?to')], [text('from'), text('to')]),
  schema(
    'pickup',
    [is('at', '?loc'), is('holding', null)],
    [set('holding', '?obj')],
    [text('obj'), text('loc')]
  ),
  schema('drop', [compare('holding', 'neq', null)], [set('holding', null)], [text('note', false)])
);

const plan = (over: Partial<Plan>): Plan => ({
  id: 'p',
  initialState: state({ at: 'A', holding: null }),
  actions: [],
  goalConditions: [],
  ...over,
});

describe('preconditions', () => {
  const world = state({
    n: 5,
    word: '5',
    none: null,
    nan: NaN,
    zero: 0,
    single: { min: 2, max: 2 },
    words: { min: 'a', max: 'b' },
    half: { min: 1 },
    tags: ['a', 'b'],
    pos: { x: 1, y: { z: 2 } },
    day: new Date(0),
    range: { min: 0.5, max: 3 },
    inverted: { min: 5, max: 1 },
    open: { min: 0, max: Infinity },
    empty: [],
    bound: 42,
  });

  it.each<[Precondition, boolean]>([
    [is('n', 5), true],
    [is('n', '5'), false],
    [is('none', null), true],
    [is('missing', undefined), true],
    [is('none', undefined), false],
    [is('tags', ['a', 'b']), true],
    [is('tags', ['b', 'a']), false],
    [is('tags', ['a']), false],
    [is('tags', ['a', 'c']), false],
    [is('tags', ['a', 'b', 'c']), false],
    [is('tags', 'a,b'), false],
    [is('tags', null), false],
    [is('none', {}), false],
    [is('nan', NaN), true],
    [is('zero', -0), true],
    [is('tags', { 0: 'a', 1: 'b' }), false],
    [is('pos', { y: { z: 2 }, x: 1 }), true],
    [is('pos', { x: 1, y: { z: 3 } }), false],
    [is('pos', { x: 1 }), false],
    [is('pos', { x: 1, y: { z: 2 }, w: 3 }), false],
    [is('pos', { x: 1, q: { z: 2 } }), false],
    [is('day', new Date(0)), true],
    [is('day', new Date(1)), false],
    [is('day', {}), false],
    [is('n', '?five'), true],
    [is('?five', 5), true],
    [compare('n', 'eq', 5), true],
    [compare('n', 'neq', 5), false],
    [compare('n', 'gt', 5), false],
    [compare('n', 'gt', 4), true],
    [compare('n', 'gte', 5), true],
    [compare('n', 'gte', 6), false],
    [compare('n', 'lt', 5), false],
    [compare('n', 'lt', 6), true],
    [compare('n', 'lte', 5), true],
    [compare('n', 'lte', 4), false],
    [compare('word', 'gt', 1), false],
    [compare('none', 'lte', 1), false],
    [compare('n', 'lt', '9'), false],
    [compare('pos', 'in', [{ x: 1, y: { z: 2 } }]), true],
    [compare('n', 'in', [1, 2]), false],
    [compare('word', 'in', '456'), false],
    [{ type: 'and', conditions: [is('n', 5), is('none', null)] }, true],
    [{ type: 'and', conditions: [is('n', 5), is('n', 6)] }, false],
    [{ type: 'or', conditions: [is('n', 6), is('n', 5)] }, true],
    [{ type: 'or', conditions: [is('n', 6), is('n', 7)] }, false],
    [{ type: 'not', condition: is('n', 6) }, true],
    [{ type: 'not', condition: is('n', 5) }, false],
    [{ type: 'exists', variable: 't', domain: 'tags', condition: is('t', 'b') }, true],
    [{ type: 'exists', variable: 't', domain: 'tags', condition: is('t', 'c') }, false],
    [{ type: 'exists', variable: 't', domain: 'empty', condition: is('n', 5) }, false],
    [{ type: 'exists', variable: 'i', domain: 'range', condition: is('i', 3) }, true],
    [{ type: 'exists', variable: 'i', domain: 'range', condition: compare('i', 'lt', 1) }, false],
    [{ type: 'exists', variable: 'i', domain: 'range', condition: compare('i', 'gt', 3) }, false],
    [{ type: 'exists', variable: 'i', domain: 'inverted', condition: is('n', 5) }, false],
    [{ type: 'exists', variable: 'i', domain: 'single', condition: is('i', 2) }, true],
    [{ type: 'exists', variable: 'i', domain: 'words', condition: is('n', 5) }, false],
    [{ type: 'exists', variable: 'i', domain: 'half', condition: is('n', 5) }, false],
    [{ type: 'exists', variable: 'i', domain: 'open', condition: is('n', 5) }, false],
    [{ type: 'exists', variable: 'i', domain: 'missing', condition: is('n', 5) }, false],
    [
      { type: 'forall', variable: 't', domain: 'tags', condition: compare('t', 'in', ['a', 'b']) },
      true,
    ],
    [{ type: 'forall', variable: 't', domain: 'tags', condition: is('t', 'a') }, false],
    [{ type: 'forall', variable: 't', domain: 'empty', condition: is('n', 6) }, true],
  ])('%j is %s', (condition, holds) => {
    expect(evaluatePrecondition(condition, world, { five: 5 })).toBe(holds);
  });

  it('look at every value of a long range, and refuse one without end in sight', () => {
    const upTo = (max: number, condition: Precondition, type: 'exists' | 'forall') =>
      evaluatePrecondition(
        { type, variable: 'i', domain: 'long', condition },
        state({ long: { min: 1, max } })
      );
    expect(upTo(5000, compare('i', 'lt', 5000), 'forall')).toBe(false);
    expect(upTo(5000, compare('i', 'lte', 5000), 'forall')).toBe(true);
    expect(upTo(5000, is('i', 5000), 'exists')).toBe(true);
    expect(() => upTo(1e12, is('i', 1), 'exists')).toThrow(/long has 1000000000000 values/);
  });

  it.each([
    [1e20, 1e20],
    [2 ** 53, 2 ** 53 + 4],
    [-(2 ** 53) - 4, -(2 ** 53)],
  ])(
    'come to the end of a range of numbers too large to count one by one: %d to %d',
    (min, max) => {
      const over = (type: 'exists' | 'forall', condition: Precondition) =>
        evaluatePrecondition(
          { type, variable: 'i', domain: 'large', condition },
          state({ large: { min, max } })
        );
      expect(over('forall', compare('i', 'gte', min))).toBe(true);
      expect(over('exists', is('i', max))).toBe(true);
      expect(over('exists', compare('i', 'gt', max))).toBe(false);
    }
  );

  it('do not leak the bound variable of a quantifier', () => {
    const inside: Precondition = {
      type: 'forall',
      variable: 'bound',
      domain: 'tags',
      condition: compare('bound', 'neq', 42),
    };
    expect(evaluatePrecondition(inside, world)).toBe(true);
    expect(world.variables.bound).toBe(42);
  });
});

describe('effects', () => {
  it('change a copy of the state', () => {
    const before = state({ keep: 1, count: 5, gone: true });
    const action = createAction('act', { target: 'slot', value: 'box' });
    const after = applyAction(
      action,
      before,
      schema(
        'act',
        [],
        [
          set('?target', '?value'),
          { type: 'increment', variable: 'count', amount: 2 },
          { type: 'decrement', variable: 'count', amount: 4 },
          { type: 'increment', variable: 'fresh', amount: 1 },
          { type: 'decrement', variable: 'debt', amount: 1 },
          { type: 'delete', variable: 'gone' },
        ]
      )
    );
    expect(after.variables).toEqual({ keep: 1, slot: 'box', count: 3, fresh: 1, debt: -1 });
    expect(after.id).not.toBe(before.id);
    expect(before.variables).toEqual({ keep: 1, count: 5, gone: true });
  });

  it('read conditions from the state before the action', () => {
    const toggle = schema(
      'toggle',
      [],
      [
        set('light', true),
        {
          type: 'conditional',
          condition: is('light', false),
          thenEffects: [
            { type: 'increment', variable: 'switches', amount: 1 },
            {
              type: 'conditional',
              condition: is('light', false),
              thenEffects: [set('nested', true)],
            },
          ],
          elseEffects: [set('already', true)],
        },
      ]
    );
    const act = createAction('toggle', {});
    expect(applyAction(act, state({ light: false, switches: 0 }), toggle).variables).toEqual({
      light: true,
      switches: 1,
      nested: true,
    });
    expect(applyAction(act, state({ light: true }), toggle).variables).toEqual({
      light: true,
      already: true,
    });
  });
});

describe('plan validation', () => {
  const delivery = [
    createAction('move', { from: 'A', to: 'B' }),
    createAction('pickup', { obj: 'box', loc: 'B' }),
    createAction('move', { from: 'B', to: 'C' }),
    createAction('drop', {}),
  ];

  it('accepts a plan that reaches its goals and shows every state on the way', () => {
    const result = validatePlan(
      plan({ actions: delivery, goalConditions: [is('at', 'C'), is('holding', null)] }),
      robot
    );
    expect(result).toMatchObject({ valid: true, errors: [], warnings: [], unsatisfiedGoals: [] });
    expect(result.satisfiedGoals).toEqual(['at = "C"', 'holding = null']);
    expect(result.stateTrace.map((s) => [s.variables.at, s.variables.holding])).toEqual([
      ['A', null],
      ['B', null],
      ['B', 'box'],
      ['C', 'box'],
      ['C', null],
    ]);
  });

  it('names every step that cannot run and goes on from the last good state', () => {
    const result = validatePlan(
      plan({
        actions: [
          createAction('fly', {}),
          createAction('move', { from: 'A' }),
          createAction('drop', { note: 'x', speed: 3 }),
          createAction('pickup', { obj: 'box', loc: 'B' }),
          createAction('move', { from: 'A', to: 'B' }),
        ],
        goalConditions: [is('at', 'B'), is('holding', 'box')],
      }),
      robot
    );
    expect(result.valid).toBe(false);
    expect(result.errors.map((e) => [e.type, e.actionIndex, e.message])).toEqual([
      ['undefined_action', 0, 'Unknown action schema: fly'],
      ['missing_parameter', 1, 'Missing required parameter: to'],
      ['invalid_parameter', 2, 'Unknown parameter: speed'],
      ['precondition_violated', 3, 'Precondition not satisfied: at = "?loc"'],
      ['goal_unreachable', undefined, 'Goal not satisfied: holding = "box"'],
    ]);
    expect(result.satisfiedGoals).toEqual(['at = "B"']);
    expect(result.stateTrace).toHaveLength(2);

    expect(result.unsatisfiedGoals).toEqual(['holding = "box"']);
    expect(formatValidationResult(result)).toBe(
      [
        'Validation FAILED',
        '',
        'Errors (5):',
        '  ✗ undefined_action [action 0]: Unknown action schema: fly',
        '  ✗ missing_parameter [action 1]: Missing required parameter: to',
        '  ✗ invalid_parameter [action 2]: Unknown parameter: speed',
        '  ✗ precondition_violated [action 3]: Precondition not satisfied: at = "?loc"',
        '  ✗ goal_unreachable: Goal not satisfied: holding = "box"',
        '',
        'Satisfied goals:',
        '  ✓ at = "B"',
        'Unsatisfied goals:',
        '  ✗ holding = "box"',
      ].join('\n')
    );
  });

  it('refuses the step over the limit and allows the last one within it', () => {
    const long = plan({ actions: delivery });
    expect(validatePlan(long, robot, { maxSteps: 4 }).valid).toBe(true);
    const cut = validatePlan(long, robot, { maxSteps: 3 });
    expect(cut.errors.map((e) => e.message)).toEqual(['Plan exceeds maximum steps (3)']);
    expect(cut.stateTrace).toHaveLength(4);
  });

  it('checks only what it is asked to', () => {
    const broken = plan({
      actions: [createAction('drop', {}), createAction('drop', {})],
      goalConditions: [is('at', 'Z')],
    });
    const result = validatePlan(broken, robot, {
      checkPreconditions: false,
      checkGoals: false,
      detectRedundancy: false,
    });
    expect(result).toMatchObject({ valid: true, warnings: [], unsatisfiedGoals: [] });
  });

  it('warns about a step that changes nothing, by its place in the plan', () => {
    const result = validatePlan(
      plan({
        actions: [
          createAction('fly', {}),
          createAction('move', { from: 'A', to: 'B' }),
          createAction('move', { from: 'B', to: 'B' }),
        ],
      }),
      robot
    );
    expect(result.warnings).toEqual([
      { type: 'redundant_action', actionIndex: 2, message: 'Action move has no effect' },
    ]);
    expect(formatValidationResult({ ...result, valid: true, errors: [] })).toBe(
      [
        'Validation PASSED',
        '',
        'Warnings (1):',
        '  ⚠ redundant_action [action 2]: Action move has no effect',
        '',
      ].join('\n')
    );
  });
});

describe('a parameter that is left out', () => {
  const speed = { name: 'speed', type: 'number', required: false, default: 5 };
  const go = registryOf(
    schema('go', [compare('limit', 'gte', '?speed')], [set('speed', '?speed')], [speed])
  );
  const trip = (parameters: Record<string, unknown>) =>
    plan({
      initialState: state({ limit: 5 }),
      actions: [createAction('go', parameters)],
      goalConditions: [is('speed', 5)],
    });

  it('has its default in conditions and effects', () => {
    expect(simulatePlan(trip({}), go)).toMatchObject({
      success: true,
      finalState: { variables: { speed: 5 } },
    });
    expect(validatePlan(trip({}), go).valid).toBe(true);
    expect(validatePlan(trip({ speed: 9 }), go).valid).toBe(false);
  });
});

describe('simulatePlan', () => {
  it('needs every precondition and every goal', () => {
    const take = createAction('pickup', { obj: 'box', loc: 'A' });
    const simulate = (holding: unknown, ...goals: Precondition[]) =>
      simulatePlan(
        plan({ initialState: state({ at: 'A', holding }), actions: [take], goalConditions: goals }),
        robot
      ).success;
    expect(simulate(null, is('at', 'A'), is('holding', 'box'))).toBe(true);
    expect(simulate('cup', is('at', 'A'))).toBe(false);
    expect(simulate(null, is('at', 'A'), is('holding', 'cup'))).toBe(false);
  });

  it('stops where the plan stops working', () => {
    const go = createAction('move', { from: 'A', to: 'B' });
    const goal = [is('at', 'B')];
    expect(simulatePlan(plan({ actions: [go], goalConditions: goal }), robot).success).toBe(true);
    expect(simulatePlan(plan({ goalConditions: goal }), robot).success).toBe(false);
    for (const bad of [go, createAction('fly', {})]) {
      const result = simulatePlan(plan({ actions: [go, bad, go], goalConditions: goal }), robot);
      expect(result).toMatchObject({ success: false, finalState: { variables: { at: 'B' } } });
      expect(result.stateTrace).toHaveLength(2);
    }
  });
});

describe('dependencies between actions', () => {
  const on = (variable: string) => is(variable, true);
  const step = (name: string, reads: string[], writes: string[]) =>
    schema(
      name,
      reads.map(on),
      writes.map((v) => set(v, true))
    );

  function analyze(schemas: ActionSchema[], ...actions: Array<[string, Record<string, unknown>?]>) {
    const steps = actions.map(([name, parameters], i) =>
      createAction(name, parameters ?? {}, `${name}${i}`)
    );
    const subject = plan({ initialState: state({}), actions: steps });
    const validator = new PlanValidator(registryOf(...schemas));
    return { ...validator.analyzeDependencies(subject), result: validator.validate(subject) };
  }

  const links = (
    edges: Array<{ fromAction: string; toAction: string; type: string; variable?: string }>
  ) => edges.map((e) => `${e.fromAction} ${e.type} ${e.toAction} ${e.variable}`);

  it('link a reader to the closest writer before it', () => {
    const { edges } = analyze(
      [step('w', [], ['x']), step('v', [], ['y']), step('r', ['x', 'y', 'x'], ['x'])],
      ['w'],
      ['w'],
      ['v'],
      ['r'],
      ['w']
    );
    expect(links(edges)).toEqual(['w1 causal r3 x', 'v2 causal r3 y']);
  });

  it('see through parameters, branches and quantifiers', () => {
    const mark = schema('mark', [], [set('?flag', true)], [text('flag')]);
    const maybe = schema(
      'maybe',
      [],
      [
        {
          type: 'conditional',
          condition: on('c'),
          thenEffects: [set('a', true)],
          elseEffects: [{ type: 'increment', variable: 'b', amount: 1 }],
        },
      ]
    );
    const reader = schema(
      'reader',
      [
        { type: 'or', conditions: [on('ready'), { type: 'not', condition: on('a') }] },
        { type: 'exists', variable: 'i', domain: 'b', condition: on('i') },
        is('?flag', 1),
      ],
      []
    );
    const { edges } = analyze(
      [mark, maybe, reader],
      ['mark', { flag: 'i' }],
      ['mark', { flag: 'ready' }],
      ['maybe'],
      ['unknown'],
      ['reader']
    );
    expect(links(edges)).toEqual([
      'mark1 causal reader4 ready',
      'maybe2 causal reader4 a',
      'maybe2 causal reader4 b',
    ]);
  });

  it('warn when a step deletes what a later one needs', () => {
    const lose = schema('lose', [], [{ type: 'delete', variable: 'key' }]);
    const { edges, result, criticalPath, parallelizable } = analyze(
      [step('make', [], ['key']), lose, step('use', ['key'], [])],
      ['make'],
      ['lose'],
      ['use']
    );
    expect(links(edges)).toEqual(['lose1 threat use2 key']);
    expect(criticalPath).toEqual(['make0']);
    expect(parallelizable).toEqual([['make0', 'lose1', 'use2']]);
    const maybe = schema(
      'maybe',
      [],
      [
        {
          type: 'conditional',
          condition: on('c'),
          thenEffects: [{ type: 'delete', variable: 'key' }],
        },
      ]
    );
    const hidden = analyze([maybe, step('use', ['key'], [])], ['maybe'], ['use']);
    expect(links(hidden.edges)).toEqual(['maybe0 threat use1 key']);
    expect(result.warnings).toContainEqual({
      type: 'suboptimal_ordering',
      actionIndex: 1,
      message:
        "Action ordering may cause issues: lose (action 1) deletes 'key' required by use (action 2)",
    });
  });

  it('find the longest chain and what can run side by side', () => {
    const { criticalPath, parallelizable } = analyze(
      [
        step('a', [], ['x']),
        step('b', ['x'], ['y']),
        step('c', ['x', 'y'], ['z']),
        step('free', [], ['q']),
      ],
      ['a'],
      ['free'],
      ['b'],
      ['c']
    );
    expect(criticalPath).toEqual(['a0', 'b2', 'c3']);
    expect(parallelizable).toEqual([['a0', 'free1']]);
    expect(analyze([]).criticalPath).toEqual([]);
  });
});

describe('ActionRegistry', () => {
  it('forgets an action that is unregistered', () => {
    const registry = registryOf(schema('wait', [], []), schema('go', [], []));
    const waiting = plan({ actions: [createAction('wait', {})] });
    expect(validatePlan(waiting, registry).valid).toBe(true);
    expect(registry.unregister('wait')).toBe(true);
    expect(registry.unregister('wait')).toBe(false);
    expect(registry.getNames()).toEqual(['go']);
    expect([registry.has('wait'), registry.has('go')]).toEqual([false, true]);
    expect(validatePlan(waiting, registry).valid).toBe(false);
  });
});

describe('ActionSchemaBuilder', () => {
  it('prints nothing it was not told', () => {
    expect(schemaToString(ActionSchemaBuilder.create('wait').build())).toBe('Action: wait');
  });

  it('prints everything it was told', () => {
    const built = ActionSchemaBuilder.create('open')
      .describe('Open a door')
      .param('door', 'string')
      .param('speed', 'number', { required: false, default: 1 })
      .pre(is('power', true))
      .preSimple('locked', false)
      .preCompare('hands', 'gte', 1)
      .preCompare('mode', 'in', ['a'])
      .preAnd(is('a', 1), compare('b', 'neq', 2))
      .preOr(compare('a', 'lt', 1), compare('b', 'lte', 2))
      .preNot(compare('c', 'gt', 3))
      .pre({
        type: 'exists',
        variable: 'k',
        domain: 'keys',
        condition: compare('k', 'eq', '?door'),
      })
      .pre({ type: 'forall', variable: 'k', domain: 'keys', condition: is('k', 1) })
      .effect(set('log', null))
      .assign('open', '?door')
      .increment('count')
      .decrement('energy', 2)
      .delete('lock')
      .conditional(is('a', 1), [set('b', 1), set('c', 2)], [set('d', 3)])
      .conditional(is('a', 2), [set('b', 2)])
      .setCost(0)
      .setDuration(5)
      .build();
    expect(schemaToString(built)).toBe(
      [
        'Action: open',
        '  Description: Open a door',
        '  Parameters:',
        '    - door: string',
        '    - speed: number (optional) = 1',
        '  Preconditions:',
        '    - power = true',
        '    - locked = false',
        '    - hands ≥ 1',
        '    - mode ∈ ["a"]',
        '    - (a = 1 ∧ b ≠ 2)',
        '    - (a < 1 ∨ b ≤ 2)',
        '    - ¬(c > 3)',
        '    - ∃k ∈ keys: k = "?door"',
        '    - ∀k ∈ keys: k = 1',
        '  Effects:',
        '    - log := null',
        '    - open := "?door"',
        '    - count += 1',
        '    - energy -= 2',
        '    - delete lock',
        '    - if (a = 1) { b := 1; c := 2 } else { d := 3 }',
        '    - if (a = 2) { b := 2 }',
        '  Cost: 0',
        '  Duration: 5',
      ].join('\n')
    );
  });
});
