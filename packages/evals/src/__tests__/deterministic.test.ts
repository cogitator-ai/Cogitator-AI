import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
  exactMatch,
  contains,
  containsAll,
  containsAny,
  similarity,
  tokenF1,
  regex,
  jsonSchema,
} from '../metrics/deterministic';
import type { EvalCaseResult, MetricFn } from '../metrics/types';

function makeResult(output: string, expected?: string): EvalCaseResult {
  return { case: { input: 'test', expected }, output, duration: 100 };
}

const scoreOf = async (metric: MetricFn, output: string, expected?: string) =>
  (await metric(makeResult(output, expected))).score;

describe('metrics against an expected answer', () => {
  const metrics = [
    ['exactMatch', exactMatch],
    ['contains', contains],
    ['similarity', similarity],
    ['tokenF1', tokenF1],
  ] as const;

  it.each(metrics)('%s says so when the case expects nothing', async (name, create) => {
    expect(await create()(makeResult('hello'))).toEqual({
      name,
      score: 0,
      details: 'no expected value provided',
    });
  });

  it.each(metrics)('%s sets the case of letters aside unless told not to', async (_, create) => {
    expect(await scoreOf(create(), 'Hello World', 'hello world')).toBe(1);
    expect(await scoreOf(create({ caseSensitive: true }), 'Hello', 'hello')).toBeLessThan(1);
    expect(await scoreOf(create({ caseSensitive: true }), 'Hello', 'Hello')).toBe(1);
  });
});

it.each([
  ['exactMatch', () => exactMatch({ name: 'own' })],
  ['contains', () => contains({ name: 'own' })],
  ['containsAll', () => containsAll(['a'], { name: 'own' })],
  ['containsAny', () => containsAny(['a'], { name: 'own' })],
  ['similarity', () => similarity({ name: 'own' })],
  ['tokenF1', () => tokenF1({ name: 'own' })],
  ['regex', () => regex('a', { name: 'own' })],
  ['jsonSchema', () => jsonSchema(z.string(), { name: 'own' })],
])('%s reports under the name it is given', async (_, create) => {
  const metric = create();

  expect(metric.metricName).toBe('own');
  expect((await metric(makeResult('"a"', '"a"'))).name).toBe('own');
});

describe('exactMatch', () => {
  it('scores 1 for the same text, whitespace around it aside', async () => {
    expect(await exactMatch()(makeResult('  hello  ', 'hello\n'))).toEqual({
      name: 'exactMatch',
      score: 1,
    });
    expect(await scoreOf(exactMatch(), '', '')).toBe(1);
  });

  it('scores 0 for any other text, saying both', async () => {
    expect(await exactMatch()(makeResult('hello there', 'hello'))).toEqual({
      name: 'exactMatch',
      score: 0,
      details: 'expected "hello", got "hello there"',
    });
  });
});

describe('contains', () => {
  it('scores whether the expected text is anywhere in the output', async () => {
    expect(await contains()(makeResult('line one\nthe answer is 42', '42'))).toEqual({
      name: 'contains',
      score: 1,
    });
    expect(await contains()(makeResult('no match here', 'missing'))).toEqual({
      name: 'contains',
      score: 0,
      details: 'output does not contain "missing"',
    });
  });
});

describe('containsAll', () => {
  it('scores the fraction of keywords found and lists the missing ones', async () => {
    expect(
      await containsAll(['alpha', 'beta', 'gamma'])(makeResult('Alpha and gamma are present'))
    ).toEqual({ name: 'containsAll', score: 2 / 3, details: 'missing keywords: "beta"' });
    expect(await containsAll(['alpha', 'beta'])(makeResult('beta follows alpha'))).toEqual({
      name: 'containsAll',
      score: 1,
    });
  });

  it('counts a keyword given twice once', async () => {
    expect(await containsAll(['alpha', 'ALPHA', 'beta'])(makeResult('alpha'))).toMatchObject({
      score: 0.5,
      details: 'missing keywords: "beta"',
    });
  });

  it('respects caseSensitive option', async () => {
    const metric = containsAll(['Alpha', 'Beta'], { caseSensitive: true });

    expect(await scoreOf(metric, 'Alpha and beta')).toBe(0.5);
    expect(await scoreOf(metric, 'Alpha and Beta')).toBe(1);
  });
});

describe('containsAny', () => {
  it('scores 1 when at least one keyword is found, and lists them when none is', async () => {
    const metric = containsAny(['alpha', 'ALPHA', 'beta']);

    expect(await metric(makeResult('The answer mentions Beta'))).toEqual({
      name: 'containsAny',
      score: 1,
    });
    expect(await metric(makeResult('gamma'))).toEqual({
      name: 'containsAny',
      score: 0,
      details: 'output does not contain any of: "alpha", "beta"',
    });
  });

  it('respects caseSensitive option', async () => {
    const metric = containsAny(['Alpha'], { caseSensitive: true });

    expect(await scoreOf(metric, 'alpha')).toBe(0);
    expect(await scoreOf(metric, 'Alpha')).toBe(1);
  });
});

