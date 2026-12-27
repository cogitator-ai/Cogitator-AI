import { describe, it, expect, vi, afterEach } from 'vitest';
import { randomNumber, randomString } from '../tools/random';
import { createToolContext } from './helpers/tool-context';

const LARGEST = 1 - Number.EPSILON;

describe('random_number', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const numbers = async (args: Parameters<typeof randomNumber.execute>[0]) => {
    const results: unknown[] = [];
    for (const random of [0, 0.5, LARGEST]) {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      const answer = await randomNumber.execute(args, createToolContext());
      results.push((answer as { result: number }).result);
    }
    return results;
  };

  it('lies between 0 and 1, or between the bounds', async () => {
    expect(await numbers({})).toEqual([0, 0.5, LARGEST]);
    expect(await numbers({ min: 10, max: 20 })).toEqual([10, 15, expect.closeTo(20)]);
  });

  it('is an integer from the first to the last one within the bounds', async () => {
    expect(await numbers({ min: 1, max: 3, integer: true })).toEqual([1, 2, 3]);
    expect(await numbers({ min: 1.2, max: 3.8, integer: true })).toEqual([2, 3, 3]);
    expect(await numbers({ min: 1.5, max: 2.5, integer: true })).toEqual([2, 2, 2]);
  });

  it.each([
    [{ min: 10, max: 5 }, 'min must be less than max'],
    [{ min: 5, max: 5 }, 'min must be less than max'],
    [{ min: 1.2, max: 1.8, integer: true }, 'range contains no integers'],
  ])('is an error for %j', async (args, error) => {
    expect(await randomNumber.execute(args, createToolContext())).toEqual({
      error,
      min: args.min,
      max: args.max,
    });
  });
});

describe('random_string', () => {
  const DIGITS = '0123456789';
  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

  it.each([
    [undefined, DIGITS + LETTERS],
    ['alpha', LETTERS],
    ['numeric', DIGITS],
    ['hex', `${DIGITS}abcdef`],
  ] as const)('uses every character of the charset %s and no other', async (charset, alphabet) => {
    const used = new Set<string>();
    for (let call = 0; call < 5; call++) {
      const answer = await randomString.execute({ length: 1000, charset }, createToolContext());
      expect(answer).toMatchObject({ length: 1000, charset: charset ?? 'alphanumeric' });
      const { result } = answer as { result: string };
      expect(result).toHaveLength(1000);
      for (const char of result) used.add(char);
    }
    expect([...used].sort().join('')).toBe(alphabet);
  });
});
