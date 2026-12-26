import { describe, it, expect, vi } from 'vitest';
import type { ConstraintExpression, ConstraintProblem, SolverResult } from '@cogitator-ai/types';
import {
  ConstraintBuilder,
  type Expr,
  allDifferent,
  and,
  atLeast,
  atMost,
  constant,
  createSimpleSATSolver,
  createUnsatAnalysisPrompt,
  exactly,
  expressionToString,
  formatProblemSummary,
  formatSolverResultForLLM,
  iff,
  implies,
  isZ3Available,
  ite,
  not,
  or,
  parseNLConstraintsResponse,
  problemToString,
  product,
  solve,
  solveSAT,
  solveWithZ3,
  sum,
  variable,
} from '../constraints';

type Values = Record<string, boolean | number>;

function assignments(result: SolverResult): Values {
  if (result.status !== 'sat') throw new Error(`expected sat, got ${JSON.stringify(result)}`);
  return result.model.assignments;
}

function objective(result: SolverResult): number | undefined {
  return result.status === 'sat' ? result.model.objectiveValue : undefined;
}

const backends: Array<[string, (problem: ConstraintProblem) => Promise<SolverResult>]> = [
  ['simple-sat', async (problem) => solveSAT(problem)],
];
if (await isZ3Available()) backends.push(['z3', (problem) => solveWithZ3(problem)]);

const x = variable('x');
const y = variable('y');
const p = variable('p');
const q = variable('q');

/** Statements about x = 7, y = 3, p = true and q = false. */
const STATEMENTS: Array<[() => Expr, boolean]> = [
  [() => x.add(y).eq(10), true],
  [() => x.sub(y).eq(4), true],
  [() => y.sub(x).eq(4), false],
  [() => x.mul(y).eq(21), true],
  [() => x.add(5).div(y).eq(4), true],
  [() => x.mod(y).eq(1), true],
  [() => y.pow(2).eq(9), true],
  [() => y.sub(x).abs().eq(4), true],
  [() => x.abs().eq(7), true],
  [() => x.min(y).eq(3), true],
  [() => x.max(y).eq(7), true],
  [() => sum(x, y, 5).eq(15), true],
  [() => product(x, y, 2).eq(42), true],
  [() => x.eq(y), false],
  [() => x.neq(y), true],
  [() => x.neq(7), false],
  [() => x.gt(y), true],
  [() => x.gt(7), false],
  [() => x.gte(7), true],
  [() => x.gte(8), false],
  [() => y.lt(x), true],
  [() => x.lt(7), false],
  [() => x.lte(7), true],
  [() => x.lte(6), false],
  [() => p, true],
  [() => q, false],
  [() => p.and(q), false],
  [() => and(p, p, true), true],
  [() => and(p, q), false],
  [() => and(p, p, q), false],
  [() => q.or(p), true],
  [() => or(q, q, false), false],
  [() => or(q, p), true],
  [() => or(q, q, p), true],
  [() => q.not(), true],
  [() => p.eq(true), true],
  [() => p.neq(q), true],
  [() => implies(p, q), false],
  [() => implies(q, p), true],
  [() => implies(false, q), true],
  [() => implies(p, p), true],
  [() => iff(p, q), false],
  [() => iff(q, false), true],
  [() => ite(p, x, y).eq(7), true],
  [() => ite(q, x, y).eq(3), true],
  [() => ite(p, q, p), false],
  [() => allDifferent(x, y, x.add(1)), true],
  [() => allDifferent(x, y, x), false],
  [() => allDifferent(p, q), true],
  [() => allDifferent(p, q, p), false],
  [() => atMost(2, p, q, q), true],
  [() => atMost(1, p, q, q), true],
  [() => atMost(1, p, p, q), false],
  [() => atLeast(1, p, p, q), true],
  [() => atLeast(2, p, p, q), true],
  [() => atLeast(2, p, q, q), false],
  [() => exactly(1, p, q, q), true],
  [() => exactly(1, p, p, q), false],
  [() => exactly(1, q, q, q), false],
];

