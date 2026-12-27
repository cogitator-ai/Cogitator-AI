import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { z } from 'zod';
import { Agent, Cogitator, tool, type CogitatorConfig } from '@cogitator-ai/core';
import { createRedisClient } from '@cogitator-ai/redis';
import { startFakeOllama, type FakeMessage, type FakeOllama } from '../../helpers/fake-ollama';

const redisUrl =
  process.env.TEST_REDIS === 'true'
    ? (process.env.TEST_REDIS_URL ?? 'redis://localhost:6379')
    : undefined;
const postgresUrl = process.env.TEST_POSTGRES_URL;

const MODEL = 'qwen3.5:4b';
const EXTRACTION = 'You keep the long-term memory';
const tag = randomUUID().replace(/-/g, '').slice(0, 8);

const isExtraction = (messages: FakeMessage[]) => messages[0]!.content.startsWith(EXTRACTION);

/** Extracts the city a user names as a fact, looks a parcel up with the tool, answers the rest. */
function script(messages: FakeMessage[]) {
  const last = messages.at(-1)!;
  if (isExtraction(messages)) {
    const said = /^\[(\d+)\] user(?: \([^)]*\))?: I live in (\w+)/m.exec(last.content);
    const facts = said && [
      {
        kind: 'fact',
        content: `The user lives in ${said[2]}`,
        subject: 'user',
        attribute: 'home city',
        value: said[2],
        confidence: 0.9,
        evidence: [{ message: Number(said[1]), quote: `I live in ${said[2]}` }],
      },
    ];
    return { content: JSON.stringify(facts ?? []) };
  }
  if (last.role === 'user' && last.content.includes('Track')) {
    return { toolCalls: [{ name: 'track', arguments: { parcel: 'P-7' } }] };
  }
  return { content: last.role === 'tool' ? 'It is in Riga.' : 'Noted.' };
}

/** Points one way for what is about the gym, whatever words say it, the other way for the rest */
const embed = (text: string) => (/locker|changing room/.test(text) ? [1, 0, 0] : [0, 1, 0]);

const track = tool({
  name: 'track',
  description: 'Finds a parcel',
  parameters: z.object({ parcel: z.string() }),
  execute: async ({ parcel }) => ({ parcel, city: 'Riga' }),
});

