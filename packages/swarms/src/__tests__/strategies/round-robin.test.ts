import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { SwarmEvent } from '@cogitator-ai/types';
import { RoundRobinStrategy } from '../../strategies/round-robin';
import { MockCoordinator } from './__mocks__/mock-coordinator';
import { createMockRunResult, createMockSwarmAgent } from './__mocks__/mock-helpers';

function coordinatorWith(...names: string[]): MockCoordinator {
  const coordinator = new MockCoordinator();
  for (const name of names) {
    coordinator.addAgent(createMockSwarmAgent(name));
    coordinator.setAgentResponse(name, `Response from ${name}`);
  }
  return coordinator;
}

const agentsCalled = (coordinator: MockCoordinator) => coordinator.getCalls().map((c) => c.agent);

const byUser = (input: unknown) => String(input).split(':')[0];

describe('RoundRobinStrategy', () => {
  let coordinator: MockCoordinator;

  beforeEach(() => {
    coordinator = coordinatorWith('agent-1', 'agent-2', 'agent-3');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runAll(strategy: RoundRobinStrategy, inputs: string[]) {
    for (const input of inputs) await strategy.execute({ input });
  }

  it('should throw when no agents exist', async () => {
    await expect(
      new RoundRobinStrategy(new MockCoordinator()).execute({ input: 'test' })
    ).rejects.toThrow('Round-robin strategy requires at least 1 agent');
  });

  it('should take the agents in turn and wrap around after the last one', async () => {
    const strategy = new RoundRobinStrategy(coordinator);

    await runAll(strategy, ['1', '2', '3']);
    const fourth = await strategy.execute({ input: '4' });

    expect(agentsCalled(coordinator)).toEqual(['agent-1', 'agent-2', 'agent-3', 'agent-1']);
    expect(fourth.output).toBe('Response from agent-1');
    expect([...fourth.agentResults.keys()]).toEqual(['agent-1']);
  });

  it('should pick any agent of the swarm in random rotation', async () => {
    const strategy = new RoundRobinStrategy(coordinator, { rotation: 'random' });
    const random = vi.spyOn(Math, 'random');

    random.mockReturnValue(0.99);
    await strategy.execute({ input: 'a' });
    random.mockReturnValue(0);
    await strategy.execute({ input: 'b' });
    random.mockReturnValue(0.5);
    await strategy.execute({ input: 'c' });

    expect(agentsCalled(coordinator)).toEqual(['agent-3', 'agent-1', 'agent-2']);
  });

  it('should pass the run context and the structured output through', async () => {
    coordinator.setAgentResponse(
      'agent-1',
      createMockRunResult('done', { structured: { ok: true } })
    );

    const result = await new RoundRobinStrategy(coordinator).execute({
      input: 'test',
      context: { tenant: 'acme' },
    });

    expect(result.structured).toEqual({ ok: true });
    expect(coordinator.getLastCall()?.context).toMatchObject({
      tenant: 'acme',
      roundRobinContext: { selectedAgent: 'agent-1', totalAgents: 3, rotation: 'sequential' },
    });
  });

  it('should report the assignment as an event and on the blackboard', async () => {
    const events: SwarmEvent[] = [];
    coordinator.events.on('round-robin:assigned', (e) => {
      events.push(e);
    });
    const strategy = new RoundRobinStrategy(coordinator);

    await runAll(strategy, ['1', '2']);

    expect(events.map((e) => e.data)).toEqual([
      { agent: 'agent-1', index: 0, sticky: false },
      { agent: 'agent-2', index: 1, sticky: false },
    ]);
    expect(coordinator.blackboard.read('round-robin')).toMatchObject({
      currentAgent: 'agent-2',
      currentIndex: 1,
      totalAgents: 3,
    });
  });

  describe('sticky sessions', () => {
    beforeEach(() => {
      coordinator = coordinatorWith('agent-1', 'agent-2');
    });

    it('should rotate new keys to the next agent and keep follow-ups on their agent', async () => {
      const strategy = new RoundRobinStrategy(coordinator, { sticky: true, stickyKey: byUser });
      const indexes: unknown[] = [];
      coordinator.events.on('round-robin:assigned', (e) => {
        indexes.push((e.data as { index: number }).index);
      });

      await runAll(strategy, ['user1:a', 'user2:a', 'user1:b', 'user3:a', 'user2:b']);

      expect(agentsCalled(coordinator)).toEqual([
        'agent-1',
        'agent-2',
        'agent-1',
        'agent-1',
        'agent-2',
      ]);
      expect(indexes).toEqual([0, 1, 0, 0, 1]);
    });

    it('should keep rotating when sticky is enabled without a stickyKey', async () => {
      await runAll(new RoundRobinStrategy(coordinator, { sticky: true }), ['1', '2', '3']);

      expect(agentsCalled(coordinator)).toEqual(['agent-1', 'agent-2', 'agent-1']);
    });

    it('should not stick when only a stickyKey is set', async () => {
      await runAll(new RoundRobinStrategy(coordinator, { stickyKey: byUser }), ['u:1', 'u:2']);

      expect(agentsCalled(coordinator)).toEqual(['agent-1', 'agent-2']);
    });

    it('should give a key another agent once its own agent has left the swarm', async () => {
      const strategy = new RoundRobinStrategy(coordinator, { sticky: true, stickyKey: byUser });
      await runAll(strategy, ['user1:a', 'user2:a']);

      coordinator.reset();
      coordinator.addAgent(createMockSwarmAgent('agent-1'));
      await runAll(strategy, ['user2:b', 'user2:c']);

      expect(agentsCalled(coordinator)).toEqual(['agent-1', 'agent-1']);
      expect(strategy.getState().stickyAssignments).toEqual({
        user1: 'agent-1',
        user2: 'agent-1',
      });
    });

    it('reset() should forget the rotation and the assignments', async () => {
      const strategy = new RoundRobinStrategy(coordinator, { sticky: true, stickyKey: byUser });
      await runAll(strategy, ['user1:a']);
      expect(strategy.getState()).toEqual({
        currentIndex: 1,
        stickyAssignments: { user1: 'agent-1' },
      });

      strategy.reset();

      expect(strategy.getState()).toEqual({ currentIndex: 0, stickyAssignments: {} });
    });
  });

  it('should start over when the swarm has fewer agents than the rotation reached', async () => {
    const strategy = new RoundRobinStrategy(coordinator);
    await runAll(strategy, ['1', '2']);

    coordinator.reset();
    coordinator.addAgent(createMockSwarmAgent('agent-1'));
    coordinator.addAgent(createMockSwarmAgent('agent-2'));
    await strategy.execute({ input: '3' });

    expect(agentsCalled(coordinator)).toEqual(['agent-1']);
  });
});
