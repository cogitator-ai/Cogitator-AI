import type {
  ActionSchema,
  ActionParameter,
  Precondition,
  Effect,
  PlanState,
  PlanAction,
} from '@cogitator-ai/types';
import { nanoid } from 'nanoid';

export class ActionSchemaBuilder {
  private name: string;
  private description?: string;
  private parameters: ActionParameter[] = [];
  private preconditions: Precondition[] = [];
  private effects: Effect[] = [];
  private cost?: number;
  private duration?: number;

  constructor(name: string) {
    this.name = name;
  }

  static create(name: string): ActionSchemaBuilder {
    return new ActionSchemaBuilder(name);
  }

  describe(description: string): this {
    this.description = description;
    return this;
  }

  param(name: string, type: string, options: Partial<ActionParameter> = {}): this {
    this.parameters.push({
      name,
      type,
      description: options.description,
      required: options.required ?? true,
      default: options.default,
    });
    return this;
  }

  pre(condition: Precondition): this {
    this.preconditions.push(condition);
    return this;
  }

  preSimple(variable: string, value: unknown): this {
    this.preconditions.push({ type: 'simple', variable, value });
    return this;
  }

  preCompare(
    variable: string,
    operator: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in',
    value: unknown
  ): this {
    this.preconditions.push({ type: 'comparison', variable, operator, value });
    return this;
  }

  preAnd(...conditions: Precondition[]): this {
    this.preconditions.push({ type: 'and', conditions });
    return this;
  }

  preOr(...conditions: Precondition[]): this {
    this.preconditions.push({ type: 'or', conditions });
    return this;
  }

  preNot(condition: Precondition): this {
    this.preconditions.push({ type: 'not', condition });
    return this;
  }

  effect(effect: Effect): this {
    this.effects.push(effect);
    return this;
  }

  assign(variable: string, value: unknown): this {
    this.effects.push({ type: 'assign', variable, value });
    return this;
  }

  increment(variable: string, amount: number = 1): this {
    this.effects.push({ type: 'increment', variable, amount });
    return this;
  }

  decrement(variable: string, amount: number = 1): this {
    this.effects.push({ type: 'decrement', variable, amount });
    return this;
  }

  delete(variable: string): this {
    this.effects.push({ type: 'delete', variable });
    return this;
  }

  conditional(condition: Precondition, thenEffects: Effect[], elseEffects?: Effect[]): this {
    this.effects.push({
      type: 'conditional',
      condition,
      thenEffects,
      elseEffects,
    });
    return this;
  }

  setCost(cost: number): this {
    this.cost = cost;
    return this;
  }

  setDuration(duration: number): this {
    this.duration = duration;
    return this;
  }

  build(): ActionSchema {
    return {
      name: this.name,
      description: this.description,
      parameters: [...this.parameters],
      preconditions: [...this.preconditions],
      effects: [...this.effects],
      cost: this.cost,
      duration: this.duration,
    };
  }
}

export class ActionRegistry {
  private schemas = new Map<string, ActionSchema>();

  register(schema: ActionSchema): void {
    this.schemas.set(schema.name, schema);
  }

  get(name: string): ActionSchema | undefined {
    return this.schemas.get(name);
  }

  has(name: string): boolean {
    return this.schemas.has(name);
  }

  getAll(): ActionSchema[] {
    return Array.from(this.schemas.values());
  }

  getNames(): string[] {
    return Array.from(this.schemas.keys());
  }

  unregister(name: string): boolean {
    return this.schemas.delete(name);
  }

  clear(): void {
    this.schemas.clear();
  }
}

export function createAction(
  schemaName: string,
  parameters: Record<string, unknown>,
  id?: string
): PlanAction {
  return {
    id: id || nanoid(8),
    schemaName,
    parameters,
  };
}

/** The parameters an action runs with: its own and the defaults of those it leaves out */
export function effectiveParameters(
  action: PlanAction,
  schema: ActionSchema
): Record<string, unknown> {
  const parameters = { ...action.parameters };
  for (const { name, default: value } of schema.parameters) {
    if (value !== undefined && !Object.hasOwn(parameters, name)) parameters[name] = value;
  }
  return parameters;
}

const MAX_RANGE_SIZE = 1_000_000;

