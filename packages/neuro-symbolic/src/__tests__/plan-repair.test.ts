import { describe, it, expect } from 'vitest';
import type {
  ActionParameter,
  ActionSchema,
  Plan,
  PlanAction,
  Precondition,
} from '@cogitator-ai/types';
import {
  ActionRegistry,
  createAction,
  formatRepairResult,
  repairPlan,
  validatePlan,
} from '../planning';

const is = (variable: string, value: unknown): Precondition => ({
  type: 'simple',
  variable,
  value,
});

const action = (
  name: string,
  needs: Record<string, unknown>,
  gives: Record<string, unknown>,
  parameters: ActionParameter[] = []
): ActionSchema => ({
  name,
  parameters,
  preconditions: Object.entries(needs).map(([variable, value]) => is(variable, value)),
  effects: Object.entries(gives).map(([variable, value]) => ({ type: 'assign', variable, value })),
});

const door = [
  action('close_door', {}, { open: false }),
  action('open_door', { unlocked: true }, { open: true }),
  action('unlock', {}, { unlocked: true }),
  action('walk_in', { open: true }, { inside: true }),
];

function repair(
  schemas: ActionSchema[],
  over: {
    start?: Record<string, unknown>;
    actions?: PlanAction[];
    goals?: Record<string, unknown> | Precondition[];
  },
  config?: Parameters<typeof repairPlan>[2]
) {
  const registry = new ActionRegistry();
  schemas.forEach((s) => registry.register(s));
  const plan: Plan = {
    id: 'p',
    initialState: { id: 's', variables: over.start ?? {} },
    actions: over.actions ?? [],
    goalConditions: Array.isArray(over.goals)
      ? over.goals
      : Object.entries(over.goals ?? {}).map(([variable, value]) => is(variable, value)),
  };
  const result = repairPlan(plan, registry, config);
  if (result.repairedPlan) expect(validatePlan(result.repairedPlan, registry).valid).toBe(true);
  expect(result.success).toBe(result.repairedPlan !== undefined);
  return {
    ...result,
    plan,
    steps: result.repairedPlan?.actions.map((a) => a.schemaName),
    offers: result.suggestions.map((s) => [s.type, s.position, s.action?.schemaName, s.confidence]),
  };
}

const steps = (...names: string[]) => names.map((name) => createAction(name, {}));

