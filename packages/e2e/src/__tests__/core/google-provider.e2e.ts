import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, tool, type RunResult } from '@cogitator-ai/core';

const apiKey = process.env.GOOGLE_API_KEY;
const MODEL = 'google/gemini-3.5-flash-lite';

/** Runs until the model used the tools it was told to, at most three times */
async function runUntil(
  run: () => Promise<RunResult>,
  done: (result: RunResult) => boolean
): Promise<RunResult> {
  let result = await run();
  for (let attempt = 1; attempt < 3 && !done(result); attempt++) result = await run();
  return result;
}

describe.skipIf(!apiKey)('Core: the wire format of the real Gemini API', () => {
  let cogitator: Cogitator;

  beforeAll(() => {
    cogitator = new Cogitator({ llm: { providers: { google: { apiKey: apiKey ?? '' } } } });
  });

  afterAll(async () => {
    await cogitator.close();
  });

  it('takes back the calls of one turn with their signatures, results that are no object too', async () => {
    const agent = new Agent({
      name: 'operations',
      model: MODEL,
      instructions: 'Call both tools in the same turn, then answer with the numbers they returned.',
      tools: [
        tool({
          name: 'list_orders',
          description: 'List the open orders with their totals in dollars',
          parameters: z.object({}),
          execute: async () => [
            { id: 'A-1', total: 120 },
            { id: 'A-2', total: 80 },
          ],
        }),
        tool({
          name: 'count_refunds',
          description: 'Count the refunds issued today',
          parameters: z.object({}),
          execute: async () => 3,
        }),
      ],
    });

    const result = await runUntil(
      () =>
        cogitator.run(agent, {
          input: 'What is the total of all open orders, and how many refunds were issued today?',
          parallelToolCalls: true,
        }),
      ({ toolCalls }) => toolCalls.length === 2
    );

    expect(result.toolCalls.map((call) => call.name).sort()).toEqual([
      'count_refunds',
      'list_orders',
    ]);
    expect(typeof result.toolCalls[0]!.thoughtSignature).toBe('string');
    expect(result.output).toContain('200');
    expect(result.output).toContain('3');
  });

  it('calls a tool and then answers in the JSON schema', async () => {
    const Weather = z.object({ city: z.string(), celsius: z.number(), sunny: z.boolean() });
    const agent = new Agent({
      name: 'weather',
      model: MODEL,
      instructions: 'Use the lookup_weather tool, then report the weather.',
      tools: [
        tool({
          name: 'lookup_weather',
          description: 'Current weather for a city',
          parameters: z.object({ city: z.string() }),
          execute: async ({ city }) => ({ city, celsius: 18, sunny: true }),
        }),
      ],
      responseFormat: { type: 'json_schema', schema: Weather },
    });

    const result = await cogitator.run(agent, { input: 'What is the weather in Lisbon?' });

    expect(result.toolCalls.map((call) => call.name)).toContain('lookup_weather');
    expect(result.structured, `${result.structuredError}: ${result.output}`).toEqual({
      city: 'Lisbon',
      celsius: 18,
      sunny: true,
    });
  });

  it('returns a reasoning summary and bills the thinking tokens', async () => {
    const agent = new Agent({
      name: 'thinker',
      model: MODEL,
      instructions: 'Solve the problem.',
      reasoning: { effort: 'medium', summary: true },
    });

    const result = await cogitator.run(agent, {
      input:
        'A train leaves at 09:40 and arrives at 13:15. How many minutes is the trip? Reply with the number only.',
    });

    expect(result.output).toContain('215');
    expect(result.reasoning?.length).toBeGreaterThan(0);
    expect(result.usage.reasoningTokens).toBeGreaterThan(0);
    expect(result.usage.outputTokens).toBeGreaterThan(result.usage.reasoningTokens ?? 0);
    expect(result.usage.cost).toBeGreaterThan(0);
  });
});
