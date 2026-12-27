import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startFakeProvider, type FakeProvider } from '@cogitator-ai/test-utils';
import { AzureOpenAIBackend } from '../llm/azure';

const API_VERSION = '2025-04-01-preview';

describe('AzureOpenAIBackend', () => {
  let azure: FakeProvider;

  beforeAll(async () => {
    azure = await startFakeProvider();
    azure.reply(() => ({
      type: 'json',
      body: {
        id: 'chatcmpl-1',
        choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    }));
  });

  beforeEach(() => {
    (azure.requests as unknown[]).length = 0;
  });

  afterAll(() => azure.close());

  const backend = (options: Partial<ConstructorParameters<typeof AzureOpenAIBackend>[0]> = {}) =>
    new AzureOpenAIBackend({ endpoint: azure.url, apiKey: 'azure-key', maxRetries: 0, ...options });
  const messages = [{ role: 'user' as const, content: 'Hi' }];
  const sampling = { temperature: 0.7, topP: 0.9, maxTokens: 500 };

  it('calls the deployment an agent names as its model, with the key and an API version that serves reasoning models', async () => {
    await backend().chat({ model: 'gpt-4o', messages, ...sampling, stop: ['STOP'] });

    expect(azure.requests[0].path).toBe(
      `/openai/deployments/gpt-4o/chat/completions?api-version=${API_VERSION}`
    );
    expect(azure.requests[0].headers).toMatchObject({ 'api-key': 'azure-key' });
    expect(azure.requests[0].body).toEqual({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Hi' }],
      temperature: 0.7,
      top_p: 0.9,
      max_tokens: 500,
      stop: ['STOP'],
    });
  });

  it('calls the deployment an agent names over the default one', async () => {
    await backend({ deployment: 'prod-chat' }).chat({ model: 'cheap-chat', messages });

    expect(azure.requests[0].path).toContain('/openai/deployments/cheap-chat/');
  });

  it('falls back to the default deployment for a request without a model, on the configured API version', async () => {
    await backend({ deployment: 'prod-chat', apiVersion: '2024-10-01' }).chat({
      model: '',
      messages,
    });

    expect(azure.requests[0].path).toBe(
      '/openai/deployments/prod-chat/chat/completions?api-version=2024-10-01'
    );
  });

  it.each([
    ['its own name', 'gpt-5', {}],
    ['the model hint, when the name does not say', 'prod-chat', { model: 'o4-mini' }],
  ])(
    'knows a reasoning deployment by %s: no sampling, max_completion_tokens',
    async (_, deployment, hint) => {
      await backend(hint).chat({ model: deployment, messages, ...sampling });

      expect(azure.requests[0].body).toEqual({
        model: deployment,
        messages: [{ role: 'user', content: 'Hi' }],
        max_completion_tokens: 500,
      });
    }
  );

  it('keeps response_format next to tools', async () => {
    await backend().chat({
      model: 'gpt-4o',
      messages,
      tools: [{ name: 't', description: 'd', parameters: { type: 'object', properties: {} } }],
      responseFormat: { type: 'json_object' },
    });

    expect(azure.requests[0].body).toMatchObject({ response_format: { type: 'json_object' } });
  });
});