function resolveDomain(domainRef: string, state: PlanState): Iterable<unknown> {
  const value = state.variables[domainRef];
  if (Array.isArray(value)) return value;
  if (typeof value === 'object' && value !== null && 'min' in value && 'max' in value) {
    const { min, max } = value as { min: unknown; max: unknown };
    if (typeof min !== 'number' || typeof max !== 'number') return [];
    if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) return [];
    const start = Math.ceil(min);
    const end = Math.floor(max);
    if (end - start >= MAX_RANGE_SIZE) {
      throw new RangeError(
        `The range ${domainRef} has ${end - start + 1} values, a quantifier goes through ${MAX_RANGE_SIZE} at most`
      );
    }
    return integers(start, end);
  }
  return [];
}

/** Counts the steps, since a number above 2^53 plus one can be the same number */
function* integers(start: number, end: number): Generator<number> {
  const steps = end - start;
  for (let step = 0; step <= steps; step++) yield start + step;
}

export function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b) || a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;

  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => valuesEqual(item, b[i]));
  }

  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => key in bRecord && valuesEqual(aRecord[key], bRecord[key]));
}

export function evaluatePrecondition(
  precondition: Precondition,
  state: PlanState,
  parameters: Record<string, unknown> = {}
): boolean {
  const resolveVariable = (variable: string): unknown => {
    if (variable.startsWith('?')) {
      const paramName = variable.substring(1);
      return parameters[paramName];
    }
    return state.variables[variable];
  };

  const resolveValue = (value: unknown): unknown => {
    if (typeof value === 'string' && value.startsWith('?')) {
      const paramName = value.substring(1);
      return parameters[paramName];
    }
    return value;
  };

  switch (precondition.type) {
    case 'simple': {
      const actual = resolveVariable(precondition.variable);
      const expected = resolveValue(precondition.value);
      return valuesEqual(actual, expected);
    }

    case 'comparison': {
      const actual = resolveVariable(precondition.variable);
      const expected = resolveValue(precondition.value);

      switch (precondition.operator) {
        case 'eq':
          return valuesEqual(actual, expected);
        case 'neq':
          return !valuesEqual(actual, expected);
        case 'gt':
        case 'gte':
        case 'lt':
        case 'lte': {
          if (typeof actual !== 'number' || typeof expected !== 'number') return false;
          switch (precondition.operator) {
            case 'gt':
              return actual > expected;
            case 'gte':
              return actual >= expected;
            case 'lt':
              return actual < expected;
            case 'lte':
              return actual <= expected;
            default:
              return false;
          }
        }
        case 'in':
          return Array.isArray(expected) && expected.some((item) => valuesEqual(item, actual));
        default:
          return false;
      }
    }

    case 'and':
      return precondition.conditions.every((c) => evaluatePrecondition(c, state, parameters));

    case 'or':
      return precondition.conditions.some((c) => evaluatePrecondition(c, state, parameters));

    case 'not':
      return !evaluatePrecondition(precondition.condition, state, parameters);

    case 'exists':
    case 'forall': {
      const decisive = precondition.type === 'exists';
      const variables = { ...state.variables };
      for (const value of resolveDomain(precondition.domain, state)) {
        variables[precondition.variable] = value;
        const holds = evaluatePrecondition(
          precondition.condition,
          { ...state, variables },
          parameters
        );
        if (holds === decisive) return decisive;
      }
      return !decisive;
    }

    default:
      return false;
  }
}

export function applyEffect(
  effect: Effect,
  state: PlanState,
  parameters: Record<string, unknown> = {},
  conditionState: PlanState = state
): PlanState {
  const newVariables = { ...state.variables };

  const resolveValue = (value: unknown): unknown => {
    if (typeof value === 'string' && value.startsWith('?')) {
      const paramName = value.substring(1);
      return parameters[paramName];
    }
    return value;
  };

  const resolveVariable = (variable: string): string => {
    if (variable.startsWith('?')) {
      const paramName = variable.substring(1);
      const resolved = parameters[paramName];
      return typeof resolved === 'string' ? resolved : variable;
    }
    return variable;
  };

  switch (effect.type) {
    case 'assign': {
      const varName = resolveVariable(effect.variable);
      newVariables[varName] = resolveValue(effect.value);
      break;
    }

    case 'increment': {
      const varName = resolveVariable(effect.variable);
      const current = newVariables[varName];
      const num = typeof current === 'number' ? current : 0;
      newVariables[varName] = num + effect.amount;
      break;
    }

    case 'decrement': {
      const varName = resolveVariable(effect.variable);
      const current = newVariables[varName];
      const num = typeof current === 'number' ? current : 0;
      newVariables[varName] = num - effect.amount;
      break;
    }

    case 'delete': {
      const varName = resolveVariable(effect.variable);
      delete newVariables[varName];
      break;
    }

    case 'conditional': {
      const branch = evaluatePrecondition(effect.condition, conditionState, parameters)
        ? effect.thenEffects
        : (effect.elseEffects ?? []);
      let currentState: PlanState = {
        ...state,
        id: nanoid(8),
        variables: newVariables,
        timestamp: new Date(),
      };
      for (const nested of branch) {
        currentState = applyEffect(nested, currentState, parameters, conditionState);
      }
      return currentState;
    }
  }

  return {
    ...state,
    id: nanoid(8),
    variables: newVariables,
    timestamp: new Date(),
  };
}

