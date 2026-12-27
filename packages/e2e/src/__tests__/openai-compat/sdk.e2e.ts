import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import OpenAI from 'openai';
import { Pool } from 'pg';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import {
  createOpenAIServer,
  PostgresThreadStorage,
  RedisThreadStorage,
  type ThreadStorage,
} from '@cogitator-ai/openai-compat';
import { startFakeOllama, type FakeMessage, type FakeOllama } from '../../helpers/fake-ollama';
import { createTestAgent, createTestCogitator, ollamaSkipReason } from '../../helpers/setup';

const MODEL = 'ollama/scripted';
const POLL = { pollIntervalMs: 20 };
const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';
const POSTGRES_URL = process.env.TEST_POSTGRES_URL;

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const PRICE_PARAMETERS = {
  type: 'object',
  properties: { ticker: { type: 'string' } },
  required: ['ticker'],
};

const getPrice: OpenAI.ChatCompletionFunctionTool = {
  type: 'function',
  function: {
    name: 'get_price',
    description: 'The price of a ticker',
    parameters: PRICE_PARAMETERS,
  },
};

/** Looks a price up with the function of the client, then the motto with the tool of the server */
function broker(messages: FakeMessage[]) {
  const last = messages.at(-1)!;
  if (last.role === 'tool') {
    if (last.tool_name === 'get_price' && last.content.includes('motto')) {
      return { toolCalls: [{ name: 'motto', arguments: {} }] };
    }
    return { content: `I was told ${last.content}` };
  }
  if (last.content.includes('price')) {
    return { toolCalls: [{ name: 'get_price', arguments: { ticker: 'ZZZX' } }] };
  }
  return { content: 'Good day to you.' };
}

async function serve(fake: FakeOllama, storage?: ThreadStorage) {
  const cogitator = new Cogitator({ llm: { providers: { ollama: { baseUrl: fake.url } } } });
  const motto = tool({
    name: 'motto',
    description: 'The motto of the house',
    parameters: z.object({}),
    execute: async () => 'Buy low',
  });
  const server = createOpenAIServer(cogitator, {
    port: 0,
    host: '127.0.0.1',
    defaultModel: MODEL,
    apiKeys: ['sk-e2e'],
    tools: [motto],
    agents: {
      broker: new Agent({ name: 'broker', model: MODEL, instructions: 'Trade.', tools: [motto] }),
    },
    ...(storage && { storage }),
  });
  await server.start();
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await server.stop();
    await cogitator.close();
  };
  cleanups.push(stop);
  const client = new OpenAI({ baseURL: server.getBaseUrl(), apiKey: 'sk-e2e', maxRetries: 0 });
  return { client, stop };
}

async function scripted(): Promise<FakeOllama> {
  const fake = await startFakeOllama(broker, ['scripted']);
  cleanups.push(() => fake.close());
  return fake;
}

const sentTo = (fake: FakeOllama) =>
  fake.requests.at(-1)!.messages.map((message) => message.content);

async function lastMessage(client: OpenAI, threadId: string): Promise<string | undefined> {
  const messages = await client.beta.threads.messages.list(threadId, { limit: 1 });
  const [part] = messages.data[0].content;
  return part.type === 'text' ? part.text.value : undefined;
}

