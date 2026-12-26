import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  type InMemoryRunStore,
  createInMemoryRunStore,
  PriorityQueue,
  type JobScheduler,
  createJobScheduler,
  type DefaultWorkflowManager,
  createWorkflowManager,
  type WorkflowManagerConfig,
} from '../manager/index';
import { WorkflowBuilder } from '../builder';
import { InMemoryCheckpointStore } from '../checkpoint';
import { createMetricsCollector } from '../observability/metrics';
import type { ExtendedNodeContext } from '../nodes/base';
import type { Cogitator } from '@cogitator-ai/core';
import type { NodeFn, WorkflowRun, WorkflowState } from '@cogitator-ai/types';

interface TestState extends WorkflowState {
  value: number;
  steps: string[];
}

const mockCogitator = {} as Cogitator;

const single = (name: string, node: NodeFn<TestState> = async () => ({ state: { value: 1 } })) =>
  new WorkflowBuilder<TestState>(name)
    .initialState({ value: 0, steps: [] })
    .addNode('step', node)
    .build();

describe('PriorityQueue', () => {
  const queued = (...items: [runId: string, scheduledFor: number, priority: number][]) => {
    const queue = new PriorityQueue();
    for (const [runId, scheduledFor, priority] of items) {
      queue.enqueue({ runId, workflowName: 'wf', scheduledFor, priority });
    }
    return queue;
  };
  const drain = (queue: PriorityQueue) => {
    const order: string[] = [];
    for (let item = queue.dequeue(); item; item = queue.dequeue()) order.push(item.runId);
    return order;
  };

  it('hands out items by time, then by priority number, also after one is removed', () => {
    const items: [string, number, number][] = [
      ['f', 30, 0],
      ['c', 10, 9],
      ['e', 20, 7],
      ['a', 10, 1],
      ['g', 40, 0],
      ['d', 20, 2],
      ['b', 10, 5],
    ];
    expect(drain(queued(...items))).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);

    for (const [removed] of items) {
      const queue = queued(...items);
      expect(queue.remove(removed)).toBe(true);
      expect(queue.remove(removed)).toBe(false);
      expect(drain(queue)).toEqual(
        ['a', 'b', 'c', 'd', 'e', 'f', 'g'].filter((id) => id !== removed)
      );
    }
  });

  it('takes out what is due and leaves the rest', () => {
    const queue = queued(['future', 101, 0], ['now', 100, 0], ['past', 50, 0]);

    expect(queue.getReady(100).map((item) => item.runId)).toEqual(['past', 'now']);
    expect(queue.peek()?.runId).toBe('future');
    expect(queue.size()).toBe(1);
  });
});

