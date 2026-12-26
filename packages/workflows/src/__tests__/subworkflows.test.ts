import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  InMemoryCheckpointStore,
  WorkflowBuilder,
  executeSubworkflow,
  conditionalSubworkflow,
  nestedSubworkflow,
  simpleSubworkflow,
  MaxDepthExceededError,
  executeParallelSubworkflows,
  raceSubworkflows,
  fallbackSubworkflows,
  fanOutFanIn,
  scatterGather,
} from '../index';
import type {
  ParallelProgress,
  ParallelSubworkflowsConfig,
  SubworkflowConfig,
  SubworkflowContext,
} from '../index';
import type { ExtendedNodeContext } from '../nodes/base';
import type { Cogitator } from '@cogitator-ai/core';
import type { WorkflowState } from '@cogitator-ai/types';

interface TestState extends WorkflowState {
  value: number;
}

type Options = Partial<SubworkflowConfig<TestState, TestState>>;
type NodeContext = ExtendedNodeContext<TestState>;

const context = (overrides: Partial<SubworkflowContext> = {}): SubworkflowContext => ({
  cogitator: {} as Cogitator,
  parentWorkflowId: 'parent-wf',
  parentRunId: 'parent-run',
  parentNodeId: 'parent-node',
  depth: 0,
  ...overrides,
});

const workflowOf = (run: (ctx: NodeContext) => Promise<number>) =>
  new WorkflowBuilder<TestState>('child')
    .initialState({ value: 0 })
    .addNode('step', async (ctx) => ({ state: { value: await run(ctx as NodeContext) } }))
    .build();

const addOne = workflowOf(async (ctx) => ctx.state.value + 1);

const child = (run: (ctx: NodeContext) => Promise<number>, options: Options = {}) =>
  simpleSubworkflow('child', workflowOf(run), options);
const adding = (amount: number, options: Options = {}) =>
  child(async (ctx) => ctx.state.value + amount, options);
const failing = (message: string, options: Options = {}) =>
  child(async () => {
    throw new Error(message);
  }, options);
const skipped = () => adding(1, { condition: () => false });

