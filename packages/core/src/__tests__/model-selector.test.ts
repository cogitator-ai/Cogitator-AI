import { describe, expect, it, vi } from 'vitest';
import type { CostRoutingConfig, TaskRequirements } from '@cogitator-ai/types';
import type { ModelFilter, ModelInfo } from '@cogitator-ai/models';

const model = (
  id: string,
  provider: string,
  price: number,
  contextWindow: number,
  overrides: Partial<ModelInfo> = {}
): ModelInfo => ({
  id,
  provider,
  displayName: id,
  pricing: { input: price, output: price * 3 },
  contextWindow,
  capabilities: { supportsTools: true },
  ...overrides,
});

const catalogue: ModelInfo[] = [
  model('gpt-9.1-sol', 'openai', 6, 1_000_000, {
    capabilities: { supportsTools: true, supportsVision: true },
  }),
  model('claude-haiku-9', 'anthropic', 0.4, 99_999),
  model('plain-one', 'acme', 2, 100_000, { capabilities: undefined }),
  model('llama9:8b', 'ollama', 0, 8000, { priceUnknown: true }),
  model('mystery-model', 'unpriced', 0, 1_000_000, { priceUnknown: true }),
  model('gpt-1-sol', 'retired', 1, 1_000_000, { deprecated: true }),
];

vi.mock('@cogitator-ai/models', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cogitator-ai/models')>();
  return {
    ...actual,
    getModelRegistry: () => ({
      initialize: async () => undefined,
      listModels: (filter: ModelFilter) =>
        catalogue.filter(
          (each) =>
            !(filter.excludeDeprecated && each.deprecated) &&
            !(filter.supportsTools && !each.capabilities?.supportsTools) &&
            !(filter.supportsVision && !each.capabilities?.supportsVision) &&
            each.contextWindow >= (filter.minContextWindow ?? 0)
        ),
    }),
  };
});

const { ModelSelector } = await import('../cost-routing/model-selector');
const { CostAwareRouter } = await import('../cost-routing/cost-router');

const task = (overrides: Partial<TaskRequirements> = {}): TaskRequirements => ({
  complexity: 'moderate',
  needsToolCalling: false,
  needsVision: false,
  needsLongContext: false,
  needsReasoning: 'moderate',
  needsSpeed: 'balanced',
  costSensitivity: 'medium',
  ...overrides,
});
const selector = (config: Partial<CostRoutingConfig> = {}) =>
  new ModelSelector({ enabled: true, autoSelectModel: true, ...config });

describe('ModelSelector', () => {
  it.each<[string, Partial<TaskRequirements>, Record<string, number>]>([
    ['anything', {}, { openai: 105, anthropic: 100, acme: 105, ollama: 115 }],
    [
      'a tight purse',
      { costSensitivity: 'high' },
      { openai: 80, anthropic: 110, acme: 105, ollama: 115 },
    ],
    [
      'the best at any price',
      { costSensitivity: 'low' },
      { openai: 110, anthropic: 100, acme: 105, ollama: 115 },
    ],
    [
      'hard thinking',
      { needsReasoning: 'advanced' },
      { openai: 120, anthropic: 80, acme: 85, ollama: 95 },
    ],
    [
      'little thinking',
      { needsReasoning: 'basic' },
      { openai: 105, anthropic: 105, acme: 110, ollama: 120 },
    ],
    ['speed', { needsSpeed: 'fast' }, { openai: 95, anthropic: 110, acme: 95, ollama: 125 }],
    ['no hurry', { needsSpeed: 'slow-ok' }, { openai: 110, anthropic: 100, acme: 105 }],
    ['code', { domains: ['code'] }, { openai: 115, anthropic: 100, acme: 105 }],
    ['law', { domains: ['legal'] }, { openai: 105, anthropic: 100 }],
    ['a complex task', { complexity: 'complex' }, { openai: 115, anthropic: 100, acme: 105 }],
    [
      'a simple task',
      { complexity: 'simple' },
      { openai: 105, anthropic: 105, acme: 105, ollama: 120 },
    ],
  ])('scores models for %s', async (_, requirements, scores) => {
    for (const [provider, score] of Object.entries(scores)) {
      const best = await selector().selectAvailableModel(
        task(requirements),
        (each) => each === provider
      );
      expect([provider, best?.score]).toEqual([provider, score]);
    }
  });

  it.each<[string, Partial<TaskRequirements>, string[]]>([
    ['pictures', { needsVision: true }, ['gpt-9.1-sol']],
    ['tools', { needsToolCalling: true }, ['llama9:8b', 'gpt-9.1-sol', 'claude-haiku-9']],
    ['long texts', { needsLongContext: true }, ['gpt-9.1-sol', 'plain-one', 'claude-haiku-9']],
  ])('takes only models that can do %s', async (_, requirements, ids) => {
    const { modelId, fallbacks } = await selector().selectModel(task(requirements));

    expect([modelId, ...(fallbacks ?? [])]).toEqual(ids);
  });

  it('never takes a model that is retired or whose price is unknown, which would look free', async () => {
    for (const provider of ['unpriced', 'retired']) {
      expect(await selector().selectAvailableModel(task(), (p) => p === provider)).toBeUndefined();
    }
  });

  it('prefers a local model that is nearly as good, when told to', async () => {
    const hard = task({ needsReasoning: 'advanced' });

    expect((await selector().selectModel(hard)).modelId).toBe('gpt-9.1-sol');
    expect((await selector({ preferLocal: true }).selectModel(hard)).modelId).toBe('gpt-9.1-sol');
    const nearly = task({ needsReasoning: 'advanced', costSensitivity: 'high' });
    expect((await selector({ preferLocal: true }).selectModel(nearly)).modelId).toBe('llama9:8b');
  });

  it.each([
    [1.15, 'llama9:8b'],
    [1.16, 'gpt-6-luna'],
  ])('with a minimum match of %d answers %s', async (minCapabilityMatch, modelId) => {
    expect((await selector({ minCapabilityMatch }).selectModel(task())).modelId).toBe(modelId);
  });

  it.each<[TaskRequirements['complexity'], number]>([
    ['simple', (500 * 6 + 200 * 18) / 1e6],
    ['moderate', (2000 * 6 + 1000 * 18) / 1e6],
    ['complex', (8000 * 6 + 4000 * 18) / 1e6],
  ])('estimates what a %s task costs on it', async (complexity, cost) => {
    const best = await selector().selectModel(task({ complexity, needsVision: true }));

    expect(best).toMatchObject({ provider: 'openai', estimatedCost: expect.closeTo(cost, 9) });
  });
});

describe('CostAwareRouter', () => {
  it('recommends only models of available providers, and nothing when none fits', async () => {
    const router = new CostAwareRouter();

    const anthropic = await router.recommendAvailableModel('Say hello', (p) => p === 'anthropic');
    const none = await router.recommendAvailableModel('Say hello', () => false);

    expect(anthropic?.modelId).toBe('claude-haiku-9');
    expect(none).toBeUndefined();
  });

  it('recommends a model for a task by its words or its requirements', async () => {
    const router = new CostAwareRouter({ config: { preferLocal: false } });
    const input = 'Analyze this image and search the web, then compare the results';

    const recommended = await router.recommendModel(input);

    expect(router.analyzeTask(input)).toMatchObject({ needsVision: true, needsToolCalling: true });
    expect(recommended.modelId).toBe('gpt-9.1-sol');
    expect(recommended).toEqual(
      await router.recommendModelForRequirements(router.analyzeTask(input))
    );
  });
});
