import type {
  ConstraintProblem,
  ConstraintVariable,
  Constraint,
  SolverResult,
  ConstraintModel,
} from '@cogitator-ai/types';
import {
  compileExpression,
  DEFAULT_BIT_WIDTH,
  kindOfVariable,
  literalsOf,
  type Assignment,
  type Kind,
} from './expression';

export interface SimpleSATConfig {
  timeout: number;
  maxIterations: number;
  randomSeed?: number;
}

const DEFAULT_CONFIG: SimpleSATConfig = {
  timeout: 10000,
  maxIterations: 10000,
};

type RandomFn = () => number;

function createSeededRandom(seed: number): RandomFn {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) & 0xffffffff;
    return (s >>> 0) / 0x100000000;
  };
}

function isBetterObjective(value: number, best: number, type: 'minimize' | 'maximize'): boolean {
  return type === 'minimize' ? value < best : value > best;
}

interface CompiledConstraint {
  id: string;
  isHard: boolean;
  weight: number;
  holds: (assignment: Assignment) => boolean;
}

interface CompiledProblem {
  variables: ConstraintVariable[];
  constraints: CompiledConstraint[];
  objective?: {
    type: 'minimize' | 'maximize';
    evaluate: (assignment: Assignment) => boolean | number | null;
  };
  /** Values worth a try where the domain is too large to go through */
  landmarks: number[];
}

const MAX_LANDMARKS = 60;

function compileConstraint(
  constraint: Constraint,
  kindOf: (name: string) => Kind | undefined
): CompiledConstraint {
  const { kind, evaluate } = compileExpression(constraint.expression, kindOf);
  if (kind !== 'bool') {
    throw new Error(`constraint ${constraint.name ?? constraint.id} expects a boolean operand`);
  }
  return {
    id: constraint.id,
    isHard: constraint.isHard,
    weight: constraint.weight ?? 1,
    holds: (assignment) => evaluate(assignment) === true,
  };
}

function compileProblem(problem: ConstraintProblem): CompiledProblem {
  const kinds = new Map(problem.variables.map((v) => [v.name, kindOfVariable(v)]));
  const kindOf = (name: string) => kinds.get(name);
  const { objective } = problem;
  const compiled = objective && compileExpression(objective.expression, kindOf);
  if (compiled?.kind === 'bool') throw new Error('objective expects numeric operands');

  const literals = problem.constraints.flatMap(({ expression }) => literalsOf(expression));
  const landmarks = [...new Set(literals.flatMap((value) => [value, value - 1, value + 1]))];

  return {
    variables: problem.variables,
    constraints: problem.constraints.map((c) => compileConstraint(c, kindOf)),
    ...(objective &&
      compiled && { objective: { type: objective.type, evaluate: compiled.evaluate } }),
    landmarks: landmarks.slice(0, MAX_LANDMARKS),
  };
}

function checkAllConstraints(
  constraints: CompiledConstraint[],
  assignment: Assignment
): {
  satisfied: boolean;
  violatedHard: string[];
  violatedSoft: string[];
  softScore: number;
} {
  const violatedHard: string[] = [];
  const violatedSoft: string[] = [];
  let softScore = 0;

  for (const constraint of constraints) {
    if (!constraint.holds(assignment)) {
      if (constraint.isHard) {
        violatedHard.push(constraint.id);
      } else {
        violatedSoft.push(constraint.id);
        softScore += constraint.weight;
      }
    }
  }

  return {
    satisfied: violatedHard.length === 0,
    violatedHard,
    violatedSoft,
    softScore,
  };
}

const MAX_EXHAUSTIVE_ASSIGNMENTS = 1 << 20;
const MAX_EXHAUSTIVE_BITVEC_WIDTH = 20;
const DEFAULT_UNBOUNDED_RANGE = 1000;
const HARD_VIOLATION_COST = 1_000_000;

interface Candidate {
  model: ConstraintModel;
  softScore: number;
}

function clamp(value: number, min: number | undefined, max: number | undefined): number {
  let result = value;
  if (min !== undefined && result < min) result = min;
  if (max !== undefined && result > max) result = max;
  return result;
}

function initialValue(variable: ConstraintVariable): boolean | number {
  switch (variable.type) {
    case 'bool':
      return false;
    case 'int': {
      const min = variable.domain?.min;
      const max = variable.domain?.max;
      const value = clamp(0, min, max);
      return Number.isInteger(value) ? value : Math.ceil(value);
    }
    case 'real':
      return clamp(0, variable.domain?.min, variable.domain?.max);
    case 'bitvec':
      return 0;
  }
}

