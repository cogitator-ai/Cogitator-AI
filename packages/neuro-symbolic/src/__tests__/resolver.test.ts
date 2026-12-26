import { describe, it, expect } from 'vitest';
import type { LogicProgrammingConfig, ProofTree } from '@cogitator-ai/types';
import {
  analyzeProofTree,
  createKnowledgeBase,
  createResolver,
  extractProofPaths,
  formatProofPath,
  formatProofTree,
  formatSolutions,
  parseQuery,
  parseTerm,
  proofTreeToJSON,
  proofTreeToMermaid,
  pruneProofTree,
  queryKnowledgeBase,
  termToString,
} from '../logic';
import { solve } from './solve';

const FAMILY = `
  parent(tom, bob).
  parent(bob, ann).
  parent(bob, pat).
  ancestor(X, Y) :- parent(X, Y).
  ancestor(X, Z) :- parent(X, Y), ancestor(Y, Z).
`;

const query = (program: string, goal: string, config?: Partial<LogicProgrammingConfig>) =>
  queryKnowledgeBase(createKnowledgeBase(program), goal, config);

function trace(program: string, goal: string): ProofTree {
  return query(program, goal, { traceExecution: true }).proofTree!;
}

describe('facts and rules', () => {
  it.each([
    ['parent(tom, bob)', 'true.'],
    ['parent(tom, ann)', 'false.'],
    ['parent(X)', 'false.'],
    ['parent(bob, X)', 'X = ann ;\nX = pat.'],
    ['ancestor(tom, X)', 'X = bob ;\nX = ann ;\nX = pat.'],
    ['ancestor(X, ann), parent(tom, X)', 'X = bob.'],
    ['parent(X, Y), parent(Y, ann)', 'X = tom, Y = bob.'],
  ])('%s gives %s', (goal, answer) => {
    expect(solve(FAMILY, goal)).toBe(answer);
  });

  it('builds long lists through recursion', () => {
    const program = 'upto(0, []) :- !. upto(N, [N|T]) :- M is N - 1, upto(M, T).';
    expect(solve(program, 'upto(150, L), length(L, Len)', { maxDepth: 2000 })).toMatch(
      /Len = 150\.$/
    );
  });

  it('leaves the variables of a clause apart in every use of it', () => {
    expect(solve('pair(X, Y) :- X = 1, Y = 2.', 'pair(Y, X), pair(A, X)')).toBe(
      'Y = 1, X = 2, A = 1.'
    );
  });
});

describe('names', () => {
  it('keeps the variables of a query apart from those of the clauses', () => {
    const program = 'p(X, X). q(X, b).';
    expect(solve(program, 'p(X__1, 5)')).toBe('X__1 = 5.');
    expect(solve(program, 'X__1 = a, X___2 = c, q(d, R)')).toBe('X__1 = a, X___2 = c, R = b.');
  });

  it.each([
    ['length(amazon, 6400).', 'length(amazon, L)', 'L = 6400.'],
    ['length(amazon, 6400).', 'length([a, b], L)', 'L = 2.'],
    ['last(X, tom) :- runner(X). runner(bob).', 'last(bob, W)', 'W = tom.'],
    [
      'member(X, [X|_]). member(X, [_|T]) :- member(X, T).',
      'member(c, [a, b]) ; member(X, [a, b])',
      'X = a ;\nX = b.',
    ],
  ])('asks the clauses of a program where a builtin has no answer: %s', (program, goal, answer) => {
    expect(solve(program, goal)).toBe(answer);
  });

  it('leaves the search in a long list to the builtin when a program defines it too', () => {
    const list = Array.from({ length: 200 }, (_, i) => i).join(', ');
    const own = 'member(X, [X|_]). member(X, [_|T]) :- member(X, T).';
    expect(solve(own, `\\+ member(x, [${list}])`)).toBe('true.');
  });
});

