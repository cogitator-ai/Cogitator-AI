import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Cogitator } from '@cogitator-ai/core';
import type { NodeFn, WorkflowCheckpoint } from '@cogitator-ai/types';
import { WorkflowExecutor } from '../executor';
import { WorkflowBuilder } from '../builder';
import { InMemoryCheckpointStore } from '../checkpoint';
import { createMetricsCollector } from '../observability/metrics';
import { createInMemoryDLQ } from '../saga/dead-letter';

interface TestState extends Record<string, unknown> {
  value: number;
  steps: string[];
}

const cogitator = {} as Cogitator;
const builder = (name: string) =>
  new WorkflowBuilder<TestState>(name).initialState({ value: 0, steps: [] });
const step =
  (name: string, value = 1): NodeFn<TestState> =>
  async ({ state }) => ({
    state: { value: state.value + value, steps: [...state.steps, name] },
    output: name,
  });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('WorkflowExecutor.execute', () => {
  it('runs the steps in order over the initial state and the input', async () => {
    const workflow = builder('simple')
      .addNode('step1', step('step1'))
      .addNode('step2', step('step2', 10), { after: ['step1'] })
      .build();
    const heard: unknown[][] = [];

    const result = await new WorkflowExecutor(cogitator).execute(
      workflow,
      { value: 31 },
      {
        onNodeStart: (node) => heard.push(['start', node]),
        onNodeComplete: (node, output, duration) =>
          heard.push(['complete', node, output, typeof duration]),
      }
    );

    expect(result.error).toBeUndefined();
    expect(result.workflowName).toBe('simple');
    expect(result.state).toEqual({ value: 42, steps: ['step1', 'step2'] });
    expect(heard).toEqual([
      ['start', 'step1'],
      ['complete', 'step1', 'step1', 'number'],
      ['start', 'step2'],
      ['complete', 'step2', 'step2', 'number'],
    ]);
    expect(workflow.initialState).toEqual({ value: 0, steps: [] });
  });

  it('gives a node what the nodes before it returned', async () => {
    const seen: Record<string, unknown> = {};
    const look =
      (name: string): NodeFn<TestState> =>
      async (ctx) => {
        seen[name] = 'input' in ctx ? ctx.input : 'none';
        return { output: name };
      };
    const workflow = builder('inputs')
      .addNode('a', look('a'))
      .addNode('b', look('b'), { after: ['a'] })
      .addNode('c', look('c'), { after: ['a'] })
      .addNode('d', look('d'), { after: ['b', 'c'] })
      .build();
    await new WorkflowExecutor(cogitator).execute(workflow);

    expect(seen).toEqual({ a: 'none', b: 'a', c: 'a', d: ['b', 'c'] });
  });

  it('takes only the branch the state asks for', async () => {
    const workflow = builder('conditional')
      .addNode('start', step('start', 10))
      .addConditional('router', (state) => (state.value > 5 ? 'high' : 'low'), {
        after: ['start'],
      })
      .addNode('high', step('high'), { after: ['router'] })
      .addNode('low', step('low'), { after: ['router'] })
      .build();
    const steps = async (value: number) =>
      (await new WorkflowExecutor(cogitator).execute(workflow, { value })).state.steps;

    expect(await steps(0)).toEqual(['start', 'high']);
    expect(await steps(-10)).toEqual(['start', 'low']);
  });

  it('goes where a node says instead of following its edges', async () => {
    const workflow = builder('jump')
      .addNode('start', async () => ({ next: 'c' }))
      .addNode('b', step('b'), { after: ['start'] })
      .addNode('c', async (ctx) => ({ ...(await step('c')(ctx)), next: ['d', 'e'] }), {
        after: ['b'],
      })
      .addNode('d', step('d'), { after: ['c'] })
      .addNode('e', step('e'), { after: ['d'] })
      .build();
    const result = await new WorkflowExecutor(cogitator).execute(workflow);
    expect(result.state.steps).toEqual(['c', 'd', 'e']);
  });

  it('stops an endless loop at maxIterations, but not a run that just fits', async () => {
    const workflow = builder('infinite-loop')
      .addNode('increment', step('increment'))
      .addLoop('check', {
        condition: (state) => state.value < 5,
        back: 'increment',
        exit: 'done',
        after: ['increment'],
      })
      .addNode('done', step('done'))
      .build();
    const run = (maxIterations: number) =>
      new WorkflowExecutor(cogitator).execute(workflow, undefined, { maxIterations });

    const stopped = await run(10);
    expect(stopped.error?.message).toBe('Workflow exceeded max iterations (10)');
    expect(stopped.state.value).toBe(5);
    expect((await run(11)).error).toBeUndefined();
  });

  it('reports the node that failed and runs nothing after it', async () => {
    const failed = new Error('Node failed');
    const after = vi.fn(async () => ({}));
    const workflow = builder('error')
      .addNode('failing', () => Promise.reject(failed))
      .addNode('after', after, { after: ['failing'] })
      .build();
    const onNodeError = vi.fn();
    const result = await new WorkflowExecutor(cogitator).execute(workflow, undefined, {
      onNodeError,
    });

    expect(result.error).toBe(failed);
    expect(onNodeError.mock.calls).toEqual([['failing', failed]]);
    expect(after).not.toHaveBeenCalled();
  });

  it('fails the run when a condition throws', async () => {
    const workflow = builder('broken-condition')
      .addNode('start', step('start'))
      .addConditional(
        'router',
        () => {
          throw new Error('no such field');
        },
        { after: ['start'] }
      )
      .addNode('next', step('next'), { after: ['router'] })
      .build();
    const onNodeError = vi.fn();
    const result = await new WorkflowExecutor(cogitator).execute(workflow, {}, { onNodeError });

    expect(result.error?.message).toBe('no such field');
    expect(result.state.steps).toEqual(['start']);
    expect(onNodeError.mock.calls).toEqual([['router', result.error]]);
  });

  it('runs at most maxConcurrency nodes of a step at once, four by default', async () => {
    let running = 0;
    let most = 0;
    const names = ['a', 'b', 'c', 'd', 'e'];
    const fan = builder('concurrency').addParallel('fanout', names);
    for (const name of names) {
      fan.addNode(name, async () => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        return {};
      });
    }
    const peak = async (options?: { maxConcurrency: number }) => {
      most = 0;
      await new WorkflowExecutor(cogitator).execute(fan.build(), undefined, options);
      return most;
    };
    expect([await peak({ maxConcurrency: 2 }), await peak()]).toEqual([2, 4]);
  });
});

