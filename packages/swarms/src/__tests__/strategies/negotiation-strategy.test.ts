import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type {
  NegotiationApprovalGate,
  NegotiationApprovalRequest,
  NegotiationConfig,
  NegotiationState,
  NegotiationTerm,
  SwarmEvent,
  ToolContext,
} from '@cogitator-ai/types';
import { NegotiationStrategy } from '../../strategies/negotiation-strategy';
import { createNegotiationTools, type NegotiationTools } from '../../tools/negotiation';
import { MockCoordinator } from './__mocks__/mock-coordinator';
import { createMockSwarmAgent } from './__mocks__/mock-helpers';

const ctx: ToolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

const price = (value: number, over: Partial<NegotiationTerm> = {}): NegotiationTerm => ({
  termId: 'price',
  label: 'Price',
  value,
  negotiable: true,
  priority: 5,
  ...over,
});

type Act = (tools: NegotiationTools, round: number) => unknown;
type Moves = Partial<Record<'initialization' | 'proposal' | 'counter' | 'refinement', Act>>;

const offerTo =
  (to: string | string[], ...terms: NegotiationTerm[]): Act =>
  (tools) =>
    tools.makeOffer.execute({ to, terms, reasoning: 'fair' }, ctx);

describe('NegotiationStrategy', () => {
  let coordinator: MockCoordinator;
  let events: SwarmEvent[];

  beforeEach(() => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    coordinator = new MockCoordinator();
    events = [];
    coordinator.events.on('*', (e) => {
      events.push(e);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const state = () => coordinator.blackboard.read<NegotiationState>('negotiation');
  const eventsOf = (type: string) => events.filter((e) => e.type === type).map((e) => e.data);

  /** Adds a party that uses its negotiation tools in the given phases, a second per turn */
  function party(name: string, moves: Moves = {}) {
    const tools = createNegotiationTools(coordinator.blackboard, coordinator.events, name);
    coordinator.addAgent(createMockSwarmAgent(name));
    coordinator.setAgentResponse(name, async (_input, context) => {
      const { phase, round } = context?.negotiationContext as NegotiationState;
      vi.advanceTimersByTime(1000);
      await moves[phase as keyof Moves]?.(tools, round);
      return `${name} in ${phase}`;
    });
  }

  const accept =
    (when: (round: number) => boolean = () => true): Act =>
    async (tools, round) => {
      if (!when(round)) return;
      const { offers } = (await tools.getCurrentOffers.execute({}, ctx)) as {
        offers: { id: string; requiresMyResponse: boolean }[];
      };
      const offer = offers.filter((o) => o.requiresMyResponse).at(-1);
      if (offer) await tools.acceptOffer.execute({ offerId: offer.id }, ctx);
    };

  function negotiation(config: Partial<NegotiationConfig> = {}) {
    return new NegotiationStrategy(coordinator, {
      maxRounds: 1,
      onDeadlock: 'fail',
      turnTimeout: 0,
      ...config,
    });
  }

  async function negotiate(config: Partial<NegotiationConfig> = {}) {
    const result = await negotiation(config).execute({
      input: 'the widget',
      context: { tenant: 'acme' },
    });
    return { ...result, negotiation: result.negotiationResult! };
  }

  it('should need two parties, supervisor and moderator not being ones', async () => {
    party('solo');
    coordinator.addAgent(createMockSwarmAgent('boss', { role: 'supervisor' }));
    coordinator.addAgent(createMockSwarmAgent('host', { role: 'moderator' }));

    await expect(negotiate()).rejects.toThrow('Negotiation strategy requires at least 2 agents');
    expect(coordinator.getCalls()).toEqual([]);
  });

  describe('rounds and phases', () => {
    it('should ask for interests once, then for offers and answers in every round', async () => {
      party('buyer', {
        initialization: (tools) =>
          tools.declareInterests.execute({ interests: [price(90)], redlines: ['x'] }, ctx),
        proposal: offerTo('seller', price(100)),
      });
      party('seller');

      const result = await negotiate({ maxRounds: 2 });

      expect(eventsOf('negotiation:start')).toHaveLength(1);
      expect([...result.agentResults].map(([key, r]) => [key, r.output])).toEqual([
        ['buyer_init', 'buyer in initialization'],
        ['seller_init', 'seller in initialization'],
        ['buyer_proposal_r1', 'buyer in proposal'],
        ['seller_proposal_r1', 'seller in proposal'],
        ['seller_counter_r1', 'seller in counter'],
        ['buyer_proposal_r2', 'buyer in proposal'],
        ['seller_proposal_r2', 'seller in proposal'],
        ['seller_counter_r2', 'seller in counter'],
      ]);
      const [init, , proposal, , counter] = coordinator.getCalls();
      expect(init.input).toContain('Topic: the widget');
      expect(init.input).toContain("'declare_interests'");
      expect(proposal.input).toContain('Topic: the widget\nRound: 1 of 2');
      expect(proposal.input).toContain("'make_offer'");
      expect(proposal.context).toEqual({
        tenant: 'acme',
        negotiationContext: {
          phase: 'proposal',
          round: 1,
          maxRounds: 2,
          isMyTurn: true,
          myInterests: { declared: [price(90)], redlines: ['x'] },
        },
      });
      expect(counter.input).toContain("'accept_offer'");
      expect(eventsOf('negotiation:phase-change')).toEqual([
        { phase: 'initialization' },
        { phase: 'proposal', round: 1 },
        { phase: 'counter', round: 1 },
        { phase: 'proposal', round: 2 },
        { phase: 'counter', round: 2 },
      ]);
      expect(eventsOf('negotiation:round')).toEqual([
        { round: 1, maxRounds: 2 },
        { round: 2, maxRounds: 2 },
      ]);
      expect(eventsOf('negotiation:turn').slice(0, 2)).toEqual([
        { agent: 'buyer', round: 1, phase: 'proposal' },
        { agent: 'seller', round: 1, phase: 'proposal' },
      ]);
      expect(eventsOf('negotiation:convergence-update')).toMatchObject([
        { round: 1, metrics: { round: 1 } },
        { round: 2, metrics: { round: 2 } },
      ]);
      expect(result.negotiation).toMatchObject({
        outcome: 'deadlock',
        rounds: 2,
        duration: 8000,
        finalPositions: { buyer: { round: 2, terms: [price(100)] }, seller: undefined },
        convergenceHistory: [{ round: 1 }, { round: 2 }],
      });
    });

    describe('turnOrder', () => {
      const speakers = (phase: string) =>
        coordinator
          .getCalls()
          .filter((c) => (c.context?.negotiationContext as NegotiationState).phase === phase)
          .map((c) => c.agent);

      it('should start with the heaviest party on priority, by the config, then by the agent', async () => {
        party('light', { proposal: offerTo(['heavy', 'expert'], price(1)) });
        party('heavy', { proposal: offerTo('light', price(2)) });
        party('expert');
        coordinator.getAgent('expert')!.metadata.weight = 2;

        await negotiate({ turnOrder: 'priority', weights: { heavy: 3 } });

        expect(speakers('initialization')).toEqual(['heavy', 'expert', 'light']);
        expect(speakers('proposal')).toEqual(['heavy', 'expert', 'light']);
        expect(speakers('counter')).toEqual(['heavy', 'expert', 'light']);
      });

      it('should let the party with the most open offers answer first on dynamic', async () => {
        party('a', { proposal: offerTo('c', price(1)) });
        party('b', { proposal: offerTo(['a', 'c'], price(2)) });
        party('c');

        await negotiate({ turnOrder: 'dynamic' });

        expect(speakers('proposal')).toEqual(['a', 'b', 'c']);
        expect(speakers('counter')).toEqual(['c', 'a']);
      });
    });

    it('should publish rules that the tools hold the parties to', async () => {
      const outcomes: unknown[] = [];
      party('buyer', {
        proposal: async (tools, round) => {
          outcomes.push(await offerTo('seller', price(1))(tools, round));
          outcomes.push(await offerTo('seller', price(2))(tools, round));
          outcomes.push(
            await tools.proposeCoalition.execute(
              { name: 'x', invitees: ['seller'], sharedInterests: [], reasoning: '' },
              ctx
            )
          );
        },
      });
      party('seller');

      await negotiate({ maxOffersPerRound: 1, allowCoalitions: false });

      expect(outcomes).toMatchObject([
        { success: true },
        { error: 'Offer limit reached: at most 1 offers per round' },
        { error: 'Coalitions are not allowed in this negotiation' },
      ]);
    });

    it('should expire offers nobody answered in time', async () => {
      party('buyer', { proposal: offerTo('seller', price(100)) });
      party('seller', { counter: accept() });

      const result = await negotiate({ offerTimeout: 1500 });

      expect(result.negotiation.outcome).toBe('deadlock');
      expect(result.negotiation.offers).toMatchObject([{ status: 'expired' }]);
      expect(eventsOf('negotiation:offer-expired')).toEqual([
        { offerId: result.negotiation.offers[0].id, from: 'buyer' },
      ]);
    });

    it('should skip a turn that ran into turnTimeout, and fail on any other error', async () => {
      party('buyer', { proposal: offerTo('seller', price(100)) });
      coordinator.addAgent(createMockSwarmAgent('seller'));
      let took = 5000;
      coordinator.setAgentResponse('seller', () => {
        vi.advanceTimersByTime(took);
        throw new Error('no answer');
      });

      const result = await negotiate({ turnTimeout: 5000 });

      expect(coordinator.getCalls().map((c) => c.options)).toEqual(
        Array.from({ length: 5 }, () => ({ timeout: 5000 }))
      );
      expect([...result.agentResults.keys()]).toEqual(['buyer_init', 'buyer_proposal_r1']);
      expect(eventsOf('negotiation:turn')).toContainEqual({
        agent: 'seller',
        round: 1,
        phase: 'proposal',
        skipped: true,
        reason: 'timeout',
      });
      expect(state().turnHistory).toContainEqual(
        expect.objectContaining({ agent: 'seller', round: 1, action: 'turn_skipped' })
      );

      took = 4999;
      await expect(negotiate({ turnTimeout: 5000 })).rejects.toThrow('no answer');
    });
  });

  describe('agreement', () => {
    it('should end the negotiation as soon as an offer is accepted', async () => {
      party('buyer', { proposal: offerTo('seller', price(100)) });
      party('seller', { counter: accept() });

      const result = await negotiate({ maxRounds: 5 });

      expect(result.negotiation).toMatchObject({
        outcome: 'agreement',
        rounds: 1,
        agreement: {
          parties: ['buyer', 'seller'],
          terms: [price(100)],
          reachedVia: 'consensus',
          sourceOffers: [result.negotiation.offers[0].id],
          requiresApproval: false,
        },
      });
      expect(result.output).toContain('=== Negotiation AGREEMENT ===');
      expect(result.output).toContain('  - Price: 100\n');
      expect(state()).toMatchObject({
        phase: 'agreement',
        agreement: result.negotiation.agreement,
      });
      expect(eventsOf('negotiation:agreement-reached')).toHaveLength(1);
      expect(eventsOf('negotiation:terminated')).toEqual([]);
    });

    it('should trace an accepted counter-offer back to the first offer', async () => {
      party('buyer', {
        proposal: (tools, round) =>
          round === 1 ? offerTo('seller', price(100))(tools, round) : accept()(tools, round),
      });
      party('seller', {
        counter: (tools) =>
          tools.counterOffer.execute(
            { inResponseTo: state().offers[0].id, modifiedTerms: [price(110)], reasoning: '' },
            ctx
          ),
      });

      const { negotiation: outcome } = await negotiate({ maxRounds: 2 });

      expect(outcome.outcome).toBe('agreement');
      expect(outcome.agreement?.terms).toEqual([price(110)]);
      expect(outcome.agreement?.sourceOffers).toEqual([outcome.offers[1].id, outcome.offers[0].id]);
    });

    it('should need every recipient of an offer to accept', async () => {
      party('a', { proposal: offerTo(['b', 'c'], price(10)) });
      party('b', { counter: accept() });
      party('c');

      const { negotiation: outcome } = await negotiate();

      expect(outcome.outcome).toBe('deadlock');
      expect(outcome.offers).toMatchObject([{ status: 'pending' }]);
    });

    it.each([
      ['half of the parties', 0.5, 'agreement'],
      ['three quarters of the parties', 0.75, 'deadlock'],
      ['two parties', 2, 'agreement'],
      ['three parties', 3, 'deadlock'],
      ['nobody', 0, 'agreement'],
    ])(
      'should with a quorum of %s (%s) end a deal of two in four as %s',
      async (_n, quorum, outcome) => {
        party('a', { proposal: offerTo('b', price(10)) });
        party('b', { counter: accept() });
        party('c');
        party('d');

        expect((await negotiate({ quorum })).negotiation.outcome).toBe(outcome);
      }
    );
  });

  describe('mediation', () => {
    const stuck = (value: number, to: string, refinement?: Act): Moves => ({
      proposal: offerTo(to, price(value)),
      refinement,
    });

    it('should offer a compromise once the parties stop moving', async () => {
      party('buyer', stuck(100, 'seller', accept()));
      party('seller', stuck(200, 'buyer', accept()));

      const result = await negotiate({ maxRounds: 9, maxRoundsWithoutProgress: 2 });

      expect(result.negotiation).toMatchObject({
        outcome: 'agreement',
        rounds: 3,
        agreement: {
          parties: ['buyer', 'seller'],
          reachedVia: 'compromise',
          terms: [{ termId: 'price', value: 150 }],
        },
      });
      expect(eventsOf('negotiation:stagnation-detected')).toMatchObject([{ round: 3 }]);
      expect(eventsOf('negotiation:mediation-suggested')).toHaveLength(1);
      const refinement = coordinator.getLastCall()!.input;
      expect(refinement).toContain('  - Price: 150');
      expect(refinement).toContain(`offerId "${result.negotiation.offers.at(-1)?.id}"`);
    });

    it('should give up early when one party does not take the compromise', async () => {
      party('buyer', stuck(100, 'seller', accept()));
      party('seller', stuck(200, 'buyer'));

      const { negotiation: outcome } = await negotiate({
        maxRounds: 9,
        maxRoundsWithoutProgress: 2,
      });

      expect(outcome).toMatchObject({ outcome: 'deadlock', rounds: 7 });
      expect(eventsOf('negotiation:mediation-suggested')).toHaveLength(1);
    });
  });

  describe('deadlock', () => {
    const deadlocked = () => {
      party('a', { proposal: offerTo('b', price(100, { priority: 1 })) });
      party('b', { proposal: offerTo('a', price(200, { priority: 3 })) });
      party('c', { proposal: offerTo('a', price(200, { priority: 1 })) });
    };

    it('should end without an agreement on fail', async () => {
      deadlocked();

      const result = await negotiate({ onDeadlock: 'fail' });

      expect(result.negotiation.outcome).toBe('deadlock');
      expect(result.negotiation.agreement).toBeUndefined();
      expect(state().phase).toBe('deadlock');
      expect(eventsOf('negotiation:deadlock')).toEqual([{ round: 1, offers: 3 }]);
      expect(eventsOf('negotiation:terminated')).toHaveLength(1);
      expect(result.output).toContain('=== Final Positions ===\n\na:\n  - Price: 100\n');
    });

    it('should take the most common value of each term on majority-rules', async () => {
      deadlocked();
      party('d', {
        proposal: async (tools, round) => {
          await offerTo('a', price(100))(tools, round);
          vi.advanceTimersByTime(1);
          await offerTo('a', price(200), price(7, { termId: 'days', label: 'Days' }))(tools, round);
        },
      });

      const { negotiation: outcome } = await negotiate({ onDeadlock: 'majority-rules' });

      expect(outcome).toMatchObject({
        outcome: 'agreement',
        agreement: { parties: ['a', 'b', 'c', 'd'], reachedVia: 'majority' },
      });
      expect(outcome.agreement?.terms.map((t) => [t.termId, t.value])).toEqual([
        ['price', 200],
        ['days', 7],
      ]);
      expect(outcome.agreement?.sourceOffers).toHaveLength(4);
    });

    it('should have nothing to agree on without offers on majority-rules', async () => {
      party('a');
      party('b');

      const { negotiation: outcome } = await negotiate({ onDeadlock: 'majority-rules' });

      expect(outcome.outcome).toBe('deadlock');
      expect(outcome.agreement).toBeUndefined();
    });

    it('should average the open offers by priority on arbitrate', async () => {
      deadlocked();
      party('d', {
        proposal: async (tools, round) => {
          await offerTo('a', { ...price(0), termId: 'colour', value: 'red' })(tools, round);
          await offerTo('b', price(9000))(tools, round);
          await tools.getCurrentOffers.execute({}, ctx);
        },
      });
      coordinator.setAgentResponse('b', async (_input, context) => {
        const { phase } = context?.negotiationContext as NegotiationState;
        const tools = createNegotiationTools(coordinator.blackboard, coordinator.events, 'b');
        if (phase === 'proposal') await offerTo('a', price(200, { priority: 3 }))(tools, 1);
        const unwanted = state().offers.find((o) => o.terms[0].value === 9000);
        if (phase === 'counter' && unwanted) {
          await tools.rejectOffer.execute(
            { offerId: unwanted.id, reason: 'no', openToCounter: false },
            ctx
          );
        }
        return 'ok';
      });

      const { negotiation: outcome } = await negotiate({ onDeadlock: 'arbitrate' });

      expect(outcome).toMatchObject({
        outcome: 'arbitrated',
        agreement: { parties: ['a', 'b', 'c', 'd'], reachedVia: 'arbitration' },
      });
      expect(outcome.agreement?.terms).toMatchObject([
        { termId: 'price', value: 180, negotiable: false },
        { termId: 'colour', value: 'red', negotiable: false },
      ]);
      expect(eventsOf('negotiation:arbitration')).toEqual([{ round: 1 }]);
    });

    it('should have nothing to arbitrate without open offers', async () => {
      party('a');
      party('b');

      const { negotiation: outcome } = await negotiate({ onDeadlock: 'arbitrate' });

      expect(outcome.outcome).toBe('deadlock');
      expect(outcome.agreement).toBeUndefined();
    });

    it('should show the supervisor the open positions on supervisor-decides', async () => {
      deadlocked();
      coordinator.addAgent(createMockSwarmAgent('boss', { role: 'supervisor' }));
      coordinator.setAgentResponse('boss', 'split it');

      const result = await negotiate({ onDeadlock: 'supervisor-decides' });

      expect(result.negotiation.outcome).toBe('deadlock');
      expect(result.agentResults.get('boss_decision')?.output).toBe('split it');
      expect(coordinator.getCallsFor('boss')).toMatchObject([
        {
          input: expect.stringContaining('a: Price=100\nb: Price=200\nc: Price=200'),
          context: { tenant: 'acme', negotiationState: { round: 1 } },
        },
      ]);
    });

    it('should escalate without a gate, waiting for nobody', async () => {
      deadlocked();

      expect((await negotiate({ onDeadlock: 'escalate' })).negotiation.outcome).toBe('escalated');
      expect(eventsOf('negotiation:approval-required')).toEqual([]);
    });

    it('should stay a deadlock on supervisor-decides without a supervisor', async () => {
      deadlocked();

      const { negotiation: outcome } = await negotiate({ onDeadlock: 'supervisor-decides' });

      expect(outcome.outcome).toBe('deadlock');
    });

    it('should escalate, and wait for the deadlock gate until it times out', async () => {
      deadlocked();

      const run = negotiate({
        onDeadlock: 'escalate',
        approvalGates: [{ trigger: 'deadlock', timeout: 60_000, timeoutAction: 'escalate' }],
      });
      let done = false;
      void run.then(() => (done = true));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect((await run).negotiation.outcome).toBe('escalated');
      expect(eventsOf('negotiation:escalation')).toMatchObject([
        { reason: 'deadlock', round: 1 },
        { reason: 'approval_timeout' },
      ]);
    });
  });

  describe('approvals', () => {
    /** Runs a negotiation in which a person answers every approval request */
    async function answered(
      gate: NegotiationApprovalGate,
      approve: (request: NegotiationApprovalRequest, nth: number) => boolean,
      config: Partial<NegotiationConfig> = {}
    ) {
      const strategy = negotiation({ approvalGates: [gate], ...config });
      const requests: NegotiationApprovalRequest[] = [];
      coordinator.events.on('negotiation:approval-required', (event) => {
        const { request } = event.data as { request: NegotiationApprovalRequest };
        const approved = approve(request, requests.push(request));
        queueMicrotask(() =>
          strategy.respondToApproval(request.id, {
            requestId: request.id,
            decision: approved ? 'approved' : 'rejected',
            approved,
            respondedBy: 'cfo',
            respondedAt: 7,
            comment: 'seen',
            continueNegotiation: true,
          })
        );
      });
      const result = await strategy.execute({ input: 'the widget' });
      return { requests, outcome: result.negotiationResult! };
    }

    it('should conclude an agreement only when it is approved', async () => {
      party('buyer', { proposal: (tools, round) => offerTo('seller', price(round))(tools, round) });
      party('seller', { counter: accept() });

      const { requests, outcome } = await answered(
        { trigger: 'agreement-reached' },
        (_request, nth) => nth === 2,
        { maxRounds: 3 }
      );

      expect(requests.map((r) => r.agreementSnapshot?.terms[0].value)).toEqual([1, 2]);
      expect(requests[0]).toMatchObject({ partiesInvolved: ['buyer', 'seller'] });
      expect(outcome).toMatchObject({
        outcome: 'agreement',
        rounds: 2,
        offers: [{ status: 'withdrawn' }, { status: 'accepted' }],
        agreement: {
          terms: [price(2)],
          requiresApproval: true,
          approvalStatus: 'approved',
          approvalResponse: { approvedBy: 'cfo', approvedAt: 7, comment: 'seen' },
        },
      });
    });

    it('should withdraw only the offer over the limit, before it can be accepted', async () => {
      party('buyer', {
        proposal: async (tools, round) => {
          await offerTo('seller', price(900))(tools, round);
          await offerTo('seller', price(5000))(tools, round);
        },
      });
      party('seller', { counter: accept() });

      const { requests, outcome } = await answered(
        { trigger: 'high-value-term', condition: 'term:price>1000' },
        () => false
      );

      expect(requests).toMatchObject([{ proposalSnapshot: { terms: [price(5000)] } }]);
      expect(outcome).toMatchObject({
        outcome: 'agreement',
        offers: [{ status: 'accepted' }, { status: 'withdrawn' }],
        agreement: { terms: [price(900)] },
      });
    });

    it.each([
      [true, 'active', 0],
      [false, 'dissolved', 1],
    ])('should with approval %s leave a new coalition %s', async (approve, status, dissolved) => {
      party('a', {
        proposal: (tools) =>
          tools.proposeCoalition.execute(
            { name: 'x', invitees: ['b'], sharedInterests: [], reasoning: '' },
            ctx
          ),
      });
      party('b', {
        proposal: (tools) =>
          tools.joinCoalition.execute({ coalitionId: state().coalitions[0].id }, ctx),
      });

      const { requests, outcome } = await answered({ trigger: 'coalition-formed' }, () => approve);

      expect(requests).toHaveLength(1);
      expect(outcome.coalitions).toMatchObject([{ members: ['a', 'b'], status }]);
      expect(eventsOf('negotiation:coalition-dissolved')).toHaveLength(dissolved);
    });

    it('should pass on what the authority wants changed after a deadlock', async () => {
      party('a');
      party('b');
      const strategy = negotiation({
        onDeadlock: 'escalate',
        approvalGates: [{ trigger: 'deadlock' }],
      });
      coordinator.events.on('negotiation:approval-required', (event) => {
        const { request } = event.data as { request: NegotiationApprovalRequest };
        queueMicrotask(() =>
          strategy.respondToApproval(request.id, {
            requestId: request.id,
            decision: 'approved',
            approved: true,
            respondedBy: 'cfo',
            respondedAt: 7,
            continueNegotiation: false,
            suggestedModifications: [price(42)],
          })
        );
      });

      await strategy.execute({ input: 'x' });

      expect(eventsOf('negotiation:escalation')).toMatchObject([
        { reason: 'deadlock' },
        {
          reason: 'authority_modifications',
          suggestedModifications: [price(42)],
          respondedBy: 'cfo',
        },
      ]);
    });

    it('should fail a run that waits for an approval when it is aborted', async () => {
      party('buyer', { proposal: offerTo('seller', price(1)) });
      party('seller', { counter: accept() });
      const strategy = negotiation({ approvalGates: [{ trigger: 'agreement-reached' }] });
      coordinator.events.on('negotiation:approval-required', () => {
        queueMicrotask(() => strategy.abortPendingApprovals(new Error('Swarm execution aborted')));
      });

      await expect(strategy.execute({ input: 'x' })).rejects.toThrow('Swarm execution aborted');
    });

    it('should refuse an answer when no gates are configured', () => {
      expect(() =>
        negotiation().respondToApproval('approval_1', {
          requestId: 'approval_1',
          decision: 'approved',
          approved: true,
          respondedBy: 'cfo',
          respondedAt: 7,
          continueNegotiation: true,
        })
      ).toThrow('No approval gates are configured for this negotiation');
    });
  });
});