it.each([
  ['containsAll', containsAll],
  ['containsAny', containsAny],
])('%s refuses a list without keywords and blank keywords', (name, create) => {
  expect(() => create([])).toThrow(`${name} requires at least one keyword`);
  expect(() => create(['alpha', ' \t'])).toThrow(`${name} requires non-empty keywords`);
});

describe('regex', () => {
  it('scores whether a pattern, as text or RegExp, matches anywhere in the output', async () => {
    expect(await scoreOf(regex('\\d+'), 'answer\nis 42')).toBe(1);
    expect(await scoreOf(regex(/^yes$/i), 'Yes')).toBe(1);
    expect(await regex('^\\d+$')(makeResult('not a number'))).toEqual({
      name: 'regex',
      score: 0,
      details: 'output does not match pattern /^\\d+$/',
    });
  });

  it.each([/\d+/g, /4/y])('scores one output the same every time with %s', async (pattern) => {
    const metric = regex(pattern);
    const scores = [];
    for (let i = 0; i < 4; i++) scores.push(await scoreOf(metric, '42'));

    expect(scores).toEqual([1, 1, 1, 1]);
    expect(pattern.lastIndex).toBe(0);
  });
});

describe('jsonSchema', () => {
  const scoreOf = (output: string) =>
    jsonSchema(z.object({ name: z.string(), age: z.number() }))(makeResult(output));

  it('scores 1 when the output is JSON of the schema', async () => {
    expect(await scoreOf('{"name": "Alice", "age": 30}')).toEqual({
      name: 'jsonSchema',
      score: 1,
    });
  });

  it.each([
    ['another type', '{"name": "Alice", "age": "thirty"}', 'schema validation failed'],
    ['a missing field', '{"name": "Alice"}', 'schema validation failed'],
    ['no JSON', 'not json', 'invalid JSON'],
  ])('scores 0 for %s, saying why', async (_, output, details) => {
    const result = await scoreOf(output);

    expect(result.score).toBe(0);
    expect(result.details).toContain(details);
  });
});

describe('similarity', () => {
  it.each([
    ['the same text, trimmed', '  hello  ', 'hello', 0, 5],
    ['a missing character', 'helo', 'hello', 1, 5],
    ['an extra character', 'cats', 'cat', 1, 4],
    ['another character', 'cat', 'bat', 1, 3],
    ['several edits', 'kitten', 'sitting', 3, 7],
    ['nothing in common', 'abc', 'xyz', 3, 3],
    ['no output', '', 'abc', 3, 3],
    ['an output where none is expected', 'abc', ' ', 3, 3],
    ['an emoji as one character', 'hello 😀', 'hello 😃', 1, 7],
  ])('scores the edits for %s', async (_, output, expected, distance, length) => {
    const result = await similarity()(makeResult(output, expected));

    expect(result.score).toBeCloseTo(1 - distance / length);
    expect(result.details).toBe(
      distance === 0
        ? undefined
        : `expected "${expected.trim()}", got "${output}" (distance: ${distance})`
    );
  });

  it('scores 1 for two blank texts', async () => {
    expect(await similarity()(makeResult('   ', ''))).toEqual({ name: 'similarity', score: 1 });
  });
});

describe('tokenF1', () => {
  it.each([
    ['the same words', 'hello world', 'hello world', 1],
    ['punctuation aside', 'Hello, World! About 1,000', 'hello world about 1000', 1],
    ['articles aside', 'the red bike and an apple', 'a red bike and apple', 1],
    ['nothing but punctuation', '!?', '...', 1],
    ['two blank texts', '   ', '', 1],
  ])('scores 1 for %s', async (_, output, expected, score) => {
    expect(await tokenF1()(makeResult(output, expected))).toEqual({ name: 'tokenF1', score });
  });

  it('drops capitalized articles in case-sensitive mode too', async () => {
    expect(await scoreOf(tokenF1({ caseSensitive: true }), 'The cat sat', 'cat sat')).toBe(1);
  });

  it.each([
    ['half of the words', 'red car', 'red bike', 0.5, 'precision: 0.5, recall: 0.5'],
    ['a word left out', 'the cat sat', 'cat sat down', 0.8, 'precision: 1, recall: 0.67'],
    ['a word repeated', 'apple apple apple', 'apple', 0.5, 'precision: 0.33, recall: 1'],
    ['a word not repeated', 'apple', 'apple apple', 2 / 3, 'precision: 1, recall: 0.5'],
    ['no word', 'foo bar', 'baz qux', 0, 'precision: 0, recall: 0'],
    ['no output', '', 'hello world', 0, 'precision: 0, recall: 0'],
    ['an output where none is expected', 'hello', '', 0, 'precision: 0, recall: 0'],
  ])('scores the overlap for %s', async (_, output, expected, score, parts) => {
    const result = await tokenF1()(makeResult(output, expected));

    expect(result.score).toBeCloseTo(score);
    expect(result.details).toBe(`expected "${expected}", got "${output}" (${parts})`);
  });
});
