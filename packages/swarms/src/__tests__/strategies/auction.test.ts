import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AuctionConfig, SwarmEvent } from '@cogitator-ai/types';
import { AuctionStrategy } from '../../strategies/auction';
import { MockCoordinator } from './__mocks__/mock-coordinator';
import { createMockRunResult, createMockSwarmAgent } from './__mocks__/mock-helpers';

const isBid = (input: string) => input.includes('participating in an auction');

describe('AuctionStrategy', () => {
  let coordinator: MockCoordinator;

  beforeEach(() => {
    coordinator = new MockCoordinator();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Agents that answer the bid prompt with `bid` and the task with "<name> did it" */
  function addBidders(bids: Record<string, string>) {
    for (const [name, bid] of Object.entries(bids)) {
      coordinator.addAgent(createMockSwarmAgent(name, { expertise: [`${name}-skill`] }));
      coordinator.setAgentResponse(name, (input) => (isBid(input) ? bid : `${name} did it`));
    }
  }

  const auction = (config: Partial<AuctionConfig> = {}, input = 'the task') =>
    new AuctionStrategy(coordinator, {
      bidding: 'capability-match',
      selection: 'highest-bid',
      ...config,
    }).execute({ input, context: { tenant: 'acme' } });

  const board = () => coordinator.blackboard.read<Record<string, unknown>>('auction');

  it('should throw when no agents exist', async () => {
    await expect(auction()).rejects.toThrow('Auction strategy requires at least 1 agent');
  });

  it('should ask every agent for a bid and give the task to the highest bidder only', async () => {
    addBidders({ low: 'SCORE: 0.3', high: 'SCORE: 0.9', mid: 'SCORE: 0.5' });

    const result = await auction();

    const bidCalls = coordinator.getCalls().slice(0, 3);
    expect(bidCalls.map((c) => c.agent)).toEqual(['low', 'high', 'mid']);
    expect(bidCalls.every((c) => isBid(c.input) && c.input.includes('the task'))).toBe(true);
    expect(bidCalls[0].context).toEqual({
      tenant: 'acme',
      biddingContext: { isBidPhase: true, expertise: ['low-skill'] },
    });

    const execution = coordinator.getCalls().slice(3);
    expect(execution).toHaveLength(1);
    expect(execution[0]).toMatchObject({
      agent: 'high',
      input: 'the task',
      context: {
        tenant: 'acme',
        auctionContext: {
          wonBid: true,
          bidScore: 0.9,
          totalParticipants: 3,
          competingBids: 2,
        },
        auctionInstructions: expect.stringContaining('score of 0.90'),
      },
    });

    expect(result.auctionWinner).toBe('high');
    expect(result.output).toBe('high did it');
    expect([...result.agentResults.keys()]).toEqual(['high']);
    expect(result.bids).toEqual(
      new Map([
        ['low', 0.3],
        ['high', 0.9],
        ['mid', 0.5],
      ])
    );
  });

  it('should give a tie to the agent that comes first', async () => {
    addBidders({ first: 'SCORE: 0.7', second: 'SCORE: 0.7' });

    expect((await auction()).auctionWinner).toBe('first');
  });

  it.each([
    ['a plain score', 'SCORE: 0.75\nCAPABILITIES: x', 0.75],
    ['a lower-case label', 'score: 0.2', 0.2],
    ['a score above 1', 'SCORE: 1.5', 1],
    ['a score below 0', 'SCORE: -0.5', 0],
    ['a bold label', '**SCORE:** 0.9', 0.9],
    ['a score that is not a number', 'SCORE: very high', 0.5],
    ['dots in place of a number', 'SCORE: ...', 0.5],
    ['no score at all', 'I can do this task well', 0.5],
  ])('should read %s', async (_name, response, expected) => {
    addBidders({ bidder: response });

    expect((await auction()).bids?.get('bidder')).toBe(expected);
  });

  it('should keep the capabilities and reasoning of a bid, or the expertise without them', async () => {
    addBidders({
      detailed: 'SCORE: 0.8\nCAPABILITIES: coding, , testing \nREASONING: did it before\nand again',
      terse: 'SCORE: 0.1',
    });

    await auction();

    expect(board().bids).toEqual([
      {
        agentName: 'detailed',
        score: 0.8,
        capabilities: ['coding', 'testing'],
        reasoning: 'did it before\nand again',
      },
      { agentName: 'terse', score: 0.1, capabilities: ['terse-skill'], reasoning: undefined },
    ]);
  });

  describe('custom bidding', () => {
    it('should score agents with bidFunction and run only the winner', async () => {
      addBidders({ a: '', b: '' });
      const bidFunction = vi.fn(async (agent: { agent: { name: string } }) =>
        agent.agent.name === 'b' ? 0.9 : 0.3
      );

      const result = await auction({ bidding: 'custom', bidFunction });

      expect(bidFunction.mock.calls.map((call) => call.slice(1))).toEqual([
        ['the task'],
        ['the task'],
      ]);
      expect(result.auctionWinner).toBe('b');
      expect(coordinator.getCalls().map((c) => c.agent)).toEqual(['b']);
      expect(board().bids).toMatchObject([
        { agentName: 'a', capabilities: ['a-skill'] },
        { agentName: 'b', capabilities: ['b-skill'] },
      ]);
    });

    it('should count a bidFunction that throws as a zero bid', async () => {
      addBidders({ a: '', b: '' });

      const result = await auction({
        bidding: 'custom',
        bidFunction: (agent) => {
          if (agent.agent.name === 'a') throw new Error('Bid failed');
          return 0.5;
        },
      });

      expect(result.bids).toEqual(
        new Map([
          ['a', 0],
          ['b', 0.5],
        ])
      );
      expect(result.auctionWinner).toBe('b');
    });
  });

  describe('minBid', () => {
    it('should drop bids below minBid and keep one equal to it', async () => {
      addBidders({ below: 'SCORE: 0.49', equal: 'SCORE: 0.5' });

      const result = await auction({ minBid: 0.5 });

      expect(result.auctionWinner).toBe('equal');
      expect(result.bids).toEqual(new Map([['equal', 0.5]]));
      expect(coordinator.getLastCall()?.context?.auctionContext).toMatchObject({
        totalParticipants: 2,
        competingBids: 0,
      });
    });

    it('should fail without running the task when every bid is below minBid', async () => {
      addBidders({ a: 'SCORE: 0.1', b: 'SCORE: 0.2' });

      await expect(auction({ minBid: 0.5 })).rejects.toThrow(
        'No valid bids received (all below minimum threshold)'
      );
      expect(coordinator.getCalls().every((c) => isBid(c.input))).toBe(true);
    });
  });

  describe('weighted-random selection', () => {
    it.each([
      [0, 'a'],
      [0.19, 'a'],
      [0.21, 'b'],
      [0.99, 'b'],
    ])('should pick by share of the bids at random %d', async (random, winner) => {
      addBidders({ a: 'SCORE: 0.2', b: 'SCORE: 0.8' });
      vi.spyOn(Math, 'random').mockReturnValue(random);

      expect((await auction({ selection: 'weighted-random' })).auctionWinner).toBe(winner);
    });

    it('should pick evenly when every bid is zero', async () => {
      addBidders({ a: 'SCORE: 0', b: 'SCORE: 0', c: 'SCORE: 0' });
      vi.spyOn(Math, 'random').mockReturnValue(0.5);

      expect((await auction({ selection: 'weighted-random' })).auctionWinner).toBe('b');
    });
  });

  it('should report the auction as events and on the blackboard', async () => {
    addBidders({ a: 'SCORE: 0.6', b: 'SCORE: 0.4' });
    const events: SwarmEvent[] = [];
    const statuses: unknown[] = [];
    coordinator.events.on('*', (e) => {
      events.push(e);
    });
    coordinator.blackboard.subscribe('auction', (data) => {
      statuses.push((data as { status: string }).status);
    });

    await auction({}, 'x'.repeat(150));

    expect(events.map((e) => [e.type, e.data])).toEqual([
      ['auction:start', { task: 'x'.repeat(100), participants: ['a', 'b'] }],
      ['auction:bid', { agent: 'a', score: 0.6 }],
      ['auction:bid', { agent: 'b', score: 0.4 }],
      ['auction:winner', { winner: 'a', score: 0.6, totalBids: 2 }],
      ['auction:complete', { winner: 'a', success: true }],
    ]);
    expect(statuses).toEqual(['bidding', 'selecting', 'executing', 'completed']);
    expect(board()).toMatchObject({ winner: 'a', winningBid: 0.6, result: 'a did it' });
  });

  it('should pass the structured output of the winner through', async () => {
    coordinator.addAgent(createMockSwarmAgent('a'));
    coordinator.setAgentResponse('a', createMockRunResult('out', { structured: { data: 1 } }));

    const result = await auction({ bidding: 'custom', bidFunction: () => 1 });

    expect(result.structured).toEqual({ data: 1 });
  });
});