describe.each(backends)('%s', (_name, run) => {
  it.each(
    STATEMENTS.map(([make, holds]) => [expressionToString(make().expression), holds, make] as const)
  )('%s is %s', async (_text, holds, make) => {
    const expr = make();
    const statuses = await Promise.all(
      [expr, not(expr)].map(async (statement) => {
        const b = ConstraintBuilder.create();
        b.int('x', 7, 7);
        b.int('y', 3, 3);
        b.assert(b.bool('p'));
        b.assert(b.bool('q').not());
        b.assert(statement);
        return (await run(b.build())).status;
      })
    );
    expect(statuses).toEqual(holds ? ['sat', 'unsat'] : ['unsat', 'sat']);
  });

  it('finds the only solution of a puzzle', async () => {
    const b = ConstraintBuilder.create();
    const cells = b.intArray('c', 3, 1, 3);
    const [first, second, third] = cells;
    b.assert(allDifferent(...cells));
    b.assert(first.gt(second));
    b.assert(second.gt(third));
    expect(assignments(await run(b.build()))).toEqual({ c_0: 3, c_1: 2, c_2: 1 });
  });

  it('counts flags with ite', async () => {
    const b = ConstraintBuilder.create();
    const flags = b.boolArray('f', 4);
    const n = b.int('n', 0, 4);
    b.assert(exactly(2, ...flags));
    b.assert(n.eq(sum(...flags.map((flag) => ite(flag, 1, 0)))));
    const values = assignments(await run(b.build()));
    expect(values.n).toBe(2);
    expect(flags.filter((_, i) => values[`f_${i}`] === true)).toHaveLength(2);
  });

  it('proves that a problem has no solution', async () => {
    const b = ConstraintBuilder.create();
    b.assert(
      b
        .int('x', 0, 5)
        .add(b.int('y', 0, 5))
        .eq(20)
    );
    expect(await run(b.build())).toEqual({ status: 'unsat' });
  });

  it('stays inside a negative domain', async () => {
    const b = ConstraintBuilder.create();
    b.assert(b.int('x', -10, -1).lt(-9));
    expect(assignments(await run(b.build())).x).toBe(-10);
  });

  it('finds the optimum in both directions', async () => {
    const b = ConstraintBuilder.create();
    const goal = b
      .int('x', 0, 10)
      .mul(2)
      .add(b.int('y', 0, 10));
    b.assert(x.add(y).lte(12));
    b.assert(x.add(y).gte(3));
    expect(objective(await run(b.clone().maximize(goal).build()))).toBe(22);
    const least = await run(b.minimize(goal).build());
    expect(objective(least)).toBe(3);
    expect(assignments(least)).toEqual({ x: 0, y: 3 });
  });

  it('breaks the cheapest soft constraints and no hard one', async () => {
    const b = ConstraintBuilder.create();
    const n = b.int('n', 0, 10);
    b.soft(n.eq(3), 5);
    b.soft(n.eq(7), 3);
    b.soft(n.gt(6), 3);
    expect(assignments(await run(b.build())).n).toBe(7);
    b.assert(n.lt(7));
    expect(assignments(await run(b.build())).n).toBe(3);
  });

  it('works with unsigned bit-vectors', async () => {
    const b = ConstraintBuilder.create();
    const v = b.bitvec('v', 8);
    b.assert(v.gt(200));
    b.assert(v.mod(7).eq(3));
    b.assert(v.lt(212));
    expect(assignments(await run(b.build())).v).toBe(206);
    b.assert(v.gt(206));
    expect((await run(b.build())).status).toBe('unsat');
  });

  it('proves that no integer lies between two fractions', async () => {
    const between = (min: number, max: number) => {
      const b = ConstraintBuilder.create();
      b.assert(b.bool('p'));
      b.int('n', min, max);
      return run(b.build());
    };
    expect(await between(2.2, 2.8)).toEqual({ status: 'unsat' });
    expect(assignments(await between(2.2, 3.8)).n).toBe(3);
  });

  it.each<[string, (b: ConstraintBuilder) => Expr, RegExp]>([
    ['a number as a constraint', (b) => b.int('n').add(1), /constraint .* expects a boolean/],
    ['an unknown variable', () => variable('ghost').eq(1), /Unknown variable: ghost/],
    ['a boolean in a sum', (b) => b.bool('f').add(1).eq(2), /add expects numeric operands/],
    ['a number compared with a boolean', (b) => b.int('n').eq(true), /eq expects a boolean/],
    ['mod of reals', (b) => b.real('r').mod(2).eq(1), /mod requires integer operands/],
    ['bit-vectors of two widths', (b) => b.bitvec('v', 8).eq(b.bitvec('w', 4)), /different widths/],
    [
      'a bit-vector with an integer',
      (b) => b.bitvec('v', 8).eq(b.int('n')),
      /cannot mix bit-vectors and integer/,
    ],
    [
      'a bit-vector with a real',
      (b) => b.bitvec('v', 8).eq(b.real('r')),
      /cannot mix bit-vectors and real/,
    ],
    [
      'a negative bit-vector literal',
      (b) => b.bitvec('v', 8).gt(-1),
      /non-negative integer literals/,
    ],
    ['a power of a bit-vector', (b) => b.bitvec('v', 8).pow(2).eq(1), /pow is not supported/],
    ['a fractional bound of a count', (b) => atMost(1.5, b.bool('f')), /constant integer bound/],
  ])('refuses %s', async (_what, build, message) => {
    const b = ConstraintBuilder.create();
    b.assert(build(b));
    expect(await run(b.build())).toEqual({
      status: 'error',
      message: expect.stringMatching(message),
    });
  });

  it.each<[string, (b: ConstraintBuilder) => Expr]>([
    [
      'a division guarded by or',
      (b) => {
        const d = b.int('d', 0, 0);
        return d.eq(0).or(constant(10).div(d).gt(1));
      },
    ],
    [
      'a division guarded by implies',
      (b) => {
        const d = b.int('d', 0, 0);
        return implies(d.neq(0), constant(10).div(d).gt(1));
      },
    ],
    ['7 div 2', (b) => b.int('n', 7, 7).div(2).eq(3)],
    ['-7 div 2', (b) => b.int('n', -7, -7).div(2).eq(-4)],
    ['-7 div -2', (b) => b.int('n', -7, -7).div(-2).eq(4)],
    ['-7 mod 2', (b) => b.int('n', -7, -7).mod(2).eq(1)],
    ['-1 mod -3', (b) => b.int('n', -1, -1).mod(-3).eq(2)],
    ['a real quotient', (b) => b.real('r', 7, 7).div(2).eq(3.5)],
    ['a sum past the width', (b) => b.bitvec('v', 8).add(1).eq(0)],
    ['a difference below 0', (b) => b.bitvec('v', 8).sub(1).eq(255)],
    ['a product past the width', (b) => b.bitvec('v', 8).mul(2).eq(b.bitvec('w', 8).add(255))],
    ['a literal past the width', (b) => b.bitvec('v', 8).eq(300)],
  ])('agrees that %s works', async (_what, build) => {
    const b = ConstraintBuilder.create();
    b.assert(build(b));
    const result = await run(b.build());
    expect(result.status).toBe('sat');
  });

  it('gives a bit-vector without a width 32 bits', async () => {
    const problem = (value: number): ConstraintProblem => ({
      id: 'p',
      variables: [{ name: 'v', type: 'bitvec' }],
      constraints: [{ id: 'c', isHard: true, expression: variable('v').eq(value).expression }],
    });
    expect(assignments(await run(problem(4_000_000_000))).v).toBe(4_000_000_000);
    expect(assignments(await run(problem(2 ** 32 + 1))).v).toBe(1);
  });

  it('refuses two variables of one name', async () => {
    const result = await run({
      id: 'dup',
      variables: [
        { name: 'x', type: 'bool' },
        { name: 'x', type: 'int' },
      ],
      constraints: [],
    });
    expect(result).toEqual({
      status: 'error',
      message: expect.stringMatching(/Duplicate variable/),
    });
  });
});

