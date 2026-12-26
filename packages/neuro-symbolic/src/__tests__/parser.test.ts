import { describe, it, expect } from 'vitest';
import type { Term } from '@cogitator-ai/types';
import {
  parseTerm,
  parseClause,
  parseProgram,
  parseQuery,
  termFromValue,
  termToValue,
  termToString,
} from '../logic';

const atom = (value: string): Term => ({ type: 'atom', value });
const number = (value: number): Term => ({ type: 'number', value });
const variable = (name: string): Term => ({ type: 'variable', name });
const compound = (functor: string, ...args: Term[]): Term => ({ type: 'compound', functor, args });

describe('parseTerm', () => {
  it.each<[string, Term]>([
    ['hello', atom('hello')],
    ["'Hello World'", atom('Hello World')],
    ["'don''t'", atom("don't")],
    ['!', atom('!')],
    ['X', variable('X')],
    ['_Name', variable('_Name')],
    ['42', number(42)],
    ['-7', number(-7)],
    ['+7', number(7)],
    ['3.14', number(3.14)],
    ['1.5e3', number(1500)],
    ['2e-1', number(0.2)],
    ['"line1\\nline2"', { type: 'string', value: 'line1\nline2' }],
    ['"tab\\t cr\\r nul\\0 quote\\""', { type: 'string', value: 'tab\t cr\r nul\0 quote"' }],
    ['"joined \\\nline"', { type: 'string', value: 'joined line' }],
    ['[]', { type: 'list', elements: [] }],
    ['[a, 1]', { type: 'list', elements: [atom('a'), number(1)] }],
    ['[H|T]', { type: 'list', elements: [variable('H')], tail: variable('T') }],
    [
      'f(g(X), h(Y, Z))',
      compound('f', compound('g', variable('X')), compound('h', variable('Y'), variable('Z'))),
    ],
    ['f(-)', compound('f', atom('-'))],
    ['likes(john, mary).', compound('likes', atom('john'), atom('mary'))],
  ])('reads %s', (input, expected) => {
    expect(parseTerm(input)).toEqual({ success: true, value: expected });
  });

  it.each<[string, Term]>([
    ['a + b * c', compound('+', atom('a'), compound('*', atom('b'), atom('c')))],
    ['(a + b) * c', compound('*', compound('+', atom('a'), atom('b')), atom('c'))],
    ['a - b - c', compound('-', compound('-', atom('a'), atom('b')), atom('c'))],
    ['a ^ b ^ c', compound('^', atom('a'), compound('^', atom('b'), atom('c')))],
    ['X = Y + 1', compound('=', variable('X'), compound('+', variable('Y'), number(1)))],
    ['\\+ X = Y', compound('\\+', compound('=', variable('X'), variable('Y')))],
    ['5 - 3', compound('-', number(5), number(3))],
    ['- X', compound('-', variable('X'))],
    ['- 7', compound('-', number(7))],
    ['- - 7', compound('-', compound('-', number(7)))],
    ['+ 7', number(7)],
    ['+ X', compound('+', variable('X'))],
    ['- = X', compound('=', atom('-'), variable('X'))],
    ['\\+ \\+ a', compound('\\+', compound('\\+', atom('a')))],
    ['=(X, Y)', compound('=', variable('X'), variable('Y'))],
    ["','(a, b)", compound(',', atom('a'), atom('b'))],
    [
      '(a, b ; c -> d ; e)',
      compound(
        ';',
        compound(',', atom('a'), atom('b')),
        compound(';', compound('->', atom('c'), atom('d')), atom('e'))
      ),
    ],
  ])('binds operators as ISO does in %s', (input, expected) => {
    expect(parseTerm(input).value).toEqual(expected);
  });

  it('gives every anonymous variable a name of its own', () => {
    const [first, second] = (parseTerm('f(_, _)').value as { args: Array<{ name: string }> }).args;
    expect(first.name).not.toBe(second.name);
  });

  it.each([
    [')', /Unexpected '\)'/],
    ['', /Unexpected end of input/],
    ['f(a', /Expected '\)' or ','/],
    ['[a, b', /Expected '\]'/],
    ['(a', /Expected '\)'/],
    ['a b', /Unexpected 'b' after end of term/],
    ['1 = 2 = 3', /Unexpected '=' after end of term/],
    ['{a}', /Unexpected character '{'/],
    ['"hello', /Unterminated string/],
    ["'hello", /Unterminated string/],
    ['"hello\\', /Unterminated string/],
  ])('refuses %j', (input, message) => {
    const result = parseTerm(input);
    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(message);
  });
});

