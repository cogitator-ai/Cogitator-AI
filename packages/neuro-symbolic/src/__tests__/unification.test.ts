import { describe, it, expect } from 'vitest';
import type { Substitution, Term } from '@cogitator-ai/types';
import {
  parseTerm,
  unify,
  applySubstitution,
  composeSubstitutions,
  getVariables,
  renameVariables,
  termsEqual,
  occursIn,
  termToString,
  substitutionToString,
} from '../logic';

function term(text: string): Term {
  const result = parseTerm(text);
  if (!result.value) throw new Error(result.error?.message);
  return result.value;
}

function bindings(subst: Substitution | null): Record<string, string> | null {
  if (!subst) return null;
  return Object.fromEntries(
    [...subst.keys()].map((name) => [
      name,
      termToString(applySubstitution({ type: 'variable', name }, subst)),
    ])
  );
}

const subst = (entries: Record<string, string>): Substitution =>
  new Map(Object.entries(entries).map(([name, value]) => [name, term(value)]));

describe('unify', () => {
  it.each<[string, string, Record<string, string>]>([
    ['foo', 'foo', {}],
    ['X', 'foo', { X: 'foo' }],
    ['foo', 'X', { X: 'foo' }],
    ['X', 'Y', { X: 'Y' }],
    ['f(X, b)', 'f(a, Y)', { X: 'a', Y: 'b' }],
    ['f(g(X))', 'f(g(a))', { X: 'a' }],
    ['f(X, X)', 'f(Y, a)', { X: 'a', Y: 'a' }],
    ['[X, b]', '[a, Y]', { X: 'a', Y: 'b' }],
    ['[a|T]', '[a, b, c]', { T: '[b, c]' }],
    ['[a, b, c]', '[a|T]', { T: '[b, c]' }],
    ['[a|T]', '[a]', { T: '[]' }],
    ['[a]', '[a|T]', { T: '[]' }],
    ['[a|T]', '[X, b|U]', { X: 'a', T: '[b|U]' }],
    ['[a|T]', '[a|U]', { T: 'U' }],
  ])('%s with %s', (left, right, expected) => {
    expect(bindings(unify(term(left), term(right)))).toEqual(expected);
  });

  it.each([
    ['foo', 'bar'],
    ['foo', '"foo"'],
    ['1', "'1'"],
    ['f(a)', 'g(a)'],
    ['f(a)', 'f(a, b)'],
    ['f(a, b)', 'f(a, c)'],
    ['f(X, X)', 'f(a, b)'],
    ['[a, b]', '[a]'],
    ['[a]', '[a, b]'],
    ['[a|T]', '[b, c]'],
    ['f(a)', '[a]'],
    ['X', 'f(X)'],
    ['X', '[a|X]'],
    ['f(X, Y)', 'f(g(Y), g(X))'],
  ])('refuses %s with %s', (left, right) => {
    expect(unify(term(left), term(right))).toBeNull();
  });

  it('goes on from the bindings it is given and leaves them as they were', () => {
    const existing = subst({ X: 'foo' });
    expect(bindings(unify(term('X'), term('Y'), existing))).toEqual({ X: 'foo', Y: 'foo' });
    expect(unify(term('X'), term('bar'), existing)).toBeNull();
    expect(existing.size).toBe(1);
  });
});

describe('applySubstitution', () => {
  it.each([
    ['f(X, Y, [X|T])', 'f(a, Y, [a, b])'],
    ['Z', 'a'],
  ])('%s becomes %s', (input, expected) => {
    const bound = subst({ X: 'a', Z: 'X', T: '[b]' });
    expect(termToString(applySubstitution(term(input), bound))).toBe(expected);
  });

  it('turns a tail bound to a list into elements', () => {
    expect(applySubstitution(term('[a|T]'), subst({ T: '[b|U]' }))).toEqual(term('[a, b|U]'));
    expect(applySubstitution(term('[a|T]'), subst({ T: '[b]' }))).toEqual(term('[a, b]'));
  });

  it('follows a chain of hundreds of bindings', () => {
    const chain: Substitution = new Map();
    for (let i = 0; i < 300; i++) chain.set(`V${i}`, { type: 'variable', name: `V${i + 1}` });
    chain.set('V300', term('done'));
    expect(applySubstitution(term('V0'), chain)).toEqual(term('done'));
  });

  it('stops at a circular binding', () => {
    expect(applySubstitution(term('X'), subst({ X: 'f(X)' }))).toEqual(term('f(X)'));
  });
});

