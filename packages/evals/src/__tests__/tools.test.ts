import { describe, it, expect, vi } from 'vitest';
import { evalTools } from '../tools';
import { EvalSuite } from '../eval-suite';
import { Dataset } from '../datasets';
import { exactMatch } from '../metrics/deterministic';
import { threshold } from '../assertions';

function runEvalTool() {
  const fn = vi.fn(async () => 'ok');
  const suite = new EvalSuite({
    dataset: Dataset.from([
      { input: 'a', expected: 'ok' },
      { input: 'b', expected: 'ok' },
      { input: 'c', expected: 'other' },
    ]),
    target: { fn },
    metrics: [exactMatch()],
    assertions: [threshold('exactMatch', 0), threshold('exactMatch', 1)],
  });
  const [tool] = evalTools(suite);
  return { tool, suite, fn };
}

describe('the run_eval tool', () => {
  it('runs the suite, or its first maxCases cases, and sums it up', async () => {
    const { tool, fn } = runEvalTool();

    expect(tool.name).toBe('run_eval');
    expect(await tool.execute({ maxCases: 2 })).toEqual({
      success: true,
      total: 2,
      duration: expect.any(Number) as number,
      cost: 0,
      metrics: { exactMatch: 1 },
      assertionsPassed: true,
    });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(await tool.execute({})).toMatchObject({ total: 3, assertionsPassed: false });
  });

  it('gives the model the error of a run that failed', async () => {
    const { tool, suite } = runEvalTool();
    vi.spyOn(suite, 'run')
      .mockRejectedValueOnce(new Error('connection timeout'))
      .mockRejectedValueOnce('string error');

    expect(await tool.execute({})).toEqual({ success: false, error: 'connection timeout' });
    expect(await tool.execute({})).toEqual({ success: false, error: 'string error' });
  });

  it('takes a positive whole maxCases only', () => {
    const { parameters } = runEvalTool().tool;

    expect(parameters.parse({ maxCases: 5 })).toEqual({ maxCases: 5 });
    for (const maxCases of [-1, 0, 1.5]) {
      expect(parameters.safeParse({ maxCases }).success).toBe(false);
    }
  });
});
