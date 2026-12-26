import { describe, it, expect } from 'vitest';
import type { Plan, Precondition, SafetyProperty } from '@cogitator-ai/types';
import {
  ActionRegistry,
  commonSafetyProperties,
  createAction,
  createInvariantChecker,
  evaluatePrecondition,
  formatInvariantResults,
} from '../planning';

const registry = new ActionRegistry();
const act = (name: string, variable: string, amount: number, preconditions: Precondition[] = []) =>
  registry.register({
    name,
    parameters: [],
    preconditions,
    effects: [{ type: 'increment', variable, amount }],
  });
act('up', 'n', 1);
act('down', 'n', -1);
act('blocked', 'n', 100, [{ type: 'simple', variable: 'allowed', value: true }]);

const walk = (...names: string[]): Plan => ({
  id: 'p',
  initialState: { id: 's', variables: { n: 0 } },
  actions: names.map((name) => createAction(name, {})),
  goalConditions: [],
});

const n = (operator: 'eq' | 'gte' | 'lt', value: number): Precondition => ({
  type: 'comparison',
  variable: 'n',
  operator,
  value,
});

function check(
  type: SafetyProperty['type'],
  condition: Precondition,
  plan: Plan,
  config?: Parameters<typeof createInvariantChecker>[1]
) {
  const checker = createInvariantChecker(registry, config);
  checker.addProperty({ id: 'x', name: 'x', type, condition });
  const [result] = checker.checkPlan(plan);
  if (!result) return undefined;
  return {
    satisfied: result.satisfied,
    states: result.violatingStates?.map((s) => s.variables.n),
    steps: result.counterexample?.map((a) => a.schemaName),
  };
}

const ok = { satisfied: true, states: undefined, steps: undefined };

describe('safety properties over a plan', () => {
  it.each(['invariant', 'always'] as const)('%s holds in every state', (type) => {
    expect(check(type, n('gte', 0), walk('up', 'down'))).toEqual(ok);
    expect(check(type, n('gte', 0), walk('up', 'down', 'down', 'down', 'up', 'up'))).toEqual({
      satisfied: false,
      states: [-1, -2, -1],
      steps: ['up', 'down', 'down'],
    });
    expect(check(type, n('gte', 1), walk())).toEqual({
      satisfied: false,
      states: [0],
      steps: undefined,
    });
  });

  it('eventually needs one state, the last one included', () => {
    expect(check('eventually', n('eq', 2), walk('up', 'up'))).toEqual(ok);
    expect(check('eventually', n('eq', 3), walk('up', 'up'))).toMatchObject({
      satisfied: false,
      states: [0, 1, 2],
    });
  });

  it('never points at the first bad state and the way there', () => {
    expect(check('never', n('lt', 0), walk('up', 'down'))).toEqual(ok);
    expect(check('never', n('lt', 0), walk('down', 'down'))).toEqual({
      satisfied: false,
      states: [-1],
      steps: ['down'],
    });
    expect(check('never', n('eq', 0), walk('up'))).toEqual({
      satisfied: false,
      states: [0],
      steps: undefined,
    });
  });

  it('until holds the first condition up to the second', () => {
    const calmUntil = (end: number): Precondition => ({
      type: 'and',
      conditions: [n('gte', 0), n('eq', end)],
    });
    expect(check('until', calmUntil(2), walk('up', 'up', 'down'))).toEqual(ok);
    expect(check('until', calmUntil(-1), walk('down'))).toEqual(ok);
    expect(check('until', calmUntil(2), walk('down', 'up', 'up', 'up'))).toEqual({
      satisfied: false,
      states: [-1],
      steps: ['down'],
    });
    expect(
      check('until', { type: 'and', conditions: [n('gte', 1), n('eq', 2)] }, walk('up'))
    ).toEqual({ satisfied: false, states: [0], steps: undefined });
    expect(check('until', { type: 'and', conditions: [n('eq', 1)] }, walk('up'))).toEqual(ok);
    expect(check('until', calmUntil(9), walk('up'))).toMatchObject({
      satisfied: false,
      states: [0, 1],
    });
    expect(check('until', n('eq', 1), walk('up'))).toEqual(ok);
    expect(check('until', n('eq', 2), walk('up'))).toMatchObject({ satisfied: false });
  });

  it('follow the plan only as far as it can run', () => {
    expect(check('never', n('gte', 2), walk('up', 'blocked', 'up'))).toEqual(ok);
    expect(check('never', n('gte', 2), walk('up', 'unknown', 'up'))).toEqual(ok);
    const allowed = walk('blocked');
    allowed.initialState.variables.allowed = true;
    expect(check('never', n('gte', 2), allowed)).toMatchObject({ satisfied: false });
  });

  it.each([
    ['invariant', 'checkInvariants'],
    ['eventually', 'checkEventually'],
    ['always', 'checkAlways'],
  ] as const)('%s can be switched off, never cannot', (type, flag) => {
    expect(check(type, n('eq', 9), walk('up'), { [flag]: false })).toBeUndefined();
    expect(check(type, n('eq', 9), walk('up'))).toMatchObject({ satisfied: false });
    expect(check('never', n('eq', 1), walk('up'), { [flag]: false })).toMatchObject({
      satisfied: false,
    });
  });
});

