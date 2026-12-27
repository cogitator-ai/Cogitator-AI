import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Cogitator, tool } from '@cogitator-ai/core';
import {
  JobQueue,
  WorkerPool,
  type AgentJobResult,
  type SwarmJobResult,
  type WorkflowJobResult,
} from '@cogitator-ai/worker';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const redisUrl =
  process.env.TEST_REDIS === 'true'
    ? (process.env.TEST_REDIS_URL ?? 'redis://localhost:6379')
    : undefined;

const MODEL = 'qwen2.5:0.5b';

const agentConfig = (name: string) => ({
  name,
  instructions: `You are ${name}.`,
  model: `ollama/${MODEL}`,
  provider: 'ollama' as const,
  tools: [],
});

describe.skipIf(!redisUrl)('Worker: jobs through Redis', () => {
  const name = `e2e-jobs-${Date.now()}`;
  const redis = { url: redisUrl! };
  const multiplied: Array<{ a: number; b: number }> = [];
  const multiply = tool({
    name: 'multiply',
    description: 'Multiply two numbers',
    parameters: z.object({ a: z.number(), b: z.number() }),
    execute: async ({ a, b }) => {
      multiplied.push({ a, b });
      return a * b;
    },
  });
  const settled = new Map<string, (outcome: Error | undefined) => void>();
  let fake: FakeOllama;
  let cogitator: Cogitator;
  let queue: JobQueue;
  let pool: WorkerPool;

  beforeAll(async () => {
    fake = await startFakeOllama(
      (messages) => {
        const agent = /You are (\w+)\./.exec(messages[0]!.content)?.[1];
        const last = messages.at(-1)!;
        if (agent === 'calculator' && last.role !== 'tool') {
          return { toolCalls: [{ name: 'multiply', arguments: { a: 6, b: 7 } }] };
        }
        return { content: `${agent}(${last.content.split('</memory_context>').at(-1)!.trim()})` };
      },
      [MODEL]
    );
    cogitator = new Cogitator({ llm: { providers: { ollama: { baseUrl: fake.url } } } });
    queue = new JobQueue({ name, redis, defaultJobOptions: { attempts: 1 } });
    pool = new WorkerPool(
      { name, redis, concurrency: 2, cogitator, tools: [multiply] },
      {
        onJobCompleted: (jobId) => settled.get(jobId)?.(undefined),
        onJobFailed: (jobId, error) => settled.get(jobId)?.(error),
      }
    );
    await pool.start();
  });

  afterAll(async () => {
    await pool?.stop(5_000);
    await queue?.getQueue().obliterate({ force: true });
    await queue?.close();
    await cogitator?.close();
    await fake?.close();
  });

  /** Adds a job, and gives what the queue keeps as its result once a worker is done with it */
  async function finished<T>(jobId: string, add: (jobId: string) => Promise<unknown>): Promise<T> {
    const outcome = new Promise<Error | undefined>((resolve) => settled.set(jobId, resolve));
    await add(jobId);
    const error = await outcome;
    if (error) throw error;
    return (await queue.getJob(jobId))!.returnvalue as T;
  }

  it('run an agent with the tools of the worker and keep its answer and usage', async () => {
    const result = await finished<AgentJobResult>('calc', (jobId) =>
      queue.addAgentJob(
        { ...agentConfig('calculator'), tools: [multiply.toJSON()] },
        'What is 6 times 7?',
        { jobId }
      )
    );

    expect(multiplied).toEqual([{ a: 6, b: 7 }]);
    expect(result).toMatchObject({
      type: 'agent',
      output: 'calculator(42)',
      tokenUsage: { prompt: 24, completion: 14, total: 38 },
    });
  });

  it('fail with the reason when the worker has no such tool, without asking the model', async () => {
    const asked = fake.requests.length;
    const deploy = {
      name: 'deploy',
      description: 'Deploy the app',
      parameters: { type: 'object' as const, properties: {} },
    };

    await expect(
      finished('deploy', (jobId) =>
        queue.addAgentJob({ ...agentConfig('deployer'), tools: [deploy] }, 'Deploy now', { jobId })
      )
    ).rejects.toThrow('Agent "deployer" needs tools that are not registered here: deploy');
    expect(fake.requests).toHaveLength(asked);
    expect(await queue.getJobState('deploy')).toBe('failed');
  });

  it('run a workflow through its agent and transform nodes', async () => {
    const result = await finished<WorkflowJobResult>('shout', (jobId) =>
      queue.addWorkflowJob(
        {
          id: 'shout',
          name: 'shout',
          nodes: [
            {
              id: 'reply',
              type: 'agent',
              config: {
                agentConfig: agentConfig('greeter'),
                prompt: 'Say hello to {{name}}',
                outputKey: 'greeting',
              },
            },
            {
              id: 'loud',
              type: 'transform',
              config: { transform: 'uppercase', inputKey: 'greeting' },
            },
          ],
          edges: [{ from: 'reply', to: 'loud' }],
        },
        { name: 'Ada' },
        { jobId }
      )
    );

    expect(result.output).toMatchObject({
      greeting: 'greeter(Say hello to Ada)',
      loud: 'GREETER(SAY HELLO TO ADA)',
    });
  });

  it('run a sequential swarm, each agent on the answer of the one before', async () => {
    const result = await finished<SwarmJobResult>('swarm', (jobId) =>
      queue.addSwarmJob(
        { topology: 'sequential', agents: [agentConfig('first'), agentConfig('second')] },
        'Hello',
        { jobId }
      )
    );

    expect(result.agentOutputs.map(({ agent }) => agent)).toEqual(['first', 'second']);
    expect(result.output).toMatch(/^second\([^(]*\nfirst\(Hello\)\n/);
  });

  it('wait while the queue is paused and run once it is resumed', async () => {
    const paused = new JobQueue({ name, redis });
    await paused.pause();
    const running = finished<AgentJobResult>('later', (jobId) =>
      queue.addAgentJob(agentConfig('patient'), 'Hi', { jobId })
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await queue.getJobState('later')).toMatch(/^(waiting|paused)$/);

    await paused.resume();
    await paused.close();
    expect((await running).output).toBe('patient(Hi)');
  });
});
