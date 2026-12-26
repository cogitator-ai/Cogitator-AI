import { describe, it, expect } from 'vitest';
import type { WorkflowState } from '@cogitator-ai/types';
import { WorkflowScheduler } from '../scheduler';
import { WorkflowBuilder } from '../builder';

interface TestState extends WorkflowState {
  value: number;
}

const scheduler = new WorkflowScheduler();
const noop = async () => ({});
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('getExecutionLevels', () => {
  it('groups the nodes that can run together, also behind a fan-out', () => {
    const workflow = new WorkflowBuilder('levels')
      .addNode('a', noop)
      .addParallel('fan', ['b', 'c'], { after: ['a'] })
      .addNode('b', noop)
      .addNode('c', noop)
      .addNode('d', noop, { after: ['b', 'c'] })
      .build();

    const levels = scheduler.getExecutionLevels(workflow).map((level) => [...level].sort());
    expect(levels).toEqual([['a'], ['fan'], ['b', 'c'], ['d']]);
  });

  it('names the nodes of a cycle', () => {
    const workflow = new WorkflowBuilder('cycle')
      .addNode('a', noop, { after: ['b'] })
      .addNode('b', noop, { after: ['a'] })
      .addNode('start', noop)
      .build();
    expect(() => scheduler.getExecutionLevels(workflow)).toThrow(/unreachable nodes: a, b$/);
  });
});

describe('getNextNodes', () => {
  it('follows only the branches a condition names, and no node outside them', () => {
    const workflow = new WorkflowBuilder<TestState>('conditional')
      .initialState({ value: 0 })
      .addNode('start', noop)
      .addConditional(
        'router',
        (state) => [['low'], ['high', 'low'], ['start'], 'high'][state.value],
        { after: ['start'] }
      )
      .addNode('high', noop, { after: ['router'] })
      .addNode('low', noop, { after: ['router'] })
      .build();

    const next = [0, 1, 2, 3].map((value) => scheduler.getNextNodes(workflow, 'router', { value }));
    expect(next).toEqual([['low'], ['high', 'low'], [], ['high']]);
  });

  it('goes back while the loop condition holds, then exits', () => {
    const workflow = new WorkflowBuilder<TestState>('loop')
      .initialState({ value: 0 })
      .addNode('process', noop)
      .addLoop('check', {
        condition: (state) => state.value < 5,
        back: 'process',
        exit: 'done',
        after: ['process'],
      })
      .addNode('done', noop)
      .build();

    expect(scheduler.getNextNodes(workflow, 'check', { value: 3 })).toEqual(['process']);
    expect(scheduler.getNextNodes(workflow, 'check', { value: 5 })).toEqual(['done']);
  });
});

describe('running tasks', () => {
  const noCallback = async () => undefined;

  it.each([
    ['runParallel', scheduler.runParallel.bind(scheduler)],
    [
      'runParallelWithCallback',
      <T>(tasks: (() => Promise<T>)[], limit: number) =>
        scheduler.runParallelWithCallback(tasks, limit, noCallback),
    ],
  ])('%s fills its limit but never exceeds it, keeping the task order', async (_name, run) => {
    const peak = async (limit: number) => {
      let running = 0;
      let most = 0;
      const tasks = [4, 1, 3, 2].map((ms) => async () => {
        most = Math.max(most, ++running);
        await sleep(ms);
        running--;
        return ms;
      });
      expect(await run(tasks, limit)).toEqual([4, 1, 3, 2]);
      return most;
    };
    expect([await peak(0), await peak(2), await peak(9)]).toEqual([1, 2, 4]);
  });

  it('calls back as each task finishes', async () => {
    const finished: [number, number][] = [];
    const tasks = [30, 10, 20].map((ms) => async () => {
      await sleep(ms);
      return ms;
    });
    await scheduler.runParallelWithCallback(tasks, 3, async (ms, index) => {
      finished.push([ms, index]);
    });
    expect(finished).toEqual([
      [10, 1],
      [20, 2],
      [30, 0],
    ]);
  });

  it.each([
    ['runParallel', scheduler.runParallel.bind(scheduler)],
    [
      'runParallelWithCallback',
      <T>(tasks: (() => Promise<T>)[], limit: number) =>
        scheduler.runParallelWithCallback(tasks, limit, noCallback),
    ],
  ])('%s starts nothing after a failure and waits for what is in flight', async (_name, run) => {
    const log: string[] = [];
    const tasks = [
      () => Promise.reject(new Error('bad')),
      async () => {
        await sleep(10);
        log.push('slow settled');
      },
      async () => void log.push('never'),
    ];

    await expect(run<void>(tasks, 2)).rejects.toThrow('bad');
    expect(log).toEqual(['slow settled']);
  });

  it('stops at a failing callback and waits for the tasks in flight', async () => {
    let otherSettled = false;
    const tasks = [
      async () => 'first',
      async () => {
        await sleep(10);
        otherSettled = true;
        return 'second';
      },
    ];

    await expect(
      scheduler.runParallelWithCallback(tasks, 2, async (result) => {
        if (result === 'first') throw new Error('save failed');
      })
    ).rejects.toThrow('save failed');
    expect(otherSettled).toBe(true);
  });
});