describe('Memory: agents that come back after a restart', () => {
  let fake: FakeOllama;
  const embedded: string[] = [];
  const running: Cogitator[] = [];

  beforeAll(async () => {
    fake = await startFakeOllama(script, [MODEL], (text) => {
      embedded.push(text);
      return embed(text);
    });
  });

  afterEach(async () => {
    for (const cogitator of running.splice(0)) await cogitator.close();
    fake.requests.length = 0;
  });

  afterAll(async () => {
    await fake.close();
  });

  /** A process of the application: a runtime and an agent of its own on the shared storage */
  function boot(memory: CogitatorConfig['memory']) {
    const cogitator = new Cogitator({
      llm: { providers: { ollama: { baseUrl: fake.url } } },
      memory,
    });
    running.push(cogitator);
    const agent = new Agent({
      name: 'concierge',
      model: `ollama/${MODEL}`,
      instructions: 'Help the guest.',
      tools: [track],
    });
    return { cogitator, agent };
  }

  const answered = () => fake.requests.filter((request) => !isExtraction(request.messages));

  (redisUrl ? describe : describe.skip)('on Redis', () => {
    const keyPrefix = `agent-memory-e2e:${tag}:`;
    const memory: CogitatorConfig['memory'] = {
      adapter: 'redis',
      redis: { url: redisUrl, keyPrefix, ttl: 600 },
    };

    afterAll(async () => {
      const raw = await createRedisClient({ mode: 'standalone', url: redisUrl! });
      const keys = await raw.keys(`${keyPrefix}*`);
      if (keys.length > 0) await raw.del(...keys);
      await raw.quit();
    });

    it('send the model the turns and tool results the last process saved, of their thread only', async () => {
      const first = boot(memory);
      await first.cogitator.run(first.agent, { input: 'Track P-7', threadId: 'ada' });
      await first.cogitator.run(first.agent, { input: 'I am Bo', threadId: 'bo' });
      await first.cogitator.close();
      fake.requests.length = 0;

      const second = boot(memory);
      await second.cogitator.run(second.agent, { input: 'Where was it?', threadId: 'ada' });

      const [request] = fake.requests;
      expect(request!.messages.map(({ role, content }) => [role, content])).toEqual([
        ['system', 'Help the guest.'],
        ['user', 'Track P-7'],
        ['assistant', ''],
        ['tool', '{"parcel":"P-7","city":"Riga"}'],
        ['assistant', 'It is in Riga.'],
        ['user', 'Where was it?'],
      ]);
    });
  });

  (postgresUrl ? describe : describe.skip)('on Postgres', () => {
    const schemas: string[] = [];

    function schema(name: string): string {
      const created = `agent_memory_${name}_${tag}`;
      schemas.push(created);
      return created;
    }

    afterAll(async () => {
      const client = new pg.Client({ connectionString: postgresUrl });
      await client.connect();
      for (const name of schemas) await client.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
      await client.end();
    });

    it('know what a user said in another thread, and tell it to no other user', async () => {
      const memory: CogitatorConfig['memory'] = {
        adapter: 'postgres',
        postgres: { connectionString: postgresUrl!, schema: schema('facts') },
        extraction: {},
        contextBuilder: { strategy: 'recent', includeFacts: true, maxTokens: 4000 },
      };
      const first = boot(memory);
      await first.cogitator.run(first.agent, {
        input: 'I live in Porto',
        threadId: 'monday',
        userId: 'ana',
      });
      await first.cogitator.close();
      fake.requests.length = 0;

      const second = boot(memory);
      const ask = (threadId: string, userId: string) =>
        second.cogitator.run(second.agent, { input: 'Which city?', threadId, userId });
      await ask('friday', 'ana');
      await ask('saturday', 'bo');

      const [toAna, toBo] = answered().map((request) => JSON.stringify(request.messages));
      expect(toAna).toContain('The user lives in Porto');
      expect(toBo).not.toContain('Porto');
    });

    it('recall an old turn the recent history has no room for, by its embedding', async () => {
      const memory: CogitatorConfig['memory'] = {
        adapter: 'postgres',
        postgres: { connectionString: postgresUrl!, schema: schema('recall') },
        embedding: {
          provider: 'ollama',
          model: 'embedder',
          dimensions: 3,
          baseUrl: fake.url,
        },
        contextBuilder: { strategy: 'hybrid', maxTokens: 700 },
      };
      const secret = 'The locker at the climbing gym opens with 4471.';
      const first = boot(memory);
      const store = (await first.cogitator.getMemory())!;
      await store.createThread(first.agent.id, {}, 'gym');
      const notes = Array.from({ length: 30 }, (_, i) => `Note ${i}: ${'rain again. '.repeat(8)}`);
      for (const [i, content] of [secret, ...notes].entries()) {
        await store.addEntry({
          threadId: 'gym',
          message: { role: i % 2 === 0 ? 'user' : 'assistant', content },
          tokenCount: 0,
          createdAt: new Date(Date.UTC(2026, 0, 5, 9, i)),
        });
      }
      await first.cogitator.indexMemory('gym');
      await first.cogitator.close();
      embedded.length = 0;

      const second = boot(memory);
      await second.cogitator.run(second.agent, {
        input: 'Which number in the changing room?',
        threadId: 'gym',
        threadAccess: 'shared',
      });

      const { messages } = answered()[0]!;
      expect(messages.map((message) => message.content)).not.toContain(secret);
      expect(messages.at(-1)!.content).toContain(`[2026-01-05] user: ${secret}`);
      expect(embedded.filter((text) => text.includes('Note '))).toEqual([]);
    });
  });
});
