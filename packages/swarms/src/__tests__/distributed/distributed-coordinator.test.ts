import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import {
  Agent,
  AgentRunPausedError,
  newSpanId,
  newTraceId,
  withTraceContext,
} from '@cogitator-ai/core';
import type { DistributedSwarmConfig, SwarmConfig } from '@cogitator-ai/types';
import {
  DistributedSwarmCoordinator,
  type SwarmAgentJobPayload,
  type SwarmAgentJobResult,
} from '../../distributed/distributed-coordinator';
import { createMockAgent } from '../strategies/__mocks__/mock-helpers';
import { FakeRedisServer, redisIdle } from './__mocks__/fake-redis';

const redis = vi.hoisted(() => ({ server: undefined as unknown }));

vi.mock('ioredis', async () => {
  const { FakeRedis } = await import('./__mocks__/fake-redis');
  class Redis extends FakeRedis {
    constructor() {
      super(redis.server as FakeRedisServer);
    }
  }
  return { Redis, Cluster: class Cluster extends Redis {} };
});

const QUEUE = 'swarm:jobs:{swarm-agent-jobs}';

describe('DistributedSwarmCoordinator', () => {
  let server: FakeRedisServer;
  let jobs: SwarmAgentJobPayload[];
  const open: DistributedSwarmCoordinator[] = [];

  beforeEach(() => {
    server = new FakeRedisServer();
    redis.server = server;
    jobs = [];
    server.onPush = (key, raw) => {
      if (key === QUEUE) jobs.push(JSON.parse(raw) as SwarmAgentJobPayload);
    };
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const coordinator of open.splice(0)) await coordinator.close();
  });

  function coordinator(
    distributed: Partial<DistributedSwarmConfig> = {},
    config: Partial<SwarmConfig> = {}
  ) {
    const created = new DistributedSwarmCoordinator({
      config: {
        name: 'remote',
        strategy: 'round-robin',
        agents: [createMockAgent('worker')],
        ...config,
      },
      distributed: { enabled: true, ...distributed },
    });
    open.push(created);
    return created;
  }

  const resultOf = (job: SwarmAgentJobPayload, outcome: Partial<SwarmAgentJobResult> = {}) =>
    JSON.stringify({
      jobId: job.jobId,
      swarmId: job.swarmId,
      agentName: job.agentName,
      output: outcome.error === undefined ? `${job.agentName} done` : '',
      toolCalls: [],
      tokenUsage: { prompt: 1, completion: 1, total: 2 },
      ...outcome,
    });

  /** A worker that takes every job off the queue at once and does `work` with it */
  function onJob(work: (job: SwarmAgentJobPayload, attempt: number) => void) {
    server.onPush = (key, raw) => {
      if (key !== QUEUE) return;
      server.lists.set(key, []);
      const job = JSON.parse(raw) as SwarmAgentJobPayload;
      work(job, jobs.push(job));
    };
  }

  const publish = (job: SwarmAgentJobPayload, outcome?: Partial<SwarmAgentJobResult>) =>
    server.publish(job.stateKeys.results, resultOf(job, outcome));

  const answer = (outcome?: Partial<SwarmAgentJobResult>) => onJob((job) => publish(job, outcome));

  const keep = (job: SwarmAgentJobPayload, outcome?: Partial<SwarmAgentJobResult>) =>
    server.strings.set(job.stateKeys.result!, resultOf(job, outcome));

  const cancelledIds = (coord: DistributedSwarmCoordinator) => [
    ...(server.sets.get(`swarm:{${coord.getSwarmId()}}:cancelled`) ?? []),
  ];

  describe('jobs', () => {
    it('queues a turn with its input, context, options and the keys of the swarm', async () => {
      answer();
      const coord = coordinator({}, { agentTools: { messaging: true, blackboard: true } });

      coord.setSaveHistory(false);
      coord.beginRun({ threadId: 't-1', userId: 'u-1' });

      await coord.runAgent('worker', 'go', { plan: 'b' }, { timeout: 900 });

      const base = `swarm:{${coord.getSwarmId()}}`;
      expect(jobs).toEqual([
        {
          type: 'swarm-agent',
          jobId: expect.stringMatching(/^job_/),
          swarmId: coord.getSwarmId(),
          agentName: 'worker',
          agentConfig: expect.objectContaining({ name: 'worker', tools: [] }),
          input: 'go',
          context: expect.objectContaining({ plan: 'b' }),
          runOptions: { threadId: 't-1:worker', userId: 'u-1', timeout: 900, saveHistory: false },
          stateKeys: {
            blackboard: `${base}:blackboard`,
            messages: `${base}:messages`,
            results: `${base}:results`,
            cancelled: `${base}:cancelled`,
            result: `${base}:result:${jobs[0].jobId}`,
          },
          resultTtl: 3_600_000,
        },
      ]);
    });

    it('uses the queue and the key prefix of the configuration', async () => {
      const pushed: string[] = [];
      server.onPush = (key, raw) => {
        pushed.push(key);
        if (key.includes(':jobs:')) publish(JSON.parse(raw) as SwarmAgentJobPayload);
      };
      const coord = coordinator({ queue: 'gpu', redis: { keyPrefix: 'acme' } });

      await coord.runAgent('worker', 'go');

      expect(pushed).toContain('acme:jobs:{gpu}');
    });

    it('sends the whole agent configuration to the worker', async () => {
      answer();
      const chief = new Agent({
        name: 'chief',
        model: 'openai/gpt-6.1-sol',
        instructions: 'Decide.',
        topP: 0.7,
        stopSequences: ['END'],
        reasoning: { effort: 'high' },
        responseFormat: {
          type: 'json_schema',
          schema: z.object({ verdict: z.enum(['run', 'hold']) }),
        },
        onIterationLimit: 'stop',
        timeout: 600000,
      });

      await coordinator({}, { agents: [chief] }).runAgent('chief', 'go');

      expect(jobs[0].agentConfig).toMatchObject({
        topP: 0.7,
        stopSequences: ['END'],
        reasoning: { effort: 'high' },
        responseFormat: { type: 'json_schema', schema: { type: 'object' } },
        onIterationLimit: 'stop',
        timeout: 600000,
      });
    });

    it('sends each agent model so the worker routes it like the agent in-process', async () => {
      answer();
      const custom = createMockAgent('custom', { model: 'openrouter/deepseek/deepseek-v4-pro' });
      const proxied = createMockAgent('proxied', { model: 'openai/gpt-4o' });
      proxied.config.provider = 'openrouter';
      const coord = coordinator({}, { agents: [custom, proxied] });

      await coord.runAgent('custom', 'go');
      await coord.runAgent('proxied', 'go');

      const [first, second] = jobs.map((job) => job.agentConfig);
      expect(first.model).toBe('openrouter/deepseek/deepseek-v4-pro');
      expect(first).not.toHaveProperty('provider');
      expect(second).toMatchObject({ model: 'openrouter/openai/gpt-4o', provider: 'openrouter' });
    });

    it('resolves the model of an agent that sets none, or refuses to run it', async () => {
      answer();
      const config: SwarmConfig = {
        name: 'remote',
        strategy: 'round-robin',
        agents: [new Agent({ name: 'plain', instructions: 'Work.' })],
      };
      await expect(coordinator({}, config).runAgent('plain', 'go')).rejects.toThrow(
        'Agent "plain" has no model'
      );

      const resolving = new DistributedSwarmCoordinator({
        config,
        distributed: { enabled: true },
        resolveModel: () => 'openai/gpt-6-luna',
      });
      open.push(resolving);
      await resolving.runAgent('plain', 'go');

      expect(jobs.map((job) => job.agentConfig.model)).toEqual(['openai/gpt-6-luna']);
    });

    it("sends the swarm's trace with each job and reports results in it", async () => {
      answer();
      const trace = { traceId: newTraceId(), parentSpanId: newSpanId() };

      const result = await withTraceContext(trace, () => coordinator().runAgent('worker', 'go'));

      expect(jobs[0].runOptions?.trace).toEqual(trace);
      expect(result.trace.traceId).toBe(trace.traceId);
    });
  });

  describe('results', () => {
    it('reports the cost, duration and flags the worker measured', async () => {
      answer({
        usage: {
          inputTokens: 100,
          outputTokens: 40,
          totalTokens: 140,
          cost: 0.25,
          duration: 900,
          reasoningTokens: 30,
        },
        truncated: true,
      });
      const coord = coordinator();

      const result = await coord.runAgent('worker', 'go');

      expect(result.output).toBe('worker done');
      expect(result.usage).toMatchObject({ cost: 0.25, duration: 900, reasoningTokens: 30 });
      expect(result.truncated).toBe(true);
      expect(coord.getResourceUsage()).toMatchObject({ totalTokens: 140, totalCost: 0.25 });
    });

    it('counts the tokens of a worker that only reports tokenUsage', async () => {
      answer({ tokenUsage: { prompt: 7, completion: 3, total: 10 } });

      const result = await coordinator().runAgent('worker', 'go');

      expect(result.usage).toMatchObject({
        inputTokens: 7,
        outputTokens: 3,
        totalTokens: 10,
        cost: 0,
      });
    });

    it('fails a turn the worker reports as paused for approval', async () => {
      answer({
        status: 'paused',
        pendingApprovals: [
          { toolCallId: 'c1', toolName: 'refund', arguments: {}, description: 'Refund' },
        ],
        threadId: 'thread-9',
      });

      const error = await coordinator()
        .runAgent('worker', 'go')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(AgentRunPausedError);
      expect(error).toMatchObject({
        threadId: 'thread-9',
        pendingApprovals: [expect.objectContaining({ toolName: 'refund' })],
      });
    });

    it('waits on for its own result through broken messages and results of other jobs', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      onJob((job) => {
        for (const message of ['{oops', 'null', '{"jobId":1}']) {
          server.publish(job.stateKeys.results, message);
        }
        publish({ ...job, jobId: 'job_other' }, { output: 'not yours' });
        publish(job, { output: 'yours' });
        publish(job, { output: 'too late' });
      });

      expect((await coordinator().runAgent('worker', 'go')).output).toBe('yours');
    });
  });

  describe('retries', () => {
    it.each([
      ['as often as maxRetries says', { maxRetries: 2 }, 3],
      ['three times by default', {}, 4],
      ['never without distributed.retry', undefined, 1],
    ])('dispatches a failing turn again %s', async (_name, retry, attempts) => {
      answer({ error: 'worker crashed' });
      const coord = coordinator({ retry: retry && { ...retry, initialDelay: 1 } });

      await expect(coord.runAgent('worker', 'go')).rejects.toThrow('worker crashed');

      expect(jobs).toHaveLength(attempts);
      expect(new Set(jobs.map((job) => job.jobId)).size).toBe(1);
    });

    it('returns the result of the attempt that worked', async () => {
      onJob((job, attempt) => publish(job, attempt < 3 ? { error: 'worker crashed' } : {}));
      const coord = coordinator({ retry: { maxRetries: 2, initialDelay: 1 } });

      expect((await coord.runAgent('worker', 'go')).output).toBe('worker done');
    });

    it('waits the backoff between attempts, which an abort cuts short', async () => {
      vi.useFakeTimers();
      answer({ error: 'worker crashed' });
      const coord = coordinator({ retry: { maxRetries: 5, initialDelay: 500 } });

      const running = coord.runAgent('worker', 'go').catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(499);
      expect(jobs).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(jobs).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(jobs).toHaveLength(2);

      coord.abort();

      expect(await running).toContain('aborted');
      expect(jobs).toHaveLength(2);
    });

    it('fails a turn Redis does not take', async () => {
      server.failing.set('rpush', 1);

      await expect(coordinator().runAgent('worker', 'go')).rejects.toThrow('redis cannot rpush');
    });

    it('drops the result an earlier attempt left before it dispatches the turn again', async () => {
      const leftOver: boolean[] = [];
      onJob((job, attempt) => {
        leftOver.push(server.strings.has(job.stateKeys.result!));
        const outcome = attempt === 1 ? { error: 'worker crashed' } : {};
        keep(job, outcome);
        publish(job, outcome);
      });
      const coord = coordinator({ retry: { maxRetries: 1, initialDelay: 1 } });

      expect((await coord.runAgent('worker', 'go')).output).toBe('worker done');
      expect(leftOver).toEqual([false, false]);
      expect(server.deleted).toEqual([jobs[0].stateKeys.result]);
    });

    it('fails an attempt that cannot drop the old result and tries the turn again', async () => {
      onJob((job, attempt) => publish(job, attempt === 1 ? { error: 'worker crashed' } : {}));
      server.failing.set('del', 1);
      const coord = coordinator({
        retry: { maxRetries: 2, backoff: 'constant', initialDelay: 1 },
      });

      expect((await coord.runAgent('worker', 'go')).output).toBe('worker done');
      expect(jobs).toHaveLength(2);
      expect(server.deleted).toHaveLength(1);
    });
  });

  describe('abandoned turns', () => {
    it('retries a turn under one job id and never queues it twice', async () => {
      const queued: number[] = [];
      server.onPush = (key, raw) => {
        if (key !== QUEUE) return;
        jobs.push(JSON.parse(raw) as SwarmAgentJobPayload);
        queued.push(server.list(QUEUE).length);
      };
      const coord = coordinator({
        timeout: 5,
        retry: { maxRetries: 2, backoff: 'constant', initialDelay: 1 },
      });

      await expect(coord.runAgent('worker', 'go')).rejects.toThrow(
        "Job timeout for agent 'worker' after 5ms"
      );

      expect(new Set(jobs.map((job) => job.jobId)).size).toBe(1);
      expect(queued).toEqual([1, 1, 1]);
      expect(server.list(QUEUE)).toEqual([]);
      expect(cancelledIds(coord)).toEqual([]);
    });

    it('cancels a turn a worker took but never answered', async () => {
      onJob(() => {});
      const coord = coordinator({ timeout: 5, cleanupAfter: 50 });

      await expect(coord.runAgent('worker', 'go')).rejects.toThrow('Job timeout');

      expect(cancelledIds(coord)).toEqual([jobs[0].jobId]);
      expect(server.expirations.get(jobs[0].stateKeys.cancelled!)).toBe(50);
    });

    it('takes the turn off the queue and cancels it when the run is aborted', async () => {
      const coord = coordinator();
      const running = coord.runAgent('worker', 'go').catch((e: Error) => e.message);
      await redisIdle();
      expect(server.list(QUEUE)).toHaveLength(1);

      coord.abort();

      expect(await running).toContain('aborted');
      expect(server.list(QUEUE)).toEqual([]);
      expect(cancelledIds(coord)).toEqual([jobs[0].jobId]);
    });

    it('takes the turns still waiting off the queue on close', async () => {
      const coord = coordinator();
      const running = coord.runAgent('worker', 'go').catch((e: Error) => e.message);
      await redisIdle();

      await coord.close();

      expect(await running).toBe('Distributed swarm coordinator closed');
      expect(server.list(QUEUE)).toEqual([]);
      expect(cancelledIds(coord)).toEqual([jobs[0].jobId]);
    });

    it('fails the waiting turns on reset', async () => {
      const coord = coordinator();
      const running = coord.runAgent('worker', 'go').catch((e: Error) => e.message);
      await redisIdle();

      await coord.reset();

      expect(await running).toBe('Swarm was reset');
    });
  });

  describe('results kept by workers', () => {
    it('reads the result a worker kept when the published one never came', async () => {
      onJob((job) => keep(job, { output: 'kept' }));

      expect((await coordinator({ timeout: 5 }).runAgent('worker', 'go')).output).toBe('kept');
    });

    it.each([
      ['its subscriber', 1],
      ['its connection', 0],
    ])('reads the kept results of waiting turns once %s is back', async (_name, fromEnd) => {
      onJob((job) => keep(job, { output: 'kept' }));
      const coord = coordinator();
      const running = coord.runAgent('worker', 'go');
      await redisIdle();

      const own = server.clients.filter((client) => client.listenerCount('ready') > 0);
      expect(own).toHaveLength(2);
      own[fromEnd].emit('ready');

      expect((await running).output).toBe('kept');
    });

    it.each([
      ['a quarter of the timeout', 1000, 250],
      ['100 ms for a short timeout', 300, 100],
      ['5 s for a long one', 600_000, 5000],
    ])('looks for kept results every %s', async (_name, timeout, interval) => {
      vi.useFakeTimers();
      onJob(() => {});
      let output: string | undefined;
      void coordinator({ timeout })
        .runAgent('worker', 'go')
        .then((result) => (output = result.output));
      await vi.advanceTimersByTimeAsync(0);
      keep(jobs[0], { output: 'kept' });

      await vi.advanceTimersByTimeAsync(interval - 1);
      expect(output).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);

      expect(output).toBe('kept');
    });

    it('times a turn out when what is kept under its result key is not a result', async () => {
      onJob((job) => server.strings.set(job.stateKeys.result!, 'not json'));

      await expect(coordinator({ timeout: 5 }).runAgent('worker', 'go')).rejects.toThrow(
        'Job timeout'
      );
    });

    it('times a turn out when Redis cannot say whether a result is kept', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      onJob((job) => {
        keep(job);
        server.failing.set('get', Infinity);
      });

      await expect(coordinator({ timeout: 5 }).runAgent('worker', 'go')).rejects.toThrow(
        'Job timeout'
      );
    });
  });

  describe('lifecycle', () => {
    it.each([
      ['an hour after close by default', undefined, 3_600_000],
      ['cleanupAfter ms after close', 60_000, 60_000],
    ])('expires the state of the swarm %s', async (_name, cleanupAfter, ttl) => {
      answer();
      server.strings.set('swarm:{other}:events', 'x');
      const coord = coordinator({ cleanupAfter });
      await coord.runAgent('worker', 'go');

      await coord.close();

      const own = server.keys().filter((key) => key.startsWith(`swarm:{${coord.getSwarmId()}}:`));
      expect(own).toContain(`swarm:{${coord.getSwarmId()}}:events`);
      expect(Object.fromEntries(server.expirations)).toEqual(
        Object.fromEntries(own.map((key) => [key, ttl]))
      );
      expect(server.clients.every((client) => client.status === 'end')).toBe(true);
      expect(server.commands.filter((command) => command === 'quit')).toHaveLength(
        server.clients.length
      );
    });

    it('works as a local swarm state before it connects, and refuses to connect once closed', async () => {
      const coord = coordinator();
      const heard = vi.fn();
      coord.events.on('swarm:start', heard);
      expect(coord.blackboard.has('anything')).toBe(false);
      expect(coord.messageBus.getAllMessages()).toEqual([]);

      await coord.close();
      expect(server.commands).toEqual([]);
      expect(server.clients.every((client) => client.status === 'end')).toBe(true);

      await expect(coord.initialize()).rejects.toThrow(
        'Distributed swarm coordinator has been closed'
      );
      await expect(coord.runAgent('worker', 'go')).rejects.toThrow();
      expect(jobs).toEqual([]);
    });

    it('connects again after a failed connection', async () => {
      answer();
      server.failing.set('psubscribe', 1);
      const coord = coordinator();

      await expect(coord.initialize()).rejects.toThrow('redis cannot psubscribe');

      expect((await coord.runAgent('worker', 'go')).output).toBe('worker done');
    });

    it('starts no recovery when it is closed while it connects', async () => {
      const coord = coordinator();

      const connecting = coord.initialize();
      await coord.close();
      await connecting;

      expect(server.clients.every((client) => client.listenerCount('ready') === 0)).toBe(true);
    });
  });
});
