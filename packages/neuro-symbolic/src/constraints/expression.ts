import type { ConstraintExpression, ConstraintVariable } from '@cogitator-ai/types';

export type Assignment = Map<string, boolean | number>;

type Value = boolean | number | null;
type Evaluate = (assignment: Assignment) => Value;

export type Kind = 'bool' | 'int' | 'real' | 'literal' | { bits: number };
type NumericKind = 'int' | 'real' | { bits: number };

/** An expression whose types are checked. `null` is a value that is not known or not defined. */
export interface CompiledExpression {
  kind: Kind;
  evaluate: Evaluate;
  literal?: number;
}

export const DEFAULT_BIT_WIDTH = 32;

export function kindOfVariable(variable: ConstraintVariable): Kind {
  return variable.type === 'bitvec'
    ? { bits: variable.bitWidth ?? DEFAULT_BIT_WIDTH }
    : variable.type;
}

const wrap = (value: bigint, bits: number): number => Number(BigInt.asUintN(bits, value));

/** The quotient that leaves a remainder of 0 or more, as in SMT-LIB and so in Z3 */
function euclideanDivide(a: number, b: number): number {
  return (b > 0 ? Math.floor(a / b) : -Math.floor(a / -b)) + 0;
}

function euclideanRemainder(a: number, b: number): number {
  const divisor = Math.abs(b);
  return ((a % divisor) + divisor) % divisor;
}

function requireArity(operands: unknown[], arity: number, operator: string): void {
  if (operands.length !== arity) {
    throw new Error(`${operator} expects ${arity} operand(s), got ${operands.length}`);
  }
}

function requireBooleans(operands: CompiledExpression[], operator: string): Evaluate[] {
  return operands.map(({ kind, evaluate }) => {
    if (kind !== 'bool') throw new Error(`${operator} expects a boolean operand`);
    return evaluate;
  });
}

function numericKind(operands: CompiledExpression[], operator: string): NumericKind {
  let target: NumericKind = 'int';
  let integers = false;
  for (const { kind, literal } of operands) {
    if (kind === 'bool') throw new Error(`${operator} expects numeric operands`);
    if (typeof kind === 'object') {
      if (typeof target === 'object' && target.bits !== kind.bits) {
        throw new Error(`${operator} mixes bit-vectors of different widths`);
      }
      if (target === 'real') {
        throw new Error(`${operator} cannot mix bit-vectors and real numbers`);
      }
      target = kind;
    } else if (kind === 'real') {
      if (typeof target === 'object') {
        throw new Error(`${operator} cannot mix bit-vectors and real numbers`);
      }
      target = 'real';
    } else if (kind === 'int') {
      integers = true;
    } else if (!Number.isInteger(literal) && target === 'int') {
      target = 'real';
    }
  }
  if (typeof target === 'object' && integers) {
    throw new Error(`${operator} cannot mix bit-vectors and integer variables`);
  }
  return target;
}

/** The operands as numbers of one kind. A literal takes the width of the bit-vectors beside it. */
function requireNumbers(
  operands: CompiledExpression[],
  operator: string
): { kind: NumericKind; evaluates: Evaluate[] } {
  if (operands.length === 0) throw new Error(`${operator} requires operands`);
  const kind = numericKind(operands, operator);
  if (typeof kind !== 'object') return { kind, evaluates: operands.map((o) => o.evaluate) };

  const evaluates = operands.map(({ literal, evaluate }) => {
    if (literal === undefined) return evaluate;
    if (!Number.isInteger(literal) || literal < 0) {
      throw new Error(`${operator} expects non-negative integer literals for bit-vectors`);
    }
    const value = wrap(BigInt(literal), kind.bits);
    return () => value;
  });
  return { kind, evaluates };
}

function onNumbers(
  evaluates: Evaluate[],
  compute: (values: number[]) => boolean | number | null
): Evaluate {
  return (assignment) => {
    const values: number[] = [];
    for (const evaluate of evaluates) {
      const value = evaluate(assignment);
      if (typeof value !== 'number') return null;
      values.push(value);
    }
    return compute(values);
  };
}

