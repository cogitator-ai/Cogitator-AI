import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type {
  NegotiationAgreement,
  NegotiationApprovalGate,
  NegotiationApprovalRequest,
  NegotiationApprovalResponse,
  NegotiationOffer,
  NegotiationState,
  NegotiationTerm,
  SwarmEvent,
} from '@cogitator-ai/types';
import { InMemoryApprovalStore } from '@cogitator-ai/workflows';
import { SwarmEventEmitterImpl } from '../communication';
import { TurnManager, ConvergenceCalculator, ApprovalIntegration } from '../strategies/negotiation';

const term = (
  termId: string,
  value: NegotiationTerm['value'],
  over: Partial<NegotiationTerm> = {}
): NegotiationTerm => ({ termId, label: termId, value, negotiable: true, priority: 1, ...over });

const offer = (
  from: string,
  terms: NegotiationTerm[] = [],
  over: Partial<NegotiationOffer> = {}
): NegotiationOffer => ({
  id: `${from}-offer`,
  from,
  to: 'other',
  terms,
  reasoning: '',
  timestamp: 0,
  status: 'pending',
  round: 1,
  phase: 'proposal',
  ...over,
});

describe('TurnManager', () => {
  const lap = (manager: TurnManager, turns: number) =>
    Array.from({ length: turns }, () => {
      const agent = manager.getCurrentAgent();
      manager.advance();
      return agent;
    });

  it('should give turns in order and count rounds', () => {
    const manager = new TurnManager({ agents: ['a', 'b'], turnOrder: 'round-robin' });

    expect(manager.getCurrentRound()).toBe(1);
    expect(lap(manager, 3)).toEqual(['a', 'b', 'a']);
    expect(manager.getCurrentRound()).toBe(2);
    expect([manager.getAgentTurnCount('a'), manager.getAgentTurnCount('b')]).toEqual([2, 1]);

    manager.reset();
    expect(manager.getCurrentAgent()).toBe('a');
    expect(manager.getCurrentRound()).toBe(1);
    expect(manager.getTurnHistory()).toEqual([]);
  });

  it('should have no turns without agents', () => {
    const manager = new TurnManager({ agents: [], turnOrder: 'round-robin' });

    expect(manager.getCurrentAgent()).toBeNull();
    expect(manager.advance()).toBeNull();
  });

  it('should order agents by weight in priority mode, 1 being the default', () => {
    const manager = new TurnManager({
      agents: ['light', 'plain', 'heavy'],
      turnOrder: 'priority',
      weights: { light: 0.5, heavy: 3 },
    });

    expect(lap(manager, 3)).toEqual(['heavy', 'plain', 'light']);
  });

  it('should put agents with the most pending offers first in dynamic mode only', () => {
    const pending = [offer('a', [], { to: 'c' }), offer('b', [], { to: ['c', 'b'] })];
    const order = (turnOrder: 'dynamic' | 'round-robin') => {
      const manager = new TurnManager({ agents: ['a', 'b', 'c'], turnOrder });
      manager.reorderDynamic(pending);
      const current = manager.getCurrentAgent();
      manager.reset();
      return [current, lap(manager, 3)];
    };

    expect(order('dynamic')).toEqual(['a', ['c', 'b', 'a']]);
    expect(order('round-robin')).toEqual(['a', ['a', 'b', 'c']]);
  });

  it('should keep the turn with the agent that has it when dynamic mode reorders', () => {
    const manager = new TurnManager({ agents: ['a', 'b', 'c'], turnOrder: 'dynamic' });

    manager.reorderDynamic([offer('a', [], { to: 'b' })]);

    expect(lap(manager, 3)).toEqual(['a', 'c', 'b']);
  });

  it('should tell how long a turn has left, and record a skipped one', () => {
    vi.useFakeTimers();
    try {
      const manager = new TurnManager({
        agents: ['a', 'b'],
        turnOrder: 'round-robin',
        turnTimeout: 100,
      });
      expect(manager.isTurnExpired()).toBe(false);
      expect(manager.getRemainingTurnTime()).toBe(100);

      manager.startTurn();
      vi.advanceTimersByTime(100);
      expect(manager.isTurnExpired()).toBe(false);
      vi.advanceTimersByTime(20);
      expect(manager.isTurnExpired()).toBe(true);
      expect(manager.getRemainingTurnTime()).toBe(0);

      expect(manager.skipCurrentAgent()).toBe('b');
      expect(manager.getTurnHistory()[0]).toMatchObject({ agent: 'a', action: 'turn_skipped' });
      expect(manager.getRemainingTurnTime()).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ConvergenceCalculator', () => {
  let calculator: ConvergenceCalculator;

  beforeEach(() => {
    calculator = new ConvergenceCalculator({
      stagnationThreshold: 0.05,
      maxRoundsWithoutProgress: 2,
    });
  });

  it.each<[string, NegotiationTerm['value'][], number]>([
    ['equal numbers', [100, 100], 1],
    ['two different numbers', [80, 120], 0],
    ['numbers with some in the middle', [90, 95, 100], 1 - 2 * Math.sqrt(1 / 6)],
    ['equal words', ['wire', 'wire'], 1],
    ['three different words', ['wire', 'check', 'cash'], 1 / 3],
    ['a single position', [100], 0],
  ])('should measure the agreement on %s', (_name, values, expected) => {
    const offers = values.map((value, i) => offer(`p${i}`, [term('price', value)]));

    expect(calculator.calculateTermConvergence(offers, 'price')).toBeCloseTo(expected, 10);
  });

  it('should average the terms of open offers of this round and the one before', () => {
    const terms = [term('price', 100), term('method', 'wire')];
    const metrics = calculator.calculateOverallConvergence(
      [
        offer('a', terms, { round: 2 }),
        offer('b', [term('price', 100), term('method', 'cash')], { round: 3, status: 'accepted' }),
        offer('a', [term('price', 1)], { round: 1 }),
        offer('b', [term('price', 2)], { round: 3, status: 'rejected' }),
      ],
      3
    );

    expect(metrics).toMatchObject({
      round: 3,
      termConvergence: { price: 1, method: 0.5 },
      overallConvergence: 0.75,
      acceptanceRate: 0.5,
    });
  });

  it('should measure how far positions moved since the round before', () => {
    const drift = (before: NegotiationTerm[], after: NegotiationTerm[]) =>
      new ConvergenceCalculator({
        stagnationThreshold: 0.05,
        maxRoundsWithoutProgress: 2,
      }).calculateOverallConvergence(
        [offer('a', before, { round: 1 }), offer('a', after, { round: 2 })],
        2
      ).positionDrift;

    expect(drift([term('price', 50)], [term('price', 70)])).toBeCloseTo(0.2);
    const range = { min: 0, max: 40 };
    expect(drift([term('price', 50, { range })], [term('price', 70)])).toBeCloseTo(0.5);
    expect(drift([term('price', 0)], [term('price', 900)])).toBe(1);
    expect(drift([term('x', 'red'), term('y', 1)], [term('x', 'blue'), term('y', 1)])).toBe(0.5);
    expect(drift([term('x', 1)], [term('x', 1), term('y', 1)])).toBe(0.5);
  });

  describe('trend', () => {
    /** Plays rounds in which two parties agree on the given share of ten terms */
    const rounds = (...shares: number[]) =>
      shares.map((share, i) => {
        const position = (side: number) =>
          Array.from({ length: 10 }, (_, n) => term(`t${n}`, n < share * 10 ? 0 : side));
        const round = 2 * i;
        return calculator.calculateOverallConvergence(
          [offer('a', position(1), { round }), offer('b', position(2), { round })],
          round
        );
      });

    it('should see the parties get closer and estimate the rounds left', () => {
      expect(rounds(0.1, 0.3, 0.5).at(-1)).toMatchObject({
        overallConvergence: 0.5,
        convergenceTrend: 'improving',
        roundsWithoutProgress: 0,
        estimatedRoundsToConvergence: 3,
      });
      expect(calculator.isStagnant()).toBe(false);
    });

    it('should see the parties drift apart', () => {
      const last = rounds(0.8, 0.8, 0.2).at(-1);

      expect(last?.convergenceTrend).toBe('declining');
      expect(last?.estimatedRoundsToConvergence).toBeUndefined();
    });

    it('should see no progress after the configured rounds', () => {
      expect(rounds(0.3, 0.5, 0.5).at(-1)?.roundsWithoutProgress).toBe(1);
      expect(calculator.isStagnant()).toBe(false);
      expect(rounds(0.5).at(-1)).toMatchObject({
        convergenceTrend: 'improving',
        roundsWithoutProgress: 2,
      });
      expect(calculator.isStagnant()).toBe(true);

      calculator.reset();
      expect(calculator.isStagnant()).toBe(false);
      expect(calculator.getHistory()).toEqual([]);
    });

    it('should expect no more rounds once the parties agree', () => {
      expect(rounds(1)[0].estimatedRoundsToConvergence).toBe(0);
    });
  });

  describe('suggestCompromise', () => {
    it('should average numeric terms by priority and tell who gives up how much', () => {
      const suggestion = calculator.suggestCompromise([
        offer('a', [term('price', 100, { priority: 3 })]),
        offer('b', [term('price', 200, { priority: 1 })]),
      ]);

      expect(suggestion).toMatchObject({
        type: 'split_difference',
        suggestedTerms: [{ termId: 'price', value: 125 }],
        expectedImpact: [
          { agent: 'a', gain: 0.75, sacrifice: 0 },
          { agent: 'b', gain: 0, sacrifice: 0.75 },
        ],
      });
    });

    it.each<[string, NegotiationOffer[]]>([
      [
        'one open offer',
        [offer('a', [term('x', 1)]), offer('b', [term('x', 2)], { status: 'rejected' })],
      ],
      ['no term both name', [offer('a', [term('x', 1)]), offer('b', [term('y', 2)])]],
      ['no numbers', [offer('a', [term('x', 'red')]), offer('b', [term('x', 'blue')])]],
      [
        'nothing negotiable',
        [
          offer('a', [term('x', 1, { negotiable: false })]),
          offer('b', [term('x', 2, { negotiable: false })]),
        ],
      ],
    ])('should have nothing to suggest with %s', (_name, offers) => {
      expect(calculator.suggestCompromise(offers)).toBeNull();
    });
  });
});

describe('ApprovalIntegration', () => {
  let events: SwarmEventEmitterImpl;
  let emitted: SwarmEvent[];

  beforeEach(() => {
    vi.useFakeTimers();
    events = new SwarmEventEmitterImpl();
    emitted = [];
    events.on('*', (e) => {
      emitted.push(e);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const state = (over: Partial<NegotiationState> = {}): NegotiationState => ({
    negotiationId: 'n-1',
    phase: 'proposal',
    round: 3,
    maxRounds: 10,
    offers: [],
    coalitions: [],
    interests: { a: { declared: [], redlines: [] } },
    currentTurn: null,
    turnHistory: [],
    pendingApprovals: [],
    convergenceHistory: [
      {
        round: 3,
        overallConvergence: 0.6,
        termConvergence: {},
        positionDrift: 0,
        acceptanceRate: 0,
        roundsWithoutProgress: 0,
        convergenceTrend: 'stable',
        timestamp: 0,
      },
    ],
    startedAt: 0,
    lastActivityAt: 0,
    ...over,
  });

  const integration = (gates: NegotiationApprovalGate[] = [], store?: InMemoryApprovalStore) =>
    new ApprovalIntegration({ gates, store, negotiationId: 'n-1' });

  const requestIn = (event = emitted.find((e) => e.type === 'negotiation:approval-required')) =>
    (event?.data as { request: NegotiationApprovalRequest }).request;

  const yes = (requestId: string): NegotiationApprovalResponse => ({
    requestId,
    decision: 'approved',
    approved: true,
    respondedBy: 'cfo',
    respondedAt: 1,
    continueNegotiation: false,
  });

  describe('gates', () => {
    const details = { offer: offer('a', [term('price', 1000)], { to: ['b', 'c'] }) };

    it.each([
      [undefined, true],
      ['always', true],
      ['term:price>999.5', true],
      ['term:price>1000', false],
      ['term:price>=1000', true],
      ['term:price>=1001', false],
      ['term:price<1001', true],
      ['term:price<1000', false],
      ['term:price<=1000', true],
      ['term:price<=999', false],
      ['term:price==1000', true],
      ['term:price==999', false],
      ['term:price>-5', true],
      ['term:other>1', false],
      ['term:price~1', false],
      ['round>2', true],
      ['round>3', false],
      ['parties>2', true],
      ['parties>3', false],
      ['convergence>0.5', true],
      ['convergence>0.6', false],
    ])('should with the condition %s ask: %s', (condition, asks) => {
      const gate = { trigger: 'high-value-term', condition } as const;

      expect(
        integration([gate]).shouldTriggerApproval('high-value-term', state(), details)
      ).toEqual(asks ? gate : null);
    });

    it('should take the first gate of the trigger whose condition holds', () => {
      const gates: NegotiationApprovalGate[] = [
        { trigger: 'deadlock', assignee: 'other trigger' },
        { trigger: 'agreement-reached', condition: 'parties>5', assignee: 'board' },
        { trigger: 'agreement-reached', condition: 'parties>1', assignee: 'cfo' },
        { trigger: 'agreement-reached', assignee: 'late' },
      ];
      const agreement: NegotiationAgreement = {
        id: 'x',
        parties: ['a', 'b'],
        terms: [],
        reachedVia: 'consensus',
        timestamp: 0,
        sourceOffers: [],
        requiresApproval: true,
      };
      const approval = integration(gates);

      expect(
        approval.shouldTriggerApproval('agreement-reached', state(), { agreement })?.assignee
      ).toBe('cfo');
      expect(approval.shouldTriggerApproval('coalition-formed', state())).toBeNull();
    });
  });

  it('should describe what has to be approved', () => {
    const made = offer('a', [term('price', 1)], { to: ['b', 'c'] });
    const gate = { trigger: 'high-value-term', assignee: 'cfo' } as const;
    void integration().requestApproval(gate, state(), events, { offer: made });
    void integration().requestApproval({ trigger: 'deadlock' }, state(), events);

    expect(emitted.map((e) => requestIn(e))).toMatchObject([
      {
        workflowId: 'n-1',
        type: 'approve-reject',
        assignee: 'cfo',
        triggeredBy: 'high-value-term',
        proposalSnapshot: made,
        partiesInvolved: ['a', 'b', 'c'],
        convergenceAtRequest: 0.6,
        description: expect.stringContaining('offer from a'),
      },
      { partiesInvolved: ['a'], description: expect.stringContaining('after 3 rounds') },
    ]);
  });

  it('should wait for an answer, taking the first one', async () => {
    const approval = integration();
    const answer = approval.requestApproval({ trigger: 'deadlock' }, state(), events);
    const { id } = requestIn();
    expect(approval.getPendingCount()).toBe(1);

    approval.submitResponse('another', yes('another'));
    approval.submitResponse(id, yes(id));
    approval.submitResponse(id, { ...yes(id), decision: 'rejected', approved: false });

    await expect(answer).resolves.toEqual(yes(id));
    expect(approval.getPendingCount()).toBe(0);
    expect(emitted.slice(1)).toMatchObject([
      { type: 'negotiation:approval-received', data: { requestId: id, response: yes(id) } },
    ]);
  });

  it.each([
    ['approve', true, true, []],
    ['reject', false, false, []],
    ['escalate', false, true, ['negotiation:escalation']],
  ] as const)(
    'should on a timeout with %s answer %s',
    async (timeoutAction, approved, continueNegotiation, more) => {
      const approval = integration();
      const answer = approval.requestApproval(
        { trigger: 'deadlock', timeout: 100, timeoutAction },
        state(),
        events
      );

      await vi.advanceTimersByTimeAsync(99);
      expect(approval.getPendingCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(await answer).toMatchObject({
        approved,
        decision: approved ? 'approved' : 'rejected',
        respondedBy: 'system',
        continueNegotiation,
      });
      expect(emitted.slice(1).map((e) => e.type)).toEqual(more);
    }
  );

  it('should not time out a request that was answered', async () => {
    const approval = integration();
    const answer = approval.requestApproval(
      { trigger: 'deadlock', timeout: 100, timeoutAction: 'escalate' },
      state(),
      events
    );
    approval.submitResponse(requestIn().id, yes(requestIn().id));
    await answer;

    expect(vi.getTimerCount()).toBe(0);
  });

  describe('with a store', () => {
    it.each([
      ['approved', true, false],
      [true, true, false],
      ['rejected', false, true],
    ])('should take the decision %s given through the store', async (decision, approved, goOn) => {
      const store = new InMemoryApprovalStore();
      const answer = integration([], store).requestApproval(
        { trigger: 'deadlock' },
        state(),
        events
      );
      const [request] = await store.getPendingRequests('n-1');

      await store.submitResponse({
        ...yes(request.id),
        decision,
        suggestedModifications: [term('price', 2)],
      } as NegotiationApprovalResponse);

      expect(await answer).toMatchObject({
        approved,
        continueNegotiation: goOn,
        respondedBy: 'cfo',
        suggestedModifications: [term('price', 2)],
      });
    });

    it('should record an answer given here in the store', async () => {
      const store = new InMemoryApprovalStore();
      const approval = integration([], store);
      const answer = approval.requestApproval({ trigger: 'deadlock' }, state(), events);
      await vi.advanceTimersByTimeAsync(0);
      const { id } = requestIn();

      approval.submitResponse(id, yes(id));
      await answer;

      expect(await store.getResponse(id)).toMatchObject({ respondedBy: 'cfo' });
    });
  });

  it('should settle everything pending as rejected on cancel, and fail it on abort', async () => {
    const approval = integration();
    const ask = () => approval.requestApproval({ trigger: 'deadlock' }, state(), events);
    const cancelled = [ask(), ask()];
    approval.cancelAll();

    expect(await Promise.all(cancelled)).toMatchObject([
      { approved: false, continueNegotiation: false },
      { approved: false, continueNegotiation: false },
    ]);

    const aborted = ask();
    approval.abortAll(new Error('stopped'));
    await expect(aborted).rejects.toThrow('stopped');
    expect(approval.getPendingCount()).toBe(0);
  });
});
