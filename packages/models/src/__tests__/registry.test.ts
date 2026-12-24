import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ModelRegistry,
  getModelRegistry,
  getPrice,
  getModel,
  listModels,
  shutdownModels,
} from '../registry';
import { BUILTIN_MODELS } from '../providers/index';
import { LITELLM_SNAPSHOT } from '../snapshot';
import { LITELLM_URL } from '../fetcher';
import { OPENROUTER_MODELS_URL } from '../openrouter-catalogue';

describe('ModelRegistry', () => {
  let registry: ModelRegistry;

  beforeEach(() => {
    registry = new ModelRegistry({ fallbackToBuiltin: true });
  });

  describe('getModel', () => {
    it('should return model by exact id', () => {
      const model = registry.getModel('gpt-4o');
      expect(model).toBeDefined();
      expect(model?.id).toBe('gpt-4o');
      expect(model?.provider).toBe('openai');
    });

    it('should return model by alias', () => {
      const model = registry.getModel('claude-sonnet-4-5');
      expect(model).toBeDefined();
      expect(model?.provider).toBe('anthropic');
    });

    it('should resolve gemini-3-pro to the active 3.1 preview', () => {
      const model = registry.getModel('gemini-3-pro');
      expect(model?.id).toBe('gemini-3.1-pro-preview');
      expect(model?.deprecated).toBeFalsy();

      const oldPreview = registry.getModel('google/gemini-3-pro-preview');
      expect(oldPreview?.deprecated).toBe(true);
    });

    it.each([
      ['gemini-flash', 'gemini-3.8-flash'],
      ['gemini-3-flash', 'gemini-3.8-flash'],
      ['gemini-flash-lite', 'gemini-3.5-flash-lite'],
      ['gemini-3-flash-lite', 'gemini-3.5-flash-lite'],
      ['gemini-pro', 'gemini-3.1-pro-preview'],
      ['claude-sonnet-5.5', 'claude-sonnet-5-5'],
      ['claude-haiku-4.5', 'claude-haiku-4-5-20251001'],
    ])('should resolve alias %s to %s', (alias, id) => {
      expect(registry.getModel(alias)?.id).toBe(id);
    });

    it('should return null for unknown model', () => {
      const model = registry.getModel('unknown-model-xyz');
      expect(model).toBeNull();
    });

    it('should handle provider prefix in model id', () => {
      const model = registry.getModel('openai/gpt-4o');
      expect(model).toBeDefined();
      expect(model?.id).toBe('gpt-4o');
    });

    it('should be case insensitive', () => {
      const model = registry.getModel('GPT-4O');
      expect(model).toBeDefined();
      expect(model?.id).toBe('gpt-4o');
    });
  });

  describe('getPrice', () => {
    it('should return pricing for known model', () => {
      const price = registry.getPrice('gpt-4o');
      expect(price).toBeDefined();
      expect(price?.input).toBeGreaterThan(0);
      expect(price?.output).toBeGreaterThan(0);
    });

    it('should return null for unknown model', () => {
      const price = registry.getPrice('unknown-model');
      expect(price).toBeNull();
    });

    it('should return correct pricing for gpt-4o-mini', () => {
      const price = registry.getPrice('gpt-4o-mini');
      expect(price).toBeDefined();
      expect(price?.input).toBe(0.15);
      expect(price?.output).toBe(0.6);
    });

    it('should return correct pricing for claude-sonnet-4-5', () => {
      const price = registry.getPrice('claude-sonnet-4-5-20250929');
      expect(price).toBeDefined();
      expect(price?.input).toBe(3);
      expect(price?.output).toBe(15);
    });
  });

  describe('listModels', () => {
    it('should return all builtin models', () => {
      const models = registry.listModels();
      expect(models.length).toBeGreaterThanOrEqual(BUILTIN_MODELS.length);
    });

    it('should filter by provider', () => {
      const openaiModels = registry.listModels({ provider: 'openai' });
      expect(openaiModels.every((m) => m.provider === 'openai')).toBe(true);
      expect(openaiModels.length).toBeGreaterThan(0);
    });

    it('should filter by tool support', () => {
      const toolModels = registry.listModels({ supportsTools: true });
      expect(toolModels.every((m) => m.capabilities?.supportsTools)).toBe(true);
    });

    it('should filter by vision support', () => {
      const visionModels = registry.listModels({ supportsVision: true });
      expect(visionModels.every((m) => m.capabilities?.supportsVision)).toBe(true);
    });

    it('should filter by context window', () => {
      const largeContextModels = registry.listModels({ minContextWindow: 100000 });
      expect(largeContextModels.every((m) => m.contextWindow >= 100000)).toBe(true);
    });

    it('should filter by max price', () => {
      const cheapModels = registry.listModels({ maxPricePerMillion: 1 });
      expect(cheapModels.every((m) => (m.pricing.input + m.pricing.output) / 2 <= 1)).toBe(true);
    });

    it('should filter out models with tool support when supportsTools is false', () => {
      const modelsWithoutTools = registry.listModels({ supportsTools: false });
      expect(modelsWithoutTools.length).toBeGreaterThan(0);
      expect(
        modelsWithoutTools.every((m) => (m.capabilities?.supportsTools ?? false) === false)
      ).toBe(true);
    });

    it('should filter out models with vision support when supportsVision is false', () => {
      const modelsWithoutVision = registry.listModels({ supportsVision: false });
      expect(modelsWithoutVision.length).toBeGreaterThan(0);
      expect(
        modelsWithoutVision.every((m) => (m.capabilities?.supportsVision ?? false) === false)
      ).toBe(true);
    });
  });

  describe('listProviders', () => {
    it('should return all providers', () => {
      const providers = registry.listProviders();
      expect(providers.length).toBeGreaterThan(0);

      const providerIds = providers.map((p) => p.id);
      expect(providerIds).toContain('openai');
      expect(providerIds).toContain('anthropic');
      expect(providerIds).toContain('google');
    });

    it('should include model count per provider', () => {
      const providers = registry.listProviders();
      const openai = providers.find((p) => p.id === 'openai');
      expect(openai?.models.length).toBeGreaterThan(0);
    });
  });
});

