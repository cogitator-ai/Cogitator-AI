import { describe, it, expect } from 'vitest';
import { KnowledgeBase, createKnowledgeBase, formatSolutions, queryKnowledgeBase } from '../logic';

const FAMILY = `
  parent(tom, bob).
  parent(bob, ann).
  grandparent(X, Z) :- parent(X, Y), parent(Y, Z).
`;

const ask = (kb: KnowledgeBase, query: string) => formatSolutions(queryKnowledgeBase(kb, query));

describe('KnowledgeBase', () => {
  it('loads nothing of a program with a syntax error', () => {
    const kb = new KnowledgeBase();
    const result = kb.consult('ok(1).\nbroken(.');
    expect(result.success).toBe(false);
    expect(result.errors[0]).toMatch(/line 2/);
    expect(kb.getPredicates()).toEqual([]);
    expect(kb.assert('no period')).toBe(false);
    expect(() => createKnowledgeBase('broken(.')).toThrow(/Failed to load logic program/);
  });

  it('refuses a fact that a builtin would hide from every query', () => {
    const kb = new KnowledgeBase();
    expect(kb.consult('ok(1). call(alice, bob). a = b.')).toEqual({
      success: false,
      errors: ['call/2', '=/2'].map((name) => expect.stringContaining(`${name} is built in`)),
    });
    expect(kb.assert('forall(a, b).')).toBe(false);
    expect(kb.getPredicates()).toEqual([]);
    expect(kb.consult('not(X) :- X, !, fail. not(_). true. length(amazon, 6400).').success).toBe(
      true
    );
  });

  it.each([
    'h :- x, (a ; b).',
    'h :- a ; b.',
    'h :- x, (a -> b ; c), \\+ (d, e).',
    'h(X) :- X = (a :- b), y.',
  ])('prints %s so that it means the same when read back', (text) => {
    const kb = createKnowledgeBase(text);
    expect(kb.toString()).toBe(text);
    expect(createKnowledgeBase(kb.toString()).getAllClauses()).toEqual(kb.getAllClauses());
  });

  it('counts facts, rules and body goals as clauses come and go', () => {
    const kb = createKnowledgeBase(
      `${FAMILY} sibling(X, Y) :- parent(P, X), parent(P, Y), X \\= Y, true.`
    );
    expect(kb.getStats()).toEqual({
      factCount: 2,
      ruleCount: 2,
      predicates: ['parent/2', 'grandparent/2', 'sibling/2'],
      avgRuleBodyLength: 3,
    });

    expect(kb.retract(kb.getClauses('parent', 2)[0])).toBe(true);
    expect(kb.retract(kb.getClauses('sibling', 2)[0])).toBe(true);
    expect(kb.getStats()).toMatchObject({ factCount: 1, ruleCount: 1, avgRuleBodyLength: 2 });
    expect(ask(kb, 'parent(X, Y)')).toBe('X = bob, Y = ann.');

    expect(kb.assert('parent(X, Y) :- child(Y, X).')).toBe(true);
    expect(kb.retractAll('parent', 2)).toBe(2);
    expect(kb.retractAll('grandparent', 2)).toBe(1);
    expect(kb.retractAll('unknown', 1)).toBe(0);
    expect(kb.getStats()).toMatchObject({ factCount: 0, ruleCount: 0, avgRuleBodyLength: 0 });
  });

  it('takes out only a clause that is the same in head and body', () => {
    const kb = createKnowledgeBase('p(X) :- a(X). p(X) :- a(X), b(X). p(1).');
    const [clause] = createKnowledgeBase('p(X) :- a(X), c(X).').getAllClauses();
    expect(kb.retract(clause)).toBe(false);
    expect(kb.retract(createKnowledgeBase('q(1).').getAllClauses()[0])).toBe(false);
    expect(kb.retract(kb.getClauses('p', 1)[1])).toBe(true);
    expect(kb.toString()).toBe('p(X) :- a(X).\np(1).');
  });

  it('takes clauses as terms too', () => {
    const [rule] = createKnowledgeBase('q(X) :- p(X).').getAllClauses();
    const kb = createKnowledgeBase('p(1).');
    kb.assertRule(rule.head, rule.body);
    expect(ask(kb, 'q(X)')).toBe('X = 1.');
    kb.abolish('q', 1);
    expect(ask(kb, 'q(X)')).toBe('false.');
  });

  it('knows a predicate by name and arity while it has clauses', () => {
    const kb = createKnowledgeBase('p(1). p(1, 2).');
    expect([kb.hasPredicate('p', 1), kb.hasPredicate('p', 3)]).toEqual([true, false]);
    kb.retract(kb.getClauses('p', 1)[0]);
    expect(kb.hasPredicate('p', 1)).toBe(false);
    expect(kb.getPredicates()).toEqual(['p/2']);
    expect(kb.getClauses('p', 2)).toHaveLength(1);
    kb.clear();
    expect(kb.getStats()).toMatchObject({ factCount: 0, ruleCount: 0, predicates: [] });
  });

  it('keeps one copy of a clause unless duplicates are allowed', () => {
    const program = "v(1). v(1). v('1').";
    const single = new KnowledgeBase();
    single.consult(program);
    expect(single.getClauses('v', 1)).toHaveLength(2);
    expect(single.getStats().factCount).toBe(2);

    const bag = new KnowledgeBase({ allowDuplicates: true });
    bag.consult(program);
    expect(bag.getClauses('v', 1)).toHaveLength(3);
    bag.clone().assert('v(1).');
    expect(bag.getClauses('v', 1)).toHaveLength(3);
  });

  it('clones into a copy that shares nothing', () => {
    const kb = createKnowledgeBase(FAMILY);
    const clone = kb.clone();
    clone.assert('parent(ann, joe).');
    const [rule] = clone.getClauses('grandparent', 2);
    rule.body[0].args.reverse();
    rule.body.pop();
    expect(ask(kb, 'grandparent(X, Y)')).toBe('X = tom, Y = ann.');
    expect(kb.getStats().factCount).toBe(2);
    expect(clone.getStats()).toMatchObject({ factCount: 3, ruleCount: 1 });
  });

  it('merges another base in and skips what it already has', () => {
    const kb = createKnowledgeBase(FAMILY);
    kb.merge(createKnowledgeBase('parent(tom, bob). parent(ann, joe).'));
    expect(kb.getStats().factCount).toBe(3);
    expect(ask(kb, 'grandparent(bob, X)')).toBe('X = joe.');
  });

  it('gives back the same answers after an export and an import', () => {
    const kb = createKnowledgeBase(`${FAMILY} shape(point(1, "a"), [x|T]) :- eq(T, []).`);
    kb.getClauses('parent', 2)[0].metadata = {
      source: 'registry',
      confidence: 0.5,
      timestamp: new Date('2026-01-02T03:04:05Z'),
    };
    const restored = KnowledgeBase.import(kb.export());
    expect(restored.getAllClauses()).toEqual(kb.getAllClauses());
    expect(restored.getStats()).toEqual(kb.getStats());
    expect(ask(restored, 'grandparent(X, Y)')).toBe('X = tom, Y = ann.');
  });

  it.each([
    '{}',
    '{"clauses": [{"head": 1, "body": []}]}',
    '{"clauses": [{"head": {"type": "compound", "functor": "p", "args": [{"type": "atom"}]}, "body": []}]}',
    '{"clauses": [{"head": {"type": "atom", "value": "p"}, "body": []}]}',
  ])('refuses to import %s', (json) => {
    expect(() => KnowledgeBase.import(json)).toThrow(/Invalid knowledge base export/);
  });
});