function compileNumeric(
  operator: string,
  operands: CompiledExpression[],
  compute: (values: number[]) => number | null,
  wrapped?: (values: bigint[]) => bigint
): CompiledExpression {
  const { kind, evaluates } = requireNumbers(operands, operator);
  if (typeof kind !== 'object' || !wrapped)
    return { kind, evaluate: onNumbers(evaluates, compute) };
  return {
    kind,
    evaluate: onNumbers(evaluates, (values) => wrap(wrapped(values.map(BigInt)), kind.bits)),
  };
}

function compileComparison(
  operator: string,
  operands: CompiledExpression[],
  compare: (a: number, b: number) => boolean
): CompiledExpression {
  requireArity(operands, 2, operator);
  const { evaluates } = requireNumbers(operands, operator);
  return { kind: 'bool', evaluate: onNumbers(evaluates, ([a, b]) => compare(a, b)) };
}

function compileEquality(
  operator: string,
  operands: CompiledExpression[],
  negate: boolean
): CompiledExpression {
  requireArity(operands, 2, operator);
  if (!operands.some(({ kind }) => kind === 'bool')) {
    return compileComparison(operator, operands, (a, b) => (a === b) !== negate);
  }
  const [left, right] = requireBooleans(operands, operator);
  return {
    kind: 'bool',
    evaluate: (assignment) => {
      const [a, b] = [left(assignment), right(assignment)];
      return a === null || b === null ? null : (a === b) !== negate;
    },
  };
}

/**
 * `or` is decided by one `true` and `and` by one `false`, whatever the others are: that is how a
 * condition guards a division by zero.
 */
function compileJunction(evaluates: Evaluate[], decisive: boolean): CompiledExpression {
  return {
    kind: 'bool',
    evaluate: (assignment) => {
      let unknown = false;
      for (const evaluate of evaluates) {
        const value = evaluate(assignment);
        if (value === decisive) return decisive;
        unknown ||= value === null;
      }
      return unknown ? null : !decisive;
    },
  };
}

function negation(evaluate: Evaluate): Evaluate {
  return (assignment) => {
    const value = evaluate(assignment);
    return value === null ? null : !value;
  };
}

function compileCardinality(
  operator: string,
  expressions: ConstraintExpression[],
  operands: CompiledExpression[]
): CompiledExpression {
  const bound = expressions[0]?.type === 'constant' ? expressions[0].value : undefined;
  if (typeof bound !== 'number' || !Number.isInteger(bound)) {
    throw new Error(`${operator} requires a constant integer bound`);
  }
  const items = requireBooleans(operands.slice(1), operator);
  return {
    kind: 'bool',
    evaluate: (assignment) => {
      const values = items.map((item) => item(assignment));
      if (values.includes(null)) return null;
      const count = values.filter((value) => value === true).length;
      if (operator === 'atMost') return count <= bound;
      return operator === 'atLeast' ? count >= bound : count === bound;
    },
  };
}

function compileChoice(operands: CompiledExpression[]): CompiledExpression {
  requireArity(operands, 3, 'ite');
  const [condition] = requireBooleans(operands.slice(0, 1), 'ite');
  const branches = operands.slice(1);
  const { kind, evaluates } = branches.some((branch) => branch.kind === 'bool')
    ? { kind: 'bool' as const, evaluates: requireBooleans(branches, 'ite') }
    : requireNumbers(branches, 'ite');
  return {
    kind,
    evaluate: (assignment) => {
      const chosen = condition(assignment);
      return chosen === null ? null : evaluates[chosen ? 0 : 1](assignment);
    },
  };
}

function compileDistinct(operands: CompiledExpression[]): CompiledExpression {
  if (operands.length < 2) return { kind: 'bool', evaluate: () => true };
  const evaluates = operands.every(({ kind }) => kind === 'bool')
    ? requireBooleans(operands, 'allDifferent')
    : requireNumbers(operands, 'allDifferent').evaluates;
  return {
    kind: 'bool',
    evaluate: (assignment) => {
      const values = evaluates.map((evaluate) => evaluate(assignment));
      return values.includes(null) ? null : new Set(values).size === values.length;
    },
  };
}

