import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, OUTCOME_UNKNOWN, RedisDurableRunStore, tool } from '@cogitator-ai/core';
import { createRedisClient, type RedisClient } from '@cogitator-ai/redis';
import type { DurableRunRecord } from '@cogitator-ai/types';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const describeRedis = describe.skipIf(process.env.TEST_REDIS !== 'true');
const MODEL = 'qwen2.5:0.5b';

/** A process that starts a durable run and hangs in its second tool until it is killed */
const WORKER = `
import { appendFileSync } from 'node:fs';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
const { DB, LOG, OLLAMA } = process.env;
const log = (line) => appendFileSync(LOG, line + '\\n');
const cogitator = new Cogitator({
  llm: { providers: { ollama: { baseUrl: OLLAMA } } },
  memory: { adapter: 'sqlite', sqlite: { path: DB } },
  durable: { owner: 'host-a', takeoverOnRestart: true },
});
const agent = new Agent({
  id: 'support',
  name: 'support',
  model: 'ollama/${MODEL}',
  instructions: 'You help customers.',
  tools: [
    tool({
      name: 'save_note',
      description: 'Save a note',
      parameters: z.object({ text: z.string() }),
      execute: async () => { log('note'); return 'Note saved'; },
    }),
    tool({
      name: 'send_email',
      description: 'Email the customer',
      parameters: z.object({ to: z.string() }),
      execute: () => { log('email'); return new Promise(() => {}); },
    }),
  ],
});
setInterval(() => {}, 1000);
await cogitator.run(agent, { input: 'Note my refund and email me', threadId: 'crash' });
`;

