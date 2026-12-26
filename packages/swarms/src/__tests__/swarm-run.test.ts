import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Cogitator } from '@cogitator-ai/core';
import type { SwarmEvent } from '@cogitator-ai/types';
import { Swarm, SwarmTimeoutError } from '../swarm';
import {
  createMockAgent,
  createMockCogitator,
  createMockRunResult,
  sleep,
} from './strategies/__mocks__/mock-helpers';

function roundRobin(cogitator: Cogitator, names = ['a']) {
  return new Swarm(cogitator, {
    name: 'run-swarm',
    strategy: 'round-robin',
    agents: names.map((n) => createMockAgent(n)),
  });
}

describe('Swarm.run', () => {
  it('should refuse a second run while one is going on', async () => {
    const { cogitator } = createMockCogitator(async () => {
      await sleep(1);
      return 'ok';
    });
    const swarm = roundRobin(cogitator);

    const first = swarm.run({ input: 'one' });
    await expect(swarm.run({ input: 'two' })).rejects.toThrow('is already running');
    await first;
    await expect(swarm.run({ input: 'three' })).resolves.toBeDefined();
  });

  it('should call back for agents, events and messages of this run only', async () => {
    const { cogitator } = createMockCogitator(async (agent) => {
      await swarm.messageBus.send({
        swarmId: swarm.id,
        from: agent.name,
        to: 'broadcast',
        type: 'notification',
        content: 'hello team',
      });
      return 'done';
    });
    const swarm = roundRobin(cogitator, ['a', 'b']);
    const calls: unknown[] = [];

    await swarm.run({
      input: 'x'.repeat(200),
      onAgentStart: (name) => calls.push(['start', name]),
      onMessage: (message) => calls.push(['message', message.content]),
      onAgentComplete: (name, result) => calls.push(['complete', name, result.output]),
      onEvent: (event: SwarmEvent) => {
        if (event.type.startsWith('swarm:')) calls.push([event.type, event.data]);
      },
    });

    const expected = [
      ['swarm:start', { swarmId: swarm.id, strategy: 'round-robin', input: 'x'.repeat(100) }],
      ['start', 'a'],
      ['message', 'hello team'],
      ['complete', 'a', 'done'],
      ['swarm:complete', { swarmId: swarm.id, outputLength: 4, agentCount: 1 }],
    ];
    expect(calls).toEqual(expected);
    await swarm.run({ input: 'again' });
    expect(calls).toEqual(expected);
  });

  it('should report the error of an agent and of the run', async () => {
    const { cogitator } = createMockCogitator(() => Promise.reject(new Error('model offline')));
    const swarm = roundRobin(cogitator);
    const errors: unknown[] = [];
    swarm.on('swarm:error', (e) => {
      errors.push(e.data);
    });

    await expect(
      swarm.run({ input: 'go', onAgentError: (name, error) => errors.push([name, error]) })
    ).rejects.toThrow('model offline');

    expect(errors).toEqual([
      ['a', new Error('model offline')],
      { swarmId: swarm.id, error: 'model offline' },
    ]);
  });

  it('should run every agent in the thread and for the user of the run', async () => {
    const { cogitator, run } = createMockCogitator();
    const swarm = roundRobin(cogitator);

    await swarm.run({ input: 'go', threadId: 't-7', userId: 'alice', saveHistory: false });
    await swarm.run({ input: 'go', threadId: 't-8' });

    expect(run.mock.calls[0][1]).toMatchObject({
      threadId: 't-7:a',
      userId: 'alice',
      saveHistory: false,
    });
    expect(run.mock.calls[1][1].threadId).toBe('t-8:a');
    expect(run.mock.calls[1][1]).not.toHaveProperty('userId');
  });

  it('should keep the history of events and messages for queries', async () => {
    const { cogitator } = createMockCogitator();
    const swarm = roundRobin(cogitator, ['a', 'b']);

    await swarm.run({ input: 'go' });
    const message = await swarm.messageBus.send({
      swarmId: swarm.id,
      from: 'a',
      to: 'b',
      type: 'notification',
      content: 'ping',
    });
    swarm.messageBus.markAsRead('b', [message.id]);

    expect(swarm.events.getEventsByType('swarm:complete')).toHaveLength(1);
    expect(swarm.events.getEventsByAgent('a').map((e) => e.type)).toContain('agent:complete');
    expect(swarm.messageBus.getUnreadMessages('b')).toEqual([]);
    expect(swarm.getResourceUsage().totalTokens).toBe(150);
  });
});