function compileOperation(
  operator: string,
  expressions: ConstraintExpression[],
  kindOf: (name: string) => Kind | undefined
): CompiledExpression {
  const operands = expressions.map((expression) => compileExpression(expression, kindOf));

  switch (operator) {
    case 'not':
      requireArity(operands, 1, operator);
      return { kind: 'bool', evaluate: negation(requireBooleans(operands, operator)[0]) };
    case 'and':
      return compileJunction(requireBooleans(operands, operator), false);
    case 'or':
      return compileJunction(requireBooleans(operands, operator), true);
    case 'implies': {
      requireArity(operands, 2, operator);
      const [premise, conclusion] = requireBooleans(operands, operator);
      return compileJunction([negation(premise), conclusion], true);
    }
    case 'iff':
      requireArity(operands, 2, operator);
      requireBooleans(operands, operator);
      return compileEquality(operator, operands, false);
    case 'eq':
      return compileEquality(operator, operands, false);
    case 'neq':
      return compileEquality(operator, operands, true);
    case 'gt':
      return compileComparison(operator, operands, (a, b) => a > b);
    case 'gte':
      return compileComparison(operator, operands, (a, b) => a >= b);
    case 'lt':
      return compileComparison(operator, operands, (a, b) => a < b);
    case 'lte':
      return compileComparison(operator, operands, (a, b) => a <= b);
    case 'add':
      return compileNumeric(
        operator,
        operands,
        (values) => values.reduce((a, b) => a + b),
        (values) => values.reduce((a, b) => a + b)
      );
    case 'mul':
      return compileNumeric(
        operator,
        operands,
        (values) => values.reduce((a, b) => a * b),
        (values) => values.reduce((a, b) => a * b)
      );
    case 'sub':
      requireArity(operands, 2, operator);
      return compileNumeric(
        operator,
        operands,
        ([a, b]) => a - b,
        ([a, b]) => a - b
      );
    case 'div': {
      requireArity(operands, 2, operator);
      const real = numericKind(operands, operator) === 'real';
      return compileNumeric(operator, operands, ([a, b]) => {
        if (b === 0) return null;
        return real ? a / b : euclideanDivide(a, b);
      });
    }
    case 'mod':
      requireArity(operands, 2, operator);
      if (numericKind(operands, operator) === 'real') {
        throw new Error('mod requires integer operands');
      }
      return compileNumeric(operator, operands, ([a, b]) =>
        b === 0 ? null : euclideanRemainder(a, b)
      );
    case 'pow':
      requireArity(operands, 2, operator);
      if (typeof numericKind(operands, operator) === 'object') {
        throw new Error('pow is not supported for bit-vectors');
      }
      return compileNumeric(operator, operands, ([a, b]) => Math.pow(a, b));
    case 'abs':
      requireArity(operands, 1, operator);
      return compileNumeric(operator, operands, ([a]) => Math.abs(a));
    case 'min':
      return compileNumeric(operator, operands, (values) => Math.min(...values));
    case 'max':
      return compileNumeric(operator, operands, (values) => Math.max(...values));
    case 'ite':
      return compileChoice(operands);
    case 'allDifferent':
      return compileDistinct(operands);
    case 'atMost':
    case 'atLeast':
    case 'exactly':
      return compileCardinality(operator, expressions, operands);
    default:
      throw new Error(`Unsupported operator: ${operator}`);
  }
}

/** Checks the types of an expression the way the Z3 backend does and makes a function of it. */
export function compileExpression(
  expression: ConstraintExpression,
  kindOf: (name: string) => Kind | undefined
): CompiledExpression {
  switch (expression.type) {
    case 'variable': {
      const { name } = expression;
      const kind = kindOf(name);
      if (kind === undefined) throw new Error(`Unknown variable: ${name}`);
      return { kind, evaluate: (assignment) => assignment.get(name) ?? null };
    }
    case 'constant': {
      const { value } = expression;
      return typeof value === 'boolean'
        ? { kind: 'bool', evaluate: () => value }
        : { kind: 'literal', literal: value, evaluate: () => value };
    }
    case 'operation':
      return compileOperation(expression.operator, expression.operands, kindOf);
  }
}

/** Every number an expression mentions: a solution often lies at or next to one of them */
export function literalsOf(expression: ConstraintExpression): number[] {
  if (expression.type === 'operation') return expression.operands.flatMap(literalsOf);
  return expression.type === 'constant' && typeof expression.value === 'number'
    ? [expression.value]
    : [];
}
