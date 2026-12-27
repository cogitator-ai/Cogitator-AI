import { describe, expect, it } from 'vitest';
import type { DelegationMessages } from '@cogitator-ai/types';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { agentAsTool } from '../agent-tool';
import { answer, callTools, scriptedBackend, userTexts } from './helpers/scripted-backend';

async function readByDelegate(messages?: DelegationMessages): Promise<string[]> {
  const { backend, requests } = scriptedBackend([
    callTools([{ id: 'c1', name: 'research', arguments: { task: 'Find the price' } }]),
    answer('It is 5'),
    answer('done'),
  ]);
  const cog = new Cogitator({ llm: { backends: { mock: backend } } });
  const inner = new Agent({ name: 'inner', model: 'mock/m', instructions: 'Research.' });
  const lead = new Agent({
    name: 'lead',
    model: 'mock/m',
    instructions: 'Lead.',
    tools: [
      agentAsTool(cog, inner, {
        name: 'research',
        description: 'Researches',
        ...(messages !== undefined && { messages }),
      }),
    ],
  });
  await cog.run(lead, { input: 'What does the red one cost?' });
  await cog.close();
  return userTexts(requests[1]);
}

describe('an agent given as a tool', () => {
  it('reads only its task, or the messages of the caller it is given before it', async () => {
    expect(await readByDelegate()).toEqual(['Find the price']);
    expect(await readByDelegate('conversation')).toEqual([
      'What does the red one cost?',
      'Find the price',
    ]);
    expect(await readByDelegate(() => [{ role: 'user', content: 'Prices are in euro' }])).toEqual([
      'Prices are in euro',
      'Find the price',
    ]);
  });
});