function generateInitialAssignment(variables: ConstraintVariable[]): Assignment {
  const assignment: Assignment = new Map();
  for (const v of variables) assignment.set(v.name, initialValue(v));
  return assignment;
}

function integerBounds(variable: ConstraintVariable): { min: number; max: number } {
  const min = variable.domain?.min;
  const max = variable.domain?.max;
  if (min !== undefined && max !== undefined) return { min: Math.ceil(min), max: Math.floor(max) };
  if (min !== undefined)
    return { min: Math.ceil(min), max: Math.ceil(min) + DEFAULT_UNBOUNDED_RANGE };
  if (max !== undefined)
    return { min: Math.floor(max) - DEFAULT_UNBOUNDED_RANGE, max: Math.floor(max) };
  return { min: -DEFAULT_UNBOUNDED_RANGE, max: DEFAULT_UNBOUNDED_RANGE };
}

function realBounds(variable: ConstraintVariable): { min: number; max: number } {
  return {
    min: variable.domain?.min ?? -DEFAULT_UNBOUNDED_RANGE,
    max: variable.domain?.max ?? DEFAULT_UNBOUNDED_RANGE,
  };
}

function finiteDomain(variable: ConstraintVariable): (boolean | number)[] | null {
  switch (variable.type) {
    case 'bool':
      return [false, true];
    case 'int': {
      if (variable.domain?.min === undefined || variable.domain?.max === undefined) return null;
      const min = Math.ceil(variable.domain.min);
      const max = Math.floor(variable.domain.max);
      if (max < min) return [];
      if (max - min + 1 > MAX_EXHAUSTIVE_ASSIGNMENTS) return null;
      return Array.from({ length: max - min + 1 }, (_, i) => min + i);
    }
    case 'bitvec': {
      const width = variable.bitWidth ?? DEFAULT_BIT_WIDTH;
      if (width > MAX_EXHAUSTIVE_BITVEC_WIDTH) return null;
      const min = Math.max(0, Math.ceil(variable.domain?.min ?? 0));
      const max = Math.min(2 ** width - 1, Math.floor(variable.domain?.max ?? 2 ** width - 1));
      if (max < min) return [];
      return Array.from({ length: max - min + 1 }, (_, i) => min + i);
    }
    case 'real':
      return null;
  }
}

function flipVariable(
  assignment: Assignment,
  variable: ConstraintVariable,
  landmarks: number[]
): Assignment[] {
  const neighbors: Assignment[] = [];
  const current = assignment.get(variable.name);
  if (current === undefined) return neighbors;

  const withValue = (value: boolean | number): void => {
    const neighbor = new Map(assignment);
    neighbor.set(variable.name, value);
    neighbors.push(neighbor);
  };

  switch (variable.type) {
    case 'bool':
      withValue(!current);
      break;

    case 'int': {
      const { min, max } = integerBounds(variable);
      const val = current as number;
      for (const delta of [-1, 1, -5, 5, -10, 10]) {
        const next = val + delta;
        if (next >= min && next <= max) withValue(next);
      }
      for (const value of landmarks) {
        if (Number.isInteger(value) && value >= min && value <= max) withValue(value);
      }
      break;
    }

    case 'real': {
      const { min, max } = realBounds(variable);
      const val = current as number;
      for (const delta of [-1, -0.1, 0.1, 1]) {
        const next = val + delta;
        if (next >= min && next <= max) withValue(next);
      }
      for (const value of landmarks) {
        if (value >= min && value <= max) withValue(value);
      }
      break;
    }

    case 'bitvec': {
      const bitWidth = variable.bitWidth ?? DEFAULT_BIT_WIDTH;
      const maxVal = 2 ** bitWidth - 1;
      const val = current as number;
      for (let bit = 0; bit < Math.min(bitWidth, 31); bit++) {
        const flipped = val ^ (1 << bit);
        if (flipped >= 0 && flipped <= maxVal) withValue(flipped);
      }
      for (const delta of [-1, 1]) {
        const next = val + delta;
        if (next >= 0 && next <= maxVal) withValue(next);
      }
      for (const value of landmarks) {
        if (Number.isInteger(value) && value >= 0 && value <= maxVal) withValue(value);
      }
      break;
    }
  }

  return neighbors;
}