describe('Swarm subscriptions', () => {
  it('should deliver until unsubscribed, and once-handlers a single time', async () => {
    const swarm = roundRobin(createMockCogitator().cogitator);
    const handler = vi.fn();
    const once = vi.fn();
    const never = vi.fn();

    const unsubscribe = swarm.on('swarm:complete', handler);
    swarm.once('swarm:complete', once);
    swarm.once('swarm:complete', never)();
    await swarm.run({ input: 'one' });
    unsubscribe();
    await swarm.run({ input: 'two' });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(once).toHaveBeenCalledTimes(1);
    expect(never).not.toHaveBeenCalled();
  });

  it('should outlive the assessment, which happens once before the first run', async () => {
    const swarm = new Swarm(
      createMockCogitator().cogitator,
      { name: 'assessed', strategy: 'round-robin', agents: [createMockAgent('a')] },
      { enabledProviders: [], preferLocal: false }
    );
    const complete = vi.fn();
    const once = vi.fn();
    const removed = vi.fn();
    const assessed = vi.fn();
    swarm.on('swarm:complete', complete);
    swarm.once('swarm:start', once);
    swarm.on('swarm:start', removed)();
    swarm.on('assessor:complete', assessed);

    await swarm.run({ input: 'one' });
    await swarm.run({ input: 'two' });

    expect(complete).toHaveBeenCalledTimes(2);
    expect(once).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
    expect(assessed).toHaveBeenCalledTimes(1);
    expect(swarm.getLastAssessment()?.assignments.map((a) => a.agentName)).toEqual(['a']);
  });
});

describe('Swarm.dryRun', () => {
  it('should offer only cloud models the runtime has a configured provider for', async () => {
    const run = vi.fn(async () => createMockRunResult('ok'));
    const route = (model: string) => {
      if (!model.startsWith('google/')) throw new Error('API key is required');
      return { model };
    };
    const cogitator = { run, route, resolveModel: () => 'ollama/test' } as unknown as Cogitator;
    const swarm = new Swarm(
      cogitator,
      { name: 'assessed', strategy: 'round-robin', agents: [createMockAgent('a')] },
      { enabledProviders: ['openai', 'anthropic', 'google'] }
    );

    const assessment = await swarm.dryRun({ input: 'Summarize the report' });

    expect(assessment.discoveredModels.length).toBeGreaterThan(0);
    expect(assessment.discoveredModels.every((m) => m.provider === 'google')).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it('should need an assessor', async () => {
    await expect(
      roundRobin(createMockCogitator().cogitator).dryRun({ input: 'x' })
    ).rejects.toThrow('Assessor not configured');
  });
});

describe('Swarm approvals', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const negotiation = () =>
    new Swarm(createMockCogitator().cogitator, {
      name: 'deal',
      strategy: 'negotiation',
      agents: [createMockAgent('buyer'), createMockAgent('seller')],
      negotiation: {
        maxRounds: 1,
        onDeadlock: 'escalate',
        approvalGates: [{ trigger: 'deadlock' }],
      },
    });

  const answer = (requestId: string) => ({
    requestId,
    decision: 'approved',
    approved: true,
    respondedBy: 'cfo',
    respondedAt: 0,
    continueNegotiation: false,
  });

  it('should wait for an approval until it is answered through the swarm', async () => {
    const swarm = negotiation();
    let requestId = '';
    swarm.on('negotiation:approval-required', (event) => {
      requestId = (event.data as { request: { id: string } }).request.id;
    });
    const received = vi.fn();
    swarm.on('negotiation:approval-received', received);

    const pending = swarm.run({ input: 'agree on a price' });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(received).not.toHaveBeenCalled();
    swarm.respondToApproval(requestId, answer(requestId));

    expect((await pending).negotiationResult?.outcome).toBe('escalated');
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ agentName: 'cfo' }));
  });

  it('should stop waiting when the run times out or the swarm is aborted', async () => {
    const swarm = negotiation();
    const timedOut = expect(
      swarm.run({ input: 'agree on a price', timeout: 50 })
    ).rejects.toBeInstanceOf(SwarmTimeoutError);
    await vi.advanceTimersByTimeAsync(50);
    await timedOut;

    const aborted = expect(swarm.run({ input: 'agree on a price' })).rejects.toThrow(
      'Swarm execution aborted'
    );
    await vi.advanceTimersByTimeAsync(50);
    swarm.abort();
    await aborted;
  });

  it('should refuse answers for a swarm that does not negotiate', () => {
    const swarm = roundRobin(createMockCogitator().cogitator);

    expect(() => swarm.respondToApproval('approval_x', answer('approval_x'))).toThrow(
      'has no approvals'
    );
  });
});