describe('simple-sat without a finite domain', () => {
  const search = (build: (b: ConstraintBuilder) => void, config = {}) => {
    const b = ConstraintBuilder.create();
    build(b);
    return solveSAT(b.build(), { randomSeed: 7, ...config });
  };

  it('finds a real number in a narrow window', () => {
    const values = assignments(
      search((b) => {
        const r = b.real('r', 0, 10);
        b.assert(r.gt(4.5));
        b.assert(r.lt(5.5));
      })
    );
    expect(values.r).toBeGreaterThan(4.5);
    expect(values.r).toBeLessThan(5.5);
  });

  it('respects the one bound an integer has', () => {
    const above = assignments(search((b) => b.assert(b.int('n', 40).mod(7).eq(0))));
    expect(above.n).toBeGreaterThanOrEqual(40);
    expect((above.n as number) % 7).toBe(0);
    const below = assignments(search((b) => b.assert(b.int('n', undefined, -40).lt(-45))));
    expect(below.n).toBeLessThan(-45);
  });

  it('says it does not know instead of unsat', () => {
    const result = search(
      (b) => {
        const r = b.real('r', 0, 1);
        b.assert(r.gt(2));
      },
      { maxIterations: 200 }
    );
    expect(result.status).toBe('unknown');
  });

  it('does not call a problem unsat that is too big to try out', () => {
    const result = search(
      (b) => {
        const [n, m, k] = b.intArray('n', 3, 0, 300);
        b.assert(n.add(m).add(k).gt(900));
      },
      { maxIterations: 200 }
    );
    expect(result.status).toBe('unknown');
  });

  it('searches wide bit-vectors and flags inside their range', () => {
    for (let randomSeed = 0; randomSeed < 5; randomSeed++) {
      const { v, flag, n } = assignments(
        search(
          (b) => {
            const wide = b.bitvec('v', 24);
            b.assert(wide.gt(2 ** 23));
            b.assert(b.bool('flag'));
            b.assert(b.int('n', -2000).lt(-1500));
          },
          { randomSeed }
        )
      );
      expect(v).toBeGreaterThan(2 ** 23);
      expect(v).toBeLessThan(2 ** 24);
      expect(flag).toBe(true);
      expect(n).toBeLessThan(-1500);
      expect(n).toBeGreaterThanOrEqual(-2000);
    }
  });

  it('improves an objective step by step', () => {
    const result = search((b) => {
      const n = b.int('n', 0);
      b.real('r', 0, 1);
      b.assert(n.lte(40));
      b.maximize(n);
    });
    expect(objective(result)).toBe(40);
  });

  it('gives up at the timeout', () => {
    const result = search((b) => b.assert(b.real('r', 0, 1).gt(2)), { timeout: -1 });
    expect(result).toEqual({ status: 'timeout' });
    expect(search((b) => b.assert(b.bool('p')), { timeout: -1 })).toEqual({ status: 'timeout' });
  });

  it('checks an assignment made elsewhere and prices what it breaks', () => {
    const b = ConstraintBuilder.create();
    b.assert(x.gt(1));
    b.assert(y.gt(1));
    b.soft(x.eq(9), 4);
    b.soft(y.eq(9));
    const problem = b.build();
    const [first, second, third, fourth] = problem.constraints.map((constraint) => constraint.id);
    const solver = createSimpleSATSolver();
    expect(solver.check(problem, { x: 2, y: 2 })).toBe(true);
    expect(solver.check(problem, { x: 2, y: 1 })).toBe(false);
    expect(solver.check(problem, { x: 2 })).toBe(false);
    expect(solver.check(ConstraintBuilder.create().assert(x.gt(1).not()).build(), {})).toBe(false);
    expect(solver.evaluate(problem, { x: 0, y: 1 })).toEqual({
      satisfied: false,
      violatedHard: [first, second],
      violatedSoft: [third, fourth],
      softScore: 5,
    });
    const odd = ConstraintBuilder.create().assert(p.eq(true)).soft(x.add(p).eq(1)).soft(y.eq(1), 0);
    const [, sum, free] = odd.build().constraints;
    expect(solver.evaluate(odd.build(), { p: true, x: 0, y: 0 })).toEqual({
      satisfied: true,
      violatedHard: [],
      violatedSoft: [sum.id, free.id],
      softScore: 1,
    });
  });

  it('gives the same answer for the same seed', () => {
    const build = (b: ConstraintBuilder) => {
      b.assert(b.real('r').add(b.real('s')).gt(1500));
    };
    expect(search(build)).toEqual(search(build));
  });
});