describe('term helpers', () => {
  it('composes substitutions: the second applies to the first and never overwrites it', () => {
    expect(
      bindings(composeSubstitutions(subst({ X: 'Y', A: 'one' }), subst({ Y: 'foo', A: 'two' })))
    ).toEqual({ X: 'foo', A: 'one', Y: 'foo' });
  });

  it.each([
    ['f(a, "s", 1, X)', 'f(a, "s", 1, X)', true],
    ['f(a)', 'f(b)', false],
    ['f(a)', 'g(a)', false],
    ['f(a)', 'f(a, a)', false],
    ['X', 'Y', false],
    ['"a"', 'a', false],
    ['[a|T]', '[a|T]', true],
    ['[a|T]', '[a|U]', false],
    ['[a|T]', '[a]', false],
    ['[a]', '[a|T]', false],
    ['[a]', '[a]', true],
    ['[a]', '[a, b]', false],
    ['[a]', '[b]', false],
  ])('termsEqual(%s, %s) is %s', (left, right, equal) => {
    expect(termsEqual(term(left), term(right))).toBe(equal);
  });

  it('finds variables at any depth, list tails included', () => {
    const nested = term('f(X, [a, g(Y)|T])');
    expect([...getVariables(nested)]).toEqual(['X', 'Y', 'T']);
    for (const name of ['X', 'Y', 'T']) {
      expect(occursIn({ type: 'variable', name }, nested), name).toBe(true);
    }
    expect(occursIn({ type: 'variable', name: 'Z' }, nested)).toBe(false);
  });

  it('renames every variable and nothing else', () => {
    expect(termToString(renameVariables(term('f(X, a, [Y, 1|T])'), '2'))).toBe(
      'f(X_2, a, [Y_2, 1|T_2])'
    );
  });
});

describe('termToString', () => {
  it.each([
    'X is Y + 1 * 2',
    '(a + b) * c',
    'a - (b - c)',
    'a - b - c',
    '(a ^ b) ^ c',
    '\\+ a = b',
    'foo(\'Hello World\', "say \\"hi\\"", -1, - X, 1 - -1)',
    'a, b ; c -> d',
    'f((a, b))',
    'X = (a :- b)',
    '[a, b|T]',
    "'Upper'(x)",
    'X =.. [foo, 1]',
    "'it\\'s \\\\ \\n \\t \\r'",
    "'X'",
    "''",
    '[]',
    '! ; a',
  ])('prints %s so that it reads back as the same term', (text) => {
    const parsed = term(text);
    expect(termToString(parsed)).toBe(text);
    expect(term(termToString(parsed))).toEqual(parsed);
  });

  it.each(['{}', '[]', '.', '/*', '|', ','])(
    'quotes the atom %s, which reads otherwise',
    (value) => {
      const atom: Term = { type: 'atom', value };
      expect(term(termToString(atom))).toEqual(atom);
    }
  );

  it('prints numbers that are not finite by name', () => {
    expect(
      [NaN, Infinity, -Infinity].map((value) => termToString({ type: 'number', value }))
    ).toEqual(['nan', 'inf', '-inf']);
  });

  it('prints a substitution', () => {
    expect(substitutionToString(new Map())).toBe('{}');
    expect(substitutionToString(subst({ X: 'foo', Y: '[1]' }))).toBe('{X = foo, Y = [1]}');
  });
});
