import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { EstimateOptions } from '@cogitator-ai/types';
import { ErrorCode } from '@cogitator-ai/types';
import { Agent } from '../agent';
import { CostEstimator } from '../cost-routing/cost-estimator';
import { TokenEstimator } from '../cost-routing/token-estimator';
import { tool } from '../tool';
import { stayOffline } from './helpers/offline-models';

stayOffline();

const PRICE = { input: 1, output: 10 };

const agent = (model: string | undefined, tools = 0) =>
  new Agent({
    name: 'priced',
    ...(model && { model }),
    instructions: 'x'.repeat(40),
    tools: Array.from({ length: tools }, (_, i) =>
      tool({
        name: `tool${i}`,
        description: 'A tool',
        parameters: z.object({ x: z.string() }),
        execute: async () => 'ok',
      })
    ),
  });

const estimate = (input: string, options: EstimateOptions = {}, tools = 0) =>
  new CostEstimator({ pricing: () => PRICE }).estimate({
    agent: agent('openai/some-model', tools),
    input,
    options,
  });

describe('TokenEstimator', () => {
  const estimator = new TokenEstimator();
  const base = { systemPrompt: 'x'.repeat(8), userInput: 'y'.repeat(5), iterations: 1 };

  it('counts four characters as a token, a started one in full', () => {
    expect(['', 'Hi', 'Hello world'].map((text) => estimator.estimateFromText(text))).toEqual([
      0, 1, 3,
    ]);
  });

  it('sends the prompt, the input, the memory and the tool schemas in every iteration', () => {
    const schemas = [
      { name: 'search', description: 'd', parameters: { type: 'object' as const, properties: {} } },
    ];
    const tools = Math.ceil(JSON.stringify(schemas).length / 4);

    expect(estimator.estimateInputTokens({ ...base, includeMemory: false })).toEqual({
      min: 4,
      max: 4,
      expected: 4,
    });
    expect(
      estimator.estimateInputTokens({
        ...base,
        iterations: 3,
        memoryTokenEstimate: 500,
        toolSchemas: schemas,
      }).expected
    ).toBe(3 * (504 + tools));
    expect(estimator.estimateInputTokens({ ...base, memoryContext: 'z'.repeat(40) }).max).toBe(14);
    expect(estimator.estimateInputTokens(base)).toEqual({ min: 204, max: 1504, expected: 804 });
  });

  it('adds the tool calls to the answer of every iteration', () => {
    const output = (hasTools: boolean) =>
      estimator.estimateOutputTokens({
        complexity: 'moderate',
        hasTools,
        toolCallCount: 3,
        iterations: 2,
      });

    expect(output(false)).toEqual({ min: 600, max: 3000, expected: 1600 });
    expect(output(true)).toEqual({ min: 900, max: 4200, expected: 2200 });
  });

  it('expects more iterations and calls of a harder task, at most two calls a tool', () => {
    const levels = ['simple', 'moderate', 'complex'] as const;

    expect(levels.map((level) => estimator.estimateIterations(level, false))).toEqual([1, 1, 2]);
    expect(levels.map((level) => estimator.estimateIterations(level, true))).toEqual([2, 3, 5]);
    expect(levels.map((level) => estimator.estimateToolCalls(level, 5))).toEqual([1, 2, 4]);
    expect(estimator.estimateToolCalls('complex', 1)).toBe(2);
    expect(estimator.estimateToolCalls('complex', 0)).toBe(0);
  });
});

describe('CostEstimator', () => {
  it('prices input and output tokens per million', async () => {
    const result = await estimate('Hi', { includeMemory: false });

    expect(result).toEqual({
      minCost: 0.000511,
      maxCost: 0.003011,
      expectedCost: 0.001511,
      confidence: 0.9,
      breakdown: {
        inputTokens: { min: 11, max: 11, expected: 11 },
        outputTokens: { min: 50, max: 300, expected: 150 },
        model: 'some-model',
        provider: 'openai',
        pricePerMInputTokens: 1,
        pricePerMOutputTokens: 10,
        iterationCount: 1,
        toolCallCount: 0,
      },
      warnings: [],
    });
  });

  it('takes the iterations, tool calls and memory it is told', async () => {
    const plain = await estimate('Hi', { includeMemory: false }, 1);
    const told = await estimate(
      'Hi',
      { assumeIterations: 5, assumeToolCalls: 10, memoryTokenEstimate: 1000 },
      1
    );

    expect(plain.breakdown).toMatchObject({ iterationCount: 2, toolCallCount: 1 });
    expect(told.breakdown).toMatchObject({ iterationCount: 5, toolCallCount: 10 });
    expect(told.breakdown.outputTokens.expected).toBe(5 * (150 + 10 * 100));
    expect(told.breakdown.inputTokens.expected).toBe(
      5 * (plain.breakdown.inputTokens.expected / 2 + 1000)
    );
  });

  it('trusts an estimate less the harder the task and the more tools it has, and says why', async () => {
    const complex = 'First, then unless it fails. One. Two. Three. Four. Five. '.repeat(10);

    const [easy, tools, hard] = [
      await estimate('Hi'),
      await estimate('Hi', { assumeToolCalls: 4 }, 1),
      await estimate(complex, { assumeToolCalls: 4 }, 1),
    ];

    expect([easy, tools, hard].map((each) => each.confidence)).toEqual([
      0.9,
      expect.closeTo(0.7, 9),
      expect.closeTo(0.45, 9),
    ]);
    expect(easy.warnings).toEqual(['Memory context estimation is approximate']);
    expect(hard.warnings).toEqual([
      'Complex task may require more iterations than estimated',
      'Tool calls are unpredictable, actual cost may vary significantly',
      'Memory context estimation is approximate',
    ]);
  });

  it('guesses the price of a model nobody prices, and says so', async () => {
    const result = await new CostEstimator().estimate({
      agent: agent('openai/some-future-model'),
      input: 'Hi',
    });

    expect(result.expectedCost).toBeGreaterThan(0);
    expect(result.confidence).toBeCloseTo(0.6, 9);
    expect(result.warnings[0]).toContain('pricing not available');
  });

  it('refuses to estimate an agent without a model', async () => {
    await expect(
      new CostEstimator().estimate({ agent: agent(undefined), input: 'Hi' })
    ).rejects.toMatchObject({ code: ErrorCode.CONFIGURATION_ERROR });
  });

  it('prices a model by llm.pricing over the registry', async () => {
    const { Cogitator } = await import('../cogitator');
    const cog = new Cogitator({
      llm: { pricing: { 'openai/gpt-4o-mini': { input: 1000, output: 1000 } } },
    });

    const estimated = await cog.estimateCost({ agent: agent('openai/gpt-4o-mini'), input: 'Hi' });

    expect(estimated.breakdown).toMatchObject({
      pricePerMInputTokens: 1000,
      pricePerMOutputTokens: 1000,
    });
    await cog.close();
  });

  it('prices a local model llm.pricing sets a price for, and keeps others free', async () => {
    const estimator = new CostEstimator({
      ownPricing: (model) => (model === 'ollama/priced' ? { input: 5, output: 5 } : undefined),
    });

    const priced = await estimator.estimate({ agent: agent('ollama/priced'), input: 'Hi' });
    const free = await estimator.estimate({ agent: agent('ollama/free'), input: 'Hi' });

    expect(priced.breakdown.pricePerMInputTokens).toBe(5);
    expect(priced.expectedCost).toBeGreaterThan(0);
    expect(free).toMatchObject({ minCost: 0, maxCost: 0, expectedCost: 0, confidence: 1 });
  });
});