describe('Global helpers', () => {
  it('getModelRegistry should return singleton', () => {
    const reg1 = getModelRegistry();
    const reg2 = getModelRegistry();
    expect(reg1).toBe(reg2);
  });

  it('getPrice should work without initialization', () => {
    const price = getPrice('gpt-4o');
    expect(price).toBeDefined();
  });

  it('getModel should work without initialization', () => {
    const model = getModel('gpt-4o');
    expect(model).toBeDefined();
  });

  it('listModels should work without initialization', () => {
    const models = listModels();
    expect(models.length).toBeGreaterThan(0);
  });
});

describe('ModelRegistry initialization', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('should fallback to builtin when network fails', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

    const reg = new ModelRegistry({ fallbackToBuiltin: true });
    await reg.initialize();

    expect(reg.isInitialized()).toBe(true);
    expect(reg.getModelCount()).toBeGreaterThan(0);
  });

  it('falls back to the bundled LiteLLM copy when the network fails', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

    const reg = new ModelRegistry({ cache: { ttl: 60_000, storage: 'memory' } });
    await reg.initialize();

    expect(reg.getModelCount()).toBeGreaterThan(Object.keys(LITELLM_SNAPSHOT.models).length / 2);
    expect(reg.getPricing('groq/openai/gpt-oss-120b')?.input).toBeGreaterThan(0);
  });

  it('bundles only priced models, with the MIT notice of the catalogue', () => {
    const entries = Object.values(LITELLM_SNAPSHOT.models);

    expect(
      entries.every(
        (entry) =>
          entry.input_cost_per_token !== undefined ||
          entry.output_cost_per_token !== undefined ||
          entry.input_cost_per_character !== undefined ||
          entry.output_cost_per_character !== undefined
      )
    ).toBe(true);
    expect(LITELLM_SNAPSHOT.license).toContain('Permission is hereby granted');
    expect(LITELLM_SNAPSHOT.license).toContain('Copyright (c) 2023 Berri AI');
  });

  it('should throw when fallbackToBuiltin is false and network fails', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

    const reg = new ModelRegistry({ fallbackToBuiltin: false });
    await expect(reg.initialize()).rejects.toThrow('Network error');
  });

  it('should start autoRefresh even when loaded from cache', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('no network'));

    const reg = new ModelRegistry({
      fallbackToBuiltin: true,
      autoRefresh: true,
      refreshInterval: 1000,
    });
    await reg.initialize();

    expect(reg.isInitialized()).toBe(true);
    reg.shutdown();
  });

  it('loads the full catalogue even after a lookup fell back to the offline one', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          'deepseek/deepseek-v9-preview': {
            max_tokens: 8192,
            input_cost_per_token: 0.00000028,
            output_cost_per_token: 0.00000042,
            litellm_provider: 'deepseek',
          },
        }),
    });
    const reg = new ModelRegistry({ cache: { ttl: 60_000, storage: 'memory' } });

    expect(reg.getPrice('deepseek/deepseek-v9-preview')).toBeNull();
    expect(reg.isInitialized()).toBe(false);

    await reg.initialize();

    expect(reg.isInitialized()).toBe(true);
    expect(reg.getPrice('deepseek/deepseek-v9-preview')).toEqual({ input: 0.28, output: 0.42 });
    expect(reg.getModel('gpt-4o')).not.toBeNull();
  });

  it('fetches the catalogue once for initializations that overlap', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    globalThis.fetch = fetchMock;
    const reg = new ModelRegistry({ cache: { ttl: 60_000, storage: 'memory' } });

    await Promise.all([reg.initialize(), reg.initialize()]);

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.sort()).toEqual([LITELLM_URL, OPENROUTER_MODELS_URL].sort());
  });

  it('should resolve fetched model ids case-insensitively', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          'custom/Mixed-Case-Model': {
            max_tokens: 4096,
            input_cost_per_token: 0,
            output_cost_per_token: 0,
            litellm_provider: 'openai',
          },
        }),
    });

    const reg = new ModelRegistry({
      fallbackToBuiltin: false,
      cache: { ttl: 60_000, storage: 'memory' },
    });
    await reg.initialize();

    expect(reg.getModel('custom/MIXED-case-model')?.id).toBe('custom/Mixed-Case-Model');
    expect(reg.getModel('mixed-case-model')?.id).toBe('custom/Mixed-Case-Model');
    expect(reg.getModel('openai/MIXED-CASE-MODEL')?.id).toBe('custom/Mixed-Case-Model');
  });

  it('should merge fetched builtin updates without losing local metadata', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          'gemini-3-pro-preview': {
            max_input_tokens: 1048576,
            max_output_tokens: 65535,
            input_cost_per_token: 0.000002,
            output_cost_per_token: 0.000012,
            litellm_provider: 'vertex_ai',
          },
          'o3-2025-04-16': {
            max_input_tokens: 200000,
            max_output_tokens: 100000,
            input_cost_per_token: 0.000002,
            output_cost_per_token: 0.000008,
            litellm_provider: 'openai',
            supports_function_calling: true,
            supports_tool_choice: true,
          },
        }),
    });

    const reg = new ModelRegistry({
      fallbackToBuiltin: true,
      cache: { ttl: 60_000, storage: 'memory' },
    });
    await reg.initialize();

    const deprecatedPreview = reg.getModel('gemini-3-pro-preview');
    expect(deprecatedPreview?.deprecated).toBe(true);
    expect(deprecatedPreview?.pricing).toEqual({ input: 2, output: 12 });

    const o3 = reg.getModel('o3-2025-04-16');
    expect(o3?.capabilities?.supportsTools).toBe(true);
    expect(o3?.capabilities?.supportsFunctions).toBe(true);
    expect(o3?.capabilities?.supportsStreaming).toBe(true);
  });

  it('should merge fetched builtin ids case-insensitively', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          'openai/GPT-4O': {
            max_input_tokens: 128000,
            max_output_tokens: 16384,
            input_cost_per_token: 0.0000025,
            output_cost_per_token: 0.00001,
            litellm_provider: 'openai',
          },
        }),
    });

    const reg = new ModelRegistry({
      fallbackToBuiltin: true,
      cache: { ttl: 60_000, storage: 'memory' },
    });
    await reg.initialize();

    const openai = reg.getProvider('openai');
    const gpt4oEntries = openai?.models.filter((id) => id.toLowerCase() === 'gpt-4o') ?? [];
    expect(gpt4oEntries).toHaveLength(1);
  });

  it('carries deprecationDate from the catalogue onto a built-in model', async () => {
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url === OPENROUTER_MODELS_URL) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: [
                {
                  id: 'vendor/preserve-date',
                  context_length: 8192,
                  pricing: { prompt: '0.000001', completion: '0.000002' },
                  expiration_date: null,
                },
                {
                  id: 'vendor/override-date',
                  context_length: 8192,
                  pricing: { prompt: '0.000001', completion: '0.000002' },
                  expiration_date: '2099-09-01',
                },
              ],
              links: { next: null },
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            'gpt-6-luna': {
              max_input_tokens: 128000,
              max_output_tokens: 16384,
              input_cost_per_token: 0.0000025,
              output_cost_per_token: 0.00001,
              litellm_provider: 'openai',
              deprecation_date: '2099-06-01',
            },
            'openrouter/vendor/preserve-date': {
              max_tokens: 8192,
              input_cost_per_token: 0.000001,
              output_cost_per_token: 0.000002,
              litellm_provider: 'openrouter',
              deprecation_date: '2099-03-01',
            },
            'openrouter/vendor/override-date': {
              max_tokens: 8192,
              input_cost_per_token: 0.000001,
              output_cost_per_token: 0.000002,
              litellm_provider: 'openrouter',
              deprecation_date: '2099-03-01',
            },
          }),
      });
    }) as unknown as typeof fetch;

    const reg = new ModelRegistry({
      fallbackToBuiltin: true,
      cache: { ttl: 60_000, storage: 'memory' },
    });
    await reg.initialize();

    const luna = reg.getModel('gpt-6-luna');
    expect(luna?.deprecationDate).toBe('2099-06-01');
    expect(luna?.deprecated).toBeFalsy();
    expect(
      reg.listModels({ provider: 'openai', excludeDeprecated: true }).map((m) => m.id)
    ).toContain('gpt-6-luna');

    expect(reg.getModel('openrouter/vendor/preserve-date')?.deprecationDate).toBe('2099-03-01');
    expect(reg.getModel('openrouter/vendor/override-date')?.deprecationDate).toBe('2099-09-01');
  });

  it('deprecates the catalogue entries a deprecated built-in model has as aliases', async () => {
    globalThis.fetch = vi.fn((input: string | URL) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            String(input) === OPENROUTER_MODELS_URL
              ? { data: [], links: { next: null } }
              : Object.fromEntries(
                  ['gpt-4.1', 'gpt-4.1-2025-04-14', 'gpt-4o-2024-11-20', 'gpt-6-luna'].map((id) => [
                    id,
                    {
                      max_input_tokens: 128000,
                      input_cost_per_token: 0.000003,
                      output_cost_per_token: 0.000009,
                      litellm_provider: 'openai',
                      deprecation_date: '2099-01-14',
                    },
                  ])
                )
          ),
      })
    ) as unknown as typeof fetch;

    const reg = new ModelRegistry({
      fallbackToBuiltin: true,
      cache: { ttl: 60_000, storage: 'memory' },
    });
    await reg.initialize();

    const active = reg
      .listModels({ provider: 'openai', excludeDeprecated: true })
      .map((model) => model.id);
    expect(active).toContain('gpt-6-luna');
    for (const id of ['gpt-4.1', 'gpt-4.1-2025-04-14', 'gpt-4o-2024-11-20']) {
      expect(active, id).not.toContain(id);
      expect(reg.getModel(id), id).toMatchObject({
        provider: 'openai',
        deprecated: true,
        deprecationDate: '2099-01-14',
        pricing: { input: 3, output: 9 },
      });
    }
  });
});