describe('cut', () => {
  it.each([
    ['a(X) :- b(X). a(z). b(1) :- !. b(2).', 'a(X)', 'X = 1 ;\nX = z.'],
    ['p(1). p(2). q(a). q(b).', 'p(X), !, q(Y)', 'X = 1, Y = a ;\nX = 1, Y = b.'],
    ['p(1). p(2).', 'call((p(X), !)) ; X = 3', 'X = 1 ;\nX = 3.'],
    ['p(1). p(2).', '(p(X), ! ; X = 3)', 'X = 1.'],
    ['p(1). p(2). t(X) :- (p(X), ! ; X = 3). t(4).', 't(X)', 'X = 1.'],
    ['p(1). p(2). t(X) :- p(X), (true -> ! ; true). t(4).', 't(X)', 'X = 1.'],
    ['p(1). p(2). t(X) :- p(X), !, fail. t(4).', 't(X)', 'false.'],
    ['t(X) :- between(1, 5, X), !. t(9).', 't(X)', 'X = 1.'],
    ['t(X) :- member(X, [a, b]), !. t(c).', 't(X)', 'X = a.'],
    ['p(1). p(2). t(X) :- p(X), \\+ (!, fail). t(4).', 't(X)', 'X = 1 ;\nX = 2 ;\nX = 4.'],
  ])('%s %s', (program, goal, answer) => {
    expect(solve(program, goal)).toBe(answer);
  });

  it('picks one clause by its guard', () => {
    const program = `
      classify(X, neg) :- X < 0, !.
      classify(0, zero) :- !.
      classify(_, pos).
    `;
    expect([-3, 0, 4].map((x) => solve(program, `classify(${x}, C)`))).toEqual([
      'C = neg.',
      'C = zero.',
      'C = pos.',
    ]);
  });

  it('is only true when the cut is turned off', () => {
    expect(solve('b(1) :- !. b(2).', 'b(X)', { enableCut: false })).toBe('X = 1 ;\nX = 2.');
  });
});

describe('control', () => {
  it.each([
    ['(1 > 0 -> R = pos ; R = neg)', 'R = pos.'],
    ['(0 > 1 -> R = pos ; R = neg)', 'R = neg.'],
    ['(p(X) -> true ; X = 9)', 'X = 1.'],
    ['(true -> fail ; true)', 'false.'],
    ['(fail -> true)', 'false.'],
    ['(true -> X = 1)', 'X = 1.'],
    ['(1 -> true ; true)', 'false.'],
    ['(true -> 1 ; true)', 'false.'],
    ['(fail ; true)', 'true.'],
    ['(X = 1 ; X = 2 ; X = 3)', 'X = 1 ;\nX = 2 ;\nX = 3.'],
    ['(1 ; X = 2)', 'X = 2.'],
    ['(X = 1 ; 2)', 'X = 1.'],
    ['call(p, X)', 'X = 1 ;\nX = 2 ;\nX = 3.'],
    ['call(add(1), 2, Z)', 'Z = 3.'],
    ['call(1)', 'false.'],
    ['G = p(2), G', 'G = p(2).'],
    ['\\+ p(4)', 'true.'],
    ['\\+ p(2)', 'false.'],
    ['\\+ 1', 'false.'],
    ['not(p(4))', 'true.'],
    ['\\+ \\+ p(X)', 'true.'],
    ['p(X), \\+ X = 2', 'X = 1 ;\nX = 3.'],
    ['findall(X, p(X), L)', 'L = [1, 2, 3].'],
    ['findall(X, fail, L)', 'L = [].'],
    ['findall(X-Y, (p(X), p(Y), X < Y), L)', 'L = [1 - 2, 1 - 3, 2 - 3].'],
    ['findall(X, p(X), [1, 2])', 'false.'],
    ['findall(X, 1, L)', 'false.'],
    ['forall(p(X), X > 0)', 'true.'],
    ['forall(p(X), X > 1)', 'false.'],
    ['forall(p(X), 1)', 'false.'],
    ['between(1, 3, X)', 'X = 1 ;\nX = 2 ;\nX = 3.'],
    ['between(3, 1, X)', 'false.'],
    ['between(1, inf, X), X * X > 50, !', 'X = 8.'],
    ['between(1, 3, 3)', 'true.'],
    ['between(1, 3, 1)', 'true.'],
    ['between(1, 3, 4)', 'false.'],
    ['between(1, 3, 0)', 'false.'],
    ['between(1, 3, 1.5)', 'false.'],
    ['between(1, 3, a)', 'false.'],
    ['between(0.5, 3, X)', 'false.'],
    ['between(a, 3, 2)', 'false.'],
    ['between(1, a, X)', 'false.'],
  ])('%s gives %s', (goal, answer) => {
    expect(solve('p(1). p(2). p(3). add(X, Y, Z) :- Z is X + Y.', goal)).toBe(answer);
  });

  it('looks negation up as a plain predicate when it is turned off', () => {
    expect(solve('not(p(1)).', 'not(p(1))', { enableNegation: false })).toBe('true.');
    expect(solve('', '\\+ fail', { enableNegation: false })).toBe('false.');
  });

  it('stops a negation at the first proof', () => {
    const { proofTree, success } = query('p(1). p(2). p(3).', '\\+ p(_)', { traceExecution: true });
    expect(success).toBe(false);
    expect(proofTree!.exploredNodes).toBe(3);
  });
});

