import { describe, it, expect, beforeEach } from 'vitest';
import type { SwarmEvent, ToolContext } from '@cogitator-ai/types';
import { createVotingTools } from '../../tools/voting';
import { InMemoryBlackboard } from '../../communication/blackboard';
import { SwarmEventEmitterImpl } from '../../communication/event-emitter';

const ctx: ToolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

interface ConsensusState {
  topic: string;
  currentRound: number;
  maxRounds: number;
  votes: { agentName: string; decision: string; weight: number; round: number }[];
  threshold: number;
  resolution: string;
  voters?: number;
  totalWeight?: number;
}

describe('voting tools', () => {
  let blackboard: InMemoryBlackboard;
  let events: SwarmEventEmitterImpl;
  let emitted: SwarmEvent[];

  beforeEach(() => {
    blackboard = new InMemoryBlackboard({ enabled: true, sections: {}, trackHistory: false });
    events = new SwarmEventEmitterImpl();
    emitted = [];
    events.on('*', (e) => {
      emitted.push(e);
    });
  });

  const state = () => blackboard.read<ConsensusState>('consensus');

  function openSession(overrides: Partial<ConsensusState> = {}) {
    const session: ConsensusState = {
      topic: 'Best framework',
      currentRound: 1,
      maxRounds: 3,
      votes: [],
      threshold: 0.66,
      resolution: 'majority',
      ...overrides,
    };
    blackboard.write('consensus', session, 'system');
  }

  const startRound = (round: number) =>
    blackboard.write('consensus', { ...state(), currentRound: round }, 'system');

  const voter = (name: string, weight?: number) =>
    createVotingTools(blackboard, events, name, weight);

  async function castAll(votes: Record<string, [decision: string, weight?: number]>) {
    for (const [name, [decision, weight]] of Object.entries(votes)) {
      await voter(name, weight).castVote.execute({ decision }, ctx);
    }
  }

  it('refuses every action without a consensus session', async () => {
    const tools = voter('alpha');
    const error = 'No active consensus session';

    expect(await tools.castVote.execute({ decision: 'x' }, ctx)).toEqual({ success: false, error });
    expect(await tools.changeVote.execute({ newDecision: 'x' }, ctx)).toEqual({
      success: false,
      error,
    });
    expect(await tools.getVotes.execute({}, ctx)).toEqual({ success: false, error, votes: [] });
    expect(await tools.getConsensusStatus.execute({}, ctx)).toEqual({ active: false, error });
    expect(blackboard.has('consensus')).toBe(false);
  });

  describe('cast_vote', () => {
    it('records the vote with its weight, reasoning and round, and reports it', async () => {
      openSession();

      const result = await voter('lead', 3).castVote.execute(
        { decision: 'React', reasoning: 'Fast UI', confidence: 0.9 },
        ctx
      );

      expect(result).toEqual({
        success: true,
        voteRecorded: true,
        round: 1,
        decision: 'React',
        weight: 3,
      });
      expect(state()).toMatchObject({
        topic: 'Best framework',
        votes: [
          { agentName: 'lead', decision: 'React', reasoning: 'Fast UI', weight: 3, round: 1 },
        ],
      });
      expect(emitted).toMatchObject([
        {
          type: 'consensus:vote',
          agentName: 'lead',
          data: { agent: 'lead', decision: 'React', round: 1, confidence: 0.9 },
        },
      ]);
    });

    it('takes one vote per agent and round', async () => {
      openSession();
      const alpha = voter('alpha');

      await alpha.castVote.execute({ decision: 'React' }, ctx);
      expect(await alpha.castVote.execute({ decision: 'Vue' }, ctx)).toEqual({
        success: false,
        error: 'You already voted this round. Use change_vote to modify your vote.',
      });
      await voter('beta').castVote.execute({ decision: 'Vue' }, ctx);
      startRound(2);
      await alpha.castVote.execute({ decision: 'Svelte' }, ctx);

      expect(state().votes.map((v) => [v.agentName, v.round, v.decision])).toEqual([
        ['alpha', 1, 'React'],
        ['beta', 1, 'Vue'],
        ['alpha', 2, 'Svelte'],
      ]);
    });
  });

  describe('change_vote', () => {
    it('replaces only the own vote of the current round', async () => {
      openSession();
      const alpha = voter('alpha');
      await alpha.castVote.execute({ decision: 'React' }, ctx);
      startRound(2);
      await castAll({ alpha: ['React'], beta: ['Vue'] });
      emitted.length = 0;

      const result = await alpha.changeVote.execute(
        { newDecision: 'Angular', reasoning: 'Changed mind' },
        ctx
      );

      expect(result).toEqual({
        success: true,
        previousDecision: 'React',
        newDecision: 'Angular',
        round: 2,
      });
      expect(state().votes).toMatchObject([
        { agentName: 'alpha', round: 1, decision: 'React' },
        { agentName: 'beta', round: 2, decision: 'Vue' },
        { agentName: 'alpha', round: 2, decision: 'Angular', reasoning: 'Changed mind' },
      ]);
      expect(emitted).toMatchObject([
        {
          type: 'consensus:vote:changed',
          data: { agent: 'alpha', previousDecision: 'React', newDecision: 'Angular', round: 2 },
        },
      ]);
    });

    it('casts the vote when there is none to change', async () => {
      openSession();
      await voter('beta').castVote.execute({ decision: 'Vue' }, ctx);

      const result = await voter('alpha').changeVote.execute({ newDecision: 'Svelte' }, ctx);

      expect(result).toMatchObject({ success: true, previousDecision: null });
      expect(state().votes.map((v) => v.decision)).toEqual(['Vue', 'Svelte']);
      expect(await voter('beta').changeVote.execute({ newDecision: 'Solid' }, ctx)).toMatchObject({
        previousDecision: 'Vue',
      });
    });
  });

  describe('get_votes', () => {
    it('counts votes by decision, whatever its case, spacing or markup', async () => {
      openSession();
      await castAll({ alpha: ['React'], beta: ['  **react.**', 3], gamma: ['Vue'] });

      const result = await voter('alpha').getVotes.execute({}, ctx);

      expect(result).toMatchObject({
        success: true,
        currentRound: 1,
        totalVotes: 3,
        threshold: 0.66,
        resolution: 'majority',
        summary: [
          { decision: 'react', count: 2, weightedCount: 4, voters: ['alpha', 'beta'] },
          { decision: 'vue', count: 1, weightedCount: 1, voters: ['gamma'] },
        ],
      });
    });

    it('lists the votes of all rounds or of one, with reasoning on request', async () => {
      openSession();
      const alpha = voter('alpha');
      await alpha.castVote.execute({ decision: 'React', reasoning: 'Ecosystem' }, ctx);
      startRound(2);
      await alpha.castVote.execute({ decision: 'Vue' }, ctx);

      const all = await alpha.getVotes.execute({}, ctx);
      const first = await alpha.getVotes.execute({ round: 1, includeReasoning: true }, ctx);

      expect(all.votes).toEqual([
        { agent: 'alpha', decision: 'React', round: 1, weight: 1 },
        { agent: 'alpha', decision: 'Vue', round: 2, weight: 1 },
      ]);
      expect(first.totalVotes).toBe(1);
      expect(first.votes).toEqual([
        { agent: 'alpha', decision: 'React', round: 1, weight: 1, reasoning: 'Ecosystem' },
      ]);
    });
  });

  describe('get_consensus_status', () => {
    it('describes a round nobody has voted in, without the votes of earlier rounds', async () => {
      openSession({ maxRounds: 5 });
      const alpha = voter('alpha');
      await alpha.castVote.execute({ decision: 'X' }, ctx);
      expect(await alpha.getConsensusStatus.execute({}, ctx)).toMatchObject({ hasVoted: true });
      startRound(2);

      expect(await alpha.getConsensusStatus.execute({}, ctx)).toEqual({
        active: true,
        topic: 'Best framework',
        currentRound: 2,
        maxRounds: 5,
        roundsRemaining: 3,
        threshold: 0.66,
        resolution: 'majority',
        currentVotes: 0,
        leadingDecision: '',
        leadingVotes: 0,
        consensusRatio: 0,
        wouldReachConsensus: false,
        hasVoted: false,
      });
    });

    it.each([
      ['majority', 0.6, 'x', 2, 0.67, true],
      ['majority', 0.8, 'x', 2, 0.67, false],
      ['weighted', 0.6, 'y', 10, 0.83, true],
      ['weighted', 0.9, 'y', 10, 0.83, false],
    ])(
      'measures a %s vote against a threshold of %d',
      async (resolution, threshold, leadingDecision, leadingVotes, consensusRatio, reached) => {
        openSession({ resolution, threshold });
        await castAll({ alpha: ['X', 1], beta: ['X', 1], gamma: ['Y', 10] });

        expect(await voter('delta').getConsensusStatus.execute({}, ctx)).toMatchObject({
          currentVotes: 3,
          leadingDecision,
          leadingVotes,
          consensusRatio,
          wouldReachConsensus: reached,
          hasVoted: false,
        });
      }
    );

    it.each<[string, Partial<ConsensusState>, Record<string, [string, number?]>, boolean]>([
      ['a tie', { threshold: 0.5 }, { a: ['X'], b: ['Y'] }, false],
      ['a lead among those who voted only', { threshold: 0.5, voters: 5 }, { a: ['X'] }, false],
      ['a lead among all voters', { threshold: 0.5, voters: 3 }, { a: ['X'], b: ['X'] }, true],
      [
        'too little of the whole weight',
        { threshold: 0.5, resolution: 'weighted', totalWeight: 10 },
        { a: ['X', 4] },
        false,
      ],
      [
        'one dissent from a unanimous vote',
        { threshold: 0.5, resolution: 'unanimous', voters: 3 },
        { a: ['X'], b: ['X'], c: ['Y'] },
        false,
      ],
      [
        'a unanimous vote',
        { threshold: 0.5, resolution: 'unanimous', voters: 2 },
        { a: ['X'], b: ['x'] },
        true,
      ],
    ])('judges %s as the strategy does', async (_name, session, votes, reached) => {
      openSession(session);
      await castAll(votes);

      expect(await voter('a').getConsensusStatus.execute({}, ctx)).toMatchObject({
        wouldReachConsensus: reached,
      });
    });
  });
});