describe.skipIf(backends.length < 2)('z3 beyond finite domains', () => {
  const z3 = (build: (b: ConstraintBuilder) => void, config = {}) => {
    const b = ConstraintBuilder.create();
    build(b);
    return solveWithZ3(b.build(), config);
  };

  it('mixes integers and reals under an objective', async () => {
    const result = await z3((b) => {
      const n = b.int('n', 0, 10);
      const r = b.real('r', 0, 5);
      b.assert(r.gt(1.5));
      b.assert(r.add(n).lt(11.75));
      b.maximize(n);
    });
    const { n, r } = assignments(result) as { n: number; r: number };
    expect([n, objective(result)]).toEqual([10, 10]);
    expect(r).toBeGreaterThan(1.5);
    expect(r).toBeLessThan(1.75);
  });

  it.each(['maximize', 'minimize'] as const)(
    'does not call a value the optimum when there is none: %s',
    async (direction) => {
      const result = await z3((b) => b[direction](b.int('n')));
      expect(result).toEqual({
        status: 'unknown',
        reason: expect.stringMatching(/^The objective has no m(ax|in)imum/),
      });
    }
  );

  it('proves unsatisfiability without bounds', async () => {
    const result = await z3((b) => {
      const n = b.int('n');
      b.assert(n.mul(2).eq(7));
    });
    expect(result.status).toBe('unsat');
  });

  it('reports the value of an objective it was told not to optimize', async () => {
    const result = await z3(
      (b) => {
        const n = b.int('n', 0, 10);
        b.assert(n.eq(4));
        b.maximize(n.mul(2));
      },
      { enableOptimization: false }
    );
    expect(objective(result)).toBe(8);
  });

  it('computes with bit-vectors', async () => {
    const result = await z3((b) => {
      const v = b.bitvec('v', 8);
      const w = b.bitvec('w', 8);
      b.assert(w.eq(12));
      b.assert(v.eq(w.mul(2).sub(4).add(1).div(2)));
      b.assert(v.min(w).eq(10));
      b.assert(v.max(w).eq(12));
      b.assert(v.lte(10).and(v.gte(10)).and(v.neq(w)));
      b.assert(ite(v.lt(w), v, w).eq(v.abs()));
    });
    expect(assignments(result)).toEqual({ v: 10, w: 12 });
  });

  it('keeps every bound of a variable', async () => {
    const value = async (build: (b: ConstraintBuilder) => Expr) =>
      assignments(
        await z3((b) => {
          b.maximize(build(b));
        })
      );
    expect(await value((b) => b.int('n', undefined, 7))).toEqual({ n: 7 });
    expect(await value((b) => b.int('n', 7).mul(-1))).toEqual({ n: 7 });
    expect(await value((b) => b.real('r', -1, 0.5))).toEqual({ r: 0.5 });
  });

  it('gives up at the timeout and says so', async () => {
    const result = await z3(
      (b) => {
        const [i, j, k] = b.intArray('n', 3, 1);
        b.assert(i.pow(3).add(j.pow(3)).eq(k.pow(3)));
      },
      { timeout: 50 }
    );
    expect(result).toEqual({ status: 'timeout' });
  });

  it.each<[string, ConstraintExpression, RegExp]>([
    [
      'not',
      { type: 'operation', operator: 'not', operands: [] },
      /not expects 1 operand\(s\), got 0/,
    ],
    [
      'eq',
      { type: 'operation', operator: 'eq', operands: [{ type: 'constant', value: 1 }] },
      /eq expects 2 operand\(s\), got 1/,
    ],
    [
      'add',
      {
        type: 'operation',
        operator: 'eq',
        operands: [
          { type: 'operation', operator: 'add', operands: [] },
          { type: 'constant', value: 0 },
        ],
      },
      /add requires operands/,
    ],
    [
      'an unknown operator',
      { type: 'operation', operator: 'xor' as 'and', operands: [] },
      /Unsupported operator: xor/,
    ],
  ])('refuses a problem written by hand with a broken %s', async (_what, expression, message) => {
    const constraints = [{ id: 'c', expression, isHard: true }];
    expect(await solveWithZ3({ id: 'hand', variables: [], constraints })).toEqual({
      status: 'error',
      message: expect.stringMatching(message),
    });
  });

  it('does not hand out a number JavaScript cannot hold', async () => {
    const result = await z3((b) => b.assert(b.int('n').gt(Number.MAX_SAFE_INTEGER)));
    expect(result).toEqual({
      status: 'unknown',
      reason: expect.stringMatching(/exceeds safe integer range/),
    });
  });
});