describe('limits', () => {
  it('stops at maxSolutions, but not inside findall', () => {
    const program = 'n(1). n(2). n(3). n(4).';
    expect(solve(program, 'n(X)', { maxSolutions: 2 })).toBe('X = 1 ;\nX = 2.');
    expect(solve(program, 'n(X)', { maxSolutions: 0 })).toBe('false.');
    expect(solve(program, 'findall(X, n(X), L)', { maxSolutions: 1 })).toBe('L = [1, 2, 3, 4].');
  });

  it('ends an endless recursion at maxDepth and says so', () => {
    const result = query('loop(X) :- loop(X).', 'loop(a)', { maxDepth: 20 });
    expect(result.success).toBe(false);
    expect(result.explanation).toBe('Search depth limit (20) reached');
    expect(query('p(1).', 'p(2)').explanation).toBeUndefined();
    expect(query('p(1). p(X) :- p(X).', 'p(X)', { maxDepth: 5 }).explanation).toBe(
      'Search depth limit (5) reached, the answer may be incomplete'
    );
  });

  it.each([
    ['\\+ far(0)', false],
    ['\\+ \\+ far(0)', false],
    ['(far(0) -> R = near ; R = far)', false],
    ['forall(far(0), fail)', false],
    ['forall(member(X, [1]), far(0))', false],
    ['\\+ forall(member(X, [1]), far(0))', false],
    ['\\+ forall(member(X, [1, 2]), X > 1)', true],
    ['(near(0) -> R = near ; R = far)', true],
    ['\\+ \\+ near(0)', true],
    ['findall(X, few(X), L)', true],
  ])('concludes nothing from a search that was cut off: %s', (goal, success) => {
    const program = `
      far(0) :- far(1). far(X) :- X > 0, X < 90, Y is X + 1, far(Y). far(90).
      near(X) :- far(X). near(0).
      few(1). few(X) :- few(Y), X is Y + 1.`;
    const result = query(program, goal, { maxDepth: 30 });
    expect(result.success).toBe(success);
    const certain = success && !goal.startsWith('findall');
    expect(result.explanation).toEqual(
      certain ? undefined : expect.stringMatching(/^Search depth limit \(30\) reached/)
    );
  });

  it('unifies lists of thousands of elements', () => {
    expect(query('', 'length(A, 9000), length(B, 9000), A = B').success).toBe(true);
  });

  it.each(['length(L, 1000000)', 'functor(T, f, 1000000)'])(
    'refuses to build a term as large as in %s',
    (goal) => {
      const result = query('', goal);
      expect(result.success).toBe(false);
      expect(result.explanation).toMatch(/Resolution aborted: .* the limit is 100000/);
    }
  );

  it.each([
    'true, loop',
    'X = 1, loop',
    '!, loop',
    'call(loop)',
    '(fail ; loop)',
    '(loop ; fail)',
    '(true -> loop ; true)',
    '(loop -> true ; fail)',
    '\\+ fail, loop',
    'findall(X, member(X, [1]), L), loop',
    'forall(fail, true), loop',
    'between(1, 1, X), loop',
    'between(1, 1, 1), loop',
  ])('counts the depth through loop :- %s', (body) => {
    const result = query(`loop :- ${body}.`, 'loop', { maxDepth: 60, timeout: 5000 });
    expect(result.explanation).toBe('Search depth limit (60) reached');
  });

  it.each([
    'n(X), X < 0',
    '\\+ (n(X), X < 0)',
    'findall(X, n(X), L)',
    'forall(n(X), X >= 0)',
    '((n(X), X < 0) -> true ; true)',
  ])('ends %s at the timeout without an answer', (goal) => {
    const result = query('n(0). n(X) :- n(Y), X is Y + 1.', goal, {
      timeout: 15,
      maxDepth: 1_000_000,
    });
    expect(result.success).toBe(false);
    expect(result.explanation).toBe('Query timed out after 15ms');
  });

  it('takes a new limit from updateConfig', () => {
    const resolver = createResolver(createKnowledgeBase('n(1). n(2).'), { maxSolutions: 1 });
    const goals = parseQuery('n(X)').value!;
    expect(resolver.query(goals).solutions).toHaveLength(1);
    resolver.updateConfig({ maxSolutions: 5 });
    expect(resolver.query(goals).solutions).toHaveLength(2);
  });
});

