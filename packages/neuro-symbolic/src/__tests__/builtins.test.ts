import { describe, it, expect } from 'vitest';
import {
  createKnowledgeBase,
  executeBuiltin,
  getBuiltinList,
  isBuiltin,
  isControlConstruct,
  parseQuery,
  queryKnowledgeBase,
  termToString,
} from '../logic';
import { solve } from './solve';

const yes = 'true.';
const no = 'false.';

describe('arithmetic', () => {
  it.each([
    ['2 + 3 * 4', '14'],
    ['(2 + 3) * 4', '20'],
    ['10 - 2 - 3', '5'],
    ['7 / 2', '3.5'],
    ['2 ** 3', '8'],
    ['2 ^ 3 ^ 2', '512'],
    ['1 ^ -1', '1'],
    ['2 ** -1', '0.5'],
    ['-7 // 2', '-3'],
    ['-7 div 2', '-4'],
    ['-7 mod 3', '2'],
    ['7 mod -3', '-2'],
    ['-7 rem 3', '-1'],
    ['- (3)', '-3'],
    ['abs(-2) + sign(-5)', '1'],
    ['max(3, 7) - min(3, 7)', '4'],
    ['gcd(12, -18)', '6'],
    ['sqrt(16)', '4'],
    ['log(2, 8)', '3'],
    ['round(-2.5)', '-3'],
    ['truncate(-2.7) + ceiling(2.1) + floor(-2.1)', '-2'],
    ['float_integer_part(-2.5) + float_fractional_part(2.5)', '-1.5'],
    ['copysign(3, -1) + copysign(-2, 1)', '-1'],
    ['5 /\\ 3', '1'],
    ['5 \\/ 3', '7'],
    ['5 xor 3', '6'],
    ['1 << 40', '1099511627776'],
    ['-5 >> 1', '-3'],
    ['\\ 5', '-6'],
    ['\\ 4294967296', '-4294967297'],
    ['4294967297 /\\ 4294967296', '4294967296'],
    ['4294967296 \\/ 1', '4294967297'],
    ['4294967297 xor 1', '4294967296'],
    ['msb(1000)', '9'],
    ['cos(0) + sin(0) + tan(0) + exp(0) + log(1)', '2'],
    ['atan2(0, 1) + atan(0) + asin(0) + acos(1)', '0'],
    ['floor(pi) + floor(e)', '5'],
    ['inf', 'inf'],
    ['[7]', '7'],
  ])('X is %s gives %s', (expression, value) => {
    expect(solve('', `X is ${expression}`)).toBe(`X = ${value}.`);
  });

  it.each([
    'X is 5 / 0',
    'X is 5 // 0',
    'X is 5 div 0',
    'X is 5 mod 0',
    'X is 5 rem 0',
    'X is 5.5 // 2',
    'X is 5.5 mod 2',
    'X is 1.5 \\/ 1',
    'X is 2 ^ -1',
    'X is sqrt(-1)',
    'X is nan',
    'X is foo + 1',
    'X is foo(1)',
    'X is constructor',
    'X is toString()',
    'X is valueOf(1)',
    'X is Y + 1',
    'X is "7"',
    'X is [1, 2]',
    'Y < 1',
    'foo =:= foo',
  ])('fails on %s', (goal) => {
    expect(solve('', goal)).toBe(no);
  });

  it.each([
    ['1 + 1 =:= 2', yes],
    ['1 =:= 2', no],
    ['1 =\\= 2', yes],
    ['2 =\\= 2', no],
    ['1 < 2', yes],
    ['2 < 2', no],
    ['2 =< 2', yes],
    ['3 =< 2', no],
    ['3 > 2', yes],
    ['2 > 2', no],
    ['2 >= 2', yes],
    ['1 >= 2', no],
    ['14 is 2 * 7', yes],
    ['15 is 2 * 7', no],
  ])('%s is %s', (goal, answer) => {
    expect(solve('', goal)).toBe(answer);
  });
});

describe('unification and comparison of terms', () => {
  it.each([
    ['f(X, b) = f(a, Y)', 'X = a, Y = b.'],
    ['f(a) \\= f(b)', yes],
    ['f(X) \\= f(b)', no],
    ['f(a, X) == f(a, X)', yes],
    ['X == Y', no],
    ['X == hello', no],
    ['X = hello, X == hello', 'X = hello.'],
    ['f(a) == f(b)', no],
    ['X \\== Y', yes],
    ['a \\== a', no],
    ['X @< 1, 1 @< a, a @< "a", "a" @< f(a)', yes],
    ['1 @< a', yes],
    ['b @> a', yes],
    ['a @> a', no],
    ['a @< a', no],
    ['a @=< a', yes],
    ['b @=< a', no],
    ['a @>= a', yes],
    ['a @>= b', no],
    ['z(a) @< a(a, b)', yes],
    ['f(b) @< g(a)', yes],
    ['f(a, b) @< f(a, c)', yes],
    ['compare(O, 1, 2)', 'O = <.'],
    ['compare(O, b, a)', 'O = >.'],
    ['compare(O, f(a), f(a))', 'O = =.'],
    ['compare(<, 2, 1)', no],
  ])('%s gives %s', (goal, answer) => {
    expect(solve('', goal)).toBe(answer);
  });
});

