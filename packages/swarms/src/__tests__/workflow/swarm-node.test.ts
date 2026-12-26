import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Cogitator } from '@cogitator-ai/core';
import type { NodeContext, RunOptions, SwarmConfig, WorkflowState } from '@cogitator-ai/types';
import { WorkflowBuilder, WorkflowExecutor } from '@cogitator-ai/workflows';
import { Swarm } from '../../swarm';
import {
  conditionalSwarmNode,
  parallelSwarmsNode,
  swarmNode,
  type SwarmNodeContext,
} from '../../workflow/swarm-node';
import {
  createMockAgent,
  createMockCogitator,
  sleep,
  untilAborted,
} from '../strategies/__mocks__/mock-helpers';

interface State extends WorkflowState {
  topic: string;
  answer?: string;
}

const single = (name: string): SwarmConfig => ({
  name,
  strategy: 'round-robin',
  agents: [createMockAgent(name)],
});

function contextFor(cogitator: Cogitator, over: Partial<SwarmNodeContext<State>> = {}) {
  return {
    nodeId: 'team',
    workflowId: 'w',
    step: 3,
    state: { topic: 'cats' },
    cogitator,
    ...over,
  } as SwarmNodeContext<State>;
}

describe('swarm nodes', () => {
  it.each<[string, unknown, Parameters<typeof swarmNode<State>>[1], string]>([
    ['the text the node before gave', 'write', undefined, 'write'],
    ['anything else as JSON', { n: 1 }, undefined, '{"n":1}'],
    ['the state without an input', undefined, undefined, '{"topic":"cats"}'],
    [
      'what inputMapper makes of both',
      'write',
      { inputMapper: (state, input) => `${String(input)} about ${state.topic}` },
      'write about cats',
    ],
  ])('should run the swarm on %s', async (_name, input, options, expected) => {
    const { cogitator, run } = createMockCogitator();

    await swarmNode<State>(single('a'), options).fn(contextFor(cogitator, { input }));

    expect(run.mock.calls[0][1].input).toBe(expected);
  });

  it('should tell the agents about the workflow and pass the run options on', async () => {
    const { cogitator, run } = createMockCogitator();
    const node = swarmNode<State>(new Swarm(cogitator, single('a')), {
      runOptions: { threadId: 't-1', context: { tenant: 'acme' } },
      stateMapper: (result) => ({ answer: String(result.output) }),
    });

    const result = await node.fn(contextFor(cogitator));

    expect(node.name).toBe('swarm:a');
    expect(result).toEqual({ state: { answer: 'a done' }, output: 'a done' });
    expect(run.mock.calls[0][1]).toMatchObject({
      threadId: 't-1:a',
      context: {
        tenant: 'acme',
        workflowContext: { nodeId: 'team', step: 3, workflowState: { topic: 'cats' } },
      },
    });
  });

  it('should need a runtime in the context', async () => {
    const context = { nodeId: 'team', step: 0, state: {} } as unknown as NodeContext<State>;
    const parallel = parallelSwarmsNode<State>([{ key: 'x', swarm: single('x') }]);

    await expect(swarmNode<State>(single('a')).fn(context)).rejects.toThrow(
      'SwarmNode requires cogitator in context'
    );
    await expect(parallel.fn(context)).rejects.toThrow('SwarmNode requires cogitator in context');
  });

  it('should run a conditional swarm only when the condition holds', async () => {
    const { cogitator, run } = createMockCogitator();
    const node = conditionalSwarmNode<State>(single('a'), (state) => state.topic === 'dogs');

    expect(await node.fn(contextFor(cogitator))).toEqual({ output: null });
    expect(run).not.toHaveBeenCalled();
    expect(await node.fn(contextFor(cogitator, { state: { topic: 'dogs' } }))).toMatchObject({
      output: 'a done',
    });
  });

  describe('in parallel', () => {
    const parallel = (merge?: Parameters<typeof parallelSwarmsNode<State>>[1]) =>
      parallelSwarmsNode<State>(
        [
          { key: 'x', swarm: single('a') },
          { key: 'y', swarm: single('b'), options: { inputMapper: () => 'for b' } },
        ],
        merge
      );

    it('should keep the result of every swarm under its key', async () => {
      const { cogitator } = createMockCogitator((agent, options) =>
        agent.name === 'b' ? options.input : 'a done'
      );

      const result = await parallel((results) => ({
        answer: Object.keys(results).join('+'),
      })).fn(contextFor(cogitator));

      expect(result.state).toEqual({ answer: 'x+y' });
      expect(result.output).toMatchObject({ x: { output: 'a done' }, y: { output: 'for b' } });
    });

    it('should go on without a failed swarm, and fail when all of them did', async () => {
      const some = createMockCogitator((agent) =>
        agent.name === 'a' ? Promise.reject(new Error('a broke')) : 'ok'
      );
      const none = createMockCogitator(() => Promise.reject(new Error('broke')));

      const { output } = await parallel().fn(contextFor(some.cogitator));
      expect(Object.keys(output as object)).toEqual(['y']);
      await expect(parallel().fn(contextFor(none.cogitator))).rejects.toMatchObject({
        message: 'All parallel swarms failed: x, y',
        errors: [{ message: 'broke' }, { message: 'broke' }],
      });
    });
  });

  describe('when the workflow stops', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    function recorded(answer: Parameters<typeof createMockCogitator>[0]) {
      const signals: (AbortSignal | undefined)[] = [];
      const runtime = createMockCogitator((agent, options: RunOptions) => {
        signals.push(options.signal);
        return answer!(agent, options);
      });
      return { ...runtime, signals };
    }

    it('should abort the swarm on a node timeout, so that the retry can run it again', async () => {
      const { cogitator, signals } = recorded((agent, options) =>
        signals.length === 1 ? untilAborted(agent, options) : 'second try'
      );
      const workflow = new WorkflowBuilder('with-swarm')
        .addNode('team', swarmNode(new Swarm(cogitator, single('a'))), {
          config: { timeout: 50, retries: 1 },
        })
        .build();

      const pending = new WorkflowExecutor(cogitator).execute(workflow);
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result.error).toBeUndefined();
      expect(result.nodeResults.get('team')?.output).toBe('second try');
      expect(signals.map((s) => s?.aborted)).toEqual([true, false]);
    });

    it('should start no more agents of a swarm once the run is cancelled', async () => {
      const { cogitator, run, signals } = recorded(async () => {
        await sleep(300);
        return 'late answer';
      });
      const workflow = new WorkflowBuilder('cancelled')
        .addNode(
          'team',
          swarmNode({
            name: 'owned',
            strategy: 'pipeline',
            stages: [
              { name: 'one', agent: createMockAgent('one') },
              { name: 'two', agent: createMockAgent('two') },
            ],
          })
        )
        .build();
      const controller = new AbortController();

      const pending = new WorkflowExecutor(cogitator).execute(
        workflow,
        {},
        { signal: controller.signal }
      );
      await vi.advanceTimersByTimeAsync(100);
      controller.abort(new Error('cancelled'));
      await vi.runAllTimersAsync();

      expect((await pending).error).toBeDefined();
      expect(signals[0]?.aborted).toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('should cancel every swarm of a parallel node', async () => {
      const { cogitator, signals } = recorded(untilAborted);
      const workflow = new WorkflowBuilder('parallel')
        .addNode(
          'teams',
          parallelSwarmsNode([
            { key: 'x', swarm: single('x') },
            { key: 'y', swarm: single('y') },
          ])
        )
        .build();
      const controller = new AbortController();

      const pending = new WorkflowExecutor(cogitator).execute(
        workflow,
        {},
        { signal: controller.signal }
      );
      await vi.advanceTimersByTimeAsync(10);
      controller.abort(new Error('cancelled'));
      await vi.runAllTimersAsync();

      expect((await pending).error).toBeDefined();
      expect(signals.map((s) => s?.aborted)).toEqual([true, true]);
    });

    it('should stop on the signal of the run options as well as that of the workflow', async () => {
      const own = new AbortController();
      const { cogitator } = recorded(untilAborted);
      const node = swarmNode<State>(single('a'), { runOptions: { signal: own.signal } });

      const pending = node.fn(contextFor(cogitator, { signal: new AbortController().signal }));
      const rejected = expect(pending).rejects.toThrow('own reason');
      await vi.advanceTimersByTimeAsync(0);
      own.abort(new Error('own reason'));

      await rejected;
    });
  });
});