describe('a plan longer than maxSteps', () => {
  const long = walk('up', 'up', 'up');

  it.each([
    ['invariant', n('lt', 3), { satisfied: false, states: [] }],
    ['always', n('lt', 9), { satisfied: false, states: [] }],
    ['never', n('eq', 3), { satisfied: false, states: [] }],
    ['always', n('lt', 1), { satisfied: false, states: [1, 2] }],
    ['eventually', n('eq', 2), { satisfied: true }],
    ['eventually', n('eq', 3), { satisfied: false }],
  ] as const)('is not proved safe by its first steps: %s %j', (type, condition, verdict) => {
    expect(check(type, condition, long, { maxSteps: 2 })).toMatchObject(verdict);
  });

  it('is judged as a whole when it ends or stops within them', () => {
    expect(check('always', n('lt', 9), long, { maxSteps: 3 })).toEqual(ok);
    const stuck = walk('up', 'blocked', 'up', 'up');
    expect(check('always', n('lt', 9), stuck, { maxSteps: 2 })).toEqual(ok);
  });
});

describe('the list of properties', () => {
  it('judges one state and forgets a removed property', () => {
    const checker = createInvariantChecker(registry);
    const ids = [
      checker.addInvariant('not negative', n('gte', 0)),
      checker.addAlways('small', n('lt', 5)),
      checker.addNever('seven', n('eq', 7)),
      checker.addEventually('one day', n('eq', 1)),
    ];
    const violated = (value: number) =>
      checker
        .checkState({ id: 's', variables: { n: value } })
        .map(({ property, violated: bad }) => [property.name, bad]);
    expect(violated(7)).toEqual([
      ['not negative', false],
      ['small', true],
      ['seven', true],
    ]);
    expect(violated(-1)).toEqual([
      ['not negative', true],
      ['small', false],
      ['seven', false],
    ]);
    expect(checker.removeProperty(ids[0])).toBe(true);
    expect(checker.removeProperty(ids[0])).toBe(false);
    expect(violated(-1).map(([name]) => name)).toEqual(['small', 'seven']);
    const names = (plan: Plan) =>
      checker.checkPlan(plan).map(({ property, satisfied }) => [property.name, satisfied]);
    expect(names(walk())).toEqual([
      ['small', true],
      ['seven', true],
      ['one day', false],
    ]);
    checker.getProperties().pop();
    expect(checker.getProperties().map(({ name }) => name)).toEqual(['small', 'seven', 'one day']);
  });

  it('is reported with the reason and the steps that lead to it', () => {
    const checker = createInvariantChecker(registry);
    checker.addNever('negative', n('lt', 0), 'n is a count');
    checker.addAlways('small', n('lt', 5));
    expect(formatInvariantResults(checker.checkPlan(walk('up', 'down', 'down')))).toBe(
      [
        'Safety Check: FAILED',
        '  1 properties satisfied',
        '  1 properties violated',
        '',
        'Violated Properties:',
        '  ✗ negative (never)',
        '    n is a count',
        '    Violated in 1 state(s)',
        '    Counterexample: up → down → down',
        '',
        'Satisfied Properties:',
        '  ✓ small (always)',
      ].join('\n')
    );
    expect(formatInvariantResults(checker.checkPlan(walk()))).toBe(
      [
        'Safety Check: PASSED',
        '  2 properties satisfied',
        '  0 properties violated',
        '',
        'Satisfied Properties:',
        '  ✓ negative (never)',
        '  ✓ small (always)',
      ].join('\n')
    );
    const strict = createInvariantChecker(registry);
    strict.addNever('zero', n('eq', 0));
    expect(formatInvariantResults(strict.checkPlan(walk()))).toBe(
      [
        'Safety Check: FAILED',
        '  0 properties satisfied',
        '  1 properties violated',
        '',
        'Violated Properties:',
        '  ✗ zero (never)',
        '    Violated in 1 state(s)',
        '',
      ].join('\n')
    );
  });
});

describe('common safety properties', () => {
  const property = (name: string) => {
    const found = commonSafetyProperties().find((p) => p.name === name);
    if (!found) throw new Error(`no property ${name}`);
    return found;
  };
  const holds = (name: string, argument: unknown, variables: Record<string, unknown>) =>
    evaluatePrecondition(property(name).createCondition('v', argument), { id: 's', variables });

  it.each<[string, unknown, Record<string, unknown>, boolean]>([
    ['Non-negative', undefined, { v: 0 }, true],
    ['Non-negative', undefined, { v: -1 }, false],
    ['Bounded', { min: 1, max: 3 }, { v: 1 }, true],
    ['Bounded', { min: 1, max: 3 }, { v: 3 }, true],
    ['Bounded', { min: 1, max: 3 }, { v: 0 }, false],
    ['Bounded', { min: 1, max: 3 }, { v: 4 }, false],
    ['Defined', undefined, { v: null }, true],
    ['Defined', undefined, {}, false],
    ['Boolean', undefined, { v: false }, true],
    ['Boolean', undefined, { v: true }, true],
    ['Boolean', undefined, { v: 'true' }, false],
    ['Mutex', ['a', 'b', 'c'], { a: true }, true],
    ['Mutex', ['a', 'b', 'c'], { a: true, c: true }, false],
    ['Mutex', ['a', 'b', 'c'], { b: true, c: true }, false],
  ])('%s with %j over %j is %s', (name, argument, variables, expected) => {
    expect(holds(name, argument, variables)).toBe(expected);
  });

  it.each([
    ['Bounded', undefined],
    ['Bounded', { min: 1 }],
    ['Bounded', { max: 1 }],
    ['Mutex', 'a'],
    ['Mutex', ['a', 1]],
  ])('%s refuses %j', (name, argument) => {
    expect(() => property(name).createCondition('v', argument)).toThrow(/requires/);
  });
});