describe('type checks', () => {
  const samples = ['foo', '1', '1.5', '"s"', 'f(a)', '[a]', '[]', 'X', 'f(X)', '[a|T]'];

  it.each([
    ['atom', ['foo']],
    ['number', ['1', '1.5']],
    ['integer', ['1']],
    ['float', ['1.5']],
    ['string', ['"s"']],
    ['atomic', ['foo', '1', '1.5', '"s"']],
    ['compound', ['f(a)', '[a]', 'f(X)', '[a|T]']],
    ['callable', ['foo', 'f(a)', 'f(X)']],
    ['is_list', ['[a]', '[]', '[a|T]']],
    ['var', ['X']],
    ['nonvar', samples.filter((sample) => sample !== 'X')],
    ['ground', ['foo', '1', '1.5', '"s"', 'f(a)', '[a]', '[]']],
  ])('%s/1 holds for %j only', (check, accepted) => {
    expect(samples.filter((sample) => solve('', `${check}(${sample})`) !== no)).toEqual(accepted);
  });
});

describe('lists', () => {
  it.each([
    ['member(X, [a, b])', 'X = a ;\nX = b.'],
    ['member(c, [a, b])', no],
    ['member(f(X), [f(1), g(2), f(3)])', 'X = 1 ;\nX = 3.'],
    ['member(a, b)', no],
    ['append([1], [2, 3], L)', 'L = [1, 2, 3].'],
    ['append([1], [2], [1, 3])', no],
    ['append(X, Y, [1, 2])', 'X = [], Y = [1, 2] ;\nX = [1], Y = [2] ;\nX = [1, 2], Y = [].'],
    ['append(X, [2], [1, 2])', 'X = [1].'],
    ['append([1], T, L)', 'L = [1|T].'],
    ['append([], T, L), T = [1]', 'T = [1], L = [1].'],
    ['append([a|T], [c], [a, b, c])', 'T = [b].'],
    ['append([a], [b|T], [a, b, c])', 'T = [c].'],
    ['append(X, [1], Y)', no],
    ['length([a, b], N)', 'N = 2.'],
    ['length([a, b], 3)', no],
    ['length(L, 2), L = [a, b]', 'L = [a, b].'],
    ['length(L, 0)', 'L = [].'],
    ['length(L, -1)', no],
    ['length(L, 1.5)', no],
    ['length([a|T], 2), T = [b]', 'T = [b].'],
    ['length([a|T], 1)', 'T = [].'],
    ['length([a, b|T], 1)', no],
    ['reverse([1, 2, 3], L)', 'L = [3, 2, 1].'],
    ['reverse(L, [1, 2])', 'L = [2, 1].'],
    ['reverse(a, b)', no],
    ['msort([b, 1, a, 1], L)', 'L = [1, 1, a, b].'],
    ['sort([b, 1, a, 1], L)', 'L = [1, a, b].'],
    [
      'msort([f(b), "b", c, 2, "a", f(a), e(z, z), a, 10], L)',
      'L = [2, 10, a, c, "a", "b", f(a), f(b), e(z, z)].',
    ],
    ['msort([[10, a], [9, b], [9]], L)', 'L = [[9], [9, b], [10, a]].'],
    ['msort([[1], f(a), [], g(a, b), a], L)', 'L = [a, [], f(a), [1], g(a, b)].'],
    ['sort([[2], [1, 1], [2]], L)', 'L = [[1, 1], [2]].'],
    ['sort(a, L)', no],
    ['nth0(1, [a, b], E)', 'E = b.'],
    ['nth1(1, [a, b], E)', 'E = a.'],
    ['nth0(2, [a, b], E)', no],
    ['nth1(0, [a, b], E)', no],
    ['nth0(0.5, [a, b], E)', no],
    ['nth1(I, [a, b, a], a)', 'I = 1 ;\nI = 3.'],
    ['last([a, b], E)', 'E = b.'],
    ['last([], E)', no],
    ['sum_list([1, 2 + 3], S)', 'S = 6.'],
    ['sum_list([], S)', 'S = 0.'],
    ['sum_list([1, a], S)', no],
    ['max_list([4, 9, 2], M)', 'M = 9.'],
    ['min_list([4, 9, 2], M)', 'M = 2.'],
    ['max_list([], M)', no],
    ['min_list([], M)', no],
  ])('%s gives %s', (goal, answer) => {
    expect(solve('', goal)).toBe(answer);
  });

  it.each([
    'length(L, N)',
    'reverse(L, R)',
    'msort(L, R)',
    'last(L, E)',
    'nth0(0, L, E)',
    'sum_list(L, S)',
  ])('%s fails on a list whose end is not known', (goal) => {
    expect(solve('', `L = [a|T], ${goal}`)).toBe(no);
  });
});

