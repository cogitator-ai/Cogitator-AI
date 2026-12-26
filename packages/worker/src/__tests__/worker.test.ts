import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Job } from 'bullmq';
import { CogitatorError, ErrorCode } from '@cogitator-ai/types';
import { InMemoryCheckpointStore } from '@cogitator-ai/workflows';
import type {
  JobExecutionOptions,
  JobPayload,
  JobResult,
  WorkerConfig,
  WorkerRuntime,
} from '../types';
import { WorkerPool, type WorkerPoolEvents } from '../worker';

type Processor = (job: Job<JobPayload>, token?: string, signal?: AbortSignal) => Promise<JobResult>;

const mocks = vi.hoisted(() => {
  class MockWorker {
    static instances: MockWorker[] = [];
    handlers = new Map<string, (...args: unknown[]) => void>();
    close = vi.fn<(force?: boolean) => Promise<void>>().mockResolvedValue(undefined);
    cancelAllJobs = vi.fn();
    constructor(
      readonly name: string,
      readonly processor: Processor,
      readonly options: Record<string, unknown>
    ) {
      MockWorker.instances.push(this);
    }
    on(event: string, handler: (...args: unknown[]) => void): this {
      this.handlers.set(event, handler);
      return this;
    }
  }
  class MockRedis {
    static instances: MockRedis[] = [];
    status = 'wait';
    quit = vi.fn().mockResolvedValue('OK');
    disconnect = vi.fn(() => void (this.status = 'end'));
    get = vi.fn().mockResolvedValue(null);
    set = vi.fn().mockResolvedValue('OK');
    zadd = vi.fn().mockResolvedValue(1);
    zrange = vi.fn().mockResolvedValue([]);
    zrangebyscore = vi.fn().mockResolvedValue([]);
    expire = vi.fn().mockResolvedValue(1);
    readonly args: unknown[];
    constructor(...args: unknown[]) {
      this.args = args;
      MockRedis.instances.push(this);
    }
  }
  class UnrecoverableError extends Error {}
  class DelayedError extends Error {}
  const processor = () => vi.fn<(...args: unknown[]) => Promise<unknown>>();
  return {
    MockWorker,
    MockRedis,
    UnrecoverableError,
    DelayedError,
    agent: processor(),
    workflow: processor(),
    forget: processor(),
    swarm: processor(),
    'swarm-agent': processor(),
  };
});

vi.mock('bullmq', () => ({
  Worker: mocks.MockWorker,
  UnrecoverableError: mocks.UnrecoverableError,
  DelayedError: mocks.DelayedError,
}));
vi.mock('ioredis', () => ({ Redis: mocks.MockRedis, Cluster: mocks.MockRedis }));
vi.mock('../processors/agent.js', () => ({ processAgentJob: mocks.agent }));
vi.mock('../processors/workflow.js', () => ({
  processWorkflowJob: mocks.workflow,
  forgetWorkflowRun: mocks.forget,
}));
vi.mock('../processors/swarm.js', () => ({ processSwarmJob: mocks.swarm }));
vi.mock('../processors/swarm-agent.js', () => ({ processSwarmAgentJob: mocks['swarm-agent'] }));

const workers = mocks.MockWorker.instances;
const connections = mocks.MockRedis.instances;

const jobOf = (type: JobPayload['type'], overrides: object = {}) =>
  ({
    id: 'job_1',
    data: { type, jobId: 'job_1' },
    attemptsMade: 0,
    opts: { attempts: 3 },
    ...overrides,
  }) as unknown as Job<JobPayload>;

