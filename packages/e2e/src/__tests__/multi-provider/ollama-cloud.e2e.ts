import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';

const apiKey = process.env.OLLAMA_API_KEY;
const model = `ollama/${process.env.OLLAMA_CLOUD_TOOL_MODEL ?? 'gpt-oss:20b'}`;

describe.skipIf(!apiKey)('Multi-Provider: Ollama Cloud', () => {
  const cogitator = new Cogitator({
    llm: { providers: { ollama: { baseUrl: 'https://ollama.com', apiKey: apiKey ?? '' } } },
  });

  afterAll(async () => {
    await cogitator.close();
  });

  it.each([false, true])('reasons, calls a tool and answers, streaming: %s', async (stream) => {
    const asked: string[] = [];
    const tokens: string[] = [];
    const agent = new Agent({
      name: 'forecaster',
      model,
      instructions: 'Always use the get_weather tool, then report the temperature as a number.',
      reasoning: { effort: 'low' },
      tools: [
        tool({
          name: 'get_weather',
          description: 'Get the current weather for a city',
          parameters: z.object({ city: z.string() }),
          execute: async ({ city }) => {
            asked.push(city);
            return { celsius: 37 };
          },
        }),
      ],
    });

    const result = await cogitator.run(agent, {
      input: 'How warm is it in Tokyo?',
      stream,
      onToken: (token) => tokens.push(token),
    });

    expect(asked[0]).toContain('Tokyo');
    expect(result.output).toContain('37');
    expect(result.reasoning?.length ?? 0).toBeGreaterThan(0);
    expect(result.usage.inputTokens).toBeGreaterThan(0);
    expect(result.usage.outputTokens).toBeGreaterThan(0);
    if (stream) expect(tokens.join('')).toContain('37');
  });
});