describe('JobScheduler', () => {
  let scheduler: JobScheduler;
  let store: InMemoryRunStore;
  let ready: string[];
  const workflow = single('job');

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:30Z') });
    store = createInMemoryRunStore();
    ready = [];
    scheduler = createJobScheduler({
      runStore: store,
      maxConcurrency: 2,
      pollInterval: 10,
      onRunReady: (runId) => ready.push(runId),
    });
    scheduler.start();
  });

  afterEach(() => {
    scheduler.dispose();
    vi.useRealTimers();
  });

  it('stores a run with its options and starts it once it is due', async () => {
    const at = Date.now() + 100;
    const runId = await scheduler.scheduleRun(workflow, {
      at,
      input: { value: 7 },
      priority: 3,
      tags: ['eu'],
      triggerId: 'cron:1',
      timeout: 50,
      maxRetries: 2,
      baggage: { tenant: 'a' },
    });

    expect(await store.get(runId)).toMatchObject({
      workflowName: 'job',
      status: 'scheduled',
      scheduledFor: at,
      state: { value: 7 },
      input: { value: 7 },
      priority: 3,
      tags: ['eu'],
      triggerId: 'cron:1',
      metadata: { timeout: 50, maxRetries: 2, baggage: { tenant: 'a' } },
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(ready).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toEqual([runId]);
  });

  it('schedules a run at the next occurrence of a cron expression in its time zone', async () => {
    const runId = await scheduler.scheduleRun(workflow, {
      cron: '0 9 * * *',
      timezone: 'America/New_York',
    });

    expect((await store.get(runId))?.scheduledFor).toBe(Date.parse('2026-01-01T14:00:00Z'));
    await expect(scheduler.scheduleRun(workflow, { cron: 'nope' })).rejects.toThrow('Invalid cron');
  });

  it('starts no more runs at once than maxConcurrency', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await scheduler.scheduleRun(workflow, { priority: i }));

    await vi.advanceTimersByTimeAsync(50);
    expect(ready).toEqual(ids.slice(0, 2));

    scheduler.runCompleted(ids[0]);
    await vi.advanceTimersByTimeAsync(50);
    expect(ready).toEqual(ids.slice(0, 3));
    expect(scheduler.getQueueSize()).toBe(1);
  });

  it('never starts a run cancelled before it was due, and cancels no other kind', async () => {
    const runId = await scheduler.scheduleRun(workflow, { at: Date.now() + 100 });

    expect(await scheduler.cancelRun(runId, 'not needed')).toBe(true);
    expect(await store.get(runId)).toMatchObject({
      status: 'cancelled',
      completedAt: Date.now(),
      error: { name: 'CancelError', message: 'not needed' },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(ready).toEqual([]);

    await store.update(runId, { status: 'running' });
    expect(await scheduler.cancelRun(runId)).toBe(false);
    expect(await scheduler.cancelRun('gone')).toBe(false);
  });

  it('starts nothing while stopped and takes nothing once disposed', async () => {
    const runId = await scheduler.scheduleRun(workflow, { at: Date.now() + 10 });
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(ready).toEqual([]);

    scheduler.start();
    expect(ready).toEqual([runId]);

    scheduler.dispose();
    await expect(scheduler.scheduleRun(workflow)).rejects.toThrow('disposed');
  });

  it('reports a cron job that could not store its run and keeps the job', async () => {
    const onError = vi.fn();
    scheduler.dispose();
    scheduler = createJobScheduler({
      runStore: store,
      onRunReady: (runId) => ready.push(runId),
      onError,
    });
    scheduler.start();
    const jobId = scheduler.registerCronJob(workflow, '* * * * *');
    vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk full'));

    await vi.advanceTimersByTimeAsync(30_000);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'disk full' }),
      jobId
    );
    await vi.advanceTimersByTimeAsync(62_000);
    expect(ready).toHaveLength(1);
  });
});

async function waitForRun(
  manager: DefaultWorkflowManager,
  workflowName: string,
  status: WorkflowRun['status']
): Promise<string> {
  return vi.waitFor(
    async () => {
      const [run] = await manager.listRuns({ workflowName, status });
      if (!run) throw new Error(`no ${status} run of ${workflowName}`);
      return run.id;
    },
    { interval: 1 }
  );
}

function untilRun(
  manager: DefaultWorkflowManager,
  runId: string,
  status: WorkflowRun['status']
): Promise<WorkflowRun> {
  return new Promise((resolve) => {
    const unsubscribe = manager.onRunStateChange((run) => {
      if (run.id === runId && run.status === status) {
        unsubscribe();
        resolve(run);
      }
    });
  });
}

const leftRun = (id: string, workflowName: string): WorkflowRun => ({
  id,
  workflowName,
  status: 'running',
  state: {},
  currentNodes: [],
  completedNodes: [],
  failedNodes: [],
  priority: 0,
  tags: [],
});

