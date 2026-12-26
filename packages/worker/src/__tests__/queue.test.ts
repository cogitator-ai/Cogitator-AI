import { describe, it, expect, vi, beforeEach } from 'vitest';
import { JobQueue } from '../queue';
import type { JobPayload, QueueConfig, SerializedAgent } from '../types';

interface Held {
  id: string;
  data: JobPayload;
  options: Record<string, unknown>;
  getState: () => Promise<string>;
}

const { FakeQueue } = vi.hoisted(() => {
  /** Holds jobs by id the way BullMQ does: an id it holds already adds nothing */
  class FakeQueue {
    static last: FakeQueue;
    readonly jobs = new Map<string, Held>();
    adds = 0;
    closed = false;
    counts: Record<string, number> = {};
    constructor(
      readonly name: string,
      readonly options: Record<string, unknown>
    ) {
      FakeQueue.last = this;
    }
    async add(name: string, data: JobPayload, options: { jobId: string }) {
      this.adds++;
      const job: Held = { id: options.jobId, data, options, getState: async () => `${name} held` };
      if (!this.jobs.has(job.id)) this.jobs.set(job.id, job);
      return job;
    }
    async getJob(id: string) {
      return this.jobs.get(id);
    }
    async getJobCounts(...states: string[]) {
      return Object.fromEntries(
        states.filter((s) => s in this.counts).map((s) => [s, this.counts[s]])
      );
    }
    async close() {
      this.closed = true;
    }
    async getWorkersCount() {
      return 4;
    }
  }
  return { FakeQueue };
});

vi.mock('bullmq', () => ({ Queue: FakeQueue }));

const agent: SerializedAgent = {
  name: 'TestAgent',
  instructions: 'Test instructions',
  model: 'gpt-4',
  provider: 'openai',
  tools: [],
};
const workflow = { id: 'w', name: 'W', nodes: [], edges: [] };
const swarm = { topology: 'collaborative' as const, agents: [] };

let queue: JobQueue;
const open = (config: Partial<QueueConfig> = {}) =>
  new JobQueue({ redis: { host: 'localhost', port: 6379 }, ...config });

beforeEach(() => {
  queue = open();
});

describe('the options of the queue', () => {
  it('are three attempts backing off from a second, unless configured', () => {
    expect(FakeQueue.last.name).toBe('cogitator-jobs');
    expect(FakeQueue.last.options).toMatchObject({
      prefix: 'cogitator',
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    });

    const defaultJobOptions = {
      attempts: 1,
      backoff: { type: 'fixed' as const, delay: 5 },
      removeOnComplete: 0,
      removeOnFail: false,
    };
    open({ name: 'mine', defaultJobOptions });
    expect(FakeQueue.last.name).toBe('mine');
    expect(FakeQueue.last.options.defaultJobOptions).toEqual(defaultJobOptions);
  });
});

describe('adding jobs', () => {
  const metadata = { tenant: 'acme' };
  const common = { metadata, priority: 1, delay: 5000, jobId: 'mine' };

  it('puts all a worker needs into the payload', async () => {
    const jobs = [
      await queue.addAgentJob(agent, 'Hello', {
        ...common,
        jobId: 'agent-job',
        threadId: 't1',
        userId: 'alice',
      }),
      await queue.addWorkflowJob(workflow, { key: 'value' }, { ...common, runId: 'run-1' }),
      await queue.addSwarmJob(swarm, 'Task', { ...common, jobId: 'swarm-job' }),
    ];

    expect(jobs.map((job) => job.data)).toEqual([
      {
        type: 'agent',
        jobId: 'agent-job',
        agentConfig: agent,
        input: 'Hello',
        threadId: 't1',
        userId: 'alice',
        metadata,
      },
      {
        type: 'workflow',
        jobId: 'mine',
        workflowConfig: workflow,
        input: { key: 'value' },
        runId: 'run-1',
        metadata,
      },
      { type: 'swarm', jobId: 'swarm-job', swarmConfig: swarm, input: 'Task', metadata },
    ]);
    expect((jobs[1] as unknown as Held).options).toEqual({
      jobId: 'mine',
      priority: 1,
      delay: 5000,
    });
  });

  it('gives every job ids of its own when none are given', async () => {
    const [first, second] = [
      await queue.addAgentJob(agent, 'Hello'),
      await queue.addAgentJob(agent, 'Hello'),
    ];
    expect(first.data.jobId).toBe(first.id);
    expect(new Set([first.id, second.id, first.data.threadId, second.data.threadId]).size).toBe(4);
    const runs = [
      await queue.addWorkflowJob(workflow, {}),
      await queue.addWorkflowJob(workflow, {}),
    ];
    expect(new Set(runs.flatMap((job) => [job.id, job.data.runId])).size).toBe(4);
    const turns = [
      await queue.addSwarmJob(swarm, 'Task'),
      await queue.addSwarmJob(swarm, 'Task'),
      await queue.addSwarmAgentJob('s', 'a', agent, 'Task'),
      await queue.addSwarmAgentJob('s', 'a', agent, 'Task'),
    ];
    expect(new Set(turns.map((job) => job.data.jobId)).size).toBe(4);
    for (const job of turns) expect(job.data.jobId).toEqual(expect.any(String));
  });

  it('gives back the job it holds for an id added again', async () => {
    const first = await queue.addAgentJob(agent, 'Hello', { jobId: 'order-42' });
    const again = await queue.addAgentJob(agent, 'Hello again', { jobId: 'order-42' });
    expect(again).toBe(first);
    expect(again.data.input).toBe('Hello');
  });

  it('gives back the job it adds when the queue no longer holds it', async () => {
    FakeQueue.last.getJob = async () => undefined;
    const added = await queue.addAgentJob(agent, 'Hello', { jobId: 'order-7' });
    expect(added.id).toBe('order-7');
  });

  it('refuses an id the queue holds as another kind of job', async () => {
    await queue.addAgentJob(agent, 'Hello', { jobId: 'x' });
    await expect(queue.addWorkflowJob(workflow, {}, { jobId: 'x' })).rejects.toThrow(
      "holds job 'x' as an agent job, not as a workflow job"
    );
    await expect(
      queue.resumeAgentJob(agent, { status: 'paused', threadId: 't' }, { jobId: 'x' })
    ).rejects.toThrow('not as a resumed agent job');
  });

  it.each([
    ['', 'must be a non-empty string'],
    ['a:b', "without ':'"],
    ['42', 'must not be an integer'],
    ['meta', 'a key the queue keeps for itself'],
    ['stalled-check', 'a key the queue keeps for itself'],
    ['id', 'a key the queue keeps for itself'],
    ['events', 'a key the queue keeps for itself'],
  ])('refuses the job id %j, whatever the job', async (jobId, message) => {
    const adds = [
      queue.addAgentJob(agent, 'Hello', { jobId }),
      queue.addWorkflowJob(workflow, {}, { jobId }),
      queue.addSwarmJob(swarm, 'Task', { jobId }),
      queue.addSwarmAgentJob('s', 'a', agent, 'Task', { jobId }),
      queue.resumeAgentJob(agent, { status: 'paused', threadId: 't' }, { jobId }),
    ];
    for (const added of adds) await expect(added).rejects.toThrow(message);
    expect(FakeQueue.last.adds).toBe(0);
  });
});