describe('ModelRegistry filters', () => {
  let registry: ModelRegistry;

  beforeEach(() => {
    registry = new ModelRegistry({ fallbackToBuiltin: true });
  });

  it('should exclude deprecated models', () => {
    const activeModels = registry.listModels({ excludeDeprecated: true });
    expect(activeModels.every((m) => !m.deprecated)).toBe(true);
    expect(activeModels.length).toBeGreaterThan(0);

    const allModels = registry.listModels();
    expect(activeModels.length).toBeLessThan(allModels.length);
  });

  it('should return empty array for impossible filter', () => {
    const result = registry.listModels({ provider: 'nonexistent-provider-xyz' });
    expect(result).toEqual([]);
  });

  it('should allow maxPricePerMillion to be zero', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          'ollama/free-model': {
            max_tokens: 4096,
            input_cost_per_token: 0,
            output_cost_per_token: 0,
            litellm_provider: 'ollama',
          },
          'ollama/unlisted-price': {
            max_tokens: 8192,
            litellm_provider: 'ollama',
          },
        }),
    });

    const reg = new ModelRegistry({
      fallbackToBuiltin: false,
      cache: { ttl: 60_000, storage: 'memory' },
    });
    try {
      await reg.initialize();

      const freeModels = reg.listModels({ maxPricePerMillion: 0 });
      expect(freeModels.map((m) => m.id)).toContain('free-model');
      expect(freeModels.every((m) => (m.pricing.input + m.pricing.output) / 2 <= 0)).toBe(true);
      expect(freeModels.map((m) => m.id)).not.toContain('unlisted-price');

      expect(reg.getModel('ollama/unlisted-price')).toMatchObject({
        priceUnknown: true,
        contextWindow: 8192,
      });
      expect(reg.getPricing('ollama/unlisted-price')).toBeNull();
      expect(reg.getPrice('ollama/unlisted-price')).toBeNull();
      expect(reg.getPricing('ollama/free-model')).toMatchObject({ input: 0, output: 0 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('ModelRegistry getProvider', () => {
  let registry: ModelRegistry;

  beforeEach(() => {
    registry = new ModelRegistry({ fallbackToBuiltin: true });
  });

  it('should return provider by id', () => {
    const provider = registry.getProvider('openai');
    expect(provider).not.toBeNull();
    expect(provider!.id).toBe('openai');
    expect(provider!.name).toBe('OpenAI');
    expect(provider!.models.length).toBeGreaterThan(0);
  });

  it('should return null for unknown provider', () => {
    expect(registry.getProvider('nonexistent')).toBeNull();
  });
});

describe('shutdownModels', () => {
  it('should reset the default registry', () => {
    const reg1 = getModelRegistry();
    expect(reg1).toBeDefined();

    shutdownModels();

    const reg2 = getModelRegistry();
    expect(reg2).not.toBe(reg1);
  });
});
