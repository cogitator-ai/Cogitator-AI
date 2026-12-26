import { describe, it, expect, vi, beforeAll } from 'vitest';
import {
  bindJudgeContext,
  faithfulness,
  judgeContextFor,
  llmMetric,
  relevance,
} from '../metrics/llm-judge';
import { gEval } from '../metrics/g-eval';
import { calibrateJudge } from '../calibrate-judge';
import { EvalSuite } from '../eval-suite';
import { Dataset } from '../datasets';
import { JudgeConfigSchema } from '../schema';
import type { JudgeCache, JudgeCogitator } from '../schema';
import type { EvalCaseResult } from '../metrics/types';

const caseResult = (input: string, output: string): EvalCaseResult => ({
  case: { input },
  output,
  duration: 1,
});

function judgeRuntime(delay = 0) {
  let inFlight = 0;
  let peak = 0;
  const run = vi.fn(async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, delay));
    inFlight--;
    return { output: '{"score": 0.8, "reasoning": "fine"}', usage: { cost: 0.01 } };
  });
  return { cogitator: { run } as unknown as JudgeCogitator, run, peak: () => peak };
}

beforeAll(async () => {
  await import('@cogitator-ai/core');
}, 60_000);

describe('the judge as an agent', () => {
  const dataset = Dataset.from([{ input: 'What is 2+2?' }, { input: 'And 3+3?' }]);

  it('runs on the judge model without memory and gives its structured verdict', async () => {
    const run = vi.fn(async (_agent: unknown, _options: { input: string }) => ({
      output: 'ignored',
      structured: { score: 0.8, reasoning: 'mostly faithful' },
    }));

    const { results } = await new EvalSuite({
      dataset,
      target: { fn: async () => '4' },
      metrics: [faithfulness()],
      judge: { model: 'openai/gpt-6-luna', maxTokens: 64, cogitator: { run } },
      concurrency: 1,
    }).run();

    expect(results[0].scores).toEqual([
      { name: 'faithfulness', score: 0.8, details: 'mostly faithful' },
    ]);
    const [judge, options] = run.mock.calls[0];
    expect(judge).toMatchObject({
      name: 'eval-judge',
      model: 'openai/gpt-6-luna',
      config: { temperature: 0, maxTokens: 64, responseFormat: { type: 'json_schema' } },
    });
    expect(options).toMatchObject({ useMemory: false });
    expect(options.input).toContain('What is 2+2?');
    expect(run.mock.calls[1][0]).toBe(judge);
  });

  it("runs on the agent target's Cogitator by default, its cost counted apart", async () => {
    const usage = (cost: number) => ({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cost,
      duration: 10,
    });
    const run = vi.fn(async (agent: { name: string }) =>
      agent.name === 'eval-judge'
        ? { output: '{"score": 0.5, "reasoning": "half"}', usage: usage(0.002) }
        : { output: 'answer', usage: usage(0.01) }
    );

    const { results, stats, assertions } = await new EvalSuite({
      dataset,
      target: { agent: { name: 'target' }, cogitator: { run } },
      metrics: [relevance()],
      judge: { model: 'openai/gpt-6-luna' },
      assertions: [
        (_aggregated, { cost }) => ({ name: 'budget', passed: cost <= 0.021, message: '' }),
      ],
    }).run();

    expect(run).toHaveBeenCalledTimes(4);
    expect(results[0].scores[0]).toMatchObject({ score: 0.5, usage: { cost: 0.002 } });
    expect(stats.targetCost).toBeCloseTo(0.02, 10);
    expect(stats.judgeCost).toBeCloseTo(0.004, 10);
    expect(stats.cost).toBeCloseTo(0.024, 10);
    expect(assertions[0].passed).toBe(false);
  });

  it('is calibrated through options.judge', async () => {
    const run = vi.fn(async (_agent: unknown, { input }: { input: string }) => ({
      output: `{"score": ${input.includes('<response>\nright') ? 1 : 0}}`,
    }));

    const calibration = await calibrateJudge(
      llmMetric({ name: 'tone', prompt: 'Rate.' }),
      [
        { input: 'q', output: 'right', label: 1 },
        { input: 'q', output: 'wrong', label: 0 },
      ],
      { judge: { model: 'judge', cogitator: { run } as unknown as JudgeCogitator } }
    );

    expect(calibration).toMatchObject({ n: 2, errors: 0, mae: 0, kappa: 1 });
  });
});

