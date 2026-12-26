import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getModel, getModelRegistry } from '@cogitator-ai/models';
import { ModelDiscovery } from '../../assessor/model-discovery';

describe('ModelDiscovery', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const installed = (...names: string[]) => {
    fetchMock.mockImplementation(async () =>
      Response.json({ models: names.map((name) => ({ name, size: 1, digest: 'abc' })) })
    );
    return new ModelDiscovery({ ollamaUrl: 'http://ollama.test:11434', cacheTTL: 1000 });
  };

  describe('Ollama', () => {
    it('should list the installed models as free local ones', async () => {
      const models = await installed('Qwen2.5:14b', 'my_own-model:latest').discoverOllama();

      expect(fetchMock.mock.calls[0][0]).toBe('http://ollama.test:11434/api/tags');
      expect(models).toEqual([
        {
          id: 'Qwen2.5:14b',
          provider: 'ollama',
          displayName: 'Qwen2.5 (14b)',
          capabilities: { supportsTools: true, supportsJson: true, supportsStreaming: true },
          pricing: { input: 0, output: 0 },
          contextWindow: 128000,
          isLocal: true,
          isAvailable: true,
        },
        {
          id: 'my_own-model:latest',
          provider: 'ollama',
          displayName: 'My Own Model',
          capabilities: { supportsStreaming: true },
          pricing: { input: 0, output: 0 },
          contextWindow: 4096,
          isLocal: true,
          isAvailable: true,
        },
      ]);
    });

    it.each([
      ['llama3:latest', { tools: false, vision: false, window: 8192 }],
      ['llama3.1:8b', { tools: true, vision: false, window: 128000 }],
      ['llama3.2:1b', { tools: true, vision: false, window: 128000 }],
      ['llama3.2-vision:latest', { tools: true, vision: true, window: 8192 }],
      ['qwen3:8b', { tools: true, vision: false, window: 40960 }],
      ['qwen3.5:9b', { tools: true, vision: true, window: 262144 }],
      ['phi4:latest', { tools: true, vision: false, window: 16384 }],
      ['llava:latest', { tools: false, vision: true, window: 4096 }],
    ])('should take %s for the family with the longest name in it', async (name, expected) => {
      const [model] = await installed(name).discoverOllama();

      expect({
        tools: model.capabilities.supportsTools ?? false,
        vision: model.capabilities.supportsVision ?? false,
        window: model.contextWindow,
      }).toEqual(expected);
    });

    it('should find no models when Ollama does not run or answers with an error', async () => {
      const discovery = installed();
      expect(await discovery.checkOllamaAvailability()).toBe(true);

      fetchMock.mockImplementation(async () => new Response('', { status: 500 }));
      expect(await discovery.discoverOllama()).toEqual([]);
      expect(await discovery.checkOllamaAvailability()).toBe(false);

      fetchMock.mockRejectedValue(new Error('connection refused'));
      expect(await discovery.discoverOllama()).toEqual([]);
      expect(await discovery.checkOllamaAvailability()).toBe(false);
    });
  });

  describe('cloud models', () => {
    const ids = (
      discovery: ModelDiscovery,
      ...filter: Parameters<typeof discovery.getCloudModels>
    ) => discovery.getCloudModels(...filter).map((m) => m.id);

    it('should offer models of the enabled providers that the registry knows', () => {
      const discovery = new ModelDiscovery({ enabledProviders: ['openai', 'google'] });

      expect(ids(discovery)).toEqual([
        'gpt-6.3-astra',
        'gpt-6.2-sol',
        'gpt-6-luna',
        'gemini-4-carbon',
        'gemini-3.8-flash',
        'gemini-3.5-flash-lite',
      ]);
      expect(ids(discovery, ['google', 'anthropic'])).toEqual([
        'gemini-4-carbon',
        'gemini-3.8-flash',
        'gemini-3.5-flash-lite',
      ]);
      expect(ids(new ModelDiscovery({}), ['anthropic'])).toEqual([
        'claude-opus-5-6',
        'claude-sonnet-5-6',
        'claude-haiku-5-5',
      ]);
    });

    it('should describe a model as the registry does', () => {
      const [astra] = new ModelDiscovery({}).getCloudModels(['openai']);
      const known = getModel('openai/gpt-6.3-astra')!;

      expect(astra).toEqual({
        id: 'gpt-6.3-astra',
        provider: 'openai',
        displayName: known.displayName,
        capabilities: {
          supportsVision: true,
          supportsTools: true,
          supportsJson: true,
          supportsStreaming: true,
        },
        pricing: { input: known.pricing.input, output: known.pricing.output },
        contextWindow: known.contextWindow,
        isLocal: false,
        isAvailable: true,
      });
    });

    it('should stop offering a model the registry says is retired', () => {
      const registry = getModelRegistry();
      const lookup = registry.getModel.bind(registry);
      vi.spyOn(registry, 'getModel').mockImplementation((id) => {
        const model = lookup(id);
        return model && id === 'openai/gpt-6.2-sol' ? { ...model, deprecated: true } : model;
      });

      expect(ids(new ModelDiscovery({}), ['openai'])).toEqual(['gpt-6.3-astra', 'gpt-6-luna']);
    });

    it('should offer only models that can run', () => {
      const discovery = new ModelDiscovery({}, (model) => model.id.includes('haiku'));

      expect(ids(discovery)).toEqual(['claude-haiku-5-5']);
    });
  });

  it('should find local and cloud models, asking Ollama again only after the TTL', async () => {
    vi.useFakeTimers();
    const discovery = installed('llama3:latest');

    const models = await discovery.discoverAll();
    expect(models.map((m) => m.isLocal)).toEqual([true, ...Array<boolean>(9).fill(false)]);

    vi.advanceTimersByTime(999);
    await discovery.discoverAll();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await discovery.discoverAll();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('should not ask Ollama when it is not enabled', async () => {
    const models = await new ModelDiscovery({ enabledProviders: ['openai'] }).discoverAll();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(new Set(models.map((m) => m.provider))).toEqual(new Set(['openai']));
  });
});
