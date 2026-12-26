import { describe, it, expect, beforeEach } from 'vitest';
import type { DebateConfig, SwarmEvent } from '@cogitator-ai/types';
import { DebateStrategy } from '../../strategies/debate';
import { MockCoordinator } from './__mocks__/mock-coordinator';
import { createMockRunResult, createMockSwarmAgent } from './__mocks__/mock-helpers';

describe('DebateStrategy', () => {
  let coordinator: MockCoordinator;

  beforeEach(() => {
    coordinator = new MockCoordinator();
  });

  type Role = 'advocate' | 'critic' | 'moderator' | undefined;

  function addAgents(agents: Record<string, Role>) {
    for (const [name, role] of Object.entries(agents)) {
      coordinator.addAgent(createMockSwarmAgent(name, { role }));
      coordinator.setAgentResponse(name, `${name} speaks`);
    }
  }

  const debate = (config: Partial<DebateConfig> = {}) =>
    new DebateStrategy(coordinator, { rounds: 1, ...config }).execute({
      input: 'the topic',
      context: { tenant: 'acme' },
    });

  const agentsCalled = () => coordinator.getCalls().map((c) => c.agent);

  const instructionsOf = (name: string) =>
    coordinator.getCallsFor(name)[0]?.context?.debateInstructions as string;

  describe('who debates', () => {
    it('should need two debaters besides the moderator', async () => {
      addAgents({ solo: 'advocate', mod: 'moderator' });

      await expect(debate()).rejects.toThrow('Debate strategy requires at least 2 debating agents');
      expect(coordinator.getCalls()).toEqual([]);
    });

    it('should let advocates speak before critics and leave agents without a role out', async () => {
      addAgents({ con: 'critic', extra: undefined, pro: 'advocate' });

      await debate();

      expect(agentsCalled()).toEqual(['pro', 'con']);
      expect(instructionsOf('pro')).toContain('IN FAVOR');
      expect(instructionsOf('con')).toContain('AGAINST');
    });

    it('should let everyone but the moderator debate when nobody is advocate or critic', async () => {
      addAgents({ a: undefined, mod: 'moderator', b: undefined });

      await debate();

      expect(agentsCalled()).toEqual(['a', 'b', 'mod']);
      expect(instructionsOf('a')).toContain('Present your perspective');
      expect(coordinator.getCallsFor('a')[0].context?.debateContext).toMatchObject({
        role: 'debater',
      });
    });
  });

  it.each([0, -1, 1.5])('should refuse %d rounds', async (rounds) => {
    addAgents({ pro: 'advocate', con: 'critic' });

    await expect(debate({ rounds })).rejects.toThrow('at least 1 round');
  });

  it('should give every debater a turn per round, with the arguments of earlier rounds', async () => {
    addAgents({ pro: 'advocate', con: 'critic' });
    coordinator.setAgentResponse('pro', (input) => (input === 'the topic' ? 'first' : 'second'));

    const result = await debate({ rounds: 2, format: 'freeform' });

    expect(agentsCalled()).toEqual(['pro', 'con', 'pro', 'con']);
    const [opening, reply, later] = coordinator.getCalls();
    expect([opening.input, reply.input]).toEqual(['the topic', 'the topic']);
    expect(opening.context).toMatchObject({
      tenant: 'acme',
      debateContext: { round: 1, totalRounds: 2, role: 'advocate', previousArguments: '' },
    });
    expect(instructionsOf('pro')).toContain('round 1 of 2');
    expect(later.input).toBe(
      'Continue the debate on: the topic\n\nPrevious arguments:\n' +
        '[pro (advocate)]: first\n\n[con (critic)]: con speaks'
    );
    expect(later.context?.debateContext).toMatchObject({ round: 2, format: 'freeform' });
    expect([...result.agentResults.keys()]).toEqual([
      'pro_round1',
      'con_round1',
      'pro_round2',
      'con_round2',
    ]);
    expect(
      (result.debateTranscript ?? []).map((m) => [m.from, m.metadata?.round, m.content])
    ).toEqual([
      ['pro', 1, 'first'],
      ['con', 1, 'con speaks'],
      ['pro', 2, 'second'],
      ['con', 2, 'con speaks'],
    ]);
  });

  it('should label turns of debaters without a role by name alone', async () => {
    addAgents({ tomas: undefined, nadia: undefined });

    await debate({ rounds: 2 });

    expect(coordinator.getLastCallFor('tomas')?.input).toContain('[nadia]: nadia speaks');
  });

  it('should report rounds and turns as events and on the blackboard', async () => {
    addAgents({ pro: 'advocate', con: 'critic' });
    const events: SwarmEvent[] = [];
    coordinator.events.on('*', (e) => {
      events.push(e);
    });

    await debate({ rounds: 2 });

    expect(events.map((e) => [e.type, e.data])).toEqual(
      [1, 2].flatMap((round) => [
        ['debate:round', { round, total: 2 }],
        ['debate:turn', { round, agent: 'pro', role: 'advocate' }],
        ['debate:turn', { round, agent: 'con', role: 'critic' }],
      ])
    );
    expect(coordinator.blackboard.read('debate')).toMatchObject({
      topic: 'the topic',
      rounds: 2,
      currentRound: 2,
      arguments: [
        { agent: 'pro', round: 1, argument: 'pro speaks' },
        { agent: 'con', round: 1 },
        { agent: 'pro', round: 2 },
        { agent: 'con', round: 2 },
      ],
    });
  });

  describe('synthesis', () => {
    beforeEach(() => {
      addAgents({ pro: 'advocate', con: 'critic' });
    });

    it('should end with the answer of the moderator, who reads the whole transcript', async () => {
      addAgents({ mod: 'moderator' });
      coordinator.setAgentResponse(
        'mod',
        createMockRunResult('balanced', { structured: { winner: 'pro' } })
      );

      const result = await debate({ rounds: 2 });

      expect(result).toMatchObject({ output: 'balanced', structured: { winner: 'pro' } });
      expect(result.agentResults.get('mod')?.output).toBe('balanced');
      const call = coordinator.getLastCallFor('mod');
      expect(call?.input).toContain('Synthesize the following debate on the topic: "the topic"');
      expect(call?.input.match(/\[(pro \(advocate\)|con \(critic\))\]: /g)).toHaveLength(4);
      expect(call?.context).toEqual({
        tenant: 'acme',
        moderatorContext: { debateRounds: 2, participantCount: 2, format: 'structured' },
      });
    });

    it('should give the moderator a custom synthesis task when one is set', async () => {
      addAgents({ mod: 'moderator' });

      await debate({ synthesisPrompt: 'Pick for {topic}:\n{transcript}\nAgain: {topic}' });

      expect(coordinator.getLastCallFor('mod')?.input).toBe(
        'Pick for the topic:\n[pro (advocate)]: pro speaks\n\n[con (critic)]: con speaks\nAgain: the topic'
      );
    });

    it('should list the arguments by debater and round without a moderator', async () => {
      const result = await debate({ rounds: 2 });

      expect(result.output).toBe(
        'Debate Summary on: "the topic"\n\n' +
          '=== pro ===\nRound 1: pro speaks\nRound 2: pro speaks\n\n' +
          '=== con ===\nRound 1: con speaks\nRound 2: con speaks\n\n'
      );
      expect(result.structured).toBeUndefined();
    });
  });

  describe('maxTokensPerTurn', () => {
    const turn = (
      output: string,
      outputTokens: number,
      extra: { reasoningTokens?: number; truncated?: boolean; toolCalled?: boolean } = {}
    ) =>
      createMockRunResult(output, {
        usage: {
          inputTokens: 100,
          outputTokens,
          totalTokens: 100 + outputTokens,
          cost: 0,
          duration: 10,
          ...(extra.reasoningTokens !== undefined && { reasoningTokens: extra.reasoningTokens }),
        },
        ...(extra.truncated && { truncated: true }),
        ...(extra.toolCalled && { toolCalls: [{ id: 'c1', name: 'search', arguments: {} }] }),
      });

    beforeEach(() => {
      addAgents({ pro: 'advocate', con: 'critic' });
    });

    /** Debates with `pro` answering with `turns` in order, and gives the limits it got */
    async function limitsFor(turns: ReturnType<typeof turn>[], config: Partial<DebateConfig> = {}) {
      let call = 0;
      coordinator.setAgentResponse('pro', () => turns[Math.min(call++, turns.length - 1)]);
      const result = await debate({ maxTokensPerTurn: 128, ...config });
      const limits = coordinator.getCallsFor('pro').map((c) => c.options?.maxTokens);
      return { limits, result };
    }

    it('should cap every debater and tell them how long an answer may be', async () => {
      const { limits } = await limitsFor([turn('The case for', 100)]);

      expect(limits).toEqual([128]);
      expect(coordinator.getCallsFor('con')[0].options).toEqual({ maxTokens: 128 });
      expect(instructionsOf('pro')).toContain('Keep your answer within about 96 words');
    });

    it('should set no limit without it', async () => {
      const { limits } = await limitsFor([turn('', 5, { reasoningTokens: 5 })], {
        maxTokensPerTurn: undefined,
      });

      expect(limits).toEqual([undefined]);
      expect(instructionsOf('pro')).not.toContain('Keep your answer within');
    });

    it('should run again a turn a reasoning model came back from empty, with room to reason', async () => {
      const { limits, result } = await limitsFor([
        turn('', 128, { reasoningTokens: 128, truncated: true }),
        turn('The case for', 900, { reasoningTokens: 700 }),
      ]);

      expect(limits).toEqual([128, 128 + 4096]);
      expect(result.agentResults.get('pro_round1')?.output).toBe('The case for');
    });

    it('should run again an empty turn after reasoning that was not reported as cut off', async () => {
      const { limits } = await limitsFor([turn(' ', 90, { reasoningTokens: 90 }), turn('ok', 9)]);

      expect(limits).toEqual([128, 128 + 4096]);
    });

    it('should give a turn cut off by long reasoning twice the reasoning it spent', async () => {
      const { limits } = await limitsFor([
        turn('The case f', 6000, { reasoningTokens: 5900, truncated: true }),
        turn('The case for', 9000, { reasoningTokens: 8800 }),
      ]);

      expect(limits).toEqual([128, 128 + 5900 * 2]);
    });

    it('should spot a starved turn of a provider that reports no reasoning tokens', async () => {
      const { limits } = await limitsFor([
        turn('The', 128, { truncated: true }),
        turn('The case for', 900),
      ]);

      expect(limits).toEqual([128, 128 + 4096]);
    });

    it.each([
      [
        'a long answer of a model that does not reason',
        turn('word '.repeat(110), 128, { truncated: true }),
      ],
      ['an empty turn of a model that does not reason', turn('', 128)],
      [
        'a turn that called tools',
        turn('', 128, { reasoningTokens: 128, truncated: true, toolCalled: true }),
      ],
      [
        'the summed output of a finished turn',
        turn('The case for, after a search', 5000, { reasoningTokens: 3000 }),
      ],
    ])('should not run again %s', async (_name, only) => {
      expect((await limitsFor([only])).limits).toEqual([128]);
    });

    it('should give reasoningTokensPerTurn from the first try and on the retry', async () => {
      const { limits } = await limitsFor(
        [turn('', 2128, { reasoningTokens: 500, truncated: true }), turn('ok', 1)],
        { reasoningTokensPerTurn: 2000 }
      );

      expect(limits).toEqual([2128, 2128]);
    });
  });
});
