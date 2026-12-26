import { describe, it, expect, vi } from 'vitest';
import { metric } from '../metrics/custom';
import type { EvalCaseResult } from '../metrics/types';

const caseResult: EvalCaseResult = {
  case: { input: 'my input', expected: 'my expected', context: { key: 'value' } },
  output: 'my output',
  duration: 100,
};

describe('metric (custom)', () => {
  it('scores with evaluate, which reads the case and the whole result', async () => {
    const evaluate = vi.fn(async () => ({ score: 0.75, details: 'looks good' }));

    expect(await metric({ name: 'mine', evaluate })(caseResult)).toEqual({
      name: 'mine',
      score: 0.75,
      details: 'looks good',
    });
    expect(evaluate).toHaveBeenCalledWith({
      input: 'my input',
      output: 'my output',
      expected: 'my expected',
      context: { key: 'value' },
      result: caseResult,
    });
  });

  it.each([
    [1.5, 1],
    [-0.3, 0],
  ])('clamps a score of %s to %s', async (score, clamped) => {
    expect(await metric({ name: 'm', evaluate: () => ({ score }) })(caseResult)).toEqual({
      name: 'm',
      score: clamped,
    });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'reports a score of %s as a metric error instead of clamping it',
    async (score) => {
      const result = await metric({ name: 'ratio', evaluate: () => ({ score }) })(caseResult);

      expect(result.score).toBe(0);
      expect(result.error).toMatch(/not a finite number/);
    }
  );

  it.each([
    [
      'throws',
      () => {
        throw new Error('bad input');
      },
    ],
    ['rejects', () => Promise.reject(new Error('bad input'))],
  ])('reports a metric error when evaluate %s', async (_, evaluate) => {
    const result = await metric({ name: 'boom', evaluate })(caseResult);

    expect(result).toMatchObject({ name: 'boom', score: 0, error: 'bad input' });
    expect(result.details).toContain('bad input');
  });
});
