import { describe, expect, it } from 'vitest';
import { ModelPricer } from '../pricer';
import { calculateCost, costOf } from '../registry';
import { BUILTIN_MODELS } from '../providers/index';

describe('costOf', () => {
  const pricing = {
    input: 4,
    output: 20,
    inputCached: 0.5,
    inputCacheWrite: 5,
    inputCacheWrite1h: 8,
  };

  it('prices cache reads and both kinds of cache writes apart from the rest of the input', () => {
    expect(
      costOf(pricing, {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cachedInputTokens: 500_000,
        cacheWriteTokens: 300_000,
        cacheWrite1hTokens: 100_000,
      })
    ).toBeCloseTo(0.2 * 4 + 0.5 * 0.5 + 0.2 * 5 + 0.1 * 8 + 0.1 * 20, 10);
  });

  it('never bills more input than the call had', () => {
    expect(
      costOf(pricing, {
        inputTokens: 1_000_000,
        outputTokens: 0,
        cachedInputTokens: 800_000,
        cacheWriteTokens: 900_000,
        cacheWrite1hTokens: 900_000,
      })
    ).toBeCloseTo(0.8 * 0.5 + 0.2 * 8, 10);
  });
});

describe('calculateCost', () => {
  it('does not take a model it does not know for a free one', () => {
    expect(calculateCost('no-such-model', { inputTokens: 1, outputTokens: 1 })).toBeNull();
  });

  it('has a 1-hour cache write price of twice the input for every built-in Claude model', () => {
    for (const model of BUILTIN_MODELS.filter((m) => m.provider === 'anthropic')) {
      expect(model.pricing.inputCacheWrite1h, model.id).toBeCloseTo(model.pricing.input * 2);
    }
  });
});

describe('ModelPricer', () => {
  const own = { input: 1, output: 2 };
  const longer = { input: 3, output: 4 };
  const registry = { input: 10, output: 20 };
  const pricer = new ModelPricer({ ' GPT-4o ': own, 'openai/gpt-4o': longer }, (model) =>
    model === 'openai/gpt-5' ? registry : null
  );

  it.each([
    ['gpt-4o', own],
    ['azure/GPT-4o', own],
    ['openai/gpt-4o', longer],
    [' openrouter/openai/gpt-4o ', longer],
    ['openai/gpt-5', registry],
    ['gpt-4o-mini', null],
  ])('prices %j by the longest price of your own, then by the registry', (model, expected) => {
    expect(pricer.pricing(model)).toEqual(expected);
    expect(pricer.hasOverride(model)).toBe(expected === own || expected === longer);
  });

  it('costs a call at that price, and an unknown model at null', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 500_000 };

    expect(pricer.cost('azure/gpt-4o', usage)).toBeCloseTo(2, 10);
    expect(pricer.cost('openai/gpt-5', usage)).toBeCloseTo(20, 10);
    expect(pricer.cost('mystery', usage)).toBeNull();
  });
});
