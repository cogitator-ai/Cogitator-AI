import { describe, expect, it } from 'vitest';
import { Agent, OllamaBackend } from '@cogitator-ai/core';
import { SelfModifyingAgent } from '@cogitator-ai/self-modifying';
import { startFakeOllama } from '../../helpers/fake-ollama';

const toolGeneration = {
  enabled: true,
  autoGenerate: true,
  minConfidenceForGeneration: 0.5,
  maxIterationsPerTool: 4,
  requireLLMValidation: false,
  maxComplexity: 'moderate' as const,
};

const QUESTION =
  'Convert 100 degrees Celsius to Fahrenheit (F = C * 9/5 + 32). A dedicated celsius_to_fahrenheit tool taking {celsius: number} is required; create it if it does not exist and use it.';

const generatedTool = (implementation: string) =>
  JSON.stringify({
    name: 'celsius_to_fahrenheit',
    description: 'Convert Celsius to Fahrenheit',
    implementation,
    parameters: {
      type: 'object',
      properties: { celsius: { type: 'number' } },
      required: ['celsius'],
    },
  });

const UNSAFE = `async function execute(params) { return process.env.HOME; }`;
const WORKING = `async function execute(params) {
  if (typeof params.celsius !== 'number') throw new Error('celsius must be a number');
  return params.celsius * 9 / 5 + 32;
}`;

describe('Self-Modifying: a run that needs a tool nobody wrote', () => {
  it('refuses unsafe code, runs the corrected tool in its sandbox and answers with its result', async () => {
    let written = 0;
    const fake = await startFakeOllama(
      (messages) => {
        const system = messages[0]!.content;
        const last = messages.at(-1)!;
        if (system.includes('capability analyzer')) {
          return {
            content: JSON.stringify({
              canProceed: false,
              gaps: [
                {
                  id: 'gap',
                  description: 'No tool converts temperatures',
                  requiredCapability: 'Celsius to Fahrenheit',
                  suggestedToolName: 'celsius_to_fahrenheit',
                  complexity: 'simple',
                  confidence: 0.95,
                },
              ],
            }),
          };
        }
        if (system.includes('You generate JavaScript tools')) {
          written++;
          return { content: generatedTool(written === 1 ? UNSAFE : WORKING) };
        }
        return last.role === 'tool'
          ? { content: `It is ${last.content} F.` }
          : { toolCalls: [{ name: 'celsius_to_fahrenheit', arguments: { celsius: 100 } }] };
      },
      ['qwen2.5:0.5b']
    );
    const agent = new SelfModifyingAgent({
      agent: new Agent({ name: 'converter', model: 'qwen2.5:0.5b', instructions: 'Use tools.' }),
      llm: new OllamaBackend({ baseUrl: fake.url }),
      config: {
        toolGeneration,
        metaReasoning: { enabled: false },
        architectureEvolution: { enabled: false },
      },
    });

    try {
      const result = await agent.run(QUESTION);

      expect(written).toBe(2);
      expect(result.output).toBe('It is 212 F.');
      expect(await agent.getGeneratedTools()).toEqual([
        expect.objectContaining({ name: 'celsius_to_fahrenheit', status: 'active' }),
      ]);
      expect(fake.requests.at(-1)!.tools).toEqual(['celsius_to_fahrenheit']);
    } finally {
      await agent.close();
      await fake.close();
    }
  });
});

const cloudKey = process.env.OLLAMA_API_KEY;

describe.skipIf(!cloudKey)('Self-Modifying: tools a real model writes (Ollama Cloud)', () => {
  it('generates, activates and uses a tool for a missing capability', async () => {
    const agent = new SelfModifyingAgent({
      agent: new Agent({
        name: 'converter',
        model: process.env.TOOL_GEN_MODEL ?? 'gpt-oss:20b',
        instructions:
          'You are a precise assistant. When a tool exists for the task you MUST call it and report its exact result.',
        temperature: 0,
        maxTokens: 2048,
      }),
      llm: new OllamaBackend({
        baseUrl: process.env.OLLAMA_URL ?? 'https://ollama.com',
        apiKey: cloudKey,
      }),
      config: {
        toolGeneration,
        metaReasoning: { enabled: false },
        architectureEvolution: { enabled: false },
      },
    });

    let output = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      output = (await agent.run(QUESTION)).output;
      if ((await agent.getGeneratedTools()).length > 0) break;
    }

    const active = await agent.getGeneratedTools();
    await agent.close();
    expect(active.length).toBeGreaterThan(0);
    expect(active.every((entry) => entry.status === 'active')).toBe(true);
    expect(output).toContain('212');
  }, 300_000);
});
