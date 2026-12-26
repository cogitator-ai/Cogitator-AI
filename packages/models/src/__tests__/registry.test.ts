import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  ModelRegistry,
  getModel,
  getModelRegistry,
  getPrice,
  listModels,
  shutdownModels,
} from '../registry';
import { ModelCache } from '../cache';
import { LITELLM_SNAPSHOT } from '../snapshot';
import { LITELLM_URL } from '../fetcher';
import { OPENROUTER_MODELS_URL } from '../openrouter-catalogue';
import type { LiteLLMModelData, LiteLLMModelEntry, ModelInfo, RegistryOptions } from '../types';
import { serve, serveLiteLLM } from './serve';

const memory = { ttl: 60_000, storage: 'memory' } as const;

/** A catalogue entry of `provider` that costs `price` USD per million tokens, in and out. */
function entry(provider: string, price: number, rest: LiteLLMModelEntry = {}): LiteLLMModelEntry {
  return {
    litellm_provider: provider,
    input_cost_per_token: price / 1e6,
    output_cost_per_token: price / 1e6,
    ...rest,
  };
}

function offline() {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')));
}

async function initialized(options: RegistryOptions = {}): Promise<ModelRegistry> {
  const registry = new ModelRegistry({ cache: memory, ...options });
  await registry.initialize();
  return registry;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('lookups before initialization', () => {
  const registry = new ModelRegistry();

  it('finds a model by id, provider prefix and alias, in any case', () => {
    for (const name of ['gpt-4o', 'openai/gpt-4o', 'GPT-4O']) {
      expect(registry.getModel(name), name).toMatchObject({ id: 'gpt-4o', provider: 'openai' });
    }
    expect(registry.getModel('gemini-flash')?.id).toBe('gemini-3.8-flash');
    expect(registry.getModel('google/gemini-flash')?.id).toBe('gemini-3.8-flash');
    expect(registry.getModel('claude-sonnet-5.5')?.id).toBe('claude-sonnet-5-5');
  });

  it('resolves gemini-3-pro to the active 3.1 preview', () => {
    const model = registry.getModel('gemini-3-pro');
    expect(model?.id).toBe('gemini-3.1-pro-preview');
    expect(model?.deprecated).toBeFalsy();
    expect(registry.getModel('google/gemini-3-pro-preview')?.deprecated).toBe(true);
  });

  it('knows neither a model nor a price for an unknown name', () => {
    expect(registry.getModel('unknown-model-xyz')).toBeNull();
    expect(registry.getPrice('unknown-model-xyz')).toBeNull();
  });

  it('lists the offline models and providers', () => {
    expect(new ModelRegistry().getProvider('openai')?.models).toContain('gpt-4o');
    expect(new ModelRegistry().listProviders().length).toBeGreaterThan(0);
    expect(new ModelRegistry().listModels().length).toBeGreaterThan(0);
  });

  it('counts a model of unknown capabilities among the ones without them', () => {
    const jev = expect.objectContaining({ id: 'typesafe/jev-1.13' });

    expect(registry.listModels({ supportsTools: false })).toContainEqual(jev);
    expect(registry.listModels({ supportsVision: false })).toContainEqual(jev);
  });

  it('works through the shared registry until it is shut down', () => {
    const shared = getModelRegistry();

    expect(getModel('gpt-4o')?.id).toBe('gpt-4o');
    expect(getPrice('gpt-4o')).toEqual({ input: 2.5, output: 10 });
    expect(listModels({ provider: 'openai' }).length).toBeGreaterThan(0);
    expect(getModelRegistry()).toBe(shared);

    shutdownModels();
    expect(getModelRegistry()).not.toBe(shared);
    shutdownModels();
  });
});

describe('listing models and providers', () => {
  const CATALOGUE: LiteLLMModelData = {
    'acme_labs/tools': entry('acme_labs', 4, {
      max_input_tokens: 1000,
      supports_function_calling: true,
    }),
    'acme_labs/vision': entry('acme_labs', 2, { max_input_tokens: 2000, supports_vision: true }),
    'acme_labs/free': entry('acme_labs', 0, { max_input_tokens: 3000 }),
    'acme_labs/unpriced': { litellm_provider: 'acme_labs', max_input_tokens: 4000 },
    'acme_labs/retired': entry('acme_labs', 8, {
      max_input_tokens: 500,
      deprecation_date: '2020-01-31',
    }),
  };

  it.each([
    [{}, ['free', 'retired', 'tools', 'unpriced', 'vision']],
    [{ supportsTools: true }, ['tools']],
    [{ supportsTools: false }, ['free', 'retired', 'unpriced', 'vision']],
    [{ supportsVision: true }, ['vision']],
    [{ supportsVision: false }, ['free', 'retired', 'tools', 'unpriced']],
    [{ minContextWindow: 2000 }, ['free', 'unpriced', 'vision']],
    [{ maxPricePerMillion: 2 }, ['free', 'vision']],
    [{ maxPricePerMillion: 0 }, ['free']],
    [{ excludeDeprecated: true }, ['free', 'tools', 'unpriced', 'vision']],
  ])('filters by %j', async (filter, ids) => {
    serveLiteLLM(CATALOGUE);
    const registry = await initialized();

    const models = registry.listModels({ provider: 'acme_labs', ...filter });

    expect(models.map((model) => model.id).sort()).toEqual(ids);
  });

  it('does not price a model the catalogue lists without a price', async () => {
    serveLiteLLM(CATALOGUE);
    const registry = await initialized();

    expect(registry.getModel('acme_labs/unpriced')?.priceUnknown).toBe(true);
    expect(registry.getPricing('acme_labs/unpriced')).toBeNull();
    expect(registry.getPrice('acme_labs/unpriced')).toBeNull();
    expect(registry.getPrice('acme_labs/free')).toEqual({ input: 0, output: 0 });
  });

  it('lists the providers of the catalogue with their models', async () => {
    serveLiteLLM(CATALOGUE);
    const registry = await initialized();

    const acme = registry.getProvider('acme_labs');
    expect(acme).toMatchObject({ id: 'acme_labs', name: 'Acme Labs' });
    expect(acme?.models).toHaveLength(5);
    expect(registry.listProviders()).toContain(acme);
    expect(registry.getProvider('openai')).toMatchObject({ name: 'OpenAI' });
    expect(registry.getProvider('nonexistent')).toBeNull();
  });
});

describe('the best listing of a bare name', () => {
  const EXPIRED = { deprecation_date: '2020-01-31' };

  it.each<[string, string, LiteLLMModelData]>([
    [
      'an active model over a deprecated one',
      'zeta/m',
      { 'alpha/m': entry('alpha', 1, EXPIRED), 'zeta/m': entry('zeta', 1) },
    ],
    [
      'a priced listing over one without a price',
      'zeta/m',
      { 'alpha/m': { litellm_provider: 'alpha' }, 'zeta/m': entry('zeta', 1) },
    ],
    [
      'a major provider over another',
      'groq/m',
      { 'alpha/m': entry('alpha', 1), 'groq/m': entry('groq', 1) },
    ],
    [
      'the shorter id',
      'zeta/v/m',
      { 'alpha/v/w/m': entry('alpha', 1), 'zeta/v/m': entry('zeta', 1) },
    ],
    [
      'the first provider by name otherwise',
      'alpha/m',
      { 'zeta/m': entry('zeta', 1), 'alpha/m': entry('alpha', 1) },
    ],
  ])('is %s', async (_rule, catalogId, catalogue) => {
    for (const entries of [Object.entries(catalogue), Object.entries(catalogue).reverse()]) {
      serveLiteLLM(Object.fromEntries(entries));
      expect((await initialized()).getModel('m')?.catalogId).toBe(catalogId);
    }
  });
});

describe('initialize', () => {
  it('falls back to the bundled LiteLLM copy when the network fails', async () => {
    offline();
    const registry = await initialized();

    expect(registry.isInitialized()).toBe(true);
    expect(registry.getModelCount()).toBeGreaterThan(
      Object.keys(LITELLM_SNAPSHOT.models).length / 2
    );
    expect(registry.getPricing('groq/openai/gpt-oss-120b')?.input).toBeGreaterThan(0);
  });

  it('fails without the fallback, and loads once the network is back', async () => {
    offline();
    const registry = new ModelRegistry({ cache: memory, fallbackToBuiltin: false });
    await expect(registry.initialize()).rejects.toThrow('Network error');
    expect(registry.isInitialized()).toBe(false);

    serveLiteLLM({ 'acme/m': entry('acme', 1) });
    await registry.initialize();
    expect(registry.getPrice('acme/m')).toEqual({ input: 1, output: 1 });
  });

  it('loads the full catalogue even after a lookup fell back to the offline one', async () => {
    serveLiteLLM({ 'acme/m': entry('acme', 1) });
    const registry = new ModelRegistry({ cache: memory });
    expect(registry.getPrice('acme/m')).toBeNull();
    expect(registry.isInitialized()).toBe(false);

    await registry.initialize();

    expect(registry.isInitialized()).toBe(true);
    expect(registry.getPrice('acme/m')).toEqual({ input: 1, output: 1 });
    expect(registry.getModel('gpt-4o')).not.toBeNull();
  });

  it('fetches the catalogue once however often it is called', async () => {
    const fetchMock = serveLiteLLM({});
    const registry = new ModelRegistry({ cache: memory });

    await Promise.all([registry.initialize(), registry.initialize()]);
    await registry.initialize();

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.sort()).toEqual([LITELLM_URL, OPENROUTER_MODELS_URL].sort());
  });
});

