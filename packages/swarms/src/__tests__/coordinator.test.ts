import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent as CoreAgent, getLogger } from '@cogitator-ai/core';
import type { NegotiationState, SwarmConfig, SwarmEvent } from '@cogitator-ai/types';
import { SwarmCoordinator } from '../coordinator';
import {
  createMockAgent,
  createMockCogitator,
  createMockRunResult,
  sleep,
  untilAborted,
} from './strategies/__mocks__/mock-helpers';

type Answer = Parameters<typeof createMockCogitator>[0];

function coordinate(config: Partial<SwarmConfig> = {}, answer?: Answer) {
  const { cogitator, run } = createMockCogitator(answer);
  const coordinator = new SwarmCoordinator(cogitator, {
    name: 'test-swarm',
    strategy: 'round-robin',
    agents: [createMockAgent('a'), createMockAgent('b')],
    ...config,
  });
  const events: SwarmEvent[] = [];
  coordinator.events.on('*', (e) => {
    events.push(e);
  });
  return { coordinator, run, events };
}

describe('SwarmCoordinator', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('agents', () => {
    it('should register the agents of every slot with their role', () => {
      const { coordinator } = coordinate({
        supervisor: createMockAgent('boss'),
        workers: [createMockAgent('w1'), createMockAgent('w2')],
        agents: [createMockAgent('plain')],
        moderator: createMockAgent('mod'),
        router: createMockAgent('rtr'),
        stages: [{ name: 'draft', agent: createMockAgent('writer'), gate: true }],
        pipeline: { stages: [{ name: 'print', agent: createMockAgent('printer') }] },
      });

      const registered = Object.fromEntries(
        coordinator.getAgents().map((a) => [a.agent.name, a.metadata])
      );
      expect(registered).toMatchObject({
        boss: { role: 'supervisor', priority: 100 },
        w1: { role: 'worker', priority: 50 },
        w2: { role: 'worker', priority: 50 },
        plain: {},
        mod: { role: 'moderator', priority: 90 },
        rtr: { role: 'router', priority: 95 },
        writer: { custom: { stageName: 'draft', isGate: true } },
        printer: { custom: { stageName: 'print' } },
      });
      expect(Object.keys(registered)).toHaveLength(8);
      expect(coordinator.getAgentsByRole('worker').map((a) => a.agent.name)).toEqual(['w1', 'w2']);
    });

    it('should apply agentMetadata on top of the role of the slot', () => {
      const { coordinator } = coordinate({
        workers: [createMockAgent('pro')],
        stages: [{ name: 'draft', agent: createMockAgent('writer') }],
        agentMetadata: {
          pro: { role: 'advocate', weight: 2 },
          b: { role: 'critic' },
          writer: { custom: { tone: 'dry' } },
        },
      });

      expect(coordinator.getAgent('pro')?.metadata).toMatchObject({
        role: 'advocate',
        weight: 2,
        priority: 50,
      });
      expect(coordinator.getAgentsByRole('critic').map((a) => a.agent.name)).toEqual(['b']);
      expect(coordinator.getAgent('writer')?.metadata.custom).toEqual({
        stageName: 'draft',
        tone: 'dry',
      });
    });

    it('should refuse two different agents with one name, but not one agent in two slots', () => {
      expect(() =>
        coordinate({ agents: [createMockAgent('dup'), createMockAgent('dup')] })
      ).toThrow("Duplicate agent name 'dup'");

      const agent = createMockAgent('both');
      const { coordinator } = coordinate({ supervisor: agent, agents: [agent] });
      expect(coordinator.getAgents()).toHaveLength(1);
    });
  });

  describe('runAgent', () => {
    it('should run the agent with the input and context of its turn', async () => {
      const { coordinator, run } = coordinate({ agentMetadata: { a: { role: 'critic' } } });
      coordinator.setSaveHistory(false);
      coordinator.beginRun({ threadId: 'thread-1', userId: 'alice' });

      await coordinator.runAgent('a', 'hello', { extra: 42 });

      expect(run).toHaveBeenCalledTimes(1);
      const [agent, options] = run.mock.calls[0];
      expect(agent).toBe(coordinator.getAgent('a')?.agent);
      expect(options).toEqual({
        input: 'hello',
        threadId: 'thread-1:a',
        userId: 'alice',
        saveHistory: false,
        signal: expect.any(AbortSignal),
        context: {
          extra: 42,
          swarmContext: {
            swarmId: coordinator.getSwarmId(),
            swarmName: 'test-swarm',
            agentRole: 'critic',
            availableAgents: ['b'],
          },
        },
      });
    });

    it('should refuse an agent that is not in the swarm', async () => {
      await expect(coordinate().coordinator.runAgent('nobody', 'hi')).rejects.toThrow(
        "Agent 'nobody' not found in swarm"
      );
    });

    it('should follow the agent through its turn', async () => {
      const states: (string | undefined)[] = [];
      const { coordinator, events } = coordinate({}, () => {
        states.push(coordinator.getAgent('a')?.state);
        return 'ok';
      });

      const result = await coordinator.runAgent('a', 'x');
      await coordinator.runAgent('a', 'y');

      expect(states).toEqual(['running', 'running']);
      expect(coordinator.getAgent('a')).toMatchObject({
        state: 'completed',
        tokenCount: 300,
        lastResult: { output: 'ok' },
      });
      expect(events.slice(0, 2)).toMatchObject([
        { type: 'agent:start', agentName: 'a', data: { agentName: 'a', input: 'x' } },
        { type: 'agent:complete', agentName: 'a', data: { agentName: 'a', result } },
      ]);
    });

    it('should report a failed turn and pass the error on', async () => {
      const error = new Error('boom');
      const { coordinator, events } = coordinate({}, () => Promise.reject(error));

      await expect(coordinator.runAgent('a', 'x')).rejects.toBe(error);

      expect(coordinator.getAgent('a')?.state).toBe('failed');
      expect(events.at(-1)).toMatchObject({ type: 'agent:error', data: { agentName: 'a', error } });
    });
  });

  describe('messages and blackboard', () => {
    const message = (from: string, to: string, content: string) => ({
      swarmId: 's',
      from,
      to,
      type: 'request' as const,
      content,
    });

    it('should hand an agent every incoming message once', async () => {
      vi.setSystemTime('2026-01-02T03:04:05Z');
      const { coordinator, run, events } = coordinate();
      const sent = await coordinator.messageBus.send(message('a', 'b', 'ping'));
      await coordinator.messageBus.send(message('b', 'a', 'not for b'));

      await coordinator.runAgent('b', 'first');
      await coordinator.runAgent('b', 'second');

      expect(run.mock.calls.map(([, options]) => options.context?._incomingMessages)).toEqual([
        '\n--- Incoming Messages ---\n[2026-01-02T03:04:05.000Z] a → b: ping\n---',
        undefined,
      ]);
      expect(events.filter((e) => e.type === 'message:received').map((e) => e.data)).toEqual([
        { agentName: 'b', count: 1, messageIds: [sent.id] },
      ]);
    });

    it('should announce messages and count them for the sender', async () => {
      const { coordinator, events } = coordinate();

      await coordinator.messageBus.send(message('a', 'b', 'hi'));

      expect(events).toMatchObject([
        { type: 'message:sent', agentName: 'a', data: { from: 'a', to: 'b', content: 'hi' } },
      ]);
      expect(coordinator.getAgent('a')?.messageCount).toBe(1);
      expect(coordinator.getAgent('b')?.messageCount).toBe(0);
    });

    it('should announce writes to the blackboard and deletions', () => {
      const { coordinator, events } = coordinate();

      coordinator.blackboard.write('plan', { step: 1 }, 'a');
      coordinator.blackboard.delete('plan');

      expect(events).toMatchObject([
        {
          type: 'blackboard:write',
          data: { section: 'plan', version: 1, writtenBy: 'a', deleted: false },
        },
        { type: 'blackboard:write', data: { section: 'plan', deleted: true } },
      ]);
    });

    it('should start the message quota of an agent anew with every turn', async () => {
      const { coordinator } = coordinate(
        { messaging: { enabled: true, protocol: 'direct', maxMessagesPerTurn: 1 } },
        async (agent) => {
          await coordinator.messageBus.send(message(agent.name, 'b', 'update'));
          return 'ok';
        }
      );

      await coordinator.runAgent('a', 'turn 1');
      await expect(coordinator.runAgent('a', 'turn 2')).resolves.toBeDefined();
      await expect(coordinator.messageBus.send(message('a', 'b', 'x'))).rejects.toThrow(
        'exceeded max messages per turn'
      );
    });

    it('should show a negotiating agent the offers and coalitions that concern it', async () => {
      const { coordinator, run } = coordinate();
      const offer = (id: string, from: string, to: string | string[], status = 'pending') => ({
        id,
        from,
        to,
        status,
        reasoning: 'why',
        terms: [],
      });
      const coalition = (id: string, members: string[], status: string) => ({
        id,
        members,
        status,
      });
      coordinator.blackboard.write(
        'negotiation',
        {
          phase: 'counter',
          round: 2,
          maxRounds: 5,
          currentTurn: 'a',
          offers: [
            offer('to-a', 'b', ['c', 'a']),
            offer('settled', 'b', 'a', 'rejected'),
            offer('of-a', 'a', 'b'),
            offer('others', 'b', 'c'),
          ],
          coalitions: [
            coalition('mine', ['a'], 'active'),
            coalition('open', ['b'], 'forming'),
            coalition('closed', ['b'], 'active'),
          ],
          interests: { a: { declared: [], redlines: ['x'] } },
        } as unknown as NegotiationState,
        'system'
      );

      await coordinator.runAgent('a', 'x');
      await coordinator.runAgent('b', 'x');

      expect(run.mock.calls[0][1].context?._negotiation).toEqual({
        phase: 'counter',
        round: 2,
        maxRounds: 5,
        isMyTurn: true,
        currentTurn: 'a',
        offersAwaitingMyResponse: [{ id: 'to-a', from: 'b', reasoning: 'why', terms: [] }],
        myPendingOffers: [{ id: 'of-a', to: 'b', status: 'pending' }],
        myInterests: { declared: [], redlines: ['x'] },
        coalitions: [{ id: 'mine' }, { id: 'open' }].map((c) => expect.objectContaining(c)),
        hasAgreement: false,
      });
      expect(run.mock.calls[1][1].context?._negotiation).toMatchObject({ isMyTurn: false });
    });
  });

  describe('runAgentsParallel', () => {
    const everyone = ['a', 'b'].map((name) => ({ name, input: `for ${name}` }));

    it('should return the result of every agent', async () => {
      const { coordinator } = coordinate({}, (agent, options) => `${agent.name}: ${options.input}`);

      const results = await coordinator.runAgentsParallel(everyone);

      expect([...results].map(([name, r]) => [name, r.output])).toEqual([
        ['a', 'a: for a'],
        ['b', 'b: for b'],
      ]);
    });

    it.each([
      [2, undefined, 2],
      [undefined, 3, 3],
      [undefined, undefined, 4],
      [0, undefined, 1],
    ])(
      'should with maxConcurrency %s and a limit of the swarm of %s keep %s runs in flight',
      async (maxConcurrency, limit, expected) => {
        let running = 0;
        let peak = 0;
        const finished: string[] = [];
        const agents = Array.from({ length: 6 }, (_, i) => createMockAgent(`a${i}`));
        const { coordinator } = coordinate(
          { agents, resources: { maxConcurrency: limit } },
          async (agent) => {
            peak = Math.max(peak, ++running);
            await sleep(agent.name === 'a0' ? 100 : 5);
            running--;
            finished.push(agent.name);
            return 'ok';
          }
        );

        const pending = coordinator.runAgentsParallel(
          agents.map((a) => ({ name: a.name, input: 'go' })),
          maxConcurrency
        );
        await vi.runAllTimersAsync();

        expect((await pending).size).toBe(6);
        expect(peak).toBe(expected);
        expect(finished.at(expected === 1 ? 0 : -1)).toBe('a0');
      }
    );

    const bBreaks: Answer = (agent) =>
      agent.name === 'b' ? Promise.reject(new Error('b broke')) : 'ok';

    it.each<[string, SwarmConfig['errorHandling']]>([
      ['no error handling', undefined],
      ['abort', { onAgentFailure: 'abort' }],
      [
        'exhausted retries',
        { onAgentFailure: 'retry', retry: { maxRetries: 1, backoff: 'constant', initialDelay: 0 } },
      ],
    ])('should fail when one agent fails with %s', async (_name, errorHandling) => {
      const { coordinator } = coordinate({ errorHandling }, bBreaks);

      await expect(coordinator.runAgentsParallel(everyone)).rejects.toThrow('b broke');
    });

    it('should start no more agents after a failure', async () => {
      const { coordinator, run } = coordinate({}, () => Promise.reject(new Error('broke')));

      await expect(coordinator.runAgentsParallel(everyone, 1)).rejects.toThrow('broke');
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('should return the agents that made it with partialResults, and fail with none', async () => {
      const errorHandling = { onAgentFailure: 'abort', partialResults: true } as const;
      const some = coordinate({ errorHandling }, bBreaks);
      const none = coordinate({ errorHandling }, () => Promise.reject(new Error('all broke')));

      expect([...(await some.coordinator.runAgentsParallel(everyone)).keys()]).toEqual(['a']);
      await expect(none.coordinator.runAgentsParallel(everyone)).rejects.toThrow('all broke');
    });
  });

  describe('budgets and limits', () => {
    const costly = (over: { totalTokens?: number; cost?: number } = {}) =>
      createMockRunResult('ok', {
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 10,
          cost: 0.1,
          duration: 5,
          ...over,
        },
      });

    it.each<[string, SwarmConfig['resources']]>([
      ['tokens', { tokenBudget: 20 }],
      ['cost', { costLimit: 0.2 }],
      ['time', { timeout: 2000 }],
    ])('should start no agent once the budget of %s is spent, per run', async (_n, resources) => {
      const { coordinator, run } = coordinate({ resources }, async () => {
        await sleep(1000);
        return costly();
      });
      const turn = async () => {
        const pending = coordinator.runAgent('a', 'x');
        pending.catch(() => {});
        await vi.runAllTimersAsync();
        return pending;
      };

      coordinator.beginRun({});
      await turn();
      await turn();
      await expect(turn()).rejects.toThrow('Swarm resource budget exceeded');
      expect(run).toHaveBeenCalledTimes(2);

      coordinator.beginRun({});
      await expect(turn()).resolves.toBeDefined();
    });

    it('should add up what every agent used', async () => {
      const { coordinator } = coordinate({}, (agent) =>
        agent.name === 'a' ? costly() : costly({ totalTokens: 7, cost: 0.5 })
      );
      await coordinator.runAgent('a', 'x');
      await coordinator.runAgent('b', 'x');
      vi.advanceTimersByTime(250);
      await coordinator.runAgent('a', 'x');

      expect(coordinator.getResourceUsage()).toEqual({
        totalTokens: 27,
        totalCost: 0.7,
        elapsedTime: 250,
        agentUsage: new Map([
          ['a', { tokens: 20, cost: 0.2, runs: 2, duration: 10 }],
          ['b', { tokens: 7, cost: 0.5, runs: 1, duration: 5 }],
        ]),
      });
    });

    it('should hold every agent to resources.perAgent, never raising its own limits', async () => {
      const agent = (name: string, maxTokens: number, maxIterations: number) =>
        new CoreAgent({ name, model: 'ollama/test', instructions: 'x', maxTokens, maxIterations });
      const big = agent('big', 4000, 20);
      const small = agent('small', 100, 2);
      const { coordinator, run } = coordinate({
        agents: [big, small],
        resources: { perAgent: { maxTokens: 500, maxIterations: 3, timeout: 1234 } },
      });

      await coordinator.runAgent('big', 'x');
      await coordinator.runAgent('big', 'x', undefined, { maxTokens: 64, timeout: 9999 });
      await coordinator.runAgent('small', 'x', undefined, { timeout: 50 });

      expect(
        run.mock.calls.map(([a, options]) => [
          a.name,
          a.config.maxTokens,
          a.config.maxIterations,
          options.timeout,
        ])
      ).toEqual([
        ['big', 500, 3, 1234],
        ['big', 64, 3, 1234],
        ['small', 100, 2, 50],
      ]);
      expect(coordinator.getAgent('big')?.agent).toBe(big);
    });
  });

  describe('pause, abort and reset', () => {
    it('should hold agents back while paused', async () => {
      const { coordinator, run } = coordinate();
      coordinator.pause();
      expect(coordinator.isPaused()).toBe(true);

      const pending = coordinator.runAgent('a', 'x');
      await vi.advanceTimersByTimeAsync(5000);
      expect(run).not.toHaveBeenCalled();

      coordinator.resume();
      expect(coordinator.isPaused()).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect((await pending).output).toBe('a done');
    });

    it('should let go of agents that wait in a pause when the swarm is aborted', async () => {
      const { coordinator, run } = coordinate();
      coordinator.pause();
      const pending = coordinator.runAgent('a', 'x');
      const rejected = expect(pending).rejects.toThrow('Swarm execution aborted');

      coordinator.abort();
      await vi.advanceTimersByTimeAsync(100);

      await rejected;
      expect(run).not.toHaveBeenCalled();
    });

    it('should cancel turns in flight on abort and start none until a reset', async () => {
      const { coordinator, run } = coordinate({}, (agent, options) =>
        options.input === 'slow' ? untilAborted(agent, options) : 'ok'
      );
      const pending = coordinator.runAgent('a', 'slow');
      const rejected = expect(pending).rejects.toThrow('run cancelled');
      await vi.advanceTimersByTimeAsync(0);

      coordinator.abort();

      await rejected;
      expect(coordinator.isAborted()).toBe(true);
      await expect(coordinator.runAgent('b', 'x')).rejects.toThrow('Swarm execution aborted');
      expect(run).toHaveBeenCalledTimes(1);

      coordinator.reset();
      expect(coordinator.isAborted()).toBe(false);
      await expect(coordinator.runAgent('b', 'x')).resolves.toBeDefined();
    });

    it('should cancel the turns of one run only through the signal of that run', async () => {
      const { coordinator } = coordinate({}, (agent, options) =>
        options.input === 'slow' ? untilAborted(agent, options) : 'ok'
      );
      const controller = new AbortController();
      coordinator.beginRun({ signal: controller.signal });
      const rejected = expect(coordinator.runAgent('a', 'slow')).rejects.toThrow('run cancelled');
      await vi.advanceTimersByTimeAsync(0);

      controller.abort();
      await rejected;
      coordinator.endRun();

      coordinator.beginRun({});
      await expect(coordinator.runAgent('a', 'fast')).resolves.toMatchObject({ output: 'ok' });
      expect(coordinator.isAborted()).toBe(false);
    });

    it('should forget everything of earlier runs on reset', async () => {
      const { coordinator, run } = coordinate();
      coordinator.beginRun({ threadId: 't-1', userId: 'alice' });
      await coordinator.messageBus.send({
        swarmId: 's',
        from: 'a',
        to: 'b',
        type: 'request',
        content: 'hi',
      });
      coordinator.blackboard.write('plan', 1, 'a');
      await coordinator.runAgent('a', 'x');
      coordinator.pause();

      coordinator.reset();

      expect(coordinator.isPaused()).toBe(false);
      expect(coordinator.getAgent('a')).toMatchObject({
        state: 'idle',
        messageCount: 0,
        tokenCount: 0,
      });
      expect(coordinator.getAgent('a')?.lastResult).toBeUndefined();
      expect(coordinator.messageBus.getAllMessages()).toEqual([]);
      expect(coordinator.blackboard.has('plan')).toBe(false);
      expect(coordinator.getResourceUsage()).toMatchObject({ totalTokens: 0, totalCost: 0 });
      await coordinator.runAgent('a', 'x');
      expect(run.mock.calls[1][1]).not.toHaveProperty('threadId');
      expect(run.mock.calls[1][1]).not.toHaveProperty('userId');
    });
  });

  describe('observability', () => {
    it('should log traces, messages and writes only when asked to', async () => {
      const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
      const span = {
        id: 'span_1',
        traceId: 'trace_1',
        name: 'llm.chat',
        kind: 'client' as const,
        status: 'ok' as const,
        startTime: 0,
        endTime: 5,
        duration: 5,
        attributes: { model: 'test' },
      };
      const work = async (observability?: SwarmConfig['observability']) => {
        info.mockClear();
        const { coordinator } = coordinate({ observability }, () =>
          createMockRunResult('ok', { trace: { traceId: 'trace_1', spans: [span] } })
        );
        await coordinator.runAgent('a', 'go');
        await coordinator.messageBus.send({
          swarmId: 's',
          from: 'a',
          to: 'b',
          type: 'request',
          content: 'hi',
        });
        coordinator.blackboard.write('plan', 1, 'a');
        return info.mock.calls;
      };

      expect(await work()).toEqual([]);
      expect(await work({ tracing: true })).toEqual([
        [
          '[Swarm] agent trace',
          expect.objectContaining({
            swarm: 'test-swarm',
            agent: 'a',
            traceId: 'trace_1',
            spans: [expect.objectContaining({ name: 'llm.chat', duration: 5 })],
          }),
        ],
      ]);
      expect(await work({ messageLogging: true })).toEqual([
        ['[Swarm] message', expect.objectContaining({ from: 'a', to: 'b', content: 'hi' })],
      ]);
      expect(await work({ blackboardLogging: true })).toEqual([
        ['[Swarm] blackboard write', expect.objectContaining({ section: 'plan', version: 1 })],
      ]);
    });
  });
});