describe('solve', () => {
  const unbounded = () => {
    const b = ConstraintBuilder.create();
    b.assert(b.int('n').mul(2).eq(7));
    return b.build();
  };

  it.skipIf(backends.length < 2)('proves with Z3 unless told otherwise', async () => {
    expect((await solve(unbounded())).status).toBe('unsat');
    expect((await solve(unbounded(), { solver: 'simple-sat', timeout: 20 })).status).not.toBe(
      'unsat'
    );
  });

  it('falls back to simple-sat without Z3, keeps its limits and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.resetModules();
    vi.doMock('../constraints/z3-wasm-solver', () => ({ isZ3Available: async () => false }));
    try {
      const { solve: solveWithout } = await import('../constraints');
      const b = ConstraintBuilder.create();
      b.assert(b.int('x', 1, 3).eq(2));
      expect(assignments(await solveWithout(b.build()))).toEqual({ x: 2 });
      expect(await solveWithout(b.build(), { timeout: -1 })).toEqual({ status: 'timeout' });
      expect(warn).toHaveBeenCalledTimes(1);

      const open = ConstraintBuilder.create();
      open.assert(open.real('r').gt(3));
      const seeded = () => solveWithout(open.build(), { randomSeed: 11 });
      expect(await seeded()).toEqual(await seeded());
      expect(await seeded()).toEqual(solveSAT(open.build(), { randomSeed: 11 }));
    } finally {
      vi.doUnmock('../constraints/z3-wasm-solver');
      vi.resetModules();
      warn.mockRestore();
    }
  });
});