describe('cached catalogue', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  /** A cache file an earlier process left, listing `acme/m` at 1 USD. */
  async function cacheFile() {
    const dir = await mkdtemp(join(tmpdir(), 'models-registry-'));
    dirs.push(dir);
    const cache = { ttl: 60_000, storage: 'file', filePath: join(dir, 'models.json') } as const;
    const model: ModelInfo = {
      id: 'm',
      provider: 'acme',
      displayName: 'M',
      pricing: { input: 1, output: 1 },
      contextWindow: 4096,
    };
    await new ModelCache(cache).set([model]);
    return cache;
  }

  it('answers from a fresh cache at once and takes the current prices when they arrive', async () => {
    const cache = await cacheFile();
    let answer: () => void = () => undefined;
    const allowed = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const answered = serveLiteLLM({ 'acme/m': entry('acme', 2) });
    vi.stubGlobal('fetch', (url: string) => allowed.then(() => answered(url)));

    const registry = await initialized({ cache });
    expect(registry.isInitialized()).toBe(true);
    expect(registry.getPrice('acme/m')).toEqual({ input: 1, output: 1 });

    answer();
    await vi.waitFor(() => expect(registry.getPrice('acme/m')).toEqual({ input: 2, output: 2 }));
    expect((await new ModelCache(cache).get())?.find((m) => m.id === 'm')?.pricing.input).toBe(2);
  });

  it('keeps the cached catalogue when the refresh behind it fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cache = await cacheFile();
    offline();

    const registry = await initialized({ cache });
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Background refresh failed'),
        expect.anything()
      )
    );

    expect(registry.getPrice('acme/m')).toEqual({ input: 1, output: 1 });
  });

  it('prefers an expired cache to the bundled copy when the network fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ['Date'] });
    const cache = await cacheFile();
    vi.advanceTimersByTime(cache.ttl + 1);
    offline();

    const registry = await initialized({ cache });

    expect(registry.isInitialized()).toBe(true);
    expect(registry.getPrice('acme/m')).toEqual({ input: 1, output: 1 });
  });
});

