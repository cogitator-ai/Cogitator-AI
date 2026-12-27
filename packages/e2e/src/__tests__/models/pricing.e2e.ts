import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent, Cogitator } from '@cogitator-ai/core';
import { startFakeProvider } from '@cogitator-ai/test-utils';

describe('Models: the price of a run', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('comes from the bundled catalogue when the network is down', async () => {
    const provider = await startFakeProvider();
    provider.reply(() => ({
      type: 'json',
      body: {
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-4o',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'Hi.' }, finish_reason: 'stop' },
        ],
        usage: {
          prompt_tokens: 10_000,
          completion_tokens: 500,
          total_tokens: 10_500,
          prompt_tokens_details: { cached_tokens: 4_000 },
        },
      },
    }));
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(provider.url)) return realFetch(input, init);
      return Promise.reject(new TypeError('fetch failed'));
    });
    const cogitator = new Cogitator({
      llm: { providers: { openai: { apiKey: 'test-key', baseUrl: `${provider.url}/v1` } } },
    });

    try {
      const result = await cogitator.run(
        new Agent({ name: 'greeter', model: 'openai/gpt-4o', instructions: 'Greet.' }),
        { input: 'Hello' }
      );

      expect(result.output).toBe('Hi.');
      expect(result.usage).toMatchObject({ inputTokens: 10_000, outputTokens: 500 });
      expect(result.usage.cost).toBeCloseTo(
        (6_000 * 2.5 + 4_000 * 1.25 + 500 * 10) / 1_000_000,
        10
      );
    } finally {
      await cogitator.close();
      await provider.close();
    }
  });
});