describe('WorkflowExecutor retries and timeouts', () => {
  const failing = (config: { retries: number; retryDelay: number }) => {
    const attempts: number[] = [];
    const workflow = builder('retries')
      .addNode(
        'down',
        async () => {
          attempts.push(Date.now());
          throw new Error('down');
        },
        { config }
      )
      .build();
    return { attempts, workflow };
  };

  it('waits retryDelay between attempts, then dead-letters the node with their number', async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempts, workflow } = failing({ retries: 2, retryDelay: 1000 });
    const deadLetterQueue = createInMemoryDLQ();
    const running = new WorkflowExecutor(cogitator).execute(workflow, {}, { deadLetterQueue });
    await vi.runAllTimersAsync();

    expect((await running).error?.message).toBe('down');
    expect(attempts).toEqual([0, 1000, 2000]);
    expect(await deadLetterQueue.list()).toMatchObject([{ nodeId: 'down', attempts: 3 }]);
  });

  it('ends the wait and does not try again when the run is aborted', async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempts, workflow } = failing({ retries: 5, retryDelay: 60_000 });
    const controller = new AbortController();
    const onNodeError = vi.fn();
    const metricsCollector = createMetricsCollector();
    const running = new WorkflowExecutor(cogitator).execute(
      workflow,
      {},
      { signal: controller.signal, onNodeError, metricsCollector }
    );
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();

    expect(await running).toMatchObject({ duration: 10, error: { message: 'down' } });
    expect(attempts).toEqual([0]);
    expect(onNodeError).not.toHaveBeenCalled();
    expect(metricsCollector.getWorkflowMetrics('retries')).toMatchObject({
      cancelledCount: 1,
      failureCount: 0,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer behind once a node with a timeout is done', async () => {
    vi.useFakeTimers();
    const workflow = builder('quick')
      .addNode('quick', step('quick'), { config: { timeout: 60_000 } })
      .build();
    await new WorkflowExecutor(cogitator).execute(workflow);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('WorkflowExecutor checkpoints', () => {
  const workflow = () => {
    let releaseB!: () => void;
    const aFinished = new Promise<void>((resolve) => (releaseB = resolve));
    return builder('fan')
      .addNode('start', step('start'))
      .addParallel('fanout', ['a', 'b'], { after: ['start'] })
      .addNode('a', async () => {
        releaseB();
        return { output: 'result-a' };
      })
      .addNode('b', async () => {
        await aFinished;
        return { output: 'result-b' };
      })
      .build();
  };
  const oldestFirst = async (store: InMemoryCheckpointStore) =>
    (await store.list('fan')).sort((a, b) => a.timestamp - b.timestamp);

  it.each([
    ['per-iteration', [['start'], ['start', 'fanout'], ['start', 'fanout', 'a', 'b']]],
    [
      'per-node',
      [['start'], ['start', 'fanout'], ['start', 'fanout', 'a'], ['start', 'fanout', 'a', 'b']],
    ],
  ] as const)('saves the progress %s', async (checkpointStrategy, completed) => {
    const store = new InMemoryCheckpointStore();
    const result = await new WorkflowExecutor(cogitator, store).execute(workflow(), undefined, {
      checkpoint: true,
      checkpointStrategy,
      workflowId: 'wf-1',
    });

    const saved = await oldestFirst(store);
    expect(saved.map((checkpoint) => checkpoint.completedNodes)).toEqual(completed);
    const last = saved[saved.length - 1];
    expect(result.checkpointId).toBe(last.id);
    expect(last).toMatchObject({
      workflowId: 'wf-1',
      workflowName: 'fan',
      state: { value: 1, steps: ['start'] },
      nodeResults: { start: 'start', a: 'result-a', b: 'result-b' },
      nodeVisits: { start: 1, fanout: 1, a: 1, b: 1 },
      frontier: { current: [], next: [] },
    });
    expect(saved[1].frontier).toEqual({ current: [], next: ['a', 'b'] });
  });

  it('saves nothing unless asked to', async () => {
    const store = new InMemoryCheckpointStore();
    const result = await new WorkflowExecutor(cogitator, store).execute(workflow());
    expect(result.checkpointId).toBeUndefined();
    expect(await store.list('fan')).toEqual([]);
  });

  it('fails the run when a checkpoint cannot be saved', async () => {
    const store = new InMemoryCheckpointStore();
    vi.spyOn(store, 'save').mockRejectedValue(new Error('disk full'));
    const result = await new WorkflowExecutor(cogitator, store).execute(workflow(), undefined, {
      checkpoint: true,
    });
    expect(result.error?.message).toBe('disk full');
    expect(result.nodeResults.has('a')).toBe(false);
  });

  it('refuses to resume a checkpoint that is gone or belongs to another workflow', async () => {
    const store = new InMemoryCheckpointStore();
    const other: WorkflowCheckpoint = {
      id: 'cp',
      workflowId: 'wf',
      workflowName: 'other',
      state: {},
      completedNodes: [],
      nodeResults: {},
      timestamp: 1,
    };
    await store.save(other);
    const executor = new WorkflowExecutor(cogitator, store);

    await expect(executor.resume(workflow(), 'gone')).rejects.toThrow(
      "Checkpoint 'gone' not found"
    );
    await expect(executor.resume(workflow(), 'cp')).rejects.toThrow(
      "Checkpoint workflow 'other' does not match 'fan'"
    );
  });
});