describe('results', () => {
  it('reports the variables of the query and no underscore ones', () => {
    const result = query('p(1, a). p(2, b).', 'p(_, X), p(_Ignored, _), Y = Z');
    expect(result.solutions.map((solution) => [...solution.keys()])).toEqual(
      Array.from({ length: 4 }, () => ['X', 'Y'])
    );
  });

  it('answers a query it cannot read with the syntax error and no confidence', () => {
    expect(query('p(1).', 'p(')).toEqual({
      success: false,
      solutions: [],
      explanation: expect.stringMatching(/Unexpected end of input/),
      confidence: 0,
    });
    expect(query('p(1).', 'p(1)')).toMatchObject({ confidence: 1, proofTree: undefined });
  });

  it('proves a goal and collects a template', () => {
    const resolver = createResolver(createKnowledgeBase(FAMILY));
    const [goal] = parseQuery('parent(bob, X)').value!;
    expect(resolver.prove(goal)).toBe(true);
    expect(resolver.prove(parseQuery('parent(ann, X)').value![0])).toBe(false);
    expect(resolver.findAll(goal, parseTerm('child(X)').value!).map(termToString)).toEqual([
      'child(ann)',
      'child(pat)',
    ]);
  });

  it('prints a success without solutions as true', () => {
    expect(formatSolutions({ success: true, solutions: [], confidence: 1 })).toBe('true.');
  });
});