describe('terms and text', () => {
  it.each([
    ['functor(f(a, b), N, A)', 'N = f, A = 2.'],
    ['functor(foo, N, A)', 'N = foo, A = 0.'],
    ['functor(7, N, A)', 'N = 7, A = 0.'],
    ['functor(f(a), g, A)', no],
    ['functor(T, foo, 0)', 'T = foo.'],
    ['functor(T, f, 2), T = f(a, b)', 'T = f(a, b).'],
    ['functor(T, f, -1)', no],
    ['functor(T, f, N)', no],
    ['arg(1, f(a, b), X)', 'X = a.'],
    ['arg(2, f(a, b), X)', 'X = b.'],
    ['arg(0, f(a), X)', no],
    ['arg(1.5, f(a, b), X)', no],
    ['arg(2, f(a), X)', no],
    ['arg(1, foo, X)', no],
    ['f(a, b) =.. L', 'L = [f, a, b].'],
    ['foo =.. L', 'L = [foo].'],
    ['"s" =.. L', 'L = ["s"].'],
    ['7 =.. L', 'L = [7].'],
    ['[a] =.. L', no],
    ['T =.. [f, a]', 'T = f(a).'],
    ['T =.. [7]', 'T = 7.'],
    ['T =.. [7, a]', no],
    ['T =.. []', no],
    ['T =.. X', no],
    ['copy_term(f(X, Y, X, [Y|Z]), f(1, 2, A, [B|_Rest]))', 'A = 1, B = 2.'],
    ['copy_term(f(X), f(a)), X = b', 'X = b.'],
    ['atom_length(hello, N)', 'N = 5.'],
    ['atom_length(123, N)', 'N = 3.'],
    ['atom_length("a\u{1F600}b", N)', 'N = 3.'],
    ['atom_length(f(a), N)', no],
    ['atom_concat(foo, 7, X)', 'X = foo7.'],
    ['atom_concat(foo, X, foobar)', 'X = bar.'],
    ['atom_concat(X, Y, ab)', "X = '', Y = ab ;\nX = a, Y = b ;\nX = ab, Y = ''."],
    ['atom_concat(X, Y, Z)', no],
    ['succ(3, X)', 'X = 4.'],
    ['succ(X, 4)', 'X = 3.'],
    ['succ(X, 0)', no],
    ['succ(-1, X)', no],
    ['plus(1, 2, X)', 'X = 3.'],
    ['plus(1, X, 3)', 'X = 2.'],
    ['plus(X, 1, 3)', 'X = 2.'],
    ['plus(X, Y, 3)', no],
  ])('%s gives %s', (goal, answer) => {
    expect(solve('', goal)).toBe(answer);
  });
});

describe('the list of builtins', () => {
  it('names builtins and control constructs once, operators with a slash included', () => {
    const list = getBuiltinList();
    expect(new Set(list).size).toBe(list.length);
    expect(list).toEqual(expect.arrayContaining(['is', '=..', 'member', 'findall']));
    expect(list).not.toContain('');
    expect([isControlConstruct('findall', 3), isControlConstruct('findall', 2)]).toEqual([
      true,
      false,
    ]);
    expect([isBuiltin('member', 2), isBuiltin('member', 3)]).toEqual([true, false]);
  });

  it('runs one builtin on its own and refuses an unknown one', () => {
    const [goal] = parseQuery('X is Y * 21').value!;
    const result = executeBuiltin(goal, new Map([['Y', { type: 'number', value: 2 }]]));
    expect(result.success).toBe(true);
    expect(termToString(result.substitutions[0].get('X')!)).toBe('42');
    expect(executeBuiltin(parseQuery('unknown(1)').value![0], new Map())).toEqual({
      success: false,
      substitutions: [],
    });
  });

  it('gives fresh variables that do not meet across goals', () => {
    const result = queryKnowledgeBase(
      createKnowledgeBase(),
      'length(A, 1), length(B, 1), A = [1], B = [2]'
    );
    expect(result.success).toBe(true);
  });
});