function generateRandomAssignment(variables: ConstraintVariable[], random: RandomFn): Assignment {
  const assignment: Assignment = new Map();

  for (const v of variables) {
    switch (v.type) {
      case 'bool':
        assignment.set(v.name, random() < 0.5);
        break;
      case 'int': {
        const { min, max } = integerBounds(v);
        assignment.set(v.name, Math.floor(random() * (max - min + 1)) + min);
        break;
      }
      case 'real': {
        const { min, max } = realBounds(v);
        assignment.set(v.name, random() * (max - min) + min);
        break;
      }
      case 'bitvec': {
        const maxVal = 2 ** (v.bitWidth ?? DEFAULT_BIT_WIDTH) - 1;
        assignment.set(v.name, Math.floor(random() * (maxVal + 1)));
        break;
      }
    }
  }

  return assignment;
}

function objectiveOf(problem: CompiledProblem, assignment: Assignment): number | undefined {
  if (!problem.objective) return undefined;
  const value = problem.objective.evaluate(assignment);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function toCandidate(
  problem: CompiledProblem,
  assignment: Assignment,
  softScore: number
): Candidate {
  const model: ConstraintModel = { assignments: Object.fromEntries(assignment) };
  const objectiveValue = objectiveOf(problem, assignment);
  if (objectiveValue !== undefined) model.objectiveValue = objectiveValue;
  return { model, softScore };
}

function isBetterCandidate(
  candidate: Candidate,
  best: Candidate | null,
  problem: CompiledProblem
): boolean {
  if (!best) return true;
  if (candidate.softScore !== best.softScore) return candidate.softScore < best.softScore;
  if (!problem.objective) return false;
  const value = candidate.model.objectiveValue;
  const bestValue = best.model.objectiveValue;
  if (value === undefined) return false;
  if (bestValue === undefined) return true;
  return isBetterObjective(value, bestValue, problem.objective.type);
}

function needsOptimization(problem: CompiledProblem): boolean {
  return problem.objective !== undefined || problem.constraints.some((c) => !c.isHard);
}

function solveExhaustively(
  problem: CompiledProblem,
  domains: (boolean | number)[][],
  config: SimpleSATConfig
): SolverResult {
  const startTime = Date.now();
  const optimize = needsOptimization(problem);
  const indices = new Array<number>(domains.length).fill(0);
  let best: Candidate | null = null;

  if (domains.some((d) => d.length === 0)) return { status: 'unsat' };

  for (let iteration = 0; ; iteration++) {
    if ((iteration & 1023) === 0 && Date.now() - startTime > config.timeout) {
      return best ? { status: 'sat', model: best.model } : { status: 'timeout' };
    }

    const assignment: Assignment = new Map();
    problem.variables.forEach((v, i) => assignment.set(v.name, domains[i][indices[i]]));

    const check = checkAllConstraints(problem.constraints, assignment);
    if (check.satisfied) {
      const candidate = toCandidate(problem, assignment, check.softScore);
      if (!optimize) return { status: 'sat', model: candidate.model };
      if (isBetterCandidate(candidate, best, problem)) best = candidate;
    }

    let position = 0;
    while (position < indices.length) {
      indices[position]++;
      if (indices[position] < domains[position].length) break;
      indices[position] = 0;
      position++;
    }
    if (position === indices.length) break;
  }

  return best ? { status: 'sat', model: best.model } : { status: 'unsat' };
}

function cost(constraints: CompiledConstraint[], assignment: Assignment): number {
  const check = checkAllConstraints(constraints, assignment);
  return check.violatedHard.length * HARD_VIOLATION_COST + check.softScore;
}

function solveWithLocalSearch(
  problem: CompiledProblem,
  config: SimpleSATConfig,
  random: RandomFn
): SolverResult {
  const startTime = Date.now();
  const optimize = needsOptimization(problem);
  let assignment = generateInitialAssignment(problem.variables);
  let currentCost = cost(problem.constraints, assignment);
  let best: Candidate | null = null;
  let fewestViolations = Infinity;
  let stagnation = 0;
  let iteration = 0;

  for (; iteration < config.maxIterations; iteration++) {
    if (Date.now() - startTime > config.timeout) {
      return best ? { status: 'sat', model: best.model } : { status: 'timeout' };
    }

    const check = checkAllConstraints(problem.constraints, assignment);
    fewestViolations = Math.min(fewestViolations, check.violatedHard.length);

    if (check.satisfied) {
      const candidate = toCandidate(problem, assignment, check.softScore);
      if (!optimize) return { status: 'sat', model: candidate.model };
      if (isBetterCandidate(candidate, best, problem)) {
        best = candidate;
        stagnation = 0;
      }
    }

    let moved = false;
    for (const variable of problem.variables) {
      for (const neighbor of flipVariable(assignment, variable, problem.landmarks)) {
        const neighborCost = cost(problem.constraints, neighbor);
        const improvesCost = neighborCost < currentCost;
        const improvesObjective =
          neighborCost === currentCost &&
          check.satisfied &&
          problem.objective !== undefined &&
          isBetterCandidate(
            toCandidate(problem, neighbor, check.softScore),
            toCandidate(problem, assignment, check.softScore),
            problem
          );

        if (improvesCost || improvesObjective) {
          assignment = neighbor;
          currentCost = neighborCost;
          moved = true;
          break;
        }
      }
      if (moved) break;
    }

    if (!moved) stagnation++;

    if (stagnation > 100) {
      assignment = generateRandomAssignment(problem.variables, random);
      currentCost = cost(problem.constraints, assignment);
      stagnation = 0;
    } else if (!moved) {
      const randomVar = problem.variables[Math.floor(random() * problem.variables.length)];
      const neighbors = flipVariable(assignment, randomVar, problem.landmarks);
      if (neighbors.length > 0) {
        assignment = neighbors[Math.floor(random() * neighbors.length)];
        currentCost = cost(problem.constraints, assignment);
      }
    }
  }

  if (best) return { status: 'sat', model: best.model };

  return {
    status: 'unknown',
    reason: `Could not find satisfying assignment after ${iteration} iterations. Best had ${fewestViolations} violations.`,
  };
}

export function solveSAT(
  problem: ConstraintProblem,
  config: Partial<SimpleSATConfig> = {}
): SolverResult {
  const mergedConfig = { ...DEFAULT_CONFIG, ...config };
  const random: RandomFn =
    mergedConfig.randomSeed !== undefined
      ? createSeededRandom(mergedConfig.randomSeed)
      : Math.random;

  const seen = new Set<string>();
  for (const variable of problem.variables) {
    if (seen.has(variable.name)) {
      return { status: 'error', message: `Duplicate variable declaration: ${variable.name}` };
    }
    seen.add(variable.name);
  }

  let compiled: CompiledProblem;
  try {
    compiled = compileProblem(problem);
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : String(error) };
  }

  const domains = problem.variables.map(finiteDomain);
  const finite = domains.every((d): d is (boolean | number)[] => d !== null);
  if (finite) {
    const size = domains.reduce((acc, d) => acc * Math.max(d.length, 1), 1);
    if (size <= MAX_EXHAUSTIVE_ASSIGNMENTS) {
      return solveExhaustively(compiled, domains, mergedConfig);
    }
  }

  return solveWithLocalSearch(compiled, mergedConfig, random);
}