describe('judge cache and concurrency', () => {
  it('judges an answer once with cache on, later verdicts costing nothing', async () => {
    const judge = judgeRuntime();
    const config = JudgeConfigSchema.parse({ model: 'm', cache: true });
    const metric = bindJudgeContext(relevance(), judgeContextFor(judge.cogitator, config));

    const first = await metric(caseResult('q', 'a'));
    const again = await metric(caseResult('q', 'a'));
    const other = await metric(caseResult('q', 'b'));

    expect(judge.run).toHaveBeenCalledTimes(2);
    expect(first).toMatchObject({ score: 0.8, usage: { cost: 0.01 } });
    expect(again.score).toBe(0.8);
    expect(again.usage).toBeUndefined();
    expect(other.usage).toMatchObject({ cost: 0.01 });
  });

  it('keeps verdicts in a cache of your own and never caches an unreadable one', async () => {
    const store = new Map<string, string>();
    const cache: JudgeCache = {
      get: (key) => store.get(key),
      set: (key, verdict) => void store.set(key, verdict),
    };
    const run = vi
      .fn()
      .mockResolvedValueOnce({ output: 'no verdict here' })
      .mockResolvedValue({ output: '{"score": 1}' });
    const config = JudgeConfigSchema.parse({ model: 'm', cache });
    const metric = bindJudgeContext(
      relevance(),
      judgeContextFor({ run } as unknown as JudgeCogitator, config)
    );

    await metric(caseResult('q', 'a'));
    await metric(caseResult('q', 'a'));
    await metric(caseResult('q', 'a'));

    expect(run).toHaveBeenCalledTimes(2);
    expect(store.size).toBe(1);
  });

  it('runs at most judge.concurrency verdicts at once', async () => {
    const judge = judgeRuntime(20);
    const config = JudgeConfigSchema.parse({ model: 'm', concurrency: 2 });
    const metric = bindJudgeContext(relevance(), judgeContextFor(judge.cogitator, config));

    await Promise.all(Array.from({ length: 6 }, (_, at) => metric(caseResult(`q${at}`, 'a'))));

    expect(judge.run).toHaveBeenCalledTimes(6);
    expect(judge.peak()).toBe(2);
    expect((await metric(caseResult('later', 'a'))).score).toBe(0.8);
  });

  it('judges a prompt asked again while its verdict is still being written only once', async () => {
    const store = new Map<string, string>();
    const cache: JudgeCache = {
      get: (key) => store.get(key),
      set: async (key, verdict) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        store.set(key, verdict);
      },
    };
    const judge = judgeRuntime();
    const config = JudgeConfigSchema.parse({ model: 'm', cache });
    const metric = bindJudgeContext(relevance(), judgeContextFor(judge.cogitator, config));

    const first = metric(caseResult('q', 'a'));
    await vi.waitFor(() => expect(judge.run).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = metric(caseResult('q', 'a'));

    expect((await Promise.all([first, second])).map((s) => s.score)).toEqual([0.8, 0.8]);
    expect(judge.run).toHaveBeenCalledTimes(1);
  });

  it('judges again over a cached verdict it cannot read', async () => {
    const store = new Map<string, string>();
    const cache: JudgeCache = {
      get: (key) => store.get(key),
      set: (key, verdict) => void store.set(key, verdict),
    };
    const judge = judgeRuntime();
    const config = JudgeConfigSchema.parse({ model: 'm', cache });
    const metric = bindJudgeContext(relevance(), judgeContextFor(judge.cogitator, config));
    await metric(caseResult('q', 'a'));
    const [key] = store.keys();
    store.set(key!, 'garbage');

    const rejudged = await metric(caseResult('q', 'a'));

    expect(judge.run).toHaveBeenCalledTimes(2);
    expect(rejudged.score).toBe(0.8);
    expect(store.get(key!)).toBe('{"score": 0.8, "reasoning": "fine"}');
  });

  it('frees the slot of a judge call that failed', async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValue({ output: '{"score": 1}' });
    const config = JudgeConfigSchema.parse({ model: 'm', concurrency: 1 });
    const metric = bindJudgeContext(
      relevance(),
      judgeContextFor({ run } as unknown as JudgeCogitator, config)
    );

    const scores = await Promise.allSettled(
      ['q0', 'q1', 'q2'].map((input) => metric(caseResult(input, 'a')))
    );

    expect(run).toHaveBeenCalledTimes(3);
    expect(scores.filter((s) => s.status === 'fulfilled')).toHaveLength(scores.length);
    expect(scores.map((s) => (s.status === 'fulfilled' ? s.value.score : undefined))).toEqual([
      0, 1, 1,
    ]);
  });

  it('judges on when the cache fails to read or write, and treats a null as a miss', async () => {
    const warnings = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const broken: JudgeCache = {
      get: () => {
        throw new Error('redis down');
      },
      set: async () => {
        throw new Error('redis down');
      },
    };
    const nulls = { get: async () => null, set: async () => undefined } as unknown as JudgeCache;

    for (const cache of [broken, nulls]) {
      const judge = judgeRuntime();
      const metric = bindJudgeContext(
        relevance(),
        judgeContextFor(judge.cogitator, JudgeConfigSchema.parse({ model: 'm', cache }))
      );
      expect(await metric(caseResult('q', 'a'))).toMatchObject({ score: 0.8 });
      expect(judge.run).toHaveBeenCalledTimes(1);
    }
    expect(warnings).toHaveBeenCalledTimes(2);
    warnings.mockRestore();
  });

  it('judges a prompt asked several times at once only once', async () => {
    const judge = judgeRuntime(20);
    const metric = bindJudgeContext(
      relevance(),
      judgeContextFor(judge.cogitator, JudgeConfigSchema.parse({ model: 'm', cache: true }))
    );

    const scores = await Promise.all([1, 2, 3].map(() => metric(caseResult('q', 'same'))));

    expect(judge.run).toHaveBeenCalledTimes(1);
    expect(scores.map((one) => one.score)).toEqual([0.8, 0.8, 0.8]);
    expect(scores.filter((one) => one.usage !== undefined)).toHaveLength(1);
  });

  it('keeps each sample under its own key, so samples are not one cached verdict', async () => {
    const store = new Map<string, string>();
    const cache: JudgeCache = {
      get: (key) => store.get(key),
      set: (key, value) => void store.set(key, value),
    };
    let calls = 0;
    const run = vi.fn(async () => ({
      output: JSON.stringify({ score: [0.2, 0.4, 0.9][calls++ % 3], reasoning: 'r' }),
    }));
    const config = JudgeConfigSchema.parse({ model: 'm', temperature: 1, cache, samples: 3 });
    const metric = bindJudgeContext(
      relevance(),
      judgeContextFor({ run } as unknown as JudgeCogitator, config)
    );

    const first = await metric(caseResult('q', 'a'));
    const again = await metric(caseResult('q', 'a'));

    expect(run).toHaveBeenCalledTimes(3);
    expect(store.size).toBe(3);
    expect(first.score).toBeCloseTo(0.5);
    expect(again.score).toBeCloseTo(0.5);
    expect(again.usage).toBeUndefined();
    const keys = [...store.keys()].map((key) => JSON.parse(key) as unknown[]);
    expect(keys.map((key) => key[0])).toEqual([2, 2, 2]);
    expect(new Set(keys.map((key) => key[6]))).toEqual(new Set([0, 1, 2]));
  });

  it('never caches a level the rubric does not have, so the judge is asked again', async () => {
    const store = new Map<string, string>();
    const cache: JudgeCache = {
      get: (key) => store.get(key),
      set: (key, value) => void store.set(key, value),
    };
    const run = vi
      .fn()
      .mockResolvedValueOnce({ output: JSON.stringify({ score: 4, reasoning: 'between' }) })
      .mockResolvedValue({ output: JSON.stringify({ score: 5, reasoning: 'right' }) });
    const metric = bindJudgeContext(
      llmMetric({
        name: 'grade',
        rubric: [
          { score: 1, description: 'wrong' },
          { score: 5, description: 'right' },
        ],
      }),
      judgeContextFor(
        { run } as unknown as JudgeCogitator,
        JudgeConfigSchema.parse({ model: 'm', cache })
      )
    );

    const first = await metric(caseResult('q', 'a'));
    const again = await metric(caseResult('q', 'a'));

    expect(first.error).toBeDefined();
    expect(again.score).toBe(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect([...store.values()]).toEqual([JSON.stringify({ score: 5, reasoning: 'right' })]);
  });

  it('never caches a steps answer without steps, and reuses a good one across runs', async () => {
    const store = new Map<string, string>();
    const cache: JudgeCache = {
      get: (key) => store.get(key),
      set: (key, value) => void store.set(key, value),
    };
    let stepCalls = 0;
    const run = vi.fn(async (_agent: unknown, { input }: { input: string }) => {
      if (input.includes('Write the evaluation steps')) {
        stepCalls++;
        return { output: stepCalls === 1 ? 'I would rather not.' : '**Step 1:** Check it' };
      }
      return { output: '{"score": 5, "reasoning": "r"}' };
    });
    const cogitator = { run } as unknown as JudgeCogitator;
    const config = JudgeConfigSchema.parse({ model: 'm', cache });
    const runOnce = () =>
      bindJudgeContext(
        gEval({ name: 'g', criteria: 'Correct.' }),
        judgeContextFor(cogitator, config)
      );

    const metric = runOnce();
    expect((await metric(caseResult('q', 'a'))).error).toBeDefined();
    expect((await metric(caseResult('q', 'a'))).score).toBe(1);
    expect(await runOnce()(caseResult('q', 'a'))).toMatchObject({ score: 1 });

    expect(stepCalls).toBe(2);
    const writer = run.mock.calls[0][0] as { name: string; config: { responseFormat?: unknown } };
    expect(writer.name).toBe('eval-judge-writer');
    expect(writer.config.responseFormat).toBeUndefined();
    expect([...store.values()]).not.toContain('I would rather not.');
    expect([...store.values()]).toContain('**Step 1:** Check it');
  });
});
