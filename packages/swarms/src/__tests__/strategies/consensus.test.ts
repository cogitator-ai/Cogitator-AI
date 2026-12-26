import { describe, it, expect, beforeEach } from 'vitest';
import type { ConsensusConfig, SwarmEvent, ToolContext } from '@cogitator-ai/types';
import { ConsensusStrategy } from '../../strategies/consensus';
import { createVotingTools } from '../../tools/voting';
import { MockCoordinator } from './__mocks__/mock-coordinator';
import { createMockSwarmAgent } from './__mocks__/mock-helpers';

const ctx: ToolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

describe('ConsensusStrategy', () => {
  let coordinator: MockCoordinator;

  beforeEach(() => {
    coordinator = new MockCoordinator();
  });

  function addVoters(answers: Record<string, string>) {
    for (const [name, answer] of Object.entries(answers)) {
      coordinator.addAgent(createMockSwarmAgent(name));
      coordinator.setAgentResponse(name, answer);
    }
  }

  const decide = (config: Partial<ConsensusConfig> = {}) =>
    new ConsensusStrategy(coordinator, {
      maxRounds: 1,
      resolution: 'majority',
      threshold: 0.5,
      onNoConsensus: 'escalate',
      ...config,
    }).execute({ input: 'the topic', context: { tenant: 'acme' } });

  /** The winning decision, or null when the voters did not agree */
  async function decision(config: Partial<ConsensusConfig> = {}) {
    const output = String((await decide(config)).output);
    return /CONSENSUS REACHED\n\nDecision: (.*)/.exec(output)?.[1] ?? null;
  }

  it('should need two voters, the supervisor not being one', async () => {
    addVoters({ solo: 'VOTE: yes' });
    await expect(decide()).rejects.toThrow('Consensus strategy requires at least 2 agents');

    coordinator.addAgent(createMockSwarmAgent('boss', { role: 'supervisor' }));
    await expect(decide()).rejects.toThrow('Consensus strategy requires at least 2 voting agents');
  });

  describe('reading votes', () => {
    it.each([
      ['a VOTE line', 'VOTE: approve\nBecause it is good', 'approve', 'Because it is good'],
      ['a lower-case vote line', 'vote: approve', 'approve', ''],
      [
        'a decision line',
        'After thinking, decision: approve',
        'approve',
        'After thinking, decision: approve',
      ],
      [
        'the VOTE line before an earlier decision line',
        'My decision: maybe\nVOTE: approve',
        'approve',
        'My decision: maybe',
      ],
      [
        'a VOTE line after an echo of the template',
        'VOTE: [your decision]\nVOTE: approve\nok',
        'approve',
        'VOTE: [your decision]\n\nok',
      ],
      [
        'a decision line after an echo of the template',
        'Decision: <your new decision>\nselect: approve',
        'approve',
        'Decision: <your new decision>\nselect: approve',
      ],
    ])('should read %s', async (_name, answer, expected, reasoning) => {
      addVoters({ a: answer, b: 'VOTE: approve' });

      const { votes } = await decide();

      expect(votes?.get('a_round1')).toEqual({ decision: expected, reasoning, weight: 1 });
    });

    it('should ask once more for the vote when an answer has none', async () => {
      addVoters({ a: '', b: 'VOTE: 4' });
      coordinator.setAgentResponse('a', (input) =>
        input.startsWith('Your last answer had no vote') ? 'VOTE: 4' : 'VOTE: [your decision]'
      );

      const result = await decide({ resolution: 'unanimous' });

      expect(result.output).toContain('CONSENSUS REACHED');
      expect(coordinator.getCalls().map((c) => c.agent)).toEqual(['a', 'a', 'b']);
      expect(coordinator.getCallsFor('a')[1].input).toContain('the topic');
      expect(result.agentResults.get('a_round1_vote')?.output).toBe('VOTE: 4');
    });

    it('should count an agent that still does not vote as an abstention', async () => {
      addVoters({ a: 'VOTE: yes', b: 'I am not sure', c: 'no comment' });
      const warnings: unknown[] = [];
      coordinator.events.on('consensus:vote', (e) => {
        warnings.push(e.data);
      });

      const result = await decide();

      expect(result.output).toContain('NO CONSENSUS');
      expect(coordinator.getCallsFor('b')).toHaveLength(2);
      expect([...result.votes!.keys()]).toEqual(['a_round1']);
      expect(warnings).toEqual([
        { warning: 'missing-votes', expected: 3, received: 1, missing: ['b', 'c'] },
      ]);
    });

    it('should prefer votes cast through the voting tools, the last one of the round', async () => {
      for (const name of ['a', 'b']) {
        coordinator.addAgent(createMockSwarmAgent(name));
        const tools = createVotingTools(coordinator.blackboard, coordinator.events, name, 9);
        coordinator.setAgentResponse(name, async () => {
          await tools.castVote.execute({ decision: 'mysql' }, ctx);
          await tools.changeVote.execute({ newDecision: ' postgres ', reasoning: 'json' }, ctx);
          return 'VOTE: mongo';
        });
      }

      const result = await decide({ resolution: 'unanimous' });

      expect(result.output).toContain('Decision: postgres\n');
      expect(result.votes?.get('a_round1')).toEqual({
        decision: 'postgres',
        reasoning: 'json',
        weight: 1,
      });
      expect(coordinator.blackboard.read('consensus')).toMatchObject({
        votes: [{ agentName: 'a' }, { agentName: 'b' }],
      });
    });
  });

  describe('resolution', () => {
    it.each<[string, string[], Partial<ConsensusConfig>, string | null]>([
      ['a majority over the threshold', ['yes', 'yes', 'no'], { threshold: 0.66 }, 'yes'],
      ['a share equal to the threshold', ['yes', 'yes', 'no', 'maybe'], {}, 'yes'],
      ['a majority below the threshold', ['yes', 'yes', 'no'], { threshold: 0.75 }, null],
      ['three different votes', ['yes', 'no', 'maybe'], {}, null],
      ['a tie at the threshold', ['red', 'red', 'blue', 'blue'], {}, null],
      ['one decision in other words', ['**Option A**', 'option a.', 'B'], {}, '**Option A**'],
      ['one decision in sloppy quotes', ['"react. "', 'react', 'vue'], {}, '"react. "'],
      ['a threshold above 1 as all votes', ['yes', 'yes'], { threshold: 7 }, 'yes'],
      ['a threshold of 0 as a lead', ['yes', 'yes', 'no'], { threshold: 0 }, 'yes'],
      ['all alike as unanimous', ['Yes', 'YES', 'yes'], { resolution: 'unanimous' }, 'Yes'],
      ['one dissent as not unanimous', ['yes', 'yes', 'no'], { resolution: 'unanimous' }, null],
    ])('should take %s', async (_name, votes, config, expected) => {
      addVoters(Object.fromEntries(votes.map((vote, i) => [`voter-${i}`, `VOTE: ${vote}`])));

      expect(await decision(config)).toBe(expected);
    });

    it('should not take the votes cast as unanimous when somebody abstains', async () => {
      addVoters({ a: 'VOTE: yes', b: 'VOTE: yes', c: 'hm' });

      expect(await decision({ resolution: 'unanimous' })).toBeNull();
    });

    it('should weigh votes by the config, then by the agent, then as 1', async () => {
      addVoters({ junior: 'VOTE: b', extra: 'VOTE: b' });
      coordinator.addAgent(createMockSwarmAgent('expert', { weight: 5 }));
      coordinator.setAgentResponse('expert', 'VOTE: a');
      const weighted = { resolution: 'weighted', threshold: 0.7 } as const;

      const result = await decide(weighted);
      expect(result.output).toContain('Decision: a');
      expect(result.output).toContain('expert: a (weight: 5)\n');
      expect(result.output).toContain('junior: b\n');
      const instructions = coordinator.getCallsFor('expert')[0].context?.consensusInstructions;
      expect(instructions).toContain('Your weight in this vote: 5');
      expect(instructions).toContain('its weighted vote reaches 70% of total weight');

      expect(await decision({ ...weighted, weights: { expert: 1, junior: 8 } })).toBe('b');
      expect(await decision({ ...weighted, threshold: 0.8 })).toBeNull();
    });
  });

  describe('rounds', () => {
    it('should discuss until the voters agree, showing them the earlier round', async () => {
      addVoters({ firm: 'VOTE: yes\nIt is safe', open: '' });
      coordinator.setAgentResponse('open', (input) =>
        input.startsWith('Continue') ? 'VOTE: yes' : 'VOTE: no'
      );

      const result = await decide({ maxRounds: 3, resolution: 'unanimous', threshold: 1 });

      expect(coordinator.getCalls().map((c) => c.agent)).toEqual(['firm', 'open', 'firm', 'open']);
      const [first, , second] = coordinator.getCalls();
      expect(first.input).toContain('the topic');
      expect(first.context).toMatchObject({
        tenant: 'acme',
        consensusContext: {
          round: 1,
          totalRounds: 3,
          resolution: 'unanimous',
          threshold: 1,
          previousVotes: 'No previous votes.',
          previousDiscussion: '',
        },
        consensusInstructions: expect.stringContaining('Round 1 of 3'),
      });
      expect(second.input).toContain('[firm]: VOTE: yes\nIt is safe\n\n[open]: VOTE: no');
      expect(second.context?.consensusContext).toMatchObject({
        round: 2,
        previousVotes: 'firm: yes\nopen: no',
      });
      expect(result.output).toContain('Rounds: 2');
      expect([...result.agentResults.keys()]).toEqual([
        'firm_round1',
        'open_round1',
        'firm_round2',
        'open_round2',
      ]);
      expect([...result.votes!].map(([key, vote]) => [key, vote])).toMatchObject([
        ['firm_round1', { decision: 'yes' }],
        ['open_round1', { decision: 'no' }],
        ['firm_round2', { decision: 'yes' }],
        ['open_round2', { decision: 'yes' }],
      ]);
    });

    it('should write down the votes of every round and the tally of the last', async () => {
      addVoters({ a: 'VOTE: Yes', b: 'VOTE: no' });

      const { output } = await decide({ maxRounds: 2 });
      expect(coordinator.getCalls()[0].context?.consensusInstructions).toContain(
        'wins if it receives 50% or more of the votes'
      );

      const round = (n: number) => `Round ${n}:\n  a: Yes\n  b: no\n\n`;
      expect(output).toContain(
        `=== Vote History ===\n\n${round(1)}${round(2)}` +
          '=== Final Vote Tally ===\n  yes: 1 votes\n  no: 1 votes\n'
      );
    });

    it('should report rounds, turns and the decision as events and on the blackboard', async () => {
      addVoters({ a: 'VOTE: yes', b: 'VOTE: yes' });
      const events: SwarmEvent[] = [];
      coordinator.events.on('*', (e) => {
        events.push(e);
      });

      await decide({ maxRounds: 2 });

      expect(events.map((e) => [e.type, e.data])).toEqual([
        ['consensus:round', { round: 1, total: 2 }],
        ['consensus:turn', { round: 1, agent: 'a' }],
        ['consensus:turn', { round: 1, agent: 'b' }],
        [
          'consensus:reached',
          {
            round: 1,
            decision: 'yes',
            votes: [{ decision: 'yes', count: 2, weightedCount: 2, voters: ['a', 'b'] }],
          },
        ],
      ]);
      expect(coordinator.blackboard.read('consensus')).toMatchObject({
        topic: 'the topic',
        maxRounds: 2,
        currentRound: 1,
        resolution: 'majority',
        threshold: 0.5,
        votes: [
          { agentName: 'a', decision: 'yes', round: 1 },
          { agentName: 'b', decision: 'yes', round: 1 },
        ],
      });
    });
  });

  describe('without consensus', () => {
    beforeEach(() => {
      addVoters({ a: 'VOTE: option-1', b: 'VOTE: option-2' });
    });

    it('should fail in fail mode', async () => {
      await expect(decide({ onNoConsensus: 'fail', maxRounds: 2 })).rejects.toThrow(
        'Consensus not reached after 2 rounds'
      );
    });

    it('should ask for a human in escalate mode', async () => {
      const { output } = await decide({ onNoConsensus: 'escalate' });

      expect(output).toMatch(/^ESCALATION REQUIRED\n\nNO CONSENSUS/);
      expect(output).toContain('Please escalate to human decision-maker.');
    });

    it('should let the supervisor decide, from the votes and the discussion', async () => {
      coordinator.addAgent(createMockSwarmAgent('boss', { role: 'supervisor' }));
      coordinator.setAgentResponse('boss', 'FINAL DECISION: option-1');

      const result = await decide({ onNoConsensus: 'supervisor-decides' });

      expect(result.output).toBe('FINAL DECISION: option-1');
      expect(result.agentResults.get('boss')?.output).toBe('FINAL DECISION: option-1');
      expect(coordinator.getCallsFor('boss')).toMatchObject([
        {
          input: expect.stringContaining('a: option-1\nb: option-2'),
          context: {
            tenant: 'acme',
            supervisorContext: { noConsensusEscalation: true, rounds: 1, totalVotes: 2 },
          },
        },
      ]);
    });

    it('should report no consensus when there is no supervisor to decide', async () => {
      const { output } = await decide({ onNoConsensus: 'supervisor-decides' });

      expect(output).toMatch(/^NO CONSENSUS/);
    });
  });

  it('should leave the supervisor out of a vote that reaches consensus', async () => {
    addVoters({ a: 'VOTE: yes', b: 'VOTE: yes' });
    coordinator.addAgent(createMockSwarmAgent('boss', { role: 'supervisor' }));
    coordinator.setAgentResponse('boss', 'VOTE: no');

    expect(await decision({ resolution: 'unanimous' })).toBe('yes');
    expect(coordinator.getCallsFor('boss')).toEqual([]);
  });
});