function kindOfValue(value: boolean | number | undefined): Kind {
  if (typeof value === 'boolean') return 'bool';
  return value === undefined || Number.isInteger(value) ? 'int' : 'real';
}

function compileOrBreak(
  constraint: Constraint,
  kindOf: (name: string) => Kind | undefined
): CompiledConstraint {
  try {
    return compileConstraint(constraint, kindOf);
  } catch {
    const { id, isHard, weight = 1 } = constraint;
    return { id, isHard, weight, holds: () => false };
  }
}

export class SimpleSATSolver {
  private config: SimpleSATConfig;

  constructor(config: Partial<SimpleSATConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  solve(problem: ConstraintProblem): SolverResult {
    return solveSAT(problem, this.config);
  }

  check(problem: ConstraintProblem, assignment: Record<string, boolean | number>): boolean {
    return this.evaluate(problem, assignment).satisfied;
  }

  /**
   * What an assignment breaks. A constraint that has no meaning, such as a sum with a boolean,
   * counts as broken, and a variable nobody declared has the type of its value.
   */
  evaluate(
    problem: ConstraintProblem,
    assignment: Record<string, boolean | number>
  ): {
    satisfied: boolean;
    violatedHard: string[];
    violatedSoft: string[];
    softScore: number;
  } {
    const values = new Map(Object.entries(assignment));
    const kinds = new Map(problem.variables.map((v) => [v.name, kindOfVariable(v)]));
    const kindOf = (name: string) => kinds.get(name) ?? kindOfValue(values.get(name));
    return checkAllConstraints(
      problem.constraints.map((constraint) => compileOrBreak(constraint, kindOf)),
      values
    );
  }
}

export function createSimpleSATSolver(config?: Partial<SimpleSATConfig>): SimpleSATSolver {
  return new SimpleSATSolver(config);
}
