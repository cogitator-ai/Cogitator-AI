import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LITELLM_URL, fetchLiteLLMData, transformLiteLLMData } from '../fetcher';
import { OPENROUTER_MODELS_URL, fetchOpenRouterData } from '../openrouter-catalogue';
import type { LiteLLMModelData } from '../types';
import { serve } from './serve';

describe.each([
  ['fetchLiteLLMData', fetchLiteLLMData, LITELLM_URL, {}],
  ['fetchOpenRouterData', fetchOpenRouterData, OPENROUTER_MODELS_URL, { data: [] }],
])('%s', (_name, load, url, body) => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('fails on an error status', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('', { status: 503 })));

    await expect(load()).rejects.toThrow('503');
  });

  it('gives up on a server that does not answer within 10 seconds', async () => {
    vi.stubGlobal(
      'fetch',
      (_url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );

    const failure = expect(load()).rejects.toThrow('aborted');
    await vi.advanceTimersByTimeAsync(10_000);
    await failure;
  });

  it('leaves no timer to keep the process alive after an answer', async () => {
    serve({ [url]: body });
    await load();

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('transformLiteLLMData', () => {
  it('reads the name, prices, limits and capabilities of an entry', () => {
    const [model] = transformLiteLLMData({
      'gpt-4.1': {
        max_tokens: 8192,
        max_input_tokens: 128000,
        max_output_tokens: 16384,
        input_cost_per_token: 0.00003,
        output_cost_per_token: 0.00006,
        litellm_provider: 'openai',
        supports_function_calling: true,
        supports_vision: true,
        supports_response_schema: false,
      },
    });

    expect(model).toEqual({
      id: 'gpt-4.1',
      provider: 'openai',
      catalogId: 'gpt-4.1',
      displayName: 'GPT 4.1',
      pricing: { input: 30, output: 60 },
      contextWindow: 128000,
      maxOutputTokens: 16384,
      capabilities: {
        supportsTools: true,
        supportsVision: true,
        supportsFunctions: true,
        supportsJson: false,
      },
      deprecated: false,
    });
  });

  it('skips sample_spec entries', () => {
    const data: LiteLLMModelData = {
      sample_spec: { max_tokens: 100 },
      'sample_spec/test': { max_tokens: 100 },
      'gpt-4': { max_tokens: 8192, litellm_provider: 'openai' },
    };

    const result = transformLiteLLMData(data);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('gpt-4');
  });

  it('keeps a model listed by several providers once per provider', () => {
    const data: LiteLLMModelData = {
      'openai/gpt-4': { max_tokens: 8192, litellm_provider: 'openai', input_cost_per_token: 3e-5 },
      'azure/gpt-4': { max_tokens: 8192, litellm_provider: 'azure', input_cost_per_token: 6e-5 },
    };

    const result = transformLiteLLMData(data);

    expect(result.map((m) => [m.provider, m.id, m.catalogId, m.pricing.input])).toEqual([
      ['azure', 'gpt-4', 'azure/gpt-4', 60],
      ['openai', 'gpt-4', 'openai/gpt-4', 30],
    ]);
  });

  it('keeps the name a provider serves the model under', () => {
    const data: LiteLLMModelData = {
      'openrouter/deepseek/deepseek-v4-pro': { litellm_provider: 'openrouter' },
      'gemini/gemini-3.8-flash': { litellm_provider: 'gemini' },
      'low/1024-x-1024/gpt-image-1': { litellm_provider: 'openai' },
    };

    const ids = Object.fromEntries(
      transformLiteLLMData(data).map((m) => [m.catalogId, `${m.provider}:${m.id}`])
    );

    expect(ids).toEqual({
      'openrouter/deepseek/deepseek-v4-pro': 'openrouter:deepseek/deepseek-v4-pro',
      'gemini/gemini-3.8-flash': 'google:gemini-3.8-flash',
      'low/1024-x-1024/gpt-image-1': 'openai:low/1024-x-1024/gpt-image-1',
    });
  });

  it('merges keys of one provider into the shortest, whatever the catalogue order', () => {
    const entries: LiteLLMModelData = {
      'deepseek/deepseek-v4-pro': { litellm_provider: 'deepseek' },
      'deepseek-v4-pro': { litellm_provider: 'deepseek' },
      'deepseek/DeepSeek-V4-Pro': { litellm_provider: 'deepseek' },
    };

    for (const data of [entries, Object.fromEntries(Object.entries(entries).reverse())]) {
      const result = transformLiteLLMData(data);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        id: 'deepseek-v4-pro',
        provider: 'deepseek',
        catalogId: 'deepseek-v4-pro',
        aliases: ['deepseek/DeepSeek-V4-Pro', 'deepseek/deepseek-v4-pro'],
      });
    }
  });

  it('keeps prices exact to the millionth of a dollar, those of the cache included', () => {
    const [model] = transformLiteLLMData({
      'openrouter/deepseek/deepseek-v4-pro': {
        litellm_provider: 'openrouter',
        input_cost_per_token: 2.088e-7,
        output_cost_per_token: 4.176e-7,
        cache_read_input_token_cost: 2.088e-8,
        cache_creation_input_token_cost: 0.00000375,
        cache_creation_input_token_cost_above_1hr: 0.000006,
      },
    });

    expect(model.pricing).toEqual({
      input: 0.2088,
      output: 0.4176,
      inputCached: 0.02088,
      inputCacheWrite: 3.75,
      inputCacheWrite1h: 6,
    });
  });

  it('counts four characters to a token of a model priced per character', () => {
    const [model] = transformLiteLLMData({
      'test-model': {
        input_cost_per_character: 0.0000001,
        output_cost_per_character: 0.0000002,
      },
    });

    expect(model.pricing).toEqual({ input: 0.4, output: 0.8 });
    expect(model.priceUnknown).toBeUndefined();
  });

  it('knows no price for an entry without a usable one, but knows a price of zero', () => {
    const models = transformLiteLLMData({
      free: { input_cost_per_token: 0, output_cost_per_token: 0 },
      missing: {},
      negative: { input_cost_per_token: -1, output_cost_per_token: -1 },
      text: JSON.parse('{"input_cost_per_token":"0.1"}') as LiteLLMModelData[string],
    });

    expect(models.filter((model) => !model.priceUnknown).map((model) => model.id)).toEqual([
      'free',
    ]);
  });

  it('sets deprecationDate for future and past YYYY-MM-DD dates', () => {
    const data: LiteLLMModelData = {
      'retiring-soon': {
        max_tokens: 4096,
        deprecation_date: '2099-06-15',
      },
      'already-retired': {
        max_tokens: 4096,
        deprecation_date: '2020-01-31',
      },
    };

    const result = transformLiteLLMData(data);
    const future = result.find((m) => m.id === 'retiring-soon');
    const past = result.find((m) => m.id === 'already-retired');

    expect(future?.deprecationDate).toBe('2099-06-15');
    expect(future?.deprecated).toBe(false);
    expect(past?.deprecationDate).toBe('2020-01-31');
    expect(past?.deprecated).toBe(true);
  });

  it('omits deprecationDate when missing or not a valid YYYY-MM-DD date', () => {
    const data: LiteLLMModelData = {
      'no-date': { max_tokens: 4096 },
      'empty-date': { max_tokens: 4096, deprecation_date: '' },
      'invalid-text': { max_tokens: 4096, deprecation_date: 'not-a-date' },
      'invalid-calendar': { max_tokens: 4096, deprecation_date: '2026-02-30' },
      'iso-timestamp': { max_tokens: 4096, deprecation_date: '2020-01-31T00:00:00Z' },
    };

    const result = transformLiteLLMData(data);

    expect(result.find((model) => model.id === 'no-date')?.deprecated).toBe(false);
    for (const model of result) {
      expect(model.deprecationDate, model.id).toBeUndefined();
      expect('deprecationDate' in model, model.id).toBe(false);
    }
  });

  it('maps LiteLLM provider names to the ones of the registry', () => {
    const providers = {
      anthropic: 'anthropic',
      vertex_ai: 'google',
      'vertex_ai-language-models': 'google',
      gemini: 'google',
      together_ai: 'together',
      bedrock_converse: 'aws',
      deepseek: 'deepseek',
    };

    for (const [litellm_provider, provider] of Object.entries(providers)) {
      expect(transformLiteLLMData({ m: { litellm_provider } })[0].provider, litellm_provider).toBe(
        provider
      );
    }
  });

  it('infers the provider of an entry that names none from its key', () => {
    const keys = {
      'gpt-4.1': 'openai',
      'o3-pro': 'openai',
      'o4-mini': 'openai',
      'Claude-Fable-5': 'anthropic',
      'gemini-3-pro': 'google',
      'llama-4': 'meta',
      'mistral-large': 'mistral',
      'mixtral-8x22b': 'mistral',
      'OpenAI/GPT-5.5': 'openai',
      'acme/m': 'acme',
      mystery: 'unknown',
    };

    for (const [key, provider] of Object.entries(keys)) {
      expect(transformLiteLLMData({ [key]: {} })[0].provider, key).toBe(provider);
    }
  });

  it('detects tool support from tool choice when function calling is false', () => {
    const data: LiteLLMModelData = {
      'tool-choice-model': {
        max_tokens: 4096,
        supports_function_calling: false,
        supports_tool_choice: true,
      },
    };

    const result = transformLiteLLMData(data);

    expect(result[0].capabilities?.supportsTools).toBe(true);
    expect(result[0].capabilities?.supportsFunctions).toBe(false);
  });

  it('takes max_tokens for limits the entry does not split, and 4096 without any', () => {
    const [bare, single] = transformLiteLLMData({ a: {}, b: { max_tokens: 8192 } });

    expect(bare).toMatchObject({ contextWindow: 4096, maxOutputTokens: undefined });
    expect(single).toMatchObject({ contextWindow: 8192, maxOutputTokens: 8192 });
  });
});