/** Runs until its signal fires, which it notes in `aborted`. */
const hanging = (aborted: string[], name: string, options: Options = {}) =>
  child(
    (ctx) =>
      new Promise((_resolve, reject) => {
        ctx.signal?.addEventListener('abort', () => {
          aborted.push(name);
          reject(new Error('stopped'));
        });
      }),
    options
  );

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('executeSubworkflow', () => {
  it('maps the parent state in and the child result out, telling the hooks', async () => {
    const onStart = vi.fn();
    const onComplete = vi.fn();
    const ctx = context({ depth: 7 });

    const result = await executeSubworkflow(
      { total: 5, label: 'kept' },
      {
        name: 'child',
        workflow: addOne,
        inputMapper: (parent) => ({ value: parent.total }),
        outputMapper: (childResult, parent) => ({ ...parent, total: childResult.state.value }),
        onStart,
        onComplete,
      },
      ctx
    );

    expect(result).toMatchObject({
      success: true,
      skipped: false,
      parentState: { total: 6, label: 'kept' },
      childResult: { state: { value: 6 } },
      depth: 7,
    });
    expect(onStart).toHaveBeenCalledExactlyOnceWith({ value: 5 }, ctx);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith(result.childResult, ctx);
  });

  it('runs only when its condition holds', async () => {
    const config = conditionalSubworkflow('cond', {
      ...adding(1),
      condition: (state: TestState) => state.value > 1,
    });

    expect(await executeSubworkflow({ value: 1 }, config, context())).toMatchObject({
      success: true,
      skipped: true,
      parentState: { value: 1 },
    });
    expect(await executeSubworkflow({ value: 2 }, config, context())).toMatchObject({
      skipped: false,
      parentState: { value: 3 },
    });
  });

  it('works on one key of the parent state with nestedSubworkflow', async () => {
    const config = nestedSubworkflow<{ inner: TestState; label: string }, 'inner', TestState>(
      'nested',
      addOne,
      'inner'
    );
    const result = await executeSubworkflow(
      { inner: { value: 5 }, label: 'kept' },
      config,
      context()
    );
    expect(result.parentState).toEqual({ inner: { value: 6 }, label: 'kept' });
  });

  it.each([
    ['its own limit', 3, 3],
    ['10 by default', undefined, 10],
  ])('refuses to nest deeper than %s', async (_name, maxDepth, limit) => {
    const config = adding(1, { maxDepth, onError: 'ignore' });

    await expect(
      executeSubworkflow({ value: 0 }, config, context({ depth: limit }))
    ).resolves.toMatchObject({ success: true });
    const tooDeep = executeSubworkflow({ value: 0 }, config, context({ depth: limit + 1 }));
    await expect(tooDeep).rejects.toBeInstanceOf(MaxDepthExceededError);
    await expect(tooDeep).rejects.toMatchObject({ depth: limit + 1, maxDepth: limit });
  });

  it('throws what the child or its output mapper threw, and tells onChildError', async () => {
    const onChildError = vi.fn();
    const mapper = adding(1, {
      onChildError,
      outputMapper: () => {
        throw new Error('mapper exploded');
      },
    });

    await expect(
      executeSubworkflow({ value: 1 }, failing('child down', { onChildError }), context())
    ).rejects.toThrow('child down');
    await expect(executeSubworkflow({ value: 1 }, mapper, context())).rejects.toThrow(
      'mapper exploded'
    );
    expect(onChildError.mock.calls.map(([error]) => (error as Error).message)).toEqual([
      'child down',
      'mapper exploded',
    ]);
  });

  it.each([
    ['catch', false],
    ['ignore', true],
  ] as const)('keeps the parent state with onError %s', async (onError, success) => {
    const result = await executeSubworkflow(
      { value: 1 },
      failing('child down', { onError }),
      context()
    );
    expect(result).toMatchObject({
      success,
      skipped: false,
      parentState: { value: 1 },
      error: { message: 'child down' },
    });
  });

  it.each([
    ['three times by default', undefined, [0, 1000, 3000]],
    ['with a linear delay', { maxAttempts: 4, delay: 10 }, [0, 10, 30, 60]],
    [
      'with an exponential delay',
      { maxAttempts: 4, delay: 10, backoff: 'exponential' as const },
      [0, 10, 30, 70],
    ],
  ])('retries %s, then throws the last error', async (_name, retryConfig, expected) => {
    const start = Date.now();
    const attempts: number[] = [];
    const run = executeSubworkflow(
      { value: 0 },
      child(
        async () => {
          attempts.push(Date.now() - start);
          throw new Error(`attempt ${attempts.length}`);
        },
        { onError: 'retry', retryConfig }
      ),
      context()
    );
    run.catch(() => undefined);
    await vi.runAllTimersAsync();

    await expect(run).rejects.toThrow(`attempt ${expected.length}`);
    expect(attempts).toEqual(expected);
  });

  it('stops retrying once an attempt succeeds', async () => {
    let attempts = 0;
    const run = executeSubworkflow(
      { value: 0 },
      child(
        async () => {
          if (++attempts < 2) throw new Error('not yet');
          return 9;
        },
        { retryConfig: { maxAttempts: 5, delay: 10 } }
      ),
      context()
    );
    await vi.runAllTimersAsync();

    expect((await run).parentState.value).toBe(9);
    expect(attempts).toBe(2);
  });

  it('stops the child when its timeout passes', async () => {
    const aborted: string[] = [];
    const run = executeSubworkflow(
      { value: 0 },
      hanging(aborted, 'slow', { timeout: 50, onError: 'catch' }),
      context()
    );
    await vi.advanceTimersByTimeAsync(49);
    expect(aborted).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(await run).toMatchObject({
      success: false,
      error: { message: 'Subworkflow timeout exceeded' },
    });
    expect(aborted).toEqual(['slow']);
  });

  it('stops the child when the parent run is aborted, and does not try again', async () => {
    const aborted: string[] = [];
    const controller = new AbortController();
    const run = executeSubworkflow(
      { value: 0 },
      hanging(aborted, 'child', { retryConfig: { maxAttempts: 3, delay: 10 }, onError: 'catch' }),
      context({ signal: controller.signal })
    );
    await vi.advanceTimersByTimeAsync(5);
    controller.abort();
    await vi.runAllTimersAsync();

    expect(await run).toMatchObject({
      success: false,
      error: { message: 'Subworkflow aborted' },
    });
    expect(aborted).toEqual(['child']);
  });

  it('does not wait out the delay before a retry when the parent run is aborted', async () => {
    const controller = new AbortController();
    const run = executeSubworkflow(
      { value: 0 },
      failing('down', { retryConfig: { maxAttempts: 2, delay: 60_000 }, onError: 'catch' }),
      context({ signal: controller.signal })
    );
    await vi.advanceTimersByTimeAsync(5);
    controller.abort();

    expect(await run).toMatchObject({ success: false, duration: 5 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [undefined, 1],
    [false, 0],
  ])('checkpoints into the parent store with shareCheckpoints %s', async (share, count) => {
    const checkpointStore = new InMemoryCheckpointStore();
    await executeSubworkflow(
      { value: 0 },
      adding(1, { shareCheckpoints: share }),
      context({ checkpointStore })
    );
    expect(await checkpointStore.list('child')).toHaveLength(count);
  });
});

describe('executeParallelSubworkflows', () => {
  const parallel = (
    children: Record<string, SubworkflowConfig<TestState, TestState>>,
    options: Partial<ParallelSubworkflowsConfig<TestState, TestState>> = {},
    ctx = context()
  ) =>
    executeParallelSubworkflows<TestState, TestState>(
      { value: 0 },
      {
        name: 'parallel',
        subworkflows: Object.entries(children).map(([id, config]) => ({ id, config })),
        aggregator: (results, state) => ({
          value: [...results.values()].reduce(
            (sum, r) => sum + (r.childResult?.state.value ?? 0),
            state.value
          ),
        }),
        ...options,
      },
      ctx
    );

  it('runs every child one level down and aggregates what they returned', async () => {
    const started: string[] = [];
    const completed: string[] = [];
    const progress: ParallelProgress[] = [];
    const result = await parallel(
      { a: adding(10), b: adding(20) },
      {
        onSubworkflowStart: (id) => started.push(id),
        onSubworkflowComplete: (id) => completed.push(id),
        onProgress: (p) => progress.push(p),
      },
      context({ depth: 2 })
    );

    expect(result).toMatchObject({
      success: true,
      parentState: { value: 30 },
      stats: { total: 2, successful: 2, failed: 0, skipped: 0 },
    });
    expect(result.results.get('a')?.depth).toBe(3);
    expect(started).toEqual(['a', 'b']);
    expect(completed).toEqual(['a', 'b']);
    expect(progress).toEqual([
      { total: 2, completed: 0, successful: 0, failed: 0, pending: 2, running: 2 },
      { total: 2, completed: 1, successful: 1, failed: 0, pending: 1, running: 1 },
      { total: 2, completed: 2, successful: 2, failed: 0, pending: 0, running: 0 },
    ]);
  });

  it('starts no further child after one fails, and throws its error', async () => {
    const started: string[] = [];
    await expect(
      parallel(
        { bad: failing('child down'), next: adding(1) },
        { concurrency: 1, onSubworkflowStart: (id) => started.push(id) }
      )
    ).rejects.toThrow('child down');
    expect(started).toEqual(['bad']);
  });

  it('goes on after a failure with continueOnError and reports each one', async () => {
    const result = await parallel(
      {
        bad: failing('child down'),
        caught: failing('caught', { onError: 'catch' }),
        good: adding(5),
      },
      { concurrency: 1, continueOnError: true }
    );

    expect(result).toMatchObject({
      success: true,
      parentState: { value: 5 },
      stats: { total: 3, successful: 1, failed: 2 },
    });
    expect([...result.errors].map(([id, error]) => [id, error.message])).toEqual([
      ['bad', 'child down'],
    ]);
    expect([...result.results.keys()]).toEqual(['caught', 'good']);
  });

  it('counts a skipped child neither as a success nor as a failure', async () => {
    const progress: ParallelProgress[] = [];
    const result = await parallel(
      { off: skipped(), bad: failing('down') },
      { concurrency: 1, continueOnError: true, onProgress: (p) => progress.push(p) }
    );

    expect(result).toMatchObject({
      success: false,
      stats: { total: 2, successful: 0, failed: 1, skipped: 1 },
    });
    expect(progress.at(-1)).toMatchObject({ completed: 2, successful: 0, failed: 1, pending: 0 });
    expect(await parallel({ off: skipped() })).toMatchObject({
      success: true,
      stats: { successful: 0, failed: 0, skipped: 1 },
    });
  });

  it('keeps the parent state when every child failed', async () => {
    const result = await parallel({ bad: failing('down') }, { continueOnError: true });
    expect(result).toMatchObject({ success: false, parentState: { value: 0 } });
  });

  it('gives its error strategy and depth limit to the children that set none', async () => {
    const result = await parallel(
      { inherits: failing('a'), own: failing('b', { onError: 'catch' }) },
      { onError: 'ignore' }
    );
    expect(result.results.get('inherits')?.success).toBe(true);
    expect(result.results.get('own')?.success).toBe(false);

    await expect(
      parallel({ a: adding(1) }, { maxDepth: 2 }, context({ depth: 2 }))
    ).rejects.toBeInstanceOf(MaxDepthExceededError);
  });
});

describe('fanOutFanIn', () => {
  const fan = (
    inputs: number[],
    run: (ctx: NodeContext) => Promise<number>,
    concurrency?: number
  ) =>
    executeParallelSubworkflows(
      { value: 0 },
      fanOutFanIn<TestState, TestState>('fan', {
        workflow: workflowOf(run),
        getInputs: () => inputs.map((value) => ({ id: `item-${value}`, input: { value } })),
        aggregator: (results, state) => ({
          value: [...results.values()].reduce((sum, r) => sum + r.state.value, state.value),
        }),
        concurrency,
      }),
      context()
    );

  it('runs one workflow for every input and folds the results', async () => {
    const result = await fan([3, 5, 7], async (ctx) => ctx.state.value * 2);
    expect(result).toMatchObject({ parentState: { value: 30 }, stats: { total: 3 } });
    expect(await fan([], async () => 1)).toMatchObject({ success: true, stats: { total: 0 } });
  });

  it('runs as many at once as its concurrency allows', async () => {
    let running = 0;
    let peak = 0;
    const run = fan(
      [1, 2, 3, 4, 5],
      async (ctx) => {
        peak = Math.max(peak, ++running);
        await new Promise((resolve) => setTimeout(resolve, ctx.state.value));
        running--;
        return 1;
      },
      2
    );
    await vi.runAllTimersAsync();

    expect((await run).parentState.value).toBe(5);
    expect(peak).toBe(2);
  });
});

describe('scatterGather', () => {
  it('runs every workflow on the state and gathers those that did not fail', async () => {
    const config = scatterGather<TestState, TestState>('scatter', {
      workflows: new Map([
        ['adder', workflowOf(async (ctx) => ctx.state.value + 100)],
        ['tripler', workflowOf(async (ctx) => ctx.state.value * 3)],
        [
          'broken',
          workflowOf(async () => {
            throw new Error('scatter fail');
          }),
        ],
        ['stuck', hanging([], 'stuck').workflow],
      ]),
      inputMapper: (state, id) => ({ value: id === 'adder' ? state.value : state.value + 1 }),
      outputMapper: (results, state) => ({
        ...state,
        got: [...results].map(([id, r]) => [id, r.state.value]),
      }),
      timeout: 50,
    });
    const run = executeParallelSubworkflows({ value: 5 }, config, context());
    await vi.runAllTimersAsync();

    const result = await run;
    expect(result).toMatchObject({
      success: true,
      parentState: {
        got: [
          ['adder', 105],
          ['tripler', 18],
        ],
      },
      stats: { total: 4, successful: 2, failed: 2 },
    });
    expect([...result.errors.keys()]).toEqual(['broken', 'stuck']);
  });
});

describe('raceSubworkflows', () => {
  it('returns the first success and stops the ones still running', async () => {
    const aborted: string[] = [];
    const winner = child(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return 7;
    });
    const race = raceSubworkflows(
      { value: 0 },
      [failing('too fast'), skipped(), winner, hanging(aborted, 'loser')],
      context()
    );
    await vi.advanceTimersByTimeAsync(20);

    expect(await race).toMatchObject({ success: true, parentState: { value: 7 }, depth: 1 });
    expect(aborted).toEqual(['loser']);
  });

  it('stops every entrant when the parent run is aborted', async () => {
    const aborted: string[] = [];
    const controller = new AbortController();
    const race = raceSubworkflows(
      { value: 0 },
      [hanging(aborted, 'a'), hanging(aborted, 'b')],
      context({ signal: controller.signal })
    );
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();

    expect(await race).toBeNull();
    expect(aborted).toEqual(['a', 'b']);
  });

  it('returns null when none succeeds', async () => {
    const entrants = [skipped(), failing('a'), failing('b', { onError: 'catch' })];
    expect(await raceSubworkflows({ value: 0 }, entrants, context())).toBeNull();
  });
});

describe('fallbackSubworkflows', () => {
  it('returns the first success and does not run the rest', async () => {
    const last = vi.fn(async () => 0);
    const result = await fallbackSubworkflows(
      { value: 0 },
      [failing('a'), failing('b', { onError: 'catch' }), skipped(), adding(50), child(last)],
      context()
    );

    expect(result).toMatchObject({ success: true, parentState: { value: 50 }, depth: 1 });
    expect(last).not.toHaveBeenCalled();
  });

  it('throws the last error when every one throws', async () => {
    await expect(
      fallbackSubworkflows({ value: 0 }, [failing('first'), failing('second')], context())
    ).rejects.toThrow('second');
  });

  it.each([
    ['before', () => [skipped(), failing('down')]],
    ['after', () => [failing('down'), skipped()]],
  ])('does not hide a failure behind a workflow skipped %s it', async (_when, entries) => {
    await expect(fallbackSubworkflows({ value: 0 }, entries(), context())).rejects.toThrow('down');
  });

  it('reports that all were skipped when no condition held', async () => {
    const result = await fallbackSubworkflows({ value: 3 }, [skipped(), skipped()], context());
    expect(result).toMatchObject({ skipped: true, parentState: { value: 3 } });
  });

  it('returns the last caught failure when none succeeds', async () => {
    const result = await fallbackSubworkflows(
      { value: 0 },
      [failing('a', { onError: 'catch' }), failing('b', { onError: 'catch' })],
      context()
    );
    expect(result).toMatchObject({ success: false, error: { message: 'b' } });
  });
});