describe('WorkerPool', () => {
  const pools: WorkerPool[] = [];
  const start = async (config: Partial<WorkerConfig> = {}, events?: WorkerPoolEvents) => {
    const pool = new WorkerPool({ redis: { host: 'redis.local', port: 6380 }, ...config }, events);
    pools.push(pool);
    await pool.start();
    return pool;
  };
  const emit = (event: string, ...args: unknown[]) => workers[0].handlers.get(event)!(...args);
  const exposition = async (pool: WorkerPool) =>
    pool.metrics.format(
      await pool.getMetrics({
        waiting: 0,
        active: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
        depth: 0,
      })
    );

  beforeEach(() => {
    vi.resetAllMocks();
    workers.length = 0;
    connections.length = 0;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(pools.splice(0).map((pool) => pool.forceStop()));
  });

  it('starts its workers once, on connections that wait for Redis as long as it takes', async () => {
    const pool = await start({ workerCount: 2, name: 'mine', concurrency: 9, lockDuration: 5 });
    await pool.start();

    expect(pool.isPoolRunning()).toBe(true);
    expect(pool.getWorkerCount()).toBe(2);
    expect(workers.map((worker) => worker.name)).toEqual(['mine', 'mine']);
    expect(workers[1].options).toMatchObject({
      connection: { host: 'redis.local', port: 6380, maxRetriesPerRequest: null },
      prefix: 'cogitator',
      concurrency: 9,
      lockDuration: 5,
      stalledInterval: 30_000,
    });
    expect(await exposition(pool)).toContain('cogitator_workers_total 2');
  });

  it('connects one worker to every cluster node by default and leaves the cluster on stop', async () => {
    const nodes = [
      { host: 'n1', port: 7000 },
      { host: 'n2', port: 7001 },
    ];
    const pool = await start({ redis: { cluster: { nodes }, password: 'pw' } });

    expect(workers).toHaveLength(1);
    expect(workers[0]).toMatchObject({
      name: 'cogitator-jobs',
      options: { connection: connections[0], prefix: '{cogitator}', concurrency: 5 },
    });
    expect(connections[0].args).toMatchObject([
      nodes,
      { redisOptions: { password: 'pw', maxRetriesPerRequest: null } },
    ]);

    await pool.stop();
    expect(connections[0].disconnect).toHaveBeenCalledTimes(1);
  });

  it('waits for the running jobs before stop() lets go of its connections', async () => {
    const pool = await start();
    await workers[0].processor(jobOf('swarm-agent'));
    let finish!: () => void;
    workers[0].close.mockReturnValue(new Promise((resolve) => (finish = resolve)));

    let stopped = false;
    const stopping = pool.stop().then(() => (stopped = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(pool.isPoolRunning()).toBe(false);
    expect(stopped).toBe(false);
    expect(connections[0].quit).not.toHaveBeenCalled();

    finish();
    await stopping;
    expect(workers[0].cancelAllJobs).not.toHaveBeenCalled();
    expect(connections[0].quit).toHaveBeenCalledTimes(1);

    await pool.stop();
    expect(workers[0].close.mock.calls).toEqual([[]]);
  });

  it.each(['agent', 'workflow', 'swarm', 'swarm-agent'] as const)(
    'runs %s jobs with its own runtime and says when one starts',
    async (type) => {
      const onJobStarted = vi.fn();
      const tools = [{ name: 'search' }] as unknown as WorkerConfig['tools'];
      const checkpoints = new InMemoryCheckpointStore();
      await start({ tools, checkpoints }, { onJobStarted });
      const answer = { type, output: 'done' };
      mocks[type].mockResolvedValue(answer);
      const job = jobOf(type);
      const { signal } = new AbortController();

      expect(await workers[0].processor(job, 'token', signal)).toBe(answer);
      const [payload, runtime, execution] = mocks[type].mock.calls[0];
      expect(payload).toBe(job.data);
      expect(runtime).toMatchObject({ tools, ...(type === 'workflow' && { checkpoints }) });
      expect(type === 'swarm-agent' ? runtime : execution).toMatchObject({ signal });
      expect(onJobStarted.mock.calls).toEqual([['job_1', type]]);
    }
  );

  it('hands the error of a failed job on as it is, so the queue tries it again', async () => {
    await start();
    const error = new Error('model down');
    mocks.agent.mockRejectedValue(error);
    const failure = workers[0].processor(jobOf('agent'), 'token', new AbortController().signal);
    await expect(failure).rejects.toBe(error);
  });

  it.each([
    ['not needed', 'Job cancelled: not needed'],
    [new Error('user left'), 'Job cancelled: user left'],
    ['', 'Job cancelled: aborted'],
  ])('fails a job cancelled with %j for good, saying why', async (reason, message) => {
    await start();
    mocks.agent.mockRejectedValue(new Error('request aborted'));
    const failure = workers[0].processor(jobOf('agent'), 'token', AbortSignal.abort(reason));
    await expect(failure).rejects.toThrow(message);
    await expect(failure).rejects.toBeInstanceOf(mocks.UnrecoverableError);
  });

  it('refuses a job of a kind it does not know', async () => {
    await start();
    await expect(workers[0].processor(jobOf('mystery' as 'agent'))).rejects.toThrow(
      'Unknown job type: mystery'
    );
  });

  it('publishes swarm turns over one connection, a failure only on the last attempt', async () => {
    await start();
    for (const attempt of [
      { attemptsMade: 0 },
      { attemptsMade: 2 },
      { attemptsMade: 0, opts: {} },
    ]) {
      await workers[0].processor(jobOf('swarm-agent', attempt));
    }
    const options = mocks['swarm-agent'].mock.calls.map(([, given]) => given);
    expect(options).toMatchObject([
      { isFinalAttempt: false, publisher: connections[0] },
      { isFinalAttempt: true, publisher: connections[0] },
      { isFinalAttempt: true, publisher: connections[0] },
    ]);
    expect(connections).toHaveLength(1);
    expect(connections[0].args).toEqual([{ host: 'redis.local', port: 6380 }]);
  });

  it('tells a workflow job whether an attempt follows its failure', async () => {
    await start({ checkpoints: new InMemoryCheckpointStore() });
    const follows = async (attempt: object, error: Error = new Error('down')) => {
      await workers[0].processor(jobOf('workflow', attempt));
      const execution = mocks.workflow.mock.lastCall![2] as JobExecutionOptions;
      return execution.willRetry!(error);
    };
    expect(await follows({ attemptsMade: 1 })).toBe(true);
    expect(await follows({ attemptsMade: 2 })).toBe(false);
    expect(await follows({ opts: {} })).toBe(false);
    expect(await follows({}, new mocks.UnrecoverableError('cancelled'))).toBe(false);
  });

  it('puts off a durable agent job only while another worker holds its run', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    await start({ durable: true });
    const leased = (details?: Record<string, unknown>) =>
      new CogitatorError({ message: 'held', code: ErrorCode.RUN_LEASED, details });
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    const attempt = (type: JobPayload['type'], error: Error) => {
      mocks[type].mockRejectedValueOnce(error);
      return workers[0].processor(jobOf(type, { moveToDelayed }), 'token');
    };

    await expect(attempt('agent', leased({ expiresAt: 1_060_000 }))).rejects.toBeInstanceOf(
      mocks.DelayedError
    );
    await expect(attempt('agent', leased())).rejects.toBeInstanceOf(mocks.DelayedError);
    expect(moveToDelayed.mock.calls).toEqual([
      [1_060_250, 'token'],
      [1_005_000, 'token'],
    ]);

    const down = new CogitatorError({ message: 'down', code: ErrorCode.LLM_UNAVAILABLE });
    await expect(attempt('agent', down)).rejects.toBe(down);
    await expect(attempt('agent', new Error('bug'))).rejects.toThrow('bug');
    const elsewhere = leased();
    await expect(attempt('workflow', elsewhere)).rejects.toBe(elsewhere);
    expect(moveToDelayed).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{}, 'cogitator:cogitator-jobs', 7 * 24 * 60 * 60],
    [{ name: 'mine', checkpointTtl: 60 }, 'cogitator:mine', 60],
  ])(
    'keeps checkpoints and durable runs in its Redis under its name: %j',
    async (config, prefix, ttl) => {
      await start({ ...config, durable: true });
      await workers[0].processor(jobOf('workflow'));
      const { checkpoints } = mocks.workflow.mock.lastCall![1] as WorkerRuntime;
      await checkpoints!.save({
        id: 'cp',
        workflowId: 'w',
        workflowName: 'orders',
        state: {},
        completedNodes: [],
        nodeResults: {},
        timestamp: 1,
      });
      const [key] = connections[0].set.mock.calls[0];
      expect(key).toMatch(new RegExp(`^${prefix}:workflow-checkpoints:`));
      expect(connections[0].expire).toHaveBeenCalledWith(key, ttl);

      await workers[0].processor(jobOf('agent'));
      const { cogitator } = mocks.agent.mock.lastCall![1] as WorkerRuntime;
      connections[0].zrange.mockClear();
      await cogitator!.durableRuns();
      expect(connections[0].zrange.mock.calls[0][0]).toMatch(
        new RegExp(`^${prefix}:durable-runs:`)
      );
      expect(connections).toHaveLength(1);
    }
  );

  it('counts what a completed job took and used, and hands its result on', async () => {
    const onJobCompleted = vi.fn();
    const pool = await start({}, { onJobCompleted });
    const result = { type: 'agent', usage: { inputTokens: 8, totalTokens: 10, cost: 0.5 } };
    emit(
      'completed',
      { id: 'j', data: { type: 'agent', jobId: 'j' }, processedOn: 1000, finishedOn: 3500 },
      result
    );
    emit('completed', { data: { type: 'swarm', jobId: 'no-times' } }, { type: 'swarm' });

    expect(onJobCompleted.mock.calls).toEqual([
      ['j', result],
      ['no-times', { type: 'swarm' }],
    ]);
    const output = await exposition(pool);
    expect(output).toContain('cogitator_job_duration_seconds_sum 2.5');
    expect(output).toContain('cogitator_job_duration_seconds_count 1');
    expect(output).toContain('cogitator_jobs_by_type_total{type="agent"} 1');
    expect(output).toContain('cogitator_job_tokens_total{type="agent"} 10');
    expect(output).not.toContain('type="swarm"');
  });

  it('counts a failed job, and lets its checkpoint go, once its last attempt failed', async () => {
    const onJobFailed = vi.fn();
    const checkpoints = new InMemoryCheckpointStore();
    const pool = await start({ checkpoints }, { onJobFailed });
    mocks.forget.mockResolvedValue(undefined);
    const data = { jobId: 'job_1', type: 'workflow', runId: 'run_1' };
    const error = new Error('Job failed');

    emit('failed', { id: 'job_1', data }, error);
    expect(mocks.forget).not.toHaveBeenCalled();
    expect(await exposition(pool)).not.toContain('cogitator_jobs_failed_total');

    emit('failed', { id: 'job_1', data, finishedOn: 2000 }, error);
    emit('failed', { data: { jobId: 'job_2', type: 'agent' }, finishedOn: 2000 }, error);
    emit('failed', undefined, error);

    expect(mocks.forget.mock.calls).toEqual([[data, checkpoints]]);
    expect(onJobFailed.mock.calls).toEqual([
      ['job_1', error],
      ['job_1', error],
      ['job_2', error],
    ]);
    const output = await exposition(pool);
    expect(output).toContain('cogitator_jobs_failed_total{type="workflow"} 1');
    expect(output).toContain('cogitator_jobs_failed_total{type="agent"} 1');
  });

  it('reports what goes wrong outside of jobs', async () => {
    const onWorkerError = vi.fn();
    await start({ checkpoints: new InMemoryCheckpointStore() }, { onWorkerError });
    const error = new Error('connection lost');
    emit('error', error);
    expect(onWorkerError).toHaveBeenCalledWith(error);

    mocks.forget.mockRejectedValue(error);
    emit('failed', { data: { jobId: 'w', type: 'workflow' }, finishedOn: 1 }, new Error('x'));
    await vi.waitFor(() => expect(onWorkerError).toHaveBeenCalledTimes(2));
    expect(onWorkerError.mock.lastCall![0]).toMatchObject({
      message: 'Could not delete the checkpoint of workflow job w',
      cause: error,
    });
  });
});