describe('addSwarmAgentJob', () => {
  const add = (options?: Parameters<JobQueue['addSwarmAgentJob']>[4]) =>
    queue.addSwarmAgentJob('swarm_123', 'agent1', agent, 'Task', { jobId: 'turn-1', ...options });

  it('names state keys of the swarm under its hash tag, with a result key for the job', async () => {
    const { data } = await add({
      context: { topic: 'x' },
      runOptions: { threadId: 't', timeout: 1 },
      timeout: 500,
      resultTtl: 8_999.5,
    });
    expect(data).toEqual({
      type: 'swarm-agent',
      jobId: 'turn-1',
      swarmId: 'swarm_123',
      agentName: 'agent1',
      agentConfig: agent,
      input: 'Task',
      context: { topic: 'x' },
      runOptions: { threadId: 't', timeout: 500 },
      stateKeys: {
        blackboard: 'swarm:{swarm_123}:blackboard',
        messages: 'swarm:{swarm_123}:messages',
        results: 'swarm:{swarm_123}:results',
        result: 'swarm:{swarm_123}:result:turn-1',
      },
      resultTtl: 9_000,
    });
  });

  it('takes the keys or the key prefix of the swarm it is given', async () => {
    const stateKeys = { blackboard: 'c:b', messages: 'c:m', results: 'c:r' };
    expect((await add({ stateKeys })).data.stateKeys).toEqual(stateKeys);
    const other = await add({ jobId: 'turn-2', keyPrefix: 'mine' });
    expect(other.data.stateKeys.results).toBe('mine:{swarm_123}:results');
    expect(other.data.runOptions).toBeUndefined();
    expect(other.data).not.toHaveProperty('resultTtl');
  });

  it.each([0, -5, Number.NaN, Infinity])('refuses a result ttl of %s ms', async (resultTtl) => {
    await expect(add({ resultTtl })).rejects.toThrow('resultTtl must be a positive');
    expect(FakeQueue.last.adds).toBe(0);
  });
});

it('closes the cluster connection it opened, which BullMQ leaves open', async () => {
  queue = open({ redis: { cluster: { nodes: [{ host: 'localhost', port: 7000 }] } } });
  const { connection } = FakeQueue.last.options as { connection: { status: string } };
  expect(connection.status).toBe('wait');
  await queue.close();
  expect(FakeQueue.last.closed).toBe(true);
  expect(connection.status).toBe('end');
});

describe('reading the queue', () => {
  it('knows the state of the jobs it holds only', async () => {
    await queue.addAgentJob(agent, 'Hello', { jobId: 'held' });
    expect(await queue.getJobState('held')).toBe('agent held');
    expect(await queue.getJobState('gone')).toBe('unknown');
  });

  it('counts jobs added with a priority as waiting, and delayed ones toward the depth', async () => {
    FakeQueue.last.counts = {
      waiting: 5,
      prioritized: 2,
      active: 3,
      completed: 100,
      failed: 4,
      delayed: 1,
    };
    expect(await queue.getMetrics()).toEqual({
      waiting: 7,
      active: 3,
      completed: 100,
      failed: 4,
      delayed: 1,
      depth: 8,
      workerCount: 4,
    });

    FakeQueue.last.counts = {};
    expect(await queue.getMetrics()).toMatchObject({ waiting: 0, active: 0, depth: 0 });
  });
});
