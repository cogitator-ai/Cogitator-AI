import { afterEach, describe, expect, it } from 'vitest';
import type { LLMBackend } from '@cogitator-ai/types';
import {
  createLLMBackendFromPlugin,
  defineBackend,
  hasLLMPlugin,
  listLLMPlugins,
  llmPluginRegistry,
  registerLLMBackend,
  unregisterLLMBackend,
} from '../llm/plugin';

const backendFor = (url: string): LLMBackend => ({
  provider: url,
  chat: async () => ({
    id: 'test',
    content: '',
    finishReason: 'stop',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }),
  async *chatStream() {},
});

const plugin = (provider: string) =>
  defineBackend({
    metadata: { name: provider },
    provider,
    create: (config: { url: string }) => backendFor(config.url),
    validateConfig: (config: unknown): config is { url: string } =>
      typeof config === 'object' && config !== null && 'url' in config,
  });

describe('LLM plugins', () => {
  afterEach(() => llmPluginRegistry.clear());

  it('creates a backend with its config once registered, until unregistered', () => {
    registerLLMBackend(plugin('acme'));

    expect(createLLMBackendFromPlugin('acme', { url: 'http://acme' }).provider).toBe('http://acme');
    expect(listLLMPlugins()).toEqual([{ provider: 'acme', metadata: { name: 'acme' } }]);

    expect(unregisterLLMBackend('acme')).toBe(true);
    expect(unregisterLLMBackend('acme')).toBe(false);
    expect(hasLLMPlugin('acme')).toBe(false);
    expect(() => createLLMBackendFromPlugin('acme', { url: 'http://acme' })).toThrow(
      "No plugin registered for provider 'acme'"
    );
  });

  it('refuses a config the plugin does not take', () => {
    registerLLMBackend(plugin('acme'));

    expect(() => createLLMBackendFromPlugin('acme', {})).toThrow('Invalid configuration');
  });

  it('refuses a provider name that is taken', () => {
    registerLLMBackend(plugin('acme'));

    expect(() => registerLLMBackend(plugin('acme'))).toThrow('already registered');
  });
});