describe('ConstraintBuilder', () => {
  it.each<[string, (b: ConstraintBuilder) => unknown, RegExp]>([
    ['a name declared twice', (b) => [b.int('x'), b.bool('x')], /already declared/],
    ['an empty domain', (b) => b.int('x', 5, 1), /empty domain \[5, 1\]/],
    ['a width of 0', (b) => b.bitvec('v', 0), /positive integer width/],
    ['a fractional width', (b) => b.bitvec('v', 1.5), /positive integer width/],
  ])('refuses %s', (_what, declare, message) => {
    expect(() => declare(ConstraintBuilder.create())).toThrow(message);
  });

  it('gives the empty aggregates their neutral value', () => {
    expect([and(), or(), sum(), product(), not(true)].map((e) => e.expression)).toEqual(
      [true, false, 0, 1, false].map((value) => constant(value).expression)
    );
    expect(and(x)).toBe(x);
    expect(or(false).expression).toEqual({ type: 'constant', value: false });
  });

  it('clones a problem that goes its own way, and clears one', () => {
    const b = ConstraintBuilder.create('base');
    b.assert(b.int('x', 0, 5).gt(1)).maximize(x);
    const copy = b.clone();
    copy.bool('p');
    copy.assert(p);
    b.clear();
    expect(b.build()).toMatchObject({ variables: [], constraints: [], objective: undefined });
    const problem = copy.build();
    expect(problem.name).toBe('base');
    expect(problem.variables.map((v) => v.name)).toEqual(['x', 'p']);
    expect(problem.constraints).toHaveLength(2);
    expect(problem.objective?.type).toBe('maximize');
  });
});