describe('Core: durable runs on a SQLite file', () => {
  let dir: string;
  let fake: FakeOllama;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'e2e-durable-'));
    fake = await startFakeOllama(
      (messages) =>
        messages.some((message) => message.role === 'tool')
          ? { content: 'Your refund is noted, the email may not have gone out.' }
          : {
              toolCalls: [
                { name: 'save_note', arguments: { text: 'Wants a refund' } },
                { name: 'send_email', arguments: { to: 'ada@example.com' } },
              ],
            },
      [MODEL]
    );
  });

  afterEach(async () => {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('go on in a new process after the first one was killed while a tool ran', async () => {
    const log = join(dir, 'tools.log');
    const db = join(dir, 'memory.db');
    const worker = spawn(process.execPath, ['--input-type=module', '--eval', WORKER], {
      env: { ...process.env, DB: db, LOG: log, OLLAMA: fake.url },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    const exited = new Promise<NodeJS.Signals | null>((resolve) =>
      worker.once('exit', (_code, signal) => resolve(signal))
    );
    try {
      await vi.waitFor(
        () => expect(existsSync(log) && readFileSync(log, 'utf8')).toBe('note\nemail\n'),
        { timeout: 30_000, interval: 50 }
      );
    } finally {
      worker.kill('SIGKILL');
    }
    expect(await exited).toBe('SIGKILL');

    const repeated: string[] = [];
    const again = (name: string, parameters: z.ZodType) =>
      tool({
        name,
        description: name,
        parameters,
        execute: async () => {
          repeated.push(name);
          return 'done again';
        },
      });
    const agent = new Agent({
      id: 'support',
      name: 'support',
      model: `ollama/${MODEL}`,
      instructions: 'You help customers.',
      tools: [
        again('save_note', z.object({ text: z.string() })),
        again('send_email', z.object({ to: z.string() })),
      ],
    });
    const cogitator = new Cogitator({
      llm: { providers: { ollama: { baseUrl: fake.url } } },
      memory: { adapter: 'sqlite', sqlite: { path: db } },
      durable: { owner: 'host-a', takeoverOnRestart: true },
    });
    try {
      expect(await cogitator.durableRuns()).toEqual([
        expect.objectContaining({ threadId: 'crash', agentId: 'support' }),
      ]);
      const { resumed, skipped } = await cogitator.recoverRuns({ agents: [agent] });
      expect(skipped).toEqual([]);
      const result = await resumed[0]!.handle.result;

      expect(result.status).toBe('completed');
      expect(result.output).toBe('Your refund is noted, the email may not have gone out.');
      expect(repeated).toEqual([]);
      expect(fake.requests).toHaveLength(2);
      const answers = fake.requests[1]!.messages.filter((message) => message.role === 'tool');
      expect(answers[0]!.content).toContain('Note saved');
      expect(answers[1]!.content).toContain(OUTCOME_UNKNOWN);
      expect(await cogitator.durableRuns()).toEqual([]);
    } finally {
      await cogitator.close();
    }
  });
});

describeRedis('Core: durable runs in Redis', () => {
  const prefix = `e2e-durable-${Date.now()}`;
  let client: RedisClient | undefined;

  afterAll(async () => {
    await client?.quit();
  });

  it('holds a run for one owner at a time and keeps the base and the journal', async () => {
    client = await createRedisClient({
      mode: 'standalone',
      url: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379',
    });
    const store = new RedisDurableRunStore({ client, keyPrefix: `{${prefix}}` });
    const ref = { runId: 'r1', threadId: 't1' };
    const one = { owner: 'host', instance: 'one' };
    const two = { owner: 'host', instance: 'two' };
    const record: DurableRunRecord = {
      ...ref,
      agentId: 'a',
      agentName: 'clerk',
      checkpoint: {
        version: 1,
        status: 'running',
        runId: 'r1',
        agentId: 'a',
        threadId: 't1',
        model: 'mock/m',
        input: 'Go',
        messages: [],
        toolCalls: [],
        turn: { toolCalls: [], decisions: {} },
        iterations: 1,
        lastToolCallSignature: '',
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        },
        reasoning: [],
        startedAt: 1,
      },
      base: [{ role: 'system', content: 'You help.' }],
      journal: [],
      savedAt: 2,
    };

    expect(await store.save(record, one)).toBe(false);
    expect(await store.acquire(ref, one, 5_000)).toBeTruthy();
    expect(await store.save(record, one)).toBe(true);
    expect(await store.acquire(ref, two, 5_000)).toBe(false);
    expect(await store.save(record, two)).toBe(false);
    expect(await store.renew(ref, two, 5_000)).toBe(false);
    await client.eval('return redis.call("EXPIRE", KEYS[1], 5)', 1, `{${prefix}}:run:r1`);
    expect(await store.renew(ref, one, 5_000)).toBe(true);
    expect(
      await client.eval('return redis.call("TTL", KEYS[1])', 1, `{${prefix}}:run:r1`)
    ).toBeGreaterThan(1_000);
    await store.append(ref, [{ kind: 'started', toolCallId: 'c1' }], one);
    expect(await store.save({ ...record, base: undefined, journal: [] }, one)).toBe(true);
    await store.append(ref, [{ kind: 'started', toolCallId: 'c2' }], one);
    expect(await store.append(ref, [{ kind: 'started', toolCallId: 'c3' }], two)).toBe(false);

    const extension = {
      ...record,
      base: [{ role: 'user' as const, content: 'Go' }],
      baseFrom: 1,
      journal: [],
    };
    expect(await store.save(extension, one)).toBe(true);
    expect(await store.save(extension, one)).toBe(true);
    expect((await store.load(ref))?.base).toEqual([...record.base!, ...extension.base]);
    await expect(store.save({ ...extension, baseFrom: 5 }, one)).rejects.toThrow(/base/);
    expect(await store.save({ ...record, base: undefined, journal: [] }, one)).toBe(true);
    await store.append(ref, [{ kind: 'started', toolCallId: 'c2' }], one);

    const loaded = await store.load(ref);
    expect(loaded?.base).toEqual([...record.base!, ...extension.base]);
    expect(loaded?.journal).toEqual([{ kind: 'started', toolCallId: 'c2' }]);
    expect(loaded?.lease).toMatchObject({ owner: 'host', instance: 'one' });
    expect((await store.list()).map((run) => run.runId)).toEqual(['r1']);
    expect((await store.list({ threadId: 't1' })).map((run) => run.runId)).toEqual(['r1']);
    expect(await store.list({ threadId: 't2' })).toEqual([]);
    expect(
      await client.eval('return redis.call("TTL", KEYS[1])', 1, `{${prefix}}:run:r1`)
    ).toBeGreaterThan(0);

    expect(await store.acquire(ref, two, 5_000, { replacing: 'one' })).toBe(2);
    expect(await store.renew(ref, one, 5_000)).toBe(false);
    expect(await store.delete(ref, one)).toBe(false);
    expect(await store.delete(ref, two)).toBe(true);
    expect(await store.load(ref)).toBeNull();
    expect(await store.renew(ref, two, 5_000)).toBe(false);
    expect(await store.list()).toEqual([]);
  });
});