describe('Workflow Manager run lifecycle', () => {
  let manager: DefaultWorkflowManager;

  afterEach(() => {
    manager.dispose();
  });

  it('records a run with its options, its nodes and its result', async () => {
    const statuses: string[] = [];
    manager = createWorkflowManager({
      cogitator: mockCogitator,
      onRunStateChange: (run) => statuses.push(run.status),
    });
    const workflow = new WorkflowBuilder<TestState>('recorded')
      .initialState({ value: 0, steps: [] })
      .addNode('first', async (ctx) => ({ state: { value: ctx.state.value + 1 } }))
      .addNode('second', async (ctx) => ({ state: { value: ctx.state.value * 10 } }), {
        after: ['first'],
      })
      .build();

    const result = await manager.execute(
      workflow,
      { value: 4 },
      { priority: 2, tags: ['eu'], triggerId: 't', parentRunId: 'p', metadata: { by: 'ann' } }
    );

    expect(result.state.value).toBe(50);
    const [run] = await manager.listRuns({ workflowName: 'recorded' });
    expect(run).toMatchObject({
      status: 'completed',
      input: { value: 4 },
      output: { value: 50 },
      completedNodes: ['first', 'second'],
      currentNodes: [],
      failedNodes: [],
      priority: 2,
      tags: ['eu'],
      triggerId: 't',
      parentRunId: 'p',
      metadata: { by: 'ann' },
    });
    expect(run.completedAt).toBeGreaterThanOrEqual(run.startedAt!);
    expect(statuses).toEqual(['running', 'completed']);
    expect(await manager.getActiveCount()).toBe(0);
  });

  it('records a failed run with its error and the node that failed', async () => {
    manager = createWorkflowManager({ cogitator: mockCogitator });
    const result = await manager.execute(
      single('failing', async () => {
        throw new TypeError('Intentional failure');
      })
    );

    expect(result.error?.message).toBe('Intentional failure');
    const [run] = await manager.listRuns({ workflowName: 'failing' });
    expect(run).toMatchObject({
      status: 'failed',
      failedNodes: ['step'],
      currentNodes: [],
      error: { name: 'TypeError', message: 'Intentional failure' },
    });
  });

  it('refuses to pause without a checkpoint store to resume from', async () => {
    let release!: () => void;
    manager = createWorkflowManager({ cogitator: mockCogitator });
    const resultPromise = manager.execute(
      single('unpausable', () => new Promise((resolve) => (release = () => resolve({}))))
    );
    const runId = await waitForRun(manager, 'unpausable', 'running');
    await vi.waitFor(() => expect(release).toBeDefined());

    await expect(manager.pause(runId)).rejects.toThrow('no checkpointStore');
    expect((await manager.getStatus(runId))?.status).toBe('running');
    expect(await manager.getActiveCount()).toBe(1);

    release();
    await resultPromise;
  });

  it('refuses what does not fit the status of a run', async () => {
    manager = createWorkflowManager({
      cogitator: mockCogitator,
      checkpointStore: new InMemoryCheckpointStore(),
    });
    await manager.execute(single('done'));
    const [{ id }] = await manager.listRuns();

    await expect(manager.pause(id)).rejects.toThrow('Cannot pause run in status: completed');
    await expect(manager.resume(id)).rejects.toThrow('Cannot resume run in status: completed');
    await expect(manager.retry(id)).rejects.toThrow('Cannot retry run in status: completed');
    await manager.cancel(id, 'too late');
    expect((await manager.getStatus(id))?.status).toBe('completed');
    await expect(manager.cancel('gone')).rejects.toThrow('Run not found: gone');
  });

  function gatedWorkflow(name: string, calls: string[]) {
    let gateOpen = false;
    const workflow = new WorkflowBuilder<TestState>(name)
      .initialState({ value: 0, steps: [] })
      .addNode('a', async () => {
        calls.push('a');
        return { output: 'a-out' };
      })
      .addNode(
        'b',
        (ctx) => {
          calls.push('b');
          if (gateOpen) return Promise.resolve({ output: `b saw ${String(ctx.input)}` });
          const signal = (ctx as ExtendedNodeContext<TestState>).signal;
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
          });
        },
        { after: ['a'] }
      )
      .addNode(
        'c',
        async (ctx) => {
          calls.push('c');
          return { output: ctx.input, state: { value: 1 } };
        },
        { after: ['b'] }
      )
      .build();
    return { workflow, open: () => (gateOpen = true) };
  }

  it('keeps a paused run paused and resumes it from its last checkpoint', async () => {
    manager = createWorkflowManager({
      cogitator: mockCogitator,
      checkpointStore: new InMemoryCheckpointStore(),
    });
    const calls: string[] = [];
    const completed: string[] = [];
    const { workflow, open } = gatedWorkflow('pausable', calls);

    const resultPromise = manager.execute(workflow, undefined, {
      onNodeComplete: (node) => completed.push(node),
    });
    const runId = await waitForRun(manager, 'pausable', 'running');
    await vi.waitFor(() => expect(calls).toContain('b'));

    await manager.pause(runId);
    const result = await resultPromise;

    expect(result.error?.message).toBe(`Workflow run '${runId}' was paused`);
    const paused = await manager.getStatus(runId);
    expect(paused?.status).toBe('paused');
    expect(paused?.checkpointId).toBeDefined();

    open();
    const done = untilRun(manager, runId, 'completed');
    await manager.resume(runId);
    const finished = await done;

    expect(calls).toEqual(['a', 'b', 'b', 'c']);
    expect(completed).toEqual(['a', 'b', 'c']);
    expect(finished.state).toMatchObject({ value: 1 });
    expect(finished.output).toMatchObject({ value: 1 });
    expect(finished.completedNodes).toEqual(['a', 'b', 'c']);
  });

  it('refuses to resume a run whose paused nodes have not finished yet', async () => {
    let release!: () => void;
    manager = createWorkflowManager({
      cogitator: mockCogitator,
      checkpointStore: new InMemoryCheckpointStore(),
    });
    const running = manager.execute(
      single('stubborn', () => new Promise((resolve) => (release = () => resolve({}))))
    );
    const runId = await waitForRun(manager, 'stubborn', 'running');
    await vi.waitFor(() => expect(release).toBeDefined());
    const pausing = manager.pause(runId);
    await waitForRun(manager, 'stubborn', 'paused');

    await expect(manager.resume(runId)).rejects.toThrow('have not finished');
    release();
    await Promise.all([pausing, running]);
  });

  it('recovers a run a stopped process left from the newest checkpoint of that run', async () => {
    const calls: string[] = [];
    const { workflow, open } = gatedWorkflow('left', calls);
    open();
    const checkpointStore = new InMemoryCheckpointStore();
    const save = (id: string, workflowId: string, completedNodes: string[], timestamp: number) =>
      checkpointStore.save({
        id,
        workflowId,
        workflowName: 'left',
        state: { value: 0, steps: [] },
        completedNodes,
        nodeResults: Object.fromEntries(completedNodes.map((node) => [node, `${node}-out`])),
        timestamp,
      });
    await save('newest', 'left-run', ['a', 'b'], 2);
    await save('older', 'left-run', ['a'], 1);
    await save('of another run', 'other-run', ['a', 'b', 'c'], 3);
    const runStore = createInMemoryRunStore();
    await runStore.save({ ...leftRun('left-run', 'left'), checkpointId: 'older' });
    manager = createWorkflowManager({ cogitator: mockCogitator, checkpointStore, runStore });
    manager.registerWorkflow(workflow);

    const done = untilRun(manager, 'left-run', 'completed');
    expect(await manager.recoverRuns()).toEqual({
      resumed: ['left-run'],
      queued: [],
      skipped: [],
    });
    await done;
    expect(calls).toEqual(['c']);
  });

  it('recovers no run it cannot go on with or runs itself, and says why', async () => {
    let release!: () => void;
    const runStore = createInMemoryRunStore();
    await runStore.save(leftRun('foreign', 'not-here'));
    await runStore.save({ ...leftRun('lost', 'live'), checkpointId: 'gone' });
    manager = createWorkflowManager({
      cogitator: mockCogitator,
      checkpointStore: new InMemoryCheckpointStore(),
      runStore,
    });
    const node = vi.fn(() => new Promise<object>((resolve) => (release = () => resolve({}))));
    const live = manager.execute(single('live', node));
    await vi.waitFor(() => expect(release).toBeDefined());

    const { resumed, skipped } = await manager.recoverRuns();
    expect(resumed).toEqual([]);
    expect(skipped).toHaveLength(2);
    expect(skipped).toEqual(
      expect.arrayContaining([
        { runId: 'foreign', reason: 'workflow not-here is not registered' },
        { runId: 'lost', reason: "Checkpoint 'gone' of run 'lost' not found" },
      ])
    );
    release();
    expect((await live).error).toBeUndefined();
    expect(node).toHaveBeenCalledTimes(1);
  });

  it('keeps a cancelled run cancelled with its reason', async () => {
    manager = createWorkflowManager({ cogitator: mockCogitator });
    const { workflow } = gatedWorkflow('cancellable-run', []);

    const resultPromise = manager.execute(workflow);
    const runId = await waitForRun(manager, 'cancellable-run', 'running');
    await manager.cancel(runId, 'not needed');
    const result = await resultPromise;

    expect(result.error?.message).toBe(`Workflow run '${runId}' was cancelled`);
    const run = await manager.getStatus(runId);
    expect(run?.status).toBe('cancelled');
    expect(run?.error).toEqual({ name: 'CancelError', message: 'not needed' });
  });

  it('keeps a run cancelled when its last node still finishes', async () => {
    manager = createWorkflowManager({ cogitator: mockCogitator });
    let finish: (() => void) | undefined;
    const workflow = new WorkflowBuilder<TestState>('finishes-after-cancel')
      .initialState({ value: 0, steps: [] })
      .addNode(
        'last',
        () => new Promise((resolve) => (finish = () => resolve({ state: { value: 1 } })))
      )
      .build();
    const statuses: string[] = [];
    manager.onRunStateChange((run) => statuses.push(run.status));

    const resultPromise = manager.execute(workflow);
    const runId = await waitForRun(manager, 'finishes-after-cancel', 'running');
    await vi.waitFor(() => expect(finish).toBeDefined());

    await manager.cancel(runId, 'not needed');
    finish?.();
    const result = await resultPromise;

    expect(result.error?.message).toBe(`Workflow run '${runId}' was cancelled`);
    const run = await manager.getStatus(runId);
    expect(run?.status).toBe('cancelled');
    expect(run?.error).toEqual({ name: 'CancelError', message: 'not needed' });
    expect(statuses).not.toContain('completed');
  });
});

