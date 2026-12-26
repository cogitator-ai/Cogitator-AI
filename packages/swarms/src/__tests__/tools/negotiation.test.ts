import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type {
  NegotiationOffer,
  NegotiationState,
  NegotiationTerm,
  SwarmEvent,
  ToolContext,
} from '@cogitator-ai/types';
import { InMemoryBlackboard, SwarmEventEmitterImpl } from '../../communication';
import { createNegotiationTools } from '../../tools/negotiation';
import {
  NEGOTIATION_RULES_SECTION,
  NEGOTIATION_SECTION,
  type NegotiationRules,
} from '../../shared/negotiation';

const ctx: ToolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };
const NOW = 1_700_000_000_000;

const price = (value: number): NegotiationTerm => ({
  termId: 'price',
  label: 'Price',
  value,
  negotiable: true,
  priority: 5,
});

describe('negotiation tools', () => {
  let blackboard: InMemoryBlackboard;
  let events: SwarmEvent[];
  let emitter: SwarmEventEmitterImpl;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    blackboard = new InMemoryBlackboard({ enabled: true, sections: {} });
    emitter = new SwarmEventEmitterImpl();
    events = [];
    emitter.on('*', (e) => {
      events.push(e);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const toolsOf = (agent: string, weight?: number) =>
    createNegotiationTools(blackboard, emitter, agent, weight);

  const state = () => blackboard.read<NegotiationState>(NEGOTIATION_SECTION);

  function open(over: Partial<NegotiationState> = {}, rules?: Partial<NegotiationRules>) {
    blackboard.write(
      NEGOTIATION_SECTION,
      {
        negotiationId: 'n-1',
        phase: 'proposal',
        round: 2,
        maxRounds: 5,
        offers: [],
        coalitions: [],
        interests: {},
        currentTurn: null,
        turnHistory: [],
        pendingApprovals: [],
        convergenceHistory: [],
        startedAt: 0,
        lastActivityAt: 0,
        ...over,
      } satisfies NegotiationState,
      'system'
    );
    if (rules) {
      blackboard.write(
        NEGOTIATION_RULES_SECTION,
        { allowCoalitions: true, minCoalitionSize: 2, ...rules },
        'system'
      );
    }
  }

  const offer = (over: Partial<NegotiationOffer> = {}): NegotiationOffer => ({
    id: 'o-1',
    from: 'buyer',
    to: 'seller',
    terms: [price(100)],
    reasoning: 'fair',
    timestamp: 0,
    status: 'pending',
    round: 1,
    phase: 'proposal',
    ...over,
  });

  const turn = (currentTurn: string) => open({ currentTurn, offers: [offer()] });

  it('should refuse everything without a negotiation', async () => {
    const tools = toolsOf('seller');
    const term = price(1);
    const outcomes = [
      await tools.makeOffer.execute({ to: 'buyer', terms: [term], reasoning: '' }, ctx),
      await tools.counterOffer.execute(
        { inResponseTo: 'o-1', modifiedTerms: [term], reasoning: '' },
        ctx
      ),
      await tools.acceptOffer.execute({ offerId: 'o-1' }, ctx),
      await tools.rejectOffer.execute({ offerId: 'o-1', reason: '', openToCounter: true }, ctx),
      await tools.getCurrentOffers.execute({}, ctx),
      await tools.proposeCoalition.execute(
        { name: 'x', invitees: ['buyer'], sharedInterests: [], reasoning: '' },
        ctx
      ),
      await tools.joinCoalition.execute({ coalitionId: 'c' }, ctx),
      await tools.declareInterests.execute({ interests: [], redlines: [] }, ctx),
    ];

    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ success: false, error: 'No active negotiation session' });
    }
    expect(await tools.getNegotiationStatus.execute({}, ctx)).toMatchObject({ active: false });
  });

  it('should let only the agent whose turn it is act on offers', async () => {
    turn('buyer');
    const tools = toolsOf('seller');
    const refusal = { success: false, error: 'Not your turn. Current turn: buyer' };

    expect(
      await tools.makeOffer.execute({ to: 'buyer', terms: [price(1)], reasoning: '' }, ctx)
    ).toEqual(refusal);
    expect(
      await tools.counterOffer.execute(
        { inResponseTo: 'o-1', modifiedTerms: [price(1)], reasoning: '' },
        ctx
      )
    ).toEqual(refusal);
    expect(await tools.acceptOffer.execute({ offerId: 'o-1' }, ctx)).toEqual(refusal);
    expect(
      await tools.rejectOffer.execute({ offerId: 'o-1', reason: '', openToCounter: true }, ctx)
    ).toEqual(refusal);
    expect(state().offers).toEqual([offer()]);

    turn('seller');
    expect(await tools.acceptOffer.execute({ offerId: 'o-1' }, ctx)).toMatchObject({
      success: true,
    });
  });

  describe('make_offer', () => {
    it('should put a pending offer on the table and announce it', async () => {
      open();

      const result = await toolsOf('buyer').makeOffer.execute(
        { to: ['seller', 'agent'], terms: [price(100)], reasoning: 'fair' },
        ctx
      );

      const [made] = state().offers;
      expect(made).toEqual({
        id: expect.stringMatching(/^offer_/),
        from: 'buyer',
        to: ['seller', 'agent'],
        terms: [price(100)],
        reasoning: 'fair',
        timestamp: NOW,
        status: 'pending',
        round: 2,
        phase: 'proposal',
      });
      expect(result).toMatchObject({ success: true, offerId: made.id, termsCount: 1, round: 2 });
      expect(events).toMatchObject([
        { type: 'negotiation:offer-made', data: { offer: made, from: 'buyer' } },
      ]);
    });

    it.each([['buyer'], [['seller', 'buyer']], [[]]])(
      'should refuse the address %j',
      async (to) => {
        open();

        expect(
          await toolsOf('buyer').makeOffer.execute({ to, terms: [price(1)], reasoning: '' }, ctx)
        ).toEqual({ success: false, error: 'Offers must be addressed to other agents' });
        expect(state().offers).toEqual([]);
      }
    );

    it('should hold every agent to its offers per round, counter-offers included', async () => {
      const own = offer({ id: 'mine', from: 'seller', to: 'buyer', round: 2 });
      open(
        { offers: [offer(), offer({ id: 'old', from: 'seller' }), own] },
        { maxOffersPerRound: 2 }
      );
      const seller = toolsOf('seller');

      expect(
        await seller.counterOffer.execute(
          { inResponseTo: 'o-1', modifiedTerms: [price(2)], reasoning: '' },
          ctx
        )
      ).toMatchObject({ success: true });
      const refusal = {
        success: false,
        error: 'Offer limit reached: at most 2 offers per round',
      };
      const again = { to: 'buyer', terms: [price(1)], reasoning: '' };
      expect(await seller.makeOffer.execute(again, ctx)).toEqual(refusal);
      expect(
        await toolsOf('buyer').makeOffer.execute({ ...again, to: 'seller' }, ctx)
      ).toMatchObject({ success: true });
    });

    it.each([
      ['its own time', 500, 60_000, NOW + 500],
      ['the time of the negotiation', undefined, 60_000, NOW + 60_000],
      ['no time when the negotiation sets none', undefined, 0, undefined],
    ])(
      'should let an offer expire after %s',
      async (_name, expiresInMs, offerTimeout, expected) => {
        open({}, { offerTimeout });

        await toolsOf('buyer').makeOffer.execute(
          { to: 'seller', terms: [price(1)], reasoning: '', expiresInMs },
          ctx
        );

        expect(state().offers[0].expiresAt).toBe(expected);
      }
    );
  });

  describe('answering an offer', () => {
    it.each<[string, Partial<NegotiationOffer>, string]>([
      ['one that does not exist', { id: 'other' }, 'Offer not found: o-1'],
      ['one already settled', { status: 'rejected' }, 'Offer is not pending (status: rejected)'],
      ['one that has expired', { expiresAt: NOW - 1 }, 'Offer has expired'],
      ['one made to somebody else', { to: ['agent'] }, 'This offer was not made to you'],
    ])('should refuse %s', async (_name, over, error) => {
      open({ offers: [offer(over)] });
      const tools = toolsOf('seller');

      expect(await tools.acceptOffer.execute({ offerId: 'o-1' }, ctx)).toEqual({
        success: false,
        error,
      });
      expect(
        await tools.rejectOffer.execute({ offerId: 'o-1', reason: '', openToCounter: true }, ctx)
      ).toEqual({ success: false, error });
      expect(
        await tools.counterOffer.execute(
          { inResponseTo: 'o-1', modifiedTerms: [], reasoning: '' },
          ctx
        )
      ).toEqual({ success: false, error });
      expect(state().offers).toEqual([offer(over)]);
    });

    it('should take an offer as accepted once every recipient accepted it', async () => {
      open({ offers: [offer({ to: ['seller', 'agent'] })] });

      expect(await toolsOf('seller').acceptOffer.execute({ offerId: 'o-1' }, ctx)).toEqual({
        success: true,
        offerId: 'o-1',
        acceptedTerms: ['price'],
        from: 'buyer',
        round: 2,
        fullyAccepted: false,
        awaitingAcceptanceFrom: ['agent'],
      });
      expect(state().offers[0].status).toBe('pending');
      expect(await toolsOf('seller').acceptOffer.execute({ offerId: 'o-1' }, ctx)).toEqual({
        success: false,
        error: 'You have already accepted this offer',
      });

      expect(
        await toolsOf('agent').acceptOffer.execute({ offerId: 'o-1', comment: 'deal' }, ctx)
      ).toMatchObject({ fullyAccepted: true, awaitingAcceptanceFrom: [] });
      expect(state().offers[0].status).toBe('accepted');
      expect(events.map((e) => [e.type, e.data])).toMatchObject([
        ['negotiation:offer-accepted', { acceptedBy: 'seller', fullyAccepted: false }],
        [
          'negotiation:offer-accepted',
          { acceptedBy: 'agent', fullyAccepted: true, comment: 'deal' },
        ],
      ]);
    });

    it('should close a rejected offer', async () => {
      open({ offers: [offer(), offer({ id: 'o-2' })] });

      const result = await toolsOf('seller').rejectOffer.execute(
        { offerId: 'o-1', reason: 'too low', openToCounter: true, problematicTermIds: ['price'] },
        ctx
      );

      expect(result).toMatchObject({ success: true, rejectedTerms: ['price'] });
      expect(state().offers.map((o) => o.status)).toEqual(['rejected', 'pending']);
      expect(events).toMatchObject([
        {
          type: 'negotiation:offer-rejected',
          data: { offerId: 'o-1', rejectedBy: 'seller', reason: 'too low', openToCounter: true },
        },
      ]);
    });

    it('should counter with the accepted terms and the changed ones', async () => {
      const delivery = { ...price(3), termId: 'days', label: 'Days' };
      const colour = { ...price(0), termId: 'colour', label: 'Colour', value: 'red' };
      open({ offers: [offer({ terms: [price(100), delivery, colour] })] }, { offerTimeout: 1000 });

      const result = await toolsOf('seller').counterOffer.execute(
        {
          inResponseTo: 'o-1',
          modifiedTerms: [price(120)],
          acceptedTermIds: ['price', 'days'],
          reasoning: 'costs',
        },
        ctx
      );

      const [original, counter] = state().offers;
      expect(original.status).toBe('countered');
      expect(counter).toMatchObject({
        from: 'seller',
        to: 'buyer',
        terms: [delivery, price(120)],
        inResponseTo: 'o-1',
        status: 'pending',
        phase: 'counter',
        round: 2,
        expiresAt: NOW + 1000,
      });
      expect(result).toMatchObject({
        success: true,
        counterOfferId: counter.id,
        acceptedTerms: 1,
        modifiedTerms: 1,
      });
      expect(events).toMatchObject([
        {
          type: 'negotiation:offer-countered',
          data: { originalOfferId: 'o-1', counterOffer: { id: counter.id }, from: 'seller' },
        },
      ]);
    });

    it('should send a counter to a compromise of the mediator to the other parties', async () => {
      open({ offers: [offer({ from: 'mediator', to: ['buyer', 'seller', 'agent'] })] });

      await toolsOf('seller').counterOffer.execute(
        { inResponseTo: 'o-1', modifiedTerms: [price(1)], reasoning: '' },
        ctx
      );

      expect(state().offers[1].to).toEqual(['buyer', 'agent']);
    });
  });

  describe('looking at the table', () => {
    const table = [
      offer({ id: 'to-me', expiresAt: NOW - 1 }),
      offer({ id: 'mine', from: 'seller', to: ['buyer'] }),
      offer({ id: 'others', to: ['agent'] }),
      offer({ id: 'settled', status: 'rejected' }),
      offer({ id: 'settled-of-others', to: 'agent', status: 'accepted' }),
    ];

    it.each([
      [{}, ['to-me', 'mine']],
      [{ includeAll: true }, ['to-me', 'mine', 'others']],
      [{ includeHistory: true }, ['to-me', 'mine', 'settled']],
      [
        { includeAll: true, includeHistory: true },
        ['to-me', 'mine', 'others', 'settled', 'settled-of-others'],
      ],
    ])('should show with %j the offers %j', async (params, ids) => {
      open({ offers: table });

      const result = (await toolsOf('seller').getCurrentOffers.execute(params, ctx)) as {
        offers: { id: string; requiresMyResponse: boolean; isExpired: boolean }[];
      };

      expect(result.offers.map((o) => o.id)).toEqual(ids);
      expect(result.offers.filter((o) => o.requiresMyResponse).map((o) => o.id)).toEqual(['to-me']);
      expect(result.offers.filter((o) => o.isExpired).map((o) => o.id)).toEqual(['to-me']);
    });

    it('should count what waits for the agent', async () => {
      open({ offers: table, currentTurn: 'seller' });

      expect(await toolsOf('seller').getNegotiationStatus.execute({}, ctx)).toMatchObject({
        active: true,
        phase: 'proposal',
        round: 2,
        roundsRemaining: 3,
        isMyTurn: true,
        pendingOffersCount: 3,
        offersToMeCount: 1,
        myPendingOffersCount: 1,
        hasAgreement: false,
      });
      expect(await toolsOf('buyer').getNegotiationStatus.execute({}, ctx)).toMatchObject({
        isMyTurn: false,
      });
    });
  });

  it('should keep the interests every agent declares', async () => {
    open();

    await toolsOf('buyer').declareInterests.execute(
      { interests: [price(90)], redlines: ['no advance'] },
      ctx
    );
    await toolsOf('seller').declareInterests.execute({ interests: [], redlines: [] }, ctx);

    expect(state().interests).toEqual({
      buyer: { declared: [price(90)], redlines: ['no advance'] },
      seller: { declared: [], redlines: [] },
    });
    expect(events[0]).toMatchObject({
      type: 'negotiation:interests-declared',
      data: { agent: 'buyer', interestsCount: 1, redlinesCount: 1 },
    });
  });

  describe('coalitions', () => {
    const propose = async (agent: string, weight?: number) => {
      const result = await toolsOf(agent, weight).proposeCoalition.execute(
        { name: 'buyers', invitees: ['b', 'c'], sharedInterests: ['cheap'], reasoning: 'more' },
        ctx
      );
      return (result as { coalitionId: string }).coalitionId;
    };

    it('should become active with enough members, adding up weights and interests', async () => {
      open({}, { minCoalitionSize: 3 });
      const coalitionId = await propose('a', 2);
      expect(state().coalitions).toMatchObject([
        { name: 'buyers', members: ['a'], combinedWeight: 2, status: 'forming', createdBy: 'a' },
      ]);

      expect(await toolsOf('b').joinCoalition.execute({ coalitionId }, ctx)).toMatchObject({
        success: true,
        status: 'forming',
      });
      expect(
        await toolsOf('c', 4).joinCoalition.execute(
          { coalitionId, additionalInterests: ['fast'] },
          ctx
        )
      ).toMatchObject({ status: 'active', members: ['a', 'b', 'c'], combinedWeight: 7 });
      expect(state().coalitions[0].sharedInterests).toEqual(['cheap', 'fast']);

      await toolsOf('d').joinCoalition.execute({ coalitionId }, ctx);
      expect(events.map((e) => e.type)).toEqual([
        'negotiation:coalition-proposed',
        'negotiation:coalition-formed',
      ]);
    });

    it('should refuse to join twice, a dissolved coalition or an unknown one', async () => {
      open();
      const coalitionId = await propose('a');
      const join = (agent: string, id: string) =>
        toolsOf(agent).joinCoalition.execute({ coalitionId: id }, ctx);

      expect(await join('a', coalitionId)).toMatchObject({
        error: 'You are already a member of this coalition',
      });
      expect(await join('b', 'nope')).toMatchObject({ error: 'Coalition not found: nope' });
      open({ coalitions: state().coalitions.map((c) => ({ ...c, status: 'dissolved' })) });
      expect(await join('b', coalitionId)).toMatchObject({
        error: 'This coalition has been dissolved',
      });
    });

    it('should refuse coalitions where the negotiation does not allow them', async () => {
      open({}, { allowCoalitions: false });

      expect(
        await toolsOf('a').proposeCoalition.execute(
          { name: 'x', invitees: ['b'], sharedInterests: [], reasoning: '' },
          ctx
        )
      ).toEqual({ success: false, error: 'Coalitions are not allowed in this negotiation' });
      expect(state().coalitions).toEqual([]);
    });
  });
});