describe('repairPlan', () => {
  it('leaves a valid plan as it is', () => {
    const result = repair(door, { actions: steps('unlock', 'open_door') });
    expect(result.repairedPlan).toBe(result.plan);
    expect(result.explanation).toBe('Plan is already valid, no repairs needed.');
    expect(result.suggestions).toEqual([]);
  });

  it('inserts what establishes the precondition, and nothing that only touches it', () => {
    const result = repair(door, {
      start: { unlocked: true, open: false },
      actions: steps('walk_in'),
      goals: { inside: true },
    });
    expect(result.steps).toEqual(['open_door', 'walk_in']);
    expect(result.offers).toContainEqual(['insert', 0, 'open_door', 0.8]);
    expect(result.offers).not.toContainEqual(expect.arrayContaining(['close_door']));
    expect(result.plan.actions).toHaveLength(1);
    expect(result.explanation).toContain('Added 1 action(s).');
  });

  it('trusts a step less when it cannot run yet', () => {
    const { offers } = repair(door, { actions: steps('walk_in'), goals: { inside: true } });
    expect(offers).toContainEqual(['insert', 0, 'open_door', 0.5]);
  });

  it('appends what reaches the goal', () => {
    const result = repair(door, { start: { unlocked: true }, goals: { open: true } });
    expect(result.steps).toEqual(['open_door']);
    expect(result.offers).toEqual([['insert', 0, 'open_door', 0.75]]);
  });

  it('judges a step by the state the plan has reached', () => {
    const late = repair(door, { actions: steps('fly', 'unlock', 'walk_in') });
    expect(late.offers).toContainEqual(['insert', 2, 'open_door', 0.8]);
    const goal = repair(door, { actions: steps('unlock'), goals: { open: true } });
    expect(goal.offers).toEqual([['insert', 1, 'open_door', 0.75]]);
    expect(goal.steps).toEqual(['unlock', 'open_door']);
  });

  it('repairs one mistake after another, within the limits', () => {
    const over = {
      start: { unlocked: true },
      actions: steps('fly', 'walk_in', 'swim'),
      goals: { inside: true },
    };
    expect(repair(door, over).steps).toEqual(['open_door', 'walk_in']);
    expect(repair(door, over, { maxRemovals: 2, maxInsertions: 1 }).success).toBe(true);
    expect(repair(door, over, { maxRemovals: 1 }).success).toBe(false);
    expect(repair(door, over, { maxIterations: 3 }).success).toBe(false);
    const twoGoals = { goals: { unlocked: true, inside: true }, start: { open: true } };
    expect(repair(door, twoGoals, { maxInsertions: 2 }).steps).toHaveLength(2);
    expect(repair(door, twoGoals, { maxInsertions: 1 }).success).toBe(false);
  });

  it('lists the repairs it made, not the ones it could have made', () => {
    const lights = [action('lamp', {}, { light: true }), action('torch', {}, { light: true })];
    const result = repair(lights, { actions: steps('fly'), goals: { light: true } });
    expect(result.steps).toEqual(['lamp']);
    expect(result.explanation.split('Applied repairs:\n')[1]).toBe(
      '  - Remove undefined action: fly\n  - Append lamp to achieve goal'
    );
  });

  it('makes no plan longer than it may be', () => {
    const over = { start: { unlocked: true }, actions: steps('walk_in'), goals: { inside: true } };
    expect(repair(door, over, { maxPlanLength: 2 }).steps).toEqual(['open_door', 'walk_in']);
    expect(repair(door, over, { maxPlanLength: 1 }).success).toBe(false);
  });

  it('offers the surest repair first', () => {
    const { offers } = repair(door, { actions: steps('walk_in', 'fly') });
    expect(offers).toEqual([
      ['remove', 1, undefined, 0.9],
      ['insert', 0, 'open_door', 0.5],
      ['remove', 0, undefined, 0.3],
    ]);
  });

  it('gives an inserted step its parameters, or does not offer it', () => {
    const mark = (param: Partial<ActionParameter>) =>
      action('mark', {}, { '?what': true }, [
        { name: 'what', type: 'string', required: true, ...param },
      ]);
    const goals = { lamp: true };
    const parameters = (schema: ActionSchema, start = {}) =>
      repair([schema], { start, goals }).suggestions.map((s) => s.action?.parameters);
    expect(parameters(mark({ default: 'lamp' }))).toEqual([{ what: 'lamp' }]);
    expect(parameters(mark({}), { what: 'lamp' })).toEqual([{ what: 'lamp' }]);
    expect(parameters(mark({ type: 'room' }))).toEqual([]);
    expect(parameters(mark({ required: false }))).toEqual([]);
    const plain = action('light', {}, { lamp: true }, [
      { name: 'room', type: 'string', required: false },
    ]);
    expect(parameters(plain)).toEqual([{}]);
  });

  it('keeps the parameters a step already has', () => {
    const go = action('go', {}, { at: '?to' }, [
      { name: 'to', type: 'string', required: true },
      { name: 'speed', type: 'number', required: true },
      { name: 'note', type: 'string', required: false },
    ]);
    const result = repair([go], {
      start: { to: 'elsewhere', speed: 3 },
      actions: [createAction('go', { to: 'B' })],
      goals: { at: 'B' },
    });
    expect(result.repairedPlan?.actions[0].parameters).toEqual({ to: 'B', speed: 3 });
  });

  it.each<[string, Precondition]>([
    ['one of several', { type: 'or', conditions: [is('flying', true), is('unlocked', true)] }],
    ['a negated', { type: 'not', condition: is('unlocked', undefined) }],
    [
      'an all of a list',
      { type: 'forall', variable: 'k', domain: 'keys', condition: is('unlocked', true) },
    ],
  ])('finds the step for %s condition', (_what, goal) => {
    expect(repair(door, { start: { keys: [1] }, goals: [goal] }).steps).toEqual(['unlock']);
  });

  it('drops an action nobody knows', () => {
    const result = repair(door, {
      actions: steps('unlock', 'fly', 'open_door'),
      goals: { open: true },
    });
    expect(result.steps).toEqual(['unlock', 'open_door']);
    expect(result.explanation).toBe(
      [
        'Plan successfully repaired.',
        '',
        'Removed 1 action(s).',
        '',
        'Applied repairs:',
        '  - Remove undefined action: fly',
      ].join('\n')
    );
  });

  it('swaps two steps that are in the wrong order', () => {
    const over = {
      actions: steps('open_door', 'close_door', 'unlock'),
      goals: { open: true, unlocked: true },
    };
    const only = { maxInsertions: 0, maxRemovals: 0 };
    const result = repair(door, over, only);
    expect(result.steps).toEqual(['unlock', 'close_door', 'open_door']);
    expect(result.explanation).not.toMatch(/Added|Removed/);
    expect(result.offers.filter(([type]) => type === 'reorder')).toEqual([
      ['reorder', 0, undefined, 0.5],
    ]);
    expect(repair(door, over, { ...only, maxReorders: 1 }).success).toBe(true);
    expect(repair(door, over, { ...only, maxReorders: 0 }).success).toBe(false);
  });

  it('fills in a missing parameter and drops an unknown one', () => {
    const greet = action('greet', {}, { greeted: '?name' }, [
      { name: 'name', type: 'string', required: true, default: 'world' },
    ]);
    const result = repair([greet], {
      actions: [createAction('greet', { volume: 11 })],
      goals: { greeted: 'world' },
    });
    expect(result.repairedPlan?.actions[0].parameters).toEqual({ name: 'world' });
  });

  it.each<[string, string, Record<string, unknown>, unknown]>([
    ['the variable of that name', 'string', { other: 'no', target: 'yes' }, 'yes'],
    ['a variable with a similar name', 'string', { other: 'no', Target_room: 'yes' }, 'yes'],
    ['a variable of that type', 'number', { word: 'no', count: 7 }, 7],
    ['a variable of that type', 'boolean', { word: 'no', flag: true }, true],
    ['an empty value', 'string', {}, ''],
    ['an empty value', 'number', {}, 0],
    ['an empty value', 'boolean', {}, false],
  ])('takes a parameter from %s (%s)', (_from, type, start, expected) => {
    const go = action('go', {}, { at: '?target' }, [{ name: 'target', type, required: true }]);
    const result = repair([go], { start, actions: [createAction('go', {})] });
    expect(result.repairedPlan?.actions[0].parameters).toEqual({ target: expected });
  });

  it('does not make up a parameter of an unknown type', () => {
    const go = action('go', {}, { at: '?target' }, [
      { name: 'target', type: 'room', required: true },
    ]);
    const result = repair([go], { actions: [createAction('go', {})] }, { maxRemovals: 0 });
    expect(result.success).toBe(false);
    expect(result.offers).toEqual([['modify', 0, undefined, 0.3]]);
  });

  it('follows conditional effects to a goal', () => {
    const flip: ActionSchema = {
      name: 'flip',
      parameters: [],
      preconditions: [],
      effects: [
        {
          type: 'conditional',
          condition: is('light', true),
          thenEffects: [{ type: 'assign', variable: 'light', value: false }],
          elseEffects: [{ type: 'assign', variable: 'light', value: true }],
        },
      ],
    };
    expect(repair([flip], { start: { light: true }, goals: { light: false } }).steps).toEqual([
      'flip',
    ]);
    expect(repair([flip], { start: { light: false }, goals: { light: true } }).steps).toEqual([
      'flip',
    ]);
  });

  it.each([
    ['maxInsertions', { goals: { unlocked: true } }],
    ['maxRemovals', { actions: steps('fly') }],
  ] as const)('stays within %s', (limit, over) => {
    expect(repair(door, over, { [limit]: 1 }).success).toBe(true);
    expect(repair(door, over, { [limit]: 0 }).success).toBe(false);
  });

  it('says what is still wrong when it gives up', () => {
    const result = repair(door, { actions: steps('walk_in'), goals: { flying: true } });
    expect(result.success).toBe(false);
    const explanation = [
      'Could not fully repair the plan.',
      '',
      'Remaining issues:',
      '  - Precondition not satisfied: open = true',
      '  - Goal not satisfied: flying = true',
    ];
    const removal =
      'Remove action that violates precondition: Precondition not satisfied: open = true';
    expect(result.explanation).toBe(
      [
        ...explanation,
        '',
        'Suggestions for manual repair:',
        '  - Insert open_door to establish precondition (confidence: 50%)',
        `  - ${removal} (confidence: 30%)`,
      ].join('\n')
    );
    expect(formatRepairResult(result)).toBe(
      [
        'Plan Repair: FAILED',
        '',
        result.explanation,
        '',
        'All suggestions:',
        '  [50%] insert: Insert open_door to establish precondition',
        `  [30%] remove: ${removal}`,
      ].join('\n')
    );
    const hopeless = repair(door, { goals: { flying: true } });
    expect(hopeless.explanation).toBe([...explanation.slice(0, 3), explanation[4]].join('\n'));
  });
});
