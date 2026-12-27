import { describe, it, expect, vi, afterEach } from 'vitest';
import { regexMatch, regexReplace } from '../tools/regex';
import { createToolContext } from './helpers/tool-context';

const LIMIT = 1_000_000;

const match = (text: string, pattern: string, flags?: string) =>
  regexMatch.execute({ text, pattern, flags }, createToolContext());
const replace = (text: string, pattern: string, replacement: string, flags?: string) =>
  regexReplace.execute({ text, pattern, replacement, flags }, createToolContext());

afterEach(() => {
  vi.useRealTimers();
});

describe('regex_match', () => {
  it('finds every match with its place and named groups', async () => {
    const pattern = '(?<name>\\w+): (?<age>\\d+)';
    expect(await match('John: 25, Jane: 30', pattern)).toEqual({
      matches: [
        { match: 'John: 25', index: 0, groups: { name: 'John', age: '25' } },
        { match: 'Jane: 30', index: 10, groups: { name: 'Jane', age: '30' } },
      ],
      count: 2,
      pattern,
      flags: 'g',
    });
  });

  it('takes the flags of the call, and stops at the first match without g', async () => {
    expect(await match('cat Bat', '[bc]at', 'gi')).toMatchObject({ count: 2, flags: 'gi' });
    expect(await match('cat bat', '[bc]at', '')).toEqual({
      matches: [{ match: 'cat', index: 0 }],
      count: 1,
      pattern: '[bc]at',
      flags: '',
    });
    expect(await match('dog', '[bc]at', '')).toMatchObject({ matches: [], count: 0 });
    expect(await match('dog', '[bc]at')).toMatchObject({ matches: [], count: 0 });
  });

  it('goes on after an empty match', async () => {
    const result = await match('abc', 'x*');
    expect((result as { matches: { index: number }[] }).matches.map((m) => m.index)).toEqual([
      0, 1, 2, 3,
    ]);
    expect(await match('😀', 'x*', 'gu')).toMatchObject({ count: 2 });
  });
});

describe('regex_replace', () => {
  it('replaces every match and counts them', async () => {
    expect(await replace('a-b c-d', '(\\w)-(\\w)', '$2-$1')).toEqual({
      result: 'b-a d-c',
      replacements: 2,
      pattern: '(\\w)-(\\w)',
      flags: 'g',
    });
    expect(await replace('hello', 'xyz', 'abc')).toMatchObject({
      result: 'hello',
      replacements: 0,
    });
  });

  it('replaces the first match alone without g', async () => {
    expect(await replace('cat bat', '[bc]at', 'dog', '')).toMatchObject({
      result: 'dog bat',
      replacements: 1,
    });
  });

  it('starts at the beginning of the text with the sticky flag', async () => {
    expect(await replace('aab', 'a', 'x', 'y')).toMatchObject({ result: 'xab', replacements: 1 });
  });
});

describe.each([
  [
    'regex_match',
    (text: string, pattern: string, signal?: AbortSignal) =>
      regexMatch.execute({ text, pattern }, createToolContext(signal && { signal })),
  ],
  [
    'regex_replace',
    (text: string, pattern: string, signal?: AbortSignal) =>
      regexReplace.execute(
        { text, pattern, replacement: '' },
        createToolContext(signal && { signal })
      ),
  ],
])('the limits of %s', (_name, run) => {
  it('refuse a pattern that is none', async () => {
    expect(await run('hello', '[invalid')).toEqual({
      error: expect.stringContaining('Invalid regular expression'),
      pattern: '[invalid',
    });
  });

  it('refuse a text of more than a million characters', async () => {
    expect(await run('a'.repeat(LIMIT), '^a')).not.toHaveProperty('error');
    expect(await run('a'.repeat(LIMIT + 1), '^a')).toEqual({
      error: `Text too large (${LIMIT + 1} chars). Maximum: ${LIMIT}`,
    });
  });

  it('stop a pattern that backtracks without end after five seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const running = run(`${'a'.repeat(44)}!`, '^(a+)+$');
    await vi.advanceTimersByTimeAsync(5000);
    expect(await running).toEqual({
      error: 'Regex execution timed out after 5000ms',
      pattern: '^(a+)+$',
    });
  });

  it('stop with the run', async () => {
    const controller = new AbortController();
    const running = run(`${'a'.repeat(44)}!`, '^(a+)+$', controller.signal);
    controller.abort();
    expect(await running).toMatchObject({ error: 'Regex execution aborted' });
    expect(await run('a', 'a', controller.signal)).toMatchObject({
      error: 'Regex execution aborted',
    });
  });
});
