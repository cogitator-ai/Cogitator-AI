import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { z } from 'zod';
import { Redis } from 'ioredis';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { Swarm, swarmQueueKeys } from '@cogitator-ai/swarms';
import { DistributedSwarmWorker } from '@cogitator-ai/worker';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const redisUrl =
  process.env.TEST_REDIS === 'true'
    ? (process.env.TEST_REDIS_URL ?? 'redis://localhost:6379')
    : undefined;

const MODEL = 'qwen2.5:0.5b';
const fixture = fileURLToPath(new URL('../../helpers/hanging-swarm-worker.ts', import.meta.url));

/** Start the hanging worker in its own process and wait for it to take a turn */
function hangingWorker(keyPrefix: string): {
  child: ChildProcess;
  workerId: Promise<string>;
  taken: Promise<string>;
} {
  const child = spawn(process.execPath, ['--import', 'tsx', fixture], {
    env: {
      ...process.env,
      SWARM_REDIS_URL: redisUrl,
      SWARM_KEY_PREFIX: keyPrefix,
      SWARM_HEARTBEAT_INTERVAL: '200',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  const line = (pattern: RegExp) =>
    new Promise<string>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        const match = pattern.exec(output);
        if (match) {
          child.stdout?.off('data', onData);
          resolve(match[1]!);
        }
      };
      child.stdout?.on('data', onData);
      child.once('exit', (code) => reject(new Error(`hanging worker exited with ${code}`)));
    });
  return { child, workerId: line(/started (\S+)/), taken: line(/taken (\S+)/) };
}

describe.skipIf(!redisUrl)('Swarms: distributed turns on a reliable queue', () => {
  const root = `e2e-reliable-${Date.now()}`;
  const children: ChildProcess[] = [];
  const runtimes: Cogitator[] = [];
  let fake: FakeOllama;

  const runtime = () => {
    const cogitator = new Cogitator({ llm: { providers: { ollama: { baseUrl: fake.url } } } });
    runtimes.push(cogitator);
    return cogitator;
  };

  const lookUp = tool({
    name: 'look_up',
    description: 'Look up a topic',
    parameters: z.object({ topic: z.string() }),
    execute: async ({ topic }) => `${topic} keeps data in memory`,
  });

  const agentNamed = (name: string) =>
    new Agent({
      name,
      model: `ollama/${MODEL}`,
      instructions: `You are ${name}.`,
      tools: name === 'researcher' ? [lookUp] : [],
    });

  const pipelineOf = (keyPrefix: string, ...names: string[]) =>
    new Swarm(runtime(), {
      name: 'reliable-queue-e2e',
      strategy: 'pipeline',
      pipeline: { stages: names.map((name) => ({ name, agent: agentNamed(name) })) },
      distributed: { enabled: true, timeout: 90_000, redis: { url: redisUrl, keyPrefix } },
    });

  beforeAll(async () => {
    fake = await startFakeOllama(
      (messages) => {
        const agent = /You are (\w+)\./.exec(messages[0]!.content)?.[1];
        const last = messages.at(-1)!;
        if (agent === 'researcher' && last.role !== 'tool') {
          return { toolCalls: [{ name: 'look_up', arguments: { topic: 'Redis' } }] };
        }
        return { content: `${agent}(${last.content.split('</memory_context>').at(-1)!.trim()})` };
      },
      [MODEL]
    );
  });

  afterAll(async () => {
    for (const child of children) child.kill('SIGKILL');
    for (const cogitator of runtimes) await cogitator.close();
    await fake.close();
    const client = new Redis(redisUrl!);
    const keys = await client.keys(`${root}*`);
    if (keys.length > 0) await client.del(...keys);
    client.disconnect();
  });

  it('runs every stage on a worker with its tools and adds up what they used', async () => {
    const keyPrefix = `${root}-plain`;
    const finished: string[] = [];
    const worker = new DistributedSwarmWorker(
      { redis: { url: redisUrl }, keyPrefix, cogitator: runtime(), tools: [lookUp] },
      { onJobCompleted: (job) => finished.push(job.agentName) }
    );
    await worker.start();
    const swarm = pipelineOf(keyPrefix, 'researcher', 'writer');

    try {
      const result = await swarm.run({ input: 'Tell me about Redis.' });

      await expect.poll(() => finished, { timeout: 5_000 }).toEqual(['researcher', 'writer']);
      expect(result.agentResults.get('researcher')).toMatchObject({
        output: 'researcher("Redis keeps data in memory")',
        usage: { inputTokens: 24, outputTokens: 14 },
        toolCalls: [expect.objectContaining({ name: 'look_up', arguments: { topic: 'Redis' } })],
      });
      expect(result.output).toMatch(/^writer\([^(]*\nresearcher\("Redis keeps data in memory"\)\n/);
      expect(swarm.getResourceUsage().totalTokens).toBe(57);
    } finally {
      await swarm.close();
      await worker.stop();
    }
  });

  it('hands the turn of a worker killed mid-run to another worker', async () => {
    const keyPrefix = `${root}-crash`;
    const hanging = hangingWorker(keyPrefix);
    children.push(hanging.child);
    const deadWorkerId = await hanging.workerId;

    const swarm = pipelineOf(keyPrefix, 'answerer');
    const running = swarm.run({ input: 'Say hello to Redis.' });
    const jobId = await hanging.taken;
    const keys = swarmQueueKeys(keyPrefix);
    const client = new Redis(redisUrl!);
    expect(await client.llen(keys.processing(deadWorkerId))).toBe(1);

    hanging.child.kill('SIGKILL');
    const recovered: [string, number][] = [];
    const rescuer = new DistributedSwarmWorker(
      {
        redis: { url: redisUrl },
        keyPrefix,
        heartbeatInterval: 200,
        pollTimeout: 0.1,
        cogitator: runtime(),
      },
      { onJobsRecovered: (workerId, count) => recovered.push([workerId, count]) }
    );
    await rescuer.start();

    try {
      const result = await running;

      expect(result.output).toBe('answerer(Say hello to Redis.)');
      expect(recovered).toEqual([[deadWorkerId, 1]]);
      expect(await client.llen(keys.processing(deadWorkerId))).toBe(0);
      expect(await client.sismember(keys.workers, deadWorkerId)).toBe(0);
      expect(await client.keys(`${keyPrefix}:*:result:${jobId}`)).toHaveLength(1);
    } finally {
      await swarm.close();
      await rescuer.stop();
      client.disconnect();
    }
  });
});