describe('Workflow Manager schedule', () => {
  let manager: DefaultWorkflowManager;
  const start = (config: Partial<WorkflowManagerConfig> = {}) => {
    manager = createWorkflowManager({ cogitator: mockCogitator, ...config });
    manager.start();
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    manager.dispose();
    vi.useRealTimers();
  });

  it('runs what a stopped process had scheduled, once and at its time', async () => {
    const runStore = createInMemoryRunStore();
    const node = vi.fn(async () => ({}));
    const workflow = single('nightly', node);
    const before = createWorkflowManager({ cogitator: mockCogitator, runStore });
    const later = await before.schedule(workflow, { at: Date.now() + 60_000 });
    const missed = await before.schedule(workflow, { at: Date.now() + 1000 });
    const foreign = await before.schedule(single('not-here'), { at: Date.now() + 1000 });
    before.dispose();
    await vi.advanceTimersByTimeAsync(5000);

    start({ runStore });
    manager.registerWorkflow(workflow);
    const recovered = await manager.recoverRuns();
    expect(recovered.queued?.sort()).toEqual([later, missed].sort());
    expect(recovered).toMatchObject({ resumed: [], skipped: [{ runId: foreign }] });
    expect((await manager.recoverRuns()).queued).toEqual([]);

    await vi.advanceTimersByTimeAsync(2000);
    expect((await manager.getStatus(missed))?.status).toBe('completed');
    expect((await manager.getStatus(later))?.status).toBe('scheduled');
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await manager.getStatus(later))?.status).toBe('completed');
    expect(node).toHaveBeenCalledTimes(2);
  });

  it('runs once what is recovered while it is being scheduled', async () => {
    const runStore = createInMemoryRunStore();
    const node = vi.fn(async () => ({}));
    const workflow = single('nightly', node);
    start({ runStore });
    manager.registerWorkflow(workflow);
    const save = runStore.save.bind(runStore);
    vi.spyOn(runStore, 'save').mockImplementation(async (run) => {
      await save(run);
      await manager.recoverRuns();
    });

    await manager.schedule(workflow);
    await vi.advanceTimersByTimeAsync(5000);
    expect(node).toHaveBeenCalledTimes(1);
  });

  it('keeps its slot for the next run when one cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const runStore = createInMemoryRunStore();
    const node = vi.fn(async () => ({}));
    start({ runStore, maxConcurrency: 1 });
    await manager.schedule(single('nightly', node));
    vi.spyOn(runStore, 'get').mockRejectedValueOnce(new Error('connection lost'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(node).not.toHaveBeenCalled();

    await manager.schedule(single('nightly', node));
    await vi.advanceTimersByTimeAsync(1000);
    expect(node).toHaveBeenCalledTimes(1);
  });

  it('gives scheduled runs the checkpoint store, metrics and their timeout', async () => {
    const metrics = createMetricsCollector();
    start({ checkpointStore: new InMemoryCheckpointStore(), metrics, defaultTimeout: 10_000 });
    const quick = single('quick');
    const slow = single(
      'slow',
      () => new Promise((resolve) => setTimeout(() => resolve({}), 15_000))
    );

    const quickId = await manager.schedule(quick, { input: { value: 0 } });
    const slowId = await manager.schedule(slow, { timeout: 20 });
    const defaultId = await manager.schedule(slow);
    await vi.advanceTimersByTimeAsync(20_000);

    const run = await manager.getStatus(quickId);
    expect(run).toMatchObject({ status: 'completed', completedNodes: ['step'] });
    expect(run?.checkpointId).toBeDefined();
    expect(metrics.getWorkflowMetrics('quick')?.executionCount).toBe(1);
    expect(await manager.getStatus(slowId)).toMatchObject({
      status: 'failed',
      error: { message: `Workflow run '${slowId}' timed out after 20ms` },
    });
    expect((await manager.getStatus(defaultId))?.error?.message).toContain('after 10000ms');
  });

  it('retries a failed scheduled run up to maxRetries times', async () => {
    start();
    let attempts = 0;
    const flaky = single('flaky', async () => {
      attempts++;
      throw new Error(`attempt ${attempts} failed`);
    });

    await manager.schedule(flaky, { maxRetries: 2 });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(attempts).toBe(3);
    const runs = await manager.listRuns({ workflowName: 'flaky' });
    expect(runs.map((r) => r.metadata?.retryAttempt ?? 0).sort()).toEqual([0, 1, 2]);
  });

  it('retries a failed run by hand as a new run with the same input', async () => {
    start();
    const seen: number[] = [];
    const workflow = single('by-hand', async (ctx) => {
      seen.push(ctx.state.value);
      if (seen.length === 1) throw new Error('First attempt fails');
      return { state: { value: ctx.state.value + 1 } };
    });
    await manager.execute(workflow, { value: 5 }, { priority: 4, tags: ['eu'] });
    const [failed] = await manager.listRuns({ status: 'failed' });

    const retryId = await manager.retry(failed.id);
    await vi.advanceTimersByTimeAsync(1000);

    expect(seen).toEqual([5, 5]);
    expect(await manager.getStatus(retryId)).toMatchObject({
      status: 'completed',
      output: { value: 6 },
      parentRunId: failed.id,
      priority: 4,
      tags: ['eu', 'retry'],
    });
    expect((await manager.getStatus(failed.id))?.status).toBe('failed');
  });

  it('cancels a scheduled run before it starts and tells the listeners', async () => {
    start();
    const node = vi.fn(async () => ({}));
    const statuses: string[] = [];
    manager.onRunStateChange((run) => statuses.push(run.status));
    const runId = await manager.schedule(single('later', node), { at: Date.now() + 5000 });

    await manager.cancel(runId, 'not needed');
    await vi.advanceTimersByTimeAsync(10_000);

    expect(node).not.toHaveBeenCalled();
    expect(statuses).toEqual(['cancelled']);
  });

  it('runs registered cron jobs on every occurrence', async () => {
    vi.setSystemTime(new Date('2026-01-01T00:00:30Z'));
    start();
    let runs = 0;
    const tick = single('every-minute', async () => {
      runs++;
      return {};
    });

    const jobId = manager.registerCronJob(tick, '* * * * *');
    expect(manager.getCronJobs().map((job) => job.id)).toEqual([jobId]);

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(runs).toBe(3);

    manager.setCronJobEnabled(jobId, false);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(runs).toBe(3);

    manager.setCronJobEnabled(jobId, true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs).toBe(4);

    expect(manager.unregisterCronJob(jobId)).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(runs).toBe(4);
  });
});
