import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetchLiteLLMData, transformLiteLLMData } from '../fetcher';
import type { LiteLLMModelData } from '../types';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

describe('fetchLiteLLMData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fetches and returns model data', async () => {
    const mockData = { 'gpt-4': { max_tokens: 8192 } };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(mockData),
    });

    const result = await fetchLiteLLMData();

    expect(result).toEqual(mockData);
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('litellm'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: 'application/json',
        }),
      })
    );
  });

  it('throws on non-ok response', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
    });

    await expect(fetchLiteLLMData()).rejects.toThrow('Failed to fetch LiteLLM data');
  });

  it('uses abort controller for timeout', async () => {
    mockFetch.mockImplementation((_url, options) => {
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      });
    });

    await fetchLiteLLMData();

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        signal: expect.any(AbortSignal),
      })
    );
  });
});

describe('transformLiteLLMData', () => {
  it('transforms model data correctly', () => {
    const data: LiteLLMModelData = {
      'gpt-4': {
        max_tokens: 8192,
        max_input_tokens: 128000,
        max_output_tokens: 8192,
        input_cost_per_token: 0.00003,
        output_cost_per_token: 0.00006,
        litellm_provider: 'openai',
        supports_function_calling: true,
        supports_vision: true,
      },
    };

    const result = transformLiteLLMData(data);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'gpt-4',
      provider: 'openai',
      contextWindow: 128000,
      maxOutputTokens: 8192,
      capabilities: {
        supportsTools: true,
        supportsVision: true,
      },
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
      'azure/gpt-4': { max_tokens: 8192, litellm_provider: 'azure', input_cost_per_token: 6e-5 },
      'openai/gpt-4': { max_tokens: 8192, litellm_provider: 'openai', input_cost_per_token: 3e-5 },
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
    };

    for (const data of [entries, Object.fromEntries(Object.entries(entries).reverse())]) {
      const result = transformLiteLLMData(data);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        id: 'deepseek-v4-pro',
        provider: 'deepseek',
        catalogId: 'deepseek-v4-pro',
        aliases: ['deepseek/deepseek-v4-pro'],
      });
    }
  });

  it('keeps prices exact to the millionth of a dollar', () => {
    const data: LiteLLMModelData = {
      'openrouter/deepseek/deepseek-v4-pro': {
        litellm_provider: 'openrouter',
        input_cost_per_token: 2.088e-7,
        output_cost_per_token: 4.176e-7,
      },
    };

    expect(transformLiteLLMData(data)[0].pricing).toEqual({ input: 0.2088, output: 0.4176 });
  });

  it('calculates pricing correctly', () => {
    const data: LiteLLMModelData = {
      'gpt-4': {
        max_tokens: 8192,
        input_cost_per_token: 0.00003,
        output_cost_per_token: 0.00006,
      },
    };

    const result = transformLiteLLMData(data);

    expect(result[0].pricing.input).toBe(30);
    expect(result[0].pricing.output).toBe(60);
  });

  it('reads the price of cache writes with the 1-hour TTL', () => {
    const [model] = transformLiteLLMData({
      'claude-x': {
        litellm_provider: 'anthropic',
        input_cost_per_token: 0.000003,
        output_cost_per_token: 0.000015,
        cache_creation_input_token_cost: 0.00000375,
        cache_creation_input_token_cost_above_1hr: 0.000006,
      },
    });

    expect(model.pricing).toMatchObject({ inputCacheWrite: 3.75, inputCacheWrite1h: 6 });
  });

  it('calculates pricing from character cost', () => {
    const data: LiteLLMModelData = {
      'test-model': {
        max_tokens: 8192,
        input_cost_per_character: 0.0000001,
        output_cost_per_character: 0.0000002,
      },
    };

    const result = transformLiteLLMData(data);

    expect(result[0].pricing.input).toBeGreaterThan(0);
    expect(result[0].pricing.output).toBeGreaterThan(0);
  });

  it('marks deprecated models', () => {
    const pastDate = new Date();
    pastDate.setDate(pastDate.getDate() - 1);

    const data: LiteLLMModelData = {
      'old-model': {
        max_tokens: 4096,
        deprecation_date: pastDate.toISOString(),
      },
    };

    const result = transformLiteLLMData(data);

    expect(result[0].deprecated).toBe(true);
  });

  it('does not mark future deprecated models', () => {
    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + 30);

    const data: LiteLLMModelData = {
      'new-model': {
        max_tokens: 4096,
        deprecation_date: futureDate.toISOString(),
      },
    };

    const result = transformLiteLLMData(data);

    expect(result[0].deprecated).toBe(false);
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

    for (const model of result) {
      expect(model.deprecationDate, model.id).toBeUndefined();
      expect('deprecationDate' in model, model.id).toBe(false);
    }
  });

  it('normalizes provider names', () => {
    const data: LiteLLMModelData = {
      'claude-3': { max_tokens: 200000, litellm_provider: 'anthropic' },
      'gemini-pro': { max_tokens: 32000, litellm_provider: 'vertex_ai' },
      'gemini-3.5-flash': { max_tokens: 1048576, litellm_provider: 'vertex_ai-language-models' },
      'llama-3': { max_tokens: 8192, litellm_provider: 'together_ai' },
    };

    const result = transformLiteLLMData(data);
    const providers = result.map((m) => m.provider);

    expect(providers).toContain('anthropic');
    expect(providers).toContain('google');
    expect(result.find((m) => m.id === 'gemini-3.5-flash')?.provider).toBe('google');
    expect(providers).toContain('together');
  });

  it('infers provider from model id prefix', () => {
    const data: LiteLLMModelData = {
      'gpt-4.1': { max_tokens: 128000 },
      'o4-mini': { max_tokens: 200000 },
      'claude-opus-4-5': { max_tokens: 200000 },
    };

    const result = transformLiteLLMData(data);

    expect(result.find((m) => m.id === 'gpt-4.1')?.provider).toBe('openai');
    expect(result.find((m) => m.id === 'o4-mini')?.provider).toBe('openai');
    expect(result.find((m) => m.id === 'claude-opus-4-5')?.provider).toBe('anthropic');
  });

  it('infers provider from mixed-case model ids', () => {
    const data: LiteLLMModelData = {
      'OpenAI/GPT-5.5': { max_tokens: 128000 },
      'Claude-Fable-5': { max_tokens: 1000000 },
    };

    const result = transformLiteLLMData(data);

    expect(result.find((m) => m.id === 'GPT-5.5')?.provider).toBe('openai');
    expect(result.find((m) => m.id === 'Claude-Fable-5')?.provider).toBe('anthropic');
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

  it('creates display name from id', () => {
    const data: LiteLLMModelData = {
      'gpt-4.1': { max_tokens: 128000 },
    };

    const result = transformLiteLLMData(data);

    expect(result[0].displayName).toBe('GPT 4.1');
  });

  it('defaults context window to 4096', () => {
    const data: LiteLLMModelData = {
      'unknown-model': {},
    };

    const result = transformLiteLLMData(data);

    expect(result[0].contextWindow).toBe(4096);
  });

  it('sorts models by id', () => {
    const data: LiteLLMModelData = {
      'z-model': { max_tokens: 100 },
      'a-model': { max_tokens: 100 },
      'm-model': { max_tokens: 100 },
    };

    const result = transformLiteLLMData(data);

    expect(result[0].id).toBe('a-model');
    expect(result[1].id).toBe('m-model');
    expect(result[2].id).toBe('z-model');
  });
});