describe('refresh', () => {
  it('replaces the loaded catalogue, dropping what it no longer lists', async () => {
    serveLiteLLM({ 'acme/old': entry('acme', 1), 'acme/m': entry('acme', 1) });
    const registry = await initialized();

    serveLiteLLM({ 'zeta/m': entry('zeta', 2) });
    await registry.refresh();

    expect(registry.getModel('acme/old')).toBeNull();
    expect(registry.getModel('old')).toBeNull();
    expect(registry.getModel('m')?.provider).toBe('zeta');
    expect(registry.getProvider('acme')).toBeNull();
    expect(registry.listModels({ provider: 'acme' })).toEqual([]);
  });

  it('runs on every interval with autoRefresh until shutdown', async () => {
    vi.useFakeTimers();
    serveLiteLLM({ 'acme/m': entry('acme', 1) });
    const registry = await initialized({ autoRefresh: true, refreshInterval: 1000 });

    serveLiteLLM({ 'acme/m': entry('acme', 2) });
    await vi.advanceTimersByTimeAsync(999);
    expect(registry.getPrice('acme/m')?.input).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.getPrice('acme/m')?.input).toBe(2);

    registry.shutdown();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer behind without autoRefresh', async () => {
    vi.useFakeTimers();
    serveLiteLLM({});
    await initialized();

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('catalogue over the built-in models', () => {
  it('resolves fetched model ids case-insensitively', async () => {
    serveLiteLLM({ 'custom/Mixed-Case-Model': entry('openai', 0) });
    const registry = await initialized();

    for (const name of ['custom/MIXED-case-model', 'mixed-case-model', 'openai/MIXED-CASE-MODEL']) {
      expect(registry.getModel(name)?.id, name).toBe('custom/Mixed-Case-Model');
    }
  });

  it('takes prices from the catalogue without losing what only the built-in model knows', async () => {
    serveLiteLLM({
      'gemini-3-pro-preview': entry('vertex_ai', 2),
      'gemini/gemini-3.8-flash': entry('gemini', 7),
      'openai/GPT-4O': entry('openai', 3, { supports_tool_choice: true }),
    });
    const registry = await initialized();

    expect(registry.getModel('gemini-3-pro-preview')).toMatchObject({
      deprecated: true,
      pricing: { input: 2, output: 2 },
    });
    expect(registry.getModel('gemini-flash')).toMatchObject({
      pricing: { input: 7, output: 7 },
      capabilities: { supportsTools: true },
    });
    expect(registry.getModel('gpt-4o')).toMatchObject({
      pricing: { input: 3, output: 3 },
      capabilities: {
        supportsTools: true,
        supportsFunctions: true,
        supportsStreaming: true,
        supportsVision: true,
        supportsJson: true,
      },
    });
    const ids = registry.getProvider('openai')?.models.map((id) => id.toLowerCase());
    expect(ids?.filter((id) => id === 'gpt-4o')).toHaveLength(1);
  });

  it('carries deprecationDate from the catalogue onto a built-in model', async () => {
    const listing = (id: string, expiration_date: string | null) => ({
      id,
      context_length: 8192,
      pricing: { prompt: '0.000001', completion: '0.000002' },
      expiration_date,
    });
    const until = (deprecation_date: string) => ({ deprecation_date });
    serve({
      [LITELLM_URL]: {
        'gpt-6-luna': entry('openai', 1, until('2099-06-01')),
        'openrouter/vendor/preserve-date': entry('openrouter', 1, until('2099-03-01')),
        'openrouter/vendor/override-date': entry('openrouter', 1, until('2099-03-01')),
      },
      [OPENROUTER_MODELS_URL]: {
        data: [
          listing('vendor/preserve-date', null),
          listing('vendor/override-date', '2099-09-01'),
        ],
        links: { next: null },
      },
    });
    const registry = await initialized();

    const luna = registry.getModel('gpt-6-luna');
    expect(luna?.deprecationDate).toBe('2099-06-01');
    expect(luna?.deprecated).toBeFalsy();
    expect(registry.getModel('openrouter/vendor/preserve-date')?.deprecationDate).toBe(
      '2099-03-01'
    );
    expect(registry.getModel('openrouter/vendor/override-date')?.deprecationDate).toBe(
      '2099-09-01'
    );
  });

  it('deprecates the catalogue entries a deprecated built-in model has as aliases', async () => {
    const retired = ['gpt-4.1', 'gpt-4.1-2025-04-14', 'gpt-4o-2024-11-20'];
    serveLiteLLM(
      Object.fromEntries(
        [...retired, 'gpt-6-luna'].map((id) => [
          id,
          entry('openai', 3, { deprecation_date: '2099-01-14' }),
        ])
      )
    );
    const registry = await initialized();

    const active = registry
      .listModels({ provider: 'openai', excludeDeprecated: true })
      .map((model) => model.id);
    expect(active).toContain('gpt-6-luna');
    for (const id of retired) {
      expect(active, id).not.toContain(id);
      expect(registry.getModel(id), id).toMatchObject({
        provider: 'openai',
        deprecated: true,
        deprecationDate: '2099-01-14',
        pricing: { input: 3, output: 3 },
      });
    }
  });
});

describe('LITELLM_SNAPSHOT', () => {
  it('bundles only priced models, with the MIT notice of the catalogue', () => {
    for (const [id, model] of Object.entries(LITELLM_SNAPSHOT.models)) {
      expect(
        model.input_cost_per_token ??
          model.output_cost_per_token ??
          model.input_cost_per_character ??
          model.output_cost_per_character,
        id
      ).toBeDefined();
    }
    expect(LITELLM_SNAPSHOT.license).toContain('Permission is hereby granted');
    expect(LITELLM_SNAPSHOT.license).toContain('Copyright (c) 2023 Berri AI');
  });
});