describe('proof tree', () => {
  const program = 'human(socrates). mortal(X) :- human(X). mortal(X) :- god(X).';

  it('draws goals, bindings and the clauses used under a closed box', () => {
    const lines = formatProofTree(trace(program, 'mortal(Who)')).split('\n');
    expect(new Set(lines.slice(0, 8).map((line) => line.length))).toEqual(new Set([66]));
    expect(lines[3]).toContain('Solutions: 1 ');
    expect(lines.slice(9)).toEqual([
      '✓ ?-(mortal(Who))',
      '├── ✓ mortal(Who) {Who=X__1} ← mortal(X__1) :- human(X__1)',
      '│   └── ✓ human(X__1) {Who=X__1, X__1=socrates} ← human(socrates)',
      '└── ✗ mortal(Who) {Who=X__3} ← mortal(X__3) :- god(X__3)',
    ]);
  });

  it('hides what it is told to hide', () => {
    const tree = trace(program, 'mortal(Who)');
    const body = (options: Parameters<typeof formatProofTree>[1]) =>
      formatProofTree(tree, options).split('\n').slice(9);
    expect(
      body({ showSubstitutions: false, showClauseUsed: false, collapseFailures: true })
    ).toEqual(['✓ ?-(mortal(Who))', '├── ✓ mortal(Who)', '│   └── ✓ human(X__1)']);
    expect(body({ maxDepth: 0 })).toEqual(['✓ ?-(mortal(Who))']);
  });

  it('explains a solution as the path that proved it', () => {
    const paths = extractProofPaths(trace(program, 'mortal(Who)'));
    expect(paths).toHaveLength(1);
    expect(formatProofPath(paths[0], parseTerm('found(Who)').value)).toBe(
      [
        'Proof path:',
        '?-(mortal(Who))',
        '  mortal(Who) [using: mortal(X__1) :- human(X__1)]',
        '    human(X__1) [using: human(socrates)]',
        '',
        'Bindings:',
        '  Who = X__1',
        '  X__1 = socrates',
        '',
        'Result: found(socrates)',
      ].join('\n')
    );
  });

  it('keeps the paths of several solutions apart', () => {
    const paths = extractProofPaths(trace('p(1). p(2).', 'p(X)'));
    expect(paths.map((path) => formatProofPath(path))).toEqual(
      ['1', '2'].map(
        (n) => `Proof path:\n?-(p(X))\n  p(X) [using: p(${n})]\n\nBindings:\n  X = ${n}`
      )
    );
  });

  it('counts nodes and prunes failures without touching the tree', () => {
    const tree = trace(program, 'mortal(Who), !, true');
    const before = analyzeProofTree(tree);
    expect(before).toEqual({
      totalNodes: 6,
      successNodes: 5,
      failureNodes: 0,
      cutNodes: 1,
      leafNodes: 1,
      maxBranchingFactor: 1,
      avgBranchingFactor: 1,
      uniquePredicates: new Set(['?-/3', 'mortal/1', 'human/1', '!/0', 'true/0']),
    });

    const failing = trace(program, 'mortal(Who)');
    expect(analyzeProofTree(failing)).toMatchObject({
      totalNodes: 4,
      failureNodes: 1,
      leafNodes: 2,
      maxBranchingFactor: 2,
      avgBranchingFactor: 1.5,
    });
    const pruned = pruneProofTree(failing);
    expect(analyzeProofTree(pruned)).toMatchObject({ totalNodes: 3, failureNodes: 0 });
    expect(analyzeProofTree(pruneProofTree(failing, false)).totalNodes).toBe(4);
    expect(analyzeProofTree(failing).totalNodes).toBe(4);
  });

  it('exports the tree as a Mermaid graph with safe labels', () => {
    expect(proofTreeToMermaid(trace('p("a|b").', 'p(X) ; fail')).split('\n')).toEqual([
      'graph TD',
      '    N0["?-#40;#40;p#40;X#41; ; fail#41;#41;"]:::success',
      '    N1["p#40;X#41;"]:::success',
      '    N2["p#40;X#41;"]:::success',
      '    N1 --> N2',
      '    N0 --> N1',
      '    N3["fail"]:::failure',
      '    N4["fail"]:::failure',
      '    N3 --> N4',
      '    N0 --> N3',
    ]);
  });

  it('exports the tree as plain JSON', () => {
    const json = proofTreeToJSON(trace(program, 'mortal(Who)'));
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
    expect(json).toMatchObject({
      root: {
        goal: '?-(mortal(Who))',
        clause: null,
        children: [
          {
            goal: 'mortal(Who)',
            status: 'success',
            depth: 1,
            clause: { head: 'mortal(X__1)', body: ['human(X__1)'] },
          },
          { status: 'failure' },
        ],
      },
      solutions: [{ Who: 'socrates' }],
      stats: { exploredNodes: 4, maxDepth: 2 },
    });
  });
});
