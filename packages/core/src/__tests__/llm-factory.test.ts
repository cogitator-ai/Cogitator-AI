import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CogitatorConfig, LLMProvider } from '@cogitator-ai/types';
import { createLLMBackend, parseModel } from '../llm';

type Providers = NonNullable<NonNullable<CogitatorConfig['llm']>['providers']>;

describe('createLLMBackend', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each<[LLMProvider, Providers, string]>([
    ['ollama', {}, 'http://localhost:11434/api/chat'],
    ['ollama', { ollama: { baseUrl: 'http://gpu:11434' } }, 'http://gpu:11434/api/chat'],
    ['openai', { openai: { apiKey: 'k' } }, 'https://api.openai.com/v1/responses'],
    ['anthropic', { anthropic: { apiKey: 'k' } }, 'https://api.anthropic.com/v1/messages'],
    [
      'google',
      { google: { apiKey: 'k' } },
      'https://generativelanguage.googleapis.com/v1beta/models/m:generateContent',
    ],
    ['mistral', { mistral: { apiKey: 'k' } }, 'https://api.mistral.ai/v1/chat/completions'],
    ['groq', { groq: { apiKey: 'k' } }, 'https://api.groq.com/openai/v1/chat/completions'],
    ['together', { together: { apiKey: 'k' } }, 'https://api.together.xyz/v1/chat/completions'],
    ['deepseek', { deepseek: { apiKey: 'k' } }, 'https://api.deepseek.com/v1/chat/completions'],
    [
      'openrouter',
      { openrouter: { apiKey: 'k' } },
      'https://openrouter.ai/api/v1/chat/completions',
    ],
    ['vllm', { vllm: { baseUrl: 'http://gpu:8000/v1' } }, 'http://gpu:8000/v1/chat/completions'],
  ])(
    'sends one request for %s with %j, retries are left to the runtime',
    async (provider, providers, url) => {
      const urls: string[] = [];
      vi.stubGlobal('fetch', async (input: string | URL | Request) => {
        urls.push(input instanceof Request ? input.url : String(input));
        return Response.json({ error: { message: 'Busy' } }, { status: 503 });
      });
      const backend = createLLMBackend(provider, { providers });

      await expect(
        backend.chat({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] })
      ).rejects.toMatchObject({ retryable: true });

      expect(backend.provider).toBe(provider);
      expect(urls.map((each) => each.split('?')[0])).toEqual([url]);
    }
  );

  it.each<[LLMProvider, string]>([
    ['openai', 'OpenAI API key is required'],
    ['anthropic', 'Anthropic API key is required'],
    ['google', 'Google API key is required'],
    ['azure', 'Azure OpenAI endpoint and API key are required'],
    ['mistral', 'Mistral API key is required'],
    ['groq', 'Groq API key is required'],
    ['together', 'Together API key is required'],
    ['deepseek', 'DeepSeek API key is required'],
    ['openrouter', 'OpenRouter API key is required'],
    ['vllm', 'vLLM baseUrl is required'],
  ])('refuses %s without what it needs', (provider, message) => {
    expect(() => createLLMBackend(provider, {})).toThrow(message);
  });
});

describe('parseModel', () => {
  it.each([
    ['ollama/llama3.3:latest', 'ollama', 'llama3.3:latest'],
    ['together/meta-llama/Llama-3-70b', 'together', 'meta-llama/Llama-3-70b'],
    ['gpt-4', null, 'gpt-4'],
    ['meta-llama/Llama-3-70b', null, 'meta-llama/Llama-3-70b'],
  ])('reads %s', (model, provider, name) => {
    expect(parseModel(model)).toEqual({ provider, model: name });
  });
});
