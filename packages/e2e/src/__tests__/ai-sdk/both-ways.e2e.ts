import { afterEach, describe, expect, it } from 'vitest';
import { createProviderRegistry, generateText, streamText } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { z } from 'zod';
import { createCogitatorProvider, fromAISDK } from '@cogitator-ai/ai-sdk';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { startFakeProvider } from '@cogitator-ai/test-utils';
import { startFakeOllama } from '../../helpers/fake-ollama';

const multiply = tool({
  name: 'multiply',
  description: 'Multiply two numbers',
  parameters: z.object({ a: z.number(), b: z.number() }),
  execute: async ({ a, b }) => a * b,
});

describe('AI SDK', () => {
  const closers: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  it('streams an agent of the runtime from a provider registry and keeps its thread', async () => {
    const fake = await startFakeOllama(
      (messages) => {
        const last = messages.at(-1)!;
        if (last.role === 'tool') return { content: `It is ${last.content}.` };
        return last.content.includes('17')
          ? { toolCalls: [{ name: 'multiply', arguments: { a: 17, b: 23 } }] }
          : { content: 'You asked about 17 and 23.' };
      },
      ['qwen2.5:0.5b']
    );
    const cogitator = new Cogitator({
      llm: { providers: { ollama: { baseUrl: fake.url } } },
      memory: { adapter: 'memory' },
    });
    closers.push(
      () => cogitator.close(),
      () => fake.close()
    );
    const model = createProviderRegistry({
      cogitator: createCogitatorProvider(cogitator, {
        agents: [
          new Agent({
            name: 'calculator',
            model: 'ollama/qwen2.5:0.5b',
            instructions: 'Multiply.',
            tools: [multiply],
          }),
        ],
      }),
    }).languageModel('cogitator:calculator');
    const providerOptions = { cogitator: { threadId: 'sums', userId: 'ada' } };

    const streamed = streamText({ model, prompt: 'What is 17 times 23?', providerOptions });
    let text = '';
    for await (const chunk of streamed.textStream) text += chunk;
    expect(text).toBe('It is 391.');
    expect(await streamed.usage).toMatchObject({ inputTokens: 24, outputTokens: 14 });
    expect(await streamed.finishReason).toBe('stop');

    const next = await generateText({ model, prompt: 'What did I ask?', providerOptions });
    expect(next.text).toBe('You asked about 17 and 23.');
    expect(fake.requests.at(-1)!.messages.map(({ role }) => role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ]);
  });

  it('runs an agent and its tools on the model of a published AI SDK provider', async () => {
    const provider = await startFakeProvider();
    provider.reply(({ body }) => {
      const answered = JSON.stringify(body).includes('functionResponse');
      return {
        type: 'json',
        body: {
          candidates: [
            {
              content: {
                role: 'model',
                parts: answered
                  ? [{ text: 'It is 391.' }]
                  : [
                      {
                        functionCall: { name: 'multiply', args: { a: 17, b: 23 } },
                        thoughtSignature: 'c2lnbmVk',
                      },
                    ],
              },
              finishReason: 'STOP',
              index: 0,
            },
          ],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
        },
      };
    });
    const google = createGoogleGenerativeAI({ apiKey: 'test-key', baseURL: provider.url });
    const cogitator = new Cogitator({
      llm: { backends: { aisdk: fromAISDK(google('gemini-test')) } },
    });
    closers.push(
      () => cogitator.close(),
      () => provider.close()
    );

    const result = await cogitator.run(
      new Agent({
        name: 'calculator',
        model: 'aisdk/gemini-test',
        instructions: 'Multiply.',
        tools: [multiply],
      }),
      { input: 'What is 17 times 23?' }
    );

    expect(result.output).toBe('It is 391.');
    expect(result.usage).toMatchObject({ inputTokens: 40, outputTokens: 10 });
    const [first, second] = provider.requests.map(({ body }) => JSON.stringify(body));
    expect(first).toContain('"name":"multiply"');
    expect(second).toContain('"thoughtSignature":"c2lnbmVk"');
    expect(second).toMatch(/"functionResponse":\{.*391/);
  });
});