describe('The OpenAI SDK on a Cogitator', () => {
  it('runs an assistant with a function of the client and a tool of the server', async () => {
    const fake = await scripted();
    const { client } = await serve(fake);
    const assistant = await client.beta.assistants.create({
      model: 'cogitator',
      instructions: 'Trade.',
      tools: [getPrice],
    });
    const thread = await client.beta.threads.create({
      messages: [{ role: 'user', content: 'What is the price?' }],
    });

    const paused = await client.beta.threads.runs
      .stream(thread.id, { assistant_id: assistant.id })
      .finalRun();
    expect(paused.status).toBe('requires_action');
    const [call] = paused.required_action!.submit_tool_outputs.tool_calls;
    expect(call.function).toEqual({ name: 'get_price', arguments: '{"ticker":"ZZZX"}' });

    let streamed = '';
    const stream = client.beta.threads.runs
      .submitToolOutputsStream(paused.id, {
        thread_id: thread.id,
        tool_outputs: [{ tool_call_id: call.id, output: '12, ask the motto' }],
      })
      .on('textDelta', (delta) => (streamed += delta.value ?? ''));
    const run = await stream.finalRun();
    expect(run.status).toBe('completed');
    expect(run.usage).toMatchObject({
      prompt_tokens: 36,
      completion_tokens: 21,
      total_tokens: 57,
    });
    expect(streamed).toContain('Buy low');
    expect(await lastMessage(client, thread.id)).toBe(streamed);

    await client.beta.threads.messages.create(thread.id, { role: 'user', content: 'Thanks' });
    await client.beta.threads.runs.createAndPoll(thread.id, { assistant_id: assistant.id }, POLL);
    expect(sentTo(fake).join('\n')).toContain('What is the price?');
    expect(sentTo(fake).join('\n')).toContain(streamed);
  });

  it('completes a chat over an agent, a function call and its result included', async () => {
    const fake = await scripted();
    const { client } = await serve(fake);
    const messages: OpenAI.ChatCompletionMessageParam[] = [
      { role: 'user', content: 'What is the price?' },
    ];

    const first = await client.chat.completions.create({
      model: 'broker',
      messages,
      tools: [getPrice],
    });
    expect(first.choices[0].finish_reason).toBe('tool_calls');
    const call = first.choices[0].message.tool_calls![0];
    expect(call).toMatchObject({
      function: { name: 'get_price', arguments: '{"ticker":"ZZZX"}' },
    });

    const stream = await client.chat.completions.create({
      model: 'broker',
      tools: [getPrice],
      messages: [
        ...messages,
        first.choices[0].message,
        { role: 'tool', tool_call_id: call.id, content: '12' },
      ],
      stream: true,
      stream_options: { include_usage: true },
    });
    const chunks: OpenAI.ChatCompletionChunk[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    const text = chunks.map((chunk) => chunk.choices[0]?.delta.content ?? '').join('');
    expect(text).toMatch(/^I was told .*12/);
    expect(chunks.flatMap((chunk) => chunk.choices[0]?.finish_reason ?? [])).toEqual(['stop']);
    expect(chunks.at(-1)?.usage).toMatchObject({
      prompt_tokens: 12,
      completion_tokens: 7,
      total_tokens: 19,
    });
  });

  it('carries a Responses conversation on, and lets nobody in without the key', async () => {
    const fake = await scripted();
    const { client } = await serve(fake);
    const stranger = new OpenAI({ baseURL: client.baseURL, apiKey: 'sk-other', maxRetries: 0 });
    await expect(
      stranger.responses.create({ model: 'broker', input: 'Hello' })
    ).rejects.toBeInstanceOf(OpenAI.AuthenticationError);
    expect(fake.requests).toEqual([]);

    const first = await client.responses.create({ model: 'broker', input: 'Hello' });
    expect(first).toMatchObject({ status: 'completed', output_text: 'Good day to you.' });
    const final = await client.responses
      .stream({ model: 'broker', previous_response_id: first.id, input: 'Thanks' })
      .finalResponse();
    expect(final.output_text).toBe('Good day to you.');
    expect(final.usage).toMatchObject({ input_tokens: 12, output_tokens: 7, total_tokens: 19 });
    const sent = sentTo(fake).join('\n');
    expect(sent).toContain('Hello');
    expect(sent).toContain('Good day to you.');
    expect(sent).toContain('Thanks');
  });
});

interface Backend {
  skip: boolean;
  open: (name: string) => Promise<ThreadStorage & { disconnect: () => Promise<void> }>;
  drop: (name: string) => Promise<void>;
}

const backends: Record<string, Backend> = {
  Redis: {
    skip: process.env.TEST_REDIS !== 'true',
    open: async (name) => {
      const storage = new RedisThreadStorage({ url: REDIS_URL, keyPrefix: `${name}:`, ttl: 600 });
      await storage.connect();
      return storage;
    },
    drop: async (name) => {
      const redis = new Redis(REDIS_URL);
      const keys = await redis.keys(`${name}:*`);
      if (keys.length > 0) await redis.del(...keys);
      await redis.quit();
    },
  },
  Postgres: {
    skip: !POSTGRES_URL,
    open: async (name) => {
      const storage = new PostgresThreadStorage({
        connectionString: POSTGRES_URL!,
        tableName: name,
      });
      await storage.connect();
      return storage;
    },
    drop: async (name) => {
      const pool = new Pool({ connectionString: POSTGRES_URL });
      const tables = await pool.query<{ tablename: string }>(
        'SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND starts_with(tablename, $1)',
        [name]
      );
      for (const { tablename } of tables.rows) await pool.query(`DROP TABLE "${tablename}"`);
      await pool.end();
    },
  },
};

describe.each(Object.entries(backends))('Threads kept in %s', (_name, backend) => {
  it.skipIf(backend.skip)('go on after the server started again', async () => {
    const name = `oc_${randomUUID().slice(0, 8)}`;
    cleanups.push(() => backend.drop(name));
    const fake = await scripted();

    const before = await backend.open(name);
    const first = await serve(fake, before);
    const assistant = await first.client.beta.assistants.create({ model: 'cogitator' });
    const thread = await first.client.beta.threads.create({
      messages: [{ role: 'user', content: 'Hello' }],
    });
    const run = { assistant_id: assistant.id };
    await first.client.beta.threads.runs.createAndPoll(thread.id, run, POLL);
    const file = await first.client.files.create({
      file: new File([Uint8Array.of(0, 255, 10, 13)], 'notes.bin'),
      purpose: 'assistants',
    });
    await first.stop();
    await before.disconnect();

    const after = await backend.open(name);
    cleanups.push(() => after.disconnect());
    const { client } = await serve(fake, after);
    await client.beta.threads.messages.create(thread.id, { role: 'user', content: 'Thanks' });
    const done = await client.beta.threads.runs.createAndPoll(thread.id, run, POLL);
    expect(done.status).toBe('completed');
    const messages = await client.beta.threads.messages.list(thread.id, { order: 'asc' });
    expect(messages.data.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(sentTo(fake).join('\n')).toContain('Good day to you.');
    const content = await client.files.content(file.id);
    expect([...new Uint8Array(await content.arrayBuffer())]).toEqual([0, 255, 10, 13]);
  });
});

describe.skipIf((await ollamaSkipReason()) !== null)('A real model behind the server', () => {
  /** An open request such as "write a long story" a small model may refuse in a dozen tokens */
  const COUNT_TO_300 = 'Count from 1 to 300, every number in words, separated by commas.';

  it('has its cut-off answer reported as incomplete, not completed', async () => {
    const cogitator = createTestCogitator();
    cleanups.push(() => cogitator.close());
    const narrator = createTestAgent({
      name: 'narrator',
      instructions: 'You are a storyteller. Answer every request in full, never shorten it.',
    });
    const server = createOpenAIServer(cogitator, {
      port: 0,
      host: '127.0.0.1',
      agents: { narrator },
    });
    await server.start();
    cleanups.push(() => server.stop());
    const client = new OpenAI({ baseURL: server.getBaseUrl(), apiKey: 'unused', maxRetries: 0 });

    const response = await client.responses.create({
      model: 'narrator',
      input: COUNT_TO_300,
      max_output_tokens: 16,
      temperature: 0,
    });
    expect(response.status).toBe('incomplete');
    expect(response.incomplete_details?.reason).toBe('max_output_tokens');
  });
});