describe('text for people and models', () => {
  const b = ConstraintBuilder.create('scheduling');
  b.int('x', 1, 10);
  b.real('r', 0);
  b.bitvec('v', 4);
  b.bool('p');
  b.assert(x.add(2).lte(9), 'limit');
  b.soft(p.not(), 3, 'quiet');
  b.minimize(x);
  const problem = b.build();

  it('prints a whole problem', () => {
    expect(problemToString(problem)).toBe(
      [
        'Problem: scheduling',
        '',
        'Variables:',
        '  x: int [1, 10]',
        '  r: real [0, ∞]',
        '  v: bitvec (4 bits)',
        '  p: bool',
        '',
        'Constraints:',
        '  HARD: [limit] ((x + 2) ≤ 9)',
        '  SOFT: [quiet] ¬p (weight: 3)',
        '',
        'Objective: minimize x',
      ].join('\n')
    );
    expect(formatProblemSummary(problem)).toBe(
      'Problem: scheduling\nVariables: 4 (1 int, 1 real, 1 bitvec, 1 bool)\nConstraints: 1 hard, 1 soft\nObjective: minimize x'
    );
    expect(problemToString({ ...problem, name: undefined, objective: undefined })).not.toContain(
      'Objective'
    );
  });

  it.each<[SolverResult, string]>([
    [
      { status: 'sat', model: { assignments: { x: 1, p: false }, objectiveValue: 1 } },
      'Solution found:\n  x = 1\n  p = false\n  Objective value: 1',
    ],
    [{ status: 'unsat' }, 'No solution exists - the constraints are contradictory.'],
    [{ status: 'timeout' }, 'The solver timed out before finding a solution.'],
    [{ status: 'unknown', reason: 'incomplete' }, 'Solver returned unknown: incomplete'],
    [{ status: 'error', message: 'bad input' }, 'Solver error: bad input'],
  ])('tells the result %j apart', (result, text) => {
    expect(formatSolverResultForLLM(result)).toBe(text);
  });

  it('names the conflicting constraints of an unsat core', () => {
    const prompt = createUnsatAnalysisPrompt({
      problem,
      unsatCore: [problem.constraints[0].id, 'gone'],
    });
    expect(prompt).toContain('(conflicting constraints):\n  - [limit] ((x + 2) ≤ 9)\n  - gone');
  });
});

describe('parseNLConstraintsResponse', () => {
  it('reads the model out of the prose and drops malformed entries', () => {
    const parsed = parseNLConstraintsResponse(
      `Here {not json} is the model: ${JSON.stringify({
        variables: [
          { name: ' x ', type: 'int', domain: { min: 'a', max: 5 } },
          { name: 'y', type: 'quaternion', domain: { min: null } },
          { name: 'z', type: 'real', domain: 'any' },
          { type: 'bool' },
          'junk',
          null,
        ],
        constraints: [
          { description: 'a "quoted {" brace', expression: 'x > 1' },
          { expression: 'y < 2' },
          { description: 'no expression' },
        ],
        objective: { type: 'maximize', expression: 'x' },
      })} Done.`
    );
    expect(parsed).toEqual({
      variables: [
        { name: 'x', type: 'int', domain: { max: 5 } },
        { name: 'y', type: 'int', domain: undefined },
        { name: 'z', type: 'real', domain: undefined },
      ],
      constraints: [
        { description: 'a "quoted {" brace', expression: 'x > 1' },
        { description: '', expression: 'y < 2' },
      ],
      objective: { type: 'maximize', expression: 'x' },
    });
  });

  it('gives empty lists for wrong shapes and null without JSON', () => {
    expect(
      parseNLConstraintsResponse(
        '{"variables": 1, "constraints": "oops", "objective": {"type": "maximize"}}'
      )
    ).toEqual({ variables: [], constraints: [], objective: undefined });
    expect(
      parseNLConstraintsResponse('{"objective": {"type": "best", "expression": "x"}}')?.objective
    ).toEqual({ type: 'minimize', expression: 'x' });
    for (const answer of ['no json', '{broken', '{not json}', '[1]']) {
      expect(parseNLConstraintsResponse(answer), answer).toBeNull();
    }
  });
});
