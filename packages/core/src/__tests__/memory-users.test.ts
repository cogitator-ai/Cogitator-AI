import { afterEach, describe, expect, it } from 'vitest';
import type { ChatRequest, CogitatorConfig, NewMemoryItem, RunOptions } from '@cogitator-ai/types';
import { InMemoryAdapter, MemoryItems } from '@cogitator-ai/memory';
import { Agent } from '../agent';
import { Cogitator } from '../cogitator';
import { answer, callTools, scriptedBackend } from './helpers/scripted-backend';

const agent = new Agent({ name: 'concierge', model: 'mock/m', instructions: 'x' });

const isBrief = (request: ChatRequest) =>
  String(request.messages[0].content).startsWith('You read what long-term memory found');

describe('the memory of two users of one agent', () => {
  let cog: Cogitator | undefined;

  afterEach(async () => {
    await cog?.close();
  });

  async function runtime(memory: Partial<NonNullable<CogitatorConfig['memory']>> = {}) {
    const scripted = scriptedBackend([
      (request) => {
        if (isBrief(request)) return answer('[]');
        const searches =
          request.messages[0].content === 'search' && request.messages.at(-1)?.role === 'user';
        return searches
          ? callTools([{ id: 'c', name: 'search_memory', arguments: { query: 'door code' } }])
          : answer('done');
      },
    ]);
    cog = new Cogitator({
      llm: { backends: { mock: scripted.backend } },
      memory: { adapter: 'memory', ...memory },
    });
    const store = await cog.getMemory();
    if (!(store instanceof InMemoryAdapter)) throw new Error('no memory');
    const items = new MemoryItems({ adapter: store });
    const fact = (content: string, scope: Partial<NewMemoryItem['scope']>): NewMemoryItem => ({
      kind: 'fact',
      content,
      subject: 'guest',
      trust: 'user',
      confidence: 0.9,
      scope: { agentId: 'concierge', ...scope },
      evidence: [{ quote: content }],
      verified: true,
      status: 'active',
      saidAt: new Date('2026-01-01'),
      sessionAt: new Date('2026-01-01'),
    });
    await items.write([
      fact('Ana has room 12 and the door code 4471.', { userId: 'ana' }),
      fact('Bob has room 30 and the door code 9083.', { userId: 'bob' }),
      fact('The visitor of this chat has the door code 5566.', { threadId: 'visit' }),
      fact('The door code of the lobby is 1000.', {}),
    ]);
    await cog.run(agent, { input: 'My door code is 4471', userId: 'ana', threadId: 'of-ana' });
    scripted.requests.length = 0;
    return { cog, requests: scripted.requests };
  }

  /** The door codes in what a run was sent */
  const codes = (sent: unknown) =>
    [...new Set(JSON.stringify(sent).match(/\b(4471|9083|5566|1000)\b/g))].sort();

  it.each<[string, Partial<RunOptions>, string[]]>([
    ['ana', { userId: 'ana', threadId: 'a' }, ['1000', '4471']],
    ['bob', { userId: 'bob', threadId: 'b' }, ['1000', '9083']],
    ['a visitor in their chat', { threadId: 'visit' }, ['1000', '5566']],
    ['a visitor in another chat', { threadId: 'other' }, ['1000']],
  ])('gives %s their own part of it and the shared one', async (_who, options, own) => {
    const { cog, requests } = await runtime({
      brief: {},
      contextBuilder: { includeFacts: true },
    });
    const input = 'What is my door code?';

    await cog.run(agent, { input, ...options });

    expect(requests.map(isBrief)).toEqual([true, false]);
    for (const request of requests) expect(codes(request)).toEqual(own);

    const searcher = new Agent({
      name: 'concierge',
      model: 'mock/m',
      instructions: 'search',
      tools: await cog.memorySearchTools('concierge'),
    });
    await cog.run(searcher, { input, ...options });

    const results = requests.at(-1)?.messages.filter(({ role }) => role === 'tool');
    expect(results).toHaveLength(1);
    expect(codes(results)).toEqual(own);
  });
});
