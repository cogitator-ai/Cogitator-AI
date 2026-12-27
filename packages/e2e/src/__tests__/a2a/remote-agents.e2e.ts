import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';
import { z } from 'zod';
import {
  A2AClient,
  RedisTaskStore,
  artifactText,
  type A2AClientConfig,
  type A2AStreamEvent,
  type A2AServerConfig,
} from '@cogitator-ai/a2a';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import type { Tool } from '@cogitator-ai/types';
import { asTask, startTestA2AServer } from '../../helpers/a2a-server';
import { startFakeOllama, type FakeMessage, type FakeOllama } from '../../helpers/fake-ollama';

const redisUrl =
  process.env.TEST_REDIS === 'true'
    ? (process.env.TEST_REDIS_URL ?? 'redis://localhost:6379')
    : undefined;

const MODEL = 'qwen3.5:4b';

const ask = (text: string, contextId?: string) => ({
  role: 'user' as const,
  parts: [{ kind: 'text' as const, text }],
  ...(contextId && { contextId }),
});

const stock = tool({
  name: 'stock',
  description: 'Units of an item in the warehouse',
  parameters: z.object({ item: z.string() }),
  execute: async ({ item }) => ({ item, units: 42 }),
});

/** Looks the stock up when asked how many, hands a question on to `warehouse` when it has it. */
function script(messages: FakeMessage[], tools: string[]) {
  const last = messages.at(-1)!;
  if (last.role === 'tool') return { content: `The answer is ${last.content}` };
  if (tools.includes('warehouse')) {
    return { toolCalls: [{ name: 'warehouse', arguments: { task: 'How many bolts?' } }] };
  }
  if (tools.includes('wait')) return { toolCalls: [{ name: 'wait', arguments: {} }] };
  if (last.content.endsWith('How many bolts?')) {
    return { toolCalls: [{ name: 'stock', arguments: { item: 'bolts' } }] };
  }
  return { content: 'Glad to help you.' };
}

describe('A2A: agents of the runtime served over HTTP', () => {
  let fake: FakeOllama;
  let cogitator: Cogitator;
  const closers: (() => Promise<unknown>)[] = [];

  beforeAll(async () => {
    fake = await startFakeOllama(
      (messages) => script(messages, fake.requests.at(-1)!.tools),
      [MODEL]
    );
    cogitator = new Cogitator({ llm: { providers: { ollama: { baseUrl: fake.url } } } });
  });

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    fake.requests.length = 0;
  });

  afterAll(async () => {
    await cogitator.close();
    await fake.close();
  });

  function agent(name: string, tools: Tool[]): Agent {
    return new Agent({ name, model: `ollama/${MODEL}`, instructions: `You are ${name}.`, tools });
  }

  async function serve(config: Partial<A2AServerConfig> = {}): Promise<string> {
    const server = await startTestA2AServer({
      agents: { warehouse: agent('warehouse', [stock]) },
      cogitator,
      ...config,
    });
    closers.push(() => server.close());
    return server.url;
  }

  const bindings: [string, A2AClientConfig][] = [
    ['JSON-RPC 1.0', { transport: 'JSONRPC' }],
    ['HTTP+JSON 1.0', { transport: 'HTTP+JSON' }],
    ['JSON-RPC 0.3', { protocolVersion: '0.3' }],
  ];

  it.each(bindings)(
    'run their tools, stream the answer and keep the conversation over %s',
    async (_name, config) => {
      const client = new A2AClient(await serve(), config);

      const first = asTask(await client.sendMessage(ask('How many bolts?')));
      expect(first.status.state).toBe('completed');
      expect(first.artifacts!.map(artifactText)).toEqual([
        'The answer is {"item":"bolts","units":42}',
      ]);
      expect((await client.getTask(first.id)).artifacts!.map(artifactText)).toEqual(
        first.artifacts!.map(artifactText)
      );

      const events: A2AStreamEvent[] = [];
      for await (const event of client.sendMessageStream(ask('Thank you', first.contextId))) {
        events.push(event);
      }
      expect(events.map((e) => (e.kind === 'status-update' ? e.status.state : e.kind))).toEqual([
        'task',
        'working',
        'artifact-update',
        'artifact-update',
        'artifact-update',
        'artifact-update',
        'completed',
      ]);
      const chunks = events.filter((event) => event.kind === 'artifact-update');
      expect(chunks.map((chunk) => artifactText(chunk.artifact)).join('')).toBe(
        'Glad to help you.'
      );
      const prompt = JSON.stringify(fake.requests.at(-1)!.messages);
      expect(prompt).toContain('How many bolts?');
      expect(prompt).toContain('The answer is');
    }
  );

  it('answer another agent that has them as a tool', async () => {
    const url = await serve();
    const caller = agent('buyer', [new A2AClient(url).asTool({ name: 'warehouse' })]);

    const result = await cogitator.run(caller, { input: 'Do we need more bolts?' });

    expect(result.toolCalls.map((call) => [call.name, call.arguments])).toEqual([
      ['warehouse', { task: 'How many bolts?' }],
    ]);
    expect(result.output).toContain('units');
    expect(result.output).toContain('42');
    expect(fake.requests.map((request) => request.tools)).toEqual([
      ['warehouse'],
      ['stock'],
      ['stock'],
      ['warehouse'],
    ]);
  });

  it('stop their run, and the tool in it, when the task is canceled', async () => {
    let stopped = false;
    const wait = tool({
      name: 'wait',
      description: 'Waits for a delivery',
      parameters: z.object({}),
      execute: (_params, { signal }) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            stopped = true;
            reject(new Error('stopped'));
          });
        }),
    });
    const client = new A2AClient(await serve({ agents: { gate: agent('gate', [wait]) } }));
    const task = asTask(await client.sendMessage(ask('Wait for it'), { blocking: false }));
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1), 5_000);
    await vi.waitFor(
      async () => expect((await client.getTask(task.id)).status.state).toBe('working'),
      5_000
    );

    const canceled = await client.cancelTask(task.id);

    expect(canceled.status.state).toBe('canceled');
    await vi.waitFor(() => expect(stopped).toBe(true), 5_000);
    expect((await client.getTask(task.id)).status.state).toBe('canceled');
    expect(fake.requests).toHaveLength(1);
  });

  it.skipIf(!redisUrl)('share their tasks between two servers on one Redis', async () => {
    const redis = new Redis(redisUrl!);
    closers.push(() => redis.quit());
    const keyPrefix = `a2a-e2e:${randomUUID()}:`;
    const taskStore = () => new RedisTaskStore({ client: redis, keyPrefix, ttl: 60 });
    const one = new A2AClient(await serve({ taskStore: taskStore() }));
    const two = new A2AClient(await serve({ taskStore: taskStore() }));

    const first = asTask(await one.sendMessage(ask('How many bolts?')));
    const seen = await two.getTask(first.id);
    const second = asTask(await two.sendMessage(ask('Thank you', first.contextId)));

    expect(seen).toEqual(await one.getTask(first.id));
    expect(seen.artifacts!.map(artifactText)).toEqual([
      'The answer is {"item":"bolts","units":42}',
    ]);
    expect(JSON.stringify(fake.requests.at(-1)!.messages)).toContain('How many bolts?');
    const listed = await one.listTasks({ contextId: first.contextId });
    expect(listed.map((task) => task.id)).toEqual([second.id, first.id]);
    expect(await redis.ttl(`${keyPrefix}${first.id}`)).toBeGreaterThan(0);
  });
});