describe('parseClause', () => {
  it('reads a fact, an atom fact and a rule', () => {
    expect(parseClause('parent(tom, bob).').value).toEqual({
      head: compound('parent', atom('tom'), atom('bob')),
      body: [],
    });
    expect(parseClause('halt.').value).toEqual({ head: compound('halt'), body: [] });
    expect(parseClause('grandparent(X, Z) :- parent(X, Y), parent(Y, Z).').value).toEqual({
      head: compound('grandparent', variable('X'), variable('Z')),
      body: [
        compound('parent', variable('X'), variable('Y')),
        compound('parent', variable('Y'), variable('Z')),
      ],
    });
  });

  it('flattens the conjunction of a body but not a disjunction', () => {
    const clause = parseClause('r(X) :- a(X), (b(X) ; c(X)), d.').value!;
    expect(clause.body.map((goal) => goal.functor)).toEqual(['a', ';', 'd']);
  });

  it('wraps a variable goal in call/1', () => {
    expect(parseClause('apply(G) :- G.').value?.body).toEqual([compound('call', variable('G'))]);
  });

  it.each([
    ['parent(tom, bob)', /'\.' at end of clause/],
    ['a. b.', /after end of term/],
    ['X :- a.', /Clause head must be/],
    ['1.', /Clause head must be/],
    ['a :- 1.', /Goal must be callable/],
  ])('refuses %s', (input, message) => {
    expect(parseClause(input).error?.message).toMatch(message);
  });
});

describe('parseProgram', () => {
  it('skips line and block comments, also at the very end', () => {
    const program = `
      % a comment
      parent(tom, bob). % inline
      /* over
         lines */
      parent(bob, ann). /* trailing */`;
    expect(parseProgram(program).value?.map((clause) => termToString(clause.head))).toEqual([
      'parent(tom, bob)',
      'parent(bob, ann)',
    ]);
    expect(parseProgram('% only a comment\n')).toEqual({ success: true, value: [] });
  });

  it('says where the error is', () => {
    expect(parseProgram('ok(1).\nbad(1 2).').error).toMatchObject({
      line: 2,
      column: 7,
      position: 13,
    });
    expect(parseProgram('a. /* never closed').error).toMatchObject({
      message: expect.stringMatching(/Unterminated block comment/),
      line: 1,
      column: 4,
    });
  });
});

describe('parseQuery', () => {
  it.each(['p(X)?', '?- p(X).', 'p(X).', 'p(X)'])('accepts %s', (query) => {
    expect(parseQuery(query)).toEqual({ success: true, value: [compound('p', variable('X'))] });
  });

  it('splits a conjunction into goals and reads an atom as a goal', () => {
    expect(parseQuery('parent(X, Y), halt').value).toEqual([
      compound('parent', variable('X'), variable('Y')),
      compound('halt'),
    ]);
  });

  it.each([')invalid', 'p(X)? q', '42'])('refuses %s', (query) => {
    expect(parseQuery(query).success).toBe(false);
  });
});

describe('values and terms', () => {
  it.each<[unknown, Term]>([
    ['hello', atom('hello')],
    ['Hello World', { type: 'string', value: 'Hello World' }],
    [42, number(42)],
    [true, atom('true')],
    [false, atom('false')],
    [null, atom('nil')],
    [[1, 'a'], { type: 'list', elements: [number(1), atom('a')] }],
    [
      { name: 'alice', age: 30 },
      {
        type: 'list',
        elements: [
          compound('=', atom('name'), atom('alice')),
          compound('=', atom('age'), number(30)),
        ],
      },
    ],
  ])('turns %j into a term and back', (value, term) => {
    expect(termFromValue(value)).toEqual(term);
    expect(termToValue(term)).toEqual(value);
  });

  it('reads undefined as nil and leaves prototype keys out of an object', () => {
    expect(termFromValue(undefined)).toEqual(atom('nil'));
    const value: unknown = JSON.parse('{"__proto__": 1, "constructor": 2, "prototype": 3, "a": 4}');
    expect(termFromValue(value)).toEqual({
      type: 'list',
      elements: [compound('=', atom('a'), number(4))],
    });
  });

  it('gives a variable, a pair and a compound term a value', () => {
    expect(termToValue(variable('X'))).toBe('?X');
    expect(termToValue(compound('=', atom('a'), number(1)))).toEqual({ a: 1 });
    expect(termToValue(compound('likes', atom('john'), atom('mary')))).toEqual({
      functor: 'likes',
      args: ['john', 'mary'],
    });
    expect(
      termToValue({ type: 'list', elements: [compound('=', atom('a'), number(1)), atom('b')] })
    ).toEqual([{ a: 1 }, 'b']);
  });
});
