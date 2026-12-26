import { describe, it, expect, vi } from 'vitest';
import { EvalBuilder } from '../eval-builder';
import { Dataset } from '../datasets';
import { exactMatch } from '../metrics/deterministic';
import { faithfulness } from '../metrics/llm-judge';
import { latency } from '../metrics/statistical';
import { threshold } from '../assertions';

const dataset = Dataset.from([{ input: 'a', expected: 'a' }, { input: 'b' }]);
const target = { fn: async (input: string) => input };

describe('EvalBuilder', () => {
  it('hands every option to the suite', async () => {
    const seen: Array<{ input: string; attempt: number }> = [];
    let live = 0;
    let peak = 0;
    const onProgress = vi.fn();
    const suite = new EvalBuilder()
      .withDataset(dataset)
      .withTarget({
        fn: async (input, { attempt }) => {
          seen.push({ input, attempt });
          peak = Math.max(peak, ++live);
          await Promise.resolve();
          live--;
          if (attempt === 0) throw new Error('flaky');
          return input;
        },
      })
      .withMetrics([exactMatch()])
      .withStatisticalMetrics([latency()])
      .withJudge({ model: 'judge', samples: 3, cogitator: { run: vi.fn() } })
      .withAssertions([threshold('exactMatch', 1)])
      .withConcurrency(1)
      .withTimeout(5000)
      .withRetries(1)
      .withTrials(2)
      .onProgress(onProgress)
      .build();

    const result = await suite.run({ maxCases: 1 });

    expect(result.toRun().config).toMatchObject({
      metrics: ['exactMatch'],
      statisticalMetrics: ['latency'],
      judge: { model: 'judge', samples: 3 },
      trials: 2,
      concurrency: 1,
    });
    expect(peak).toBe(1);
    expect(seen.map(({ attempt }) => attempt)).toEqual([0, 1, 0, 1]);
    expect(result.assertions).toMatchObject([{ name: 'threshold(exactMatch)', passed: true }]);
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it('leaves what was not set to the defaults of the suite', async () => {
    const run = (
      await new EvalBuilder().withDataset(dataset).withTarget(target).build().run()
    ).toRun();

    expect(run.config).toMatchObject({ metrics: [], statisticalMetrics: [], trials: 1 });
    expect(run.assertions).toEqual([]);
  });

  it('refuses a timeout the suite refuses', () => {
    expect(() =>
      new EvalBuilder().withDataset(dataset).withTarget(target).withTimeout(10).build()
    ).toThrow('timeout');
  });

  it('names what is missing', () => {
    expect(() => new EvalBuilder().withTarget(target).build()).toThrow(
      'Dataset is required. Use .withDataset()'
    );
    expect(() => new EvalBuilder().withDataset(dataset).build()).toThrow(
      'Target is required. Use .withTarget()'
    );
    expect(() =>
      new EvalBuilder()
        .withDataset(dataset)
        .withTarget(target)
        .withMetrics([faithfulness()])
        .build()
    ).toThrow('Judge config required for LLM metrics. Use .withJudge()');
  });
});