export function applyAction(action: PlanAction, state: PlanState, schema: ActionSchema): PlanState {
  const parameters = effectiveParameters(action, schema);
  let currentState = state;

  for (const effect of schema.effects) {
    currentState = applyEffect(effect, currentState, parameters, state);
  }

  return currentState;
}

export function schemaToString(schema: ActionSchema): string {
  const lines: string[] = [];

  lines.push(`Action: ${schema.name}`);

  if (schema.description) {
    lines.push(`  Description: ${schema.description}`);
  }

  if (schema.parameters.length > 0) {
    lines.push('  Parameters:');
    for (const param of schema.parameters) {
      const required = param.required ? '' : ' (optional)';
      const defaultVal = param.default !== undefined ? ` = ${param.default}` : '';
      lines.push(`    - ${param.name}: ${param.type}${required}${defaultVal}`);
    }
  }

  if (schema.preconditions.length > 0) {
    lines.push('  Preconditions:');
    for (const pre of schema.preconditions) {
      lines.push(`    - ${preconditionToString(pre)}`);
    }
  }

  if (schema.effects.length > 0) {
    lines.push('  Effects:');
    for (const eff of schema.effects) {
      lines.push(`    - ${effectToString(eff)}`);
    }
  }

  if (schema.cost !== undefined) {
    lines.push(`  Cost: ${schema.cost}`);
  }

  if (schema.duration !== undefined) {
    lines.push(`  Duration: ${schema.duration}`);
  }

  return lines.join('\n');
}

export function preconditionToString(pre: Precondition): string {
  switch (pre.type) {
    case 'simple':
      return `${pre.variable} = ${JSON.stringify(pre.value)}`;

    case 'comparison': {
      const op = {
        eq: '=',
        neq: '≠',
        gt: '>',
        gte: '≥',
        lt: '<',
        lte: '≤',
        in: '∈',
      }[pre.operator];
      return `${pre.variable} ${op} ${JSON.stringify(pre.value)}`;
    }

    case 'and':
      return `(${pre.conditions.map(preconditionToString).join(' ∧ ')})`;

    case 'or':
      return `(${pre.conditions.map(preconditionToString).join(' ∨ ')})`;

    case 'not':
      return `¬(${preconditionToString(pre.condition)})`;

    case 'exists':
      return `∃${pre.variable} ∈ ${pre.domain}: ${preconditionToString(pre.condition)}`;

    case 'forall':
      return `∀${pre.variable} ∈ ${pre.domain}: ${preconditionToString(pre.condition)}`;

    default:
      return 'unknown';
  }
}

export function effectToString(eff: Effect): string {
  switch (eff.type) {
    case 'assign':
      return `${eff.variable} := ${JSON.stringify(eff.value)}`;

    case 'increment':
      return `${eff.variable} += ${eff.amount}`;

    case 'decrement':
      return `${eff.variable} -= ${eff.amount}`;

    case 'delete':
      return `delete ${eff.variable}`;

    case 'conditional': {
      const thenStr = eff.thenEffects.map(effectToString).join('; ');
      const elseStr = eff.elseEffects
        ? ` else { ${eff.elseEffects.map(effectToString).join('; ')} }`
        : '';
      return `if (${preconditionToString(eff.condition)}) { ${thenStr} }${elseStr}`;
    }

    default:
      return 'unknown';
  }
}

export function actionToString(action: PlanAction): string {
  const params = Object.entries(action.parameters)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(', ');

  return `${action.schemaName}(${params})`;
}
