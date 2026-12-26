import { describe, it, expect, vi } from 'vitest';
import type { MemoryItemScope, NewMemoryItem } from '@cogitator-ai/types';
import { InMemoryAdapter } from '../adapters/memory';
import {
  isMemoryItemAdapter,
  MemoryItems,
  normalizeName,
  onePerSlot,
  visibleIn,
} from '../memory-items';

const day = (n: number) => new Date(Date.UTC(2026, 0, n));
const scope: MemoryItemScope = { agentId: 'a', userId: 'u1' };

function said(fields: Partial<NewMemoryItem> & Pick<NewMemoryItem, 'content'>): NewMemoryItem {
  return {
    kind: 'fact',
    trust: 'user',
    confidence: 0.9,
    scope,
    evidence: [{ entryId: 'e1', quote: fields.content }],
    verified: true,
    saidAt: day(1),
    sessionAt: day(1),
    ...fields,
  };
}

function memory(now = day(30)) {
  const adapter = new InMemoryAdapter({ provider: 'memory' });
  return { adapter, items: new MemoryItems({ adapter, now: () => now }) };
}

describe('MemoryItems', () => {
  it('activates only what the user said with quotes that hold, or the application wrote', async () => {
    const { items } = memory();
    const [user, unquoted, model, system, unsure] = await items.write([
      said({ content: 'Ana lives in Porto' }),
      said({ content: 'Ana likes jazz', verified: false }),
      said({ content: 'Ana is a teacher', trust: 'model' }),
      said({ content: 'Plan is pro', trust: 'system', verified: false, evidence: [] }),
      said({ content: 'Ana may move', confidence: 0.4 }),
    ]);

    expect([user, unquoted, model, system, unsure].map((item) => item?.status)).toEqual([
      'active',
      'suggested',
      'suggested',
      'active',
      'suggested',
    ]);
  });

  it('merges an item said again instead of keeping it twice', async () => {
    const { items } = memory();
    await items.write([said({ content: 'Ana lives in Porto' })]);
    await items.write([
      said({ content: 'ana lives in porto.', evidence: [{ entryId: 'e2', quote: 'in Porto' }] }),
    ]);

    const [only, ...rest] = await items.query({ scope });
    expect(rest).toHaveLength(0);
    expect(only?.evidence.map((piece) => piece.entryId)).toEqual(['e1', 'e2']);
  });

  it('closes the state a newer one follows, keeping it for questions as of earlier', async () => {
    const { items } = memory();
    const [porto] = await items.write([
      said({
        content: 'Ana lives in Porto',
        subject: 'Ana',
        attribute: 'home city',
        value: 'Porto',
      }),
    ]);
    const [lisbon] = await items.write([
      said({
        content: 'Ana moved to Lisbon',
        subject: 'ana',
        attribute: 'Home  city',
        value: 'Lisbon',
        sessionAt: day(10),
        saidAt: day(10),
      }),
    ]);

    expect(lisbon?.slot).toBe(porto?.slot);
    expect(lisbon?.supersedes).toEqual([porto?.id]);
    expect((await items.query({ scope })).map((item) => item.value)).toEqual(['Lisbon']);
    expect((await items.query({ scope, asOf: day(5) })).map((item) => item.value)).toEqual([
      'Porto',
    ]);
    const closed = await items.get(porto!.id);
    expect(closed).toMatchObject({
      status: 'superseded',
      supersededBy: lisbon?.id,
      validTo: day(10),
    });
    expect((await items.history(scope, porto!.slot!)).map((item) => item.value)).toEqual([
      'Porto',
      'Lisbon',
    ]);
  });

  it('answers as of a date with what held and what memory had then', async () => {
    const { items } = memory(day(30));
    await items.write([
      said({
        content: 'Ana lives in Porto',
        subject: 'Ana',
        attribute: 'home city',
        value: 'Porto',
        recordedAt: day(1),
      }),
      said({
        content: 'Ana moved to Lisbon',
        subject: 'Ana',
        attribute: 'home city',
        value: 'Lisbon',
        sessionAt: day(10),
        recordedAt: day(10),
      }),
    ]);

    expect((await items.query({ scope, asOf: day(5) })).map((item) => item.value)).toEqual([
      'Porto',
    ]);
    expect((await items.query({ scope, asOf: day(20) })).map((item) => item.value)).toEqual([
      'Lisbon',
    ]);
  });

  it('keeps a flashback as history without closing the current state', async () => {
    const { items } = memory();
    await items.write([
      said({
        content: 'Ana lives in Lisbon',
        subject: 'Ana',
        attribute: 'home city',
        value: 'Lisbon',
        sessionAt: day(10),
      }),
    ]);
    const [porto] = await items.write([
      said({
        content: 'Back in early January Ana lived in Porto',
        subject: 'Ana',
        attribute: 'home city',
        value: 'Porto',
        sessionAt: day(12),
        about: { text: 'early January', start: day(2), end: day(9), precision: 'approximate' },
      }),
    ]);

    expect(porto?.validTo).toEqual(day(10));
    expect((await items.query({ scope })).map((item) => item.value)).toEqual(['Lisbon']);
    expect((await items.query({ scope, asOf: day(5) })).map((item) => item.value)).toEqual([
      'Porto',
    ]);
  });

  it('lets a suggested state close nothing until it is activated', async () => {
    const { items } = memory();
    await items.write([said({ content: 'Ana lives in Porto', subject: 'Ana', attribute: 'city' })]);
    const [moved] = await items.write([
      said({
        content: 'Ana lives in Lisbon',
        subject: 'Ana',
        attribute: 'city',
        trust: 'web',
        sessionAt: day(5),
      }),
    ]);

    expect((await items.query({ scope })).map((item) => item.content)).toEqual([
      'Ana lives in Porto',
    ]);
    await items.activate(moved!.id);
    expect((await items.query({ scope })).map((item) => item.content)).toEqual([
      'Ana lives in Lisbon',
    ]);
  });

  it('strengthens an opinion said again and weakens one a weaker source contradicts', async () => {
    const { items } = memory();
    const opinion = (value: string, fields: Partial<NewMemoryItem> = {}) =>
      said({
        kind: 'opinion',
        content: `Ana thinks the film is ${value}`,
        subject: 'Ana',
        attribute: 'film opinion',
        value,
        confidence: 0.7,
        ...fields,
      });
    const [first] = await items.write([opinion('great')]);
    await items.write([opinion('great', { content: 'Ana really thinks the film is great' })]);
    expect((await items.get(first!.id))?.confidence).toBeCloseTo(0.8);

    await items.write([opinion('dull', { trust: 'model' })]);
    expect((await items.get(first!.id))?.confidence).toBeCloseTo(0.6);
    expect((await items.query({ scope })).map((item) => item.value)).toEqual(['great']);
  });

  it('in shadow keeps every item suggested and takes confidence from no other opinion', async () => {
    const adapter = new InMemoryAdapter({ provider: 'memory' });
    const items = new MemoryItems({ adapter, now: () => day(30) });
    const shadow = new MemoryItems({ adapter, shadow: true, now: () => day(30) });
    const opinion = (value: string, fields: Partial<NewMemoryItem> = {}) =>
      said({
        kind: 'opinion',
        content: `The film is ${value}`,
        subject: 'film',
        attribute: 'rating',
        value,
        confidence: 0.9,
        ...fields,
      });
    const [system] = await items.write([opinion('great', { trust: 'system', verified: false })]);

    const [user, fact] = await shadow.write([
      opinion('dull'),
      said({ content: 'Ana lives in Porto' }),
    ]);

    expect([user?.status, fact?.status]).toEqual(['suggested', 'suggested']);
    expect((await items.get(system!.id))?.confidence).toBeCloseTo(0.9);
    expect(shadow.statusFor({ trust: 'system', verified: true, confidence: 1 })).toBe('suggested');
  });

  it('shows an item only to its user, project and thread', async () => {
    const { items } = memory();
    await items.write([
      said({ content: 'agent-wide', scope: { agentId: 'a' } }),
      said({ content: 'for u1', scope: { agentId: 'a', userId: 'u1' } }),
      said({ content: 'for u2', scope: { agentId: 'a', userId: 'u2' } }),
      said({ content: 'in t1', scope: { agentId: 'a', userId: 'u1', threadId: 't1' } }),
      said({ content: 'other agent', scope: { agentId: 'b' } }),
    ]);

    const seen = async (asked: MemoryItemScope) =>
      (await items.query({ scope: asked })).map((item) => item.content).sort();
    expect(await seen({ agentId: 'a', userId: 'u1' })).toEqual(['agent-wide', 'for u1']);
    expect(await seen({ agentId: 'a', userId: 'u1', threadId: 't1' })).toEqual(
      ['agent-wide', 'for u1', 'in t1'].sort()
    );
    expect(await seen({ agentId: 'a' })).toEqual(['agent-wide']);
    expect(visibleIn({ scope: { agentId: 'a', projectId: 'p' } }, { agentId: 'a' })).toBe(false);
  });

  it('links every name of an entity to one entity and keeps the new ones as aliases', async () => {
    const { adapter, items } = memory();
    const [a] = await items.write([said({ content: 'Dr. Lima teaches', subject: 'Ana Lima' })]);
    const [b] = await items.write([said({ content: 'Ana Lima runs', subject: 'the  ana lima' })]);

    expect(a?.entityId).toBe(b?.entityId);
    const found = await adapter.findEntities({ agentId: 'a', ids: [a!.entityId!] });
    expect(found.success && found.data[0]?.name).toBe('Ana Lima');
    expect(normalizeName(' The  Eiffel Tower! ')).toBe('eiffel tower');
  });

  it('lets items go without deleting them, and purges them for good', async () => {
    const { items } = memory(day(30));
    const [gone, purged] = await items.write([
      said({ content: 'Ana has a cat', recordedAt: day(1) }),
      said({ content: 'Ana has a dog', recordedAt: day(1) }),
    ]);
    await items.expire([gone!.id], day(20));
    await items.purge([purged!.id]);

    expect(await items.query({ scope })).toEqual([]);
    expect((await items.query({ scope, knownAt: day(10) })).map((item) => item.content)).toEqual([
      'Ana has a cat',
    ]);
    expect(await items.get(purged!.id)).toBeNull();
  });

  it('finds items by the words they hold', async () => {
    const { items } = memory();
    await items.write([
      said({ content: 'Ana lives in Porto' }),
      said({ content: 'Ana likes jazz' }),
    ]);

    expect((await items.query({ scope, text: 'JAZZ' })).map((item) => item.content)).toEqual([
      'Ana likes jazz',
    ]);
  });
});

describe('MemoryItems at once', () => {
  it('keeps one current state of a slot and one entity when writes race', async () => {
    const adapter = new InMemoryAdapter({ provider: 'memory' });
    const writers = Array.from({ length: 5 }, () => new MemoryItems({ adapter }));
    const cities = ['Porto', 'Lisbon', 'Braga', 'Faro', 'Evora'];

    await Promise.all(
      cities.map((city, at) =>
        writers[at]!.write([
          said({
            content: `Ana lives in ${city}`,
            subject: 'Ana',
            attribute: 'home city',
            value: city,
            sessionAt: day(at + 1),
          }),
        ])
      )
    );

    const current = await writers[0]!.query({ scope });
    expect(current.map((item) => item.value)).toEqual(['Evora']);
    const entities = await adapter.findEntities({ agentId: 'a' });
    expect(entities.success && entities.data).toHaveLength(1);
  });
});

describe('MemoryItems timelines', () => {
  const city = (value: string, from: number, fields: Partial<NewMemoryItem> = {}) =>
    said({
      content: `Ana lives in ${value}`,
      subject: 'Ana',
      attribute: 'home city',
      value,
      sessionAt: day(from),
      ...fields,
    });
  const values = async (items: MemoryItems, asOf?: Date, knownAt?: Date) =>
    (
      await items.query({
        scope,
        ...(asOf && { asOf }),
        ...(knownAt && { knownAt }),
      })
    ).map((item) => item.value);

  it('says a value again after it changed as a new state, not the old one brought back', async () => {
    const { items } = memory();
    await items.write([city('Berlin', 1, { trust: 'model' })]);
    await items.write([city('Paris', 10)]);
    await items.write([city('Berlin', 20)]);

    expect(await values(items)).toEqual(['Berlin']);
    expect(await values(items, day(15))).toEqual(['Paris']);
  });

  it('keeps a state until a later one starts, even one set to start in the future', async () => {
    const { items } = memory(day(15));
    await items.write([city('Porto', 1), city('Lisbon', 20)]);

    expect(await values(items)).toEqual(['Porto']);
    expect(await values(items, day(25))).toEqual(['Lisbon']);
  });

  it('merges a value said again into the newest open one, not an older suggestion', async () => {
    const { items } = memory();
    await items.write([city('Paris', 1, { trust: 'model' })]);
    await items.write([city('Berlin', 2), city('Paris', 3)]);
    await items.write([city('Paris', 4)]);

    const history = await items.history(scope, (await items.query({ scope }))[0]!.slot!);
    expect(history.map((item) => item.value)).toEqual(['Berlin', 'Paris']);
  });

  it('keeps the later of two states written in one millisecond the current one', async () => {
    const { items } = memory(day(30));
    for (let at = 0; at < 5; at++) {
      await items.write([city(`City ${at}`, 1)]);
    }

    expect(await values(items)).toEqual(['City 4']);
  });

  it('fits a state told late between the ones around it', async () => {
    const { items } = memory();
    await items.write([city('Porto', 1), city('Lisbon', 10), city('Braga', 5)]);

    expect(await values(items, day(3))).toEqual(['Porto']);
    expect(await values(items, day(7))).toEqual(['Braga']);
    expect(await values(items, day(12))).toEqual(['Lisbon']);
  });

  it('does not let a correction recorded later change what memory knew before it', async () => {
    const { items } = memory(day(30));
    await items.write([city('Berlin', 1, { recordedAt: day(1) })]);
    await items.write([city('Paris', 3, { recordedAt: day(10) })]);

    expect(await values(items, undefined, day(5))).toEqual(['Berlin']);
    expect(await values(items, day(5))).toEqual(['Paris']);
    expect(await values(items, day(2))).toEqual(['Berlin']);
  });

  it('answers as known at a date with what held then by default', async () => {
    const { items } = memory(day(30));
    await items.write([
      city('Berlin', 1, { recordedAt: day(1) }),
      city('Paris', 10, { recordedAt: day(10) }),
    ]);

    expect(await values(items, undefined, day(5))).toEqual(['Berlin']);
  });

  it('takes a changed sign or spelling as a new value', async () => {
    const { items } = memory();
    const [five] = await items.write([
      said({ content: 'Offset is 5', subject: 'clock', attribute: 'offset', value: '5' }),
    ]);
    const [minus] = await items.write([
      said({
        content: 'Offset is -5',
        subject: 'clock',
        attribute: 'offset',
        value: '-5',
        sessionAt: day(2),
      }),
    ]);

    expect(minus?.id).not.toBe(five?.id);
    expect((await items.query({ scope })).map((item) => item.value)).toEqual(['-5']);
  });

  it('does not bring the state before back when the latest one is let go', async () => {
    const { items } = memory();
    const [, lisbon] = await items.write([city('Porto', 1), city('Lisbon', 10)]);
    await items.expire([lisbon!.id]);
    await items.write([city('Porto', 1, { content: 'Ana lived in Porto' })]);

    expect(await values(items)).toEqual([]);
  });

  it('settles two states a failed close left open into one timeline', async () => {
    const { adapter, items } = memory();
    const [porto] = await items.write([city('Porto', 1)]);
    await adapter.putItem({
      ...porto!,
      id: 'mem_stray',
      value: 'Lisbon',
      content: 'Ana lives in Lisbon',
      validFrom: day(10),
    });
    await items.write([city('Lisbon', 10, { evidence: [{ entryId: 'e9', quote: 'Lisbon' }] })]);

    expect(await values(items)).toEqual(['Lisbon']);
    expect((await items.get(porto!.id))?.status).toBe('superseded');
  });

  it('trusts what the better grounded source says when an item is said again', async () => {
    const { items } = memory();
    const [web] = await items.write([said({ content: 'Ana runs Acme', trust: 'web' })]);
    const [user] = await items.write([said({ content: 'Ana runs Acme', trust: 'user' })]);
    expect(user).toMatchObject({ id: web?.id, trust: 'user', status: 'active' });

    const [guess] = await items.write([
      said({ content: 'Ana is a pilot', trust: 'user', verified: false }),
    ]);
    const [page] = await items.write([said({ content: 'Ana is a pilot', trust: 'web' })]);
    expect(page).toMatchObject({
      id: guess?.id,
      trust: 'user',
      verified: false,
      status: 'suggested',
    });

    const [plan] = await items.write([
      said({ content: 'Plan is pro', trust: 'system', verified: false, evidence: [] }),
    ]);
    const [echo] = await items.write([said({ content: 'Plan is pro', trust: 'model' })]);
    expect(echo).toMatchObject({ id: plan?.id, trust: 'system', status: 'active' });
  });

  it('settles on one entity for a name when writers that do not share a queue race', async () => {
    const adapter = new InMemoryAdapter({ provider: 'memory' });
    const views = Array.from(
      { length: 4 },
      () => new MemoryItems({ adapter: Object.create(adapter) as InMemoryAdapter })
    );

    const linked = await Promise.all(views.map((items) => items.link(scope, 'Ana')));

    expect(new Set(linked.map((entity) => entity.id)).size).toBe(1);
    const entities = await adapter.findEntities({ agentId: 'a' });
    expect(entities.success && entities.data).toHaveLength(1);
  });
});

describe('MemoryItems retrieval counts', () => {
  it('counts each item a run sent once, with when', async () => {
    const { items } = memory(day(30));
    const [kept] = await items.write([said({ content: 'Ana likes jazz' })]);

    await items.noteRetrieved([kept!.id, kept!.id, 'missing'], day(20));
    await items.noteRetrieved([kept!.id], day(21));

    expect(await items.get(kept!.id)).toMatchObject({
      timesRetrieved: 2,
      lastRetrievedAt: day(21),
    });
  });

  it('never brings back an item purged or let go while it is counted', async () => {
    const { items } = memory(day(30));
    const [purged, expired] = await items.write([
      said({ content: 'Ana likes jazz' }),
      said({ content: 'Ana plays chess' }),
    ]);

    await Promise.all([
      items.noteRetrieved([purged!.id, expired!.id], day(20)),
      items.purge([purged!.id]),
      items.expire([expired!.id], day(21)),
      items.noteRetrieved([purged!.id, expired!.id], day(22)),
    ]);

    expect(await items.get(purged!.id)).toBeNull();
    expect(await items.get(expired!.id)).toMatchObject({
      timesRetrieved: 2,
      expiredAt: day(21),
    });
  });
});

describe('MemoryItems upkeep', () => {
  it('takes away the evidence that went and names the items it changed', async () => {
    const { items } = memory();
    const [both, gone, kept] = await items.write([
      said({
        content: 'Ana likes jazz',
        evidence: [
          { entryId: 'e1', quote: 'jazz' },
          { entryId: 'e2', quote: 'jazz' },
        ],
      }),
      said({ content: 'Ana plays chess', evidence: [{ entryId: 'e1', quote: 'chess' }] }),
      said({ content: 'Ana sings', evidence: [{ entryId: 'e2', quote: 'sings' }] }),
    ]);

    const changed = await items.reviseEvidence(
      [both!.id, gone!.id, kept!.id, 'missing'],
      ({ entryId }) => entryId !== 'e1'
    );

    expect(changed.sort()).toEqual([both!.id, gone!.id].sort());
    expect((await items.get(both!.id))?.evidence).toEqual([{ entryId: 'e2', quote: 'jazz' }]);
    expect((await items.get(gone!.id))?.evidence).toEqual([]);
  });

  it('keeps an item said again apart from one already set to go', async () => {
    const { items } = memory();
    const [cat] = await items.write([said({ content: 'Ana has a cat' })]);
    const end = new Date(Date.now() + 3_600_000);
    await items.expire([cat!.id], end);

    const [again] = await items.write([said({ content: 'Ana has a cat' })]);

    expect(again?.id).not.toBe(cat!.id);
    expect(again?.expiredAt).toBeUndefined();
    expect((await items.get(cat!.id))?.expiredAt).toEqual(end);
  });

  it('activates an item once, noting when, and fails for one it does not have', async () => {
    const { items } = memory(day(30));
    const [guess] = await items.write([
      said({ content: 'Ana is a pilot', trust: 'model', metadata: { source: 'chat' } }),
    ]);

    const active = await items.activate(guess!.id);
    expect(active).toMatchObject({
      status: 'active',
      metadata: { source: 'chat', activatedAt: day(30).toISOString() },
    });
    expect(await items.activate(guess!.id)).toEqual(active);
    await expect(items.activate('mem_missing')).rejects.toThrow('No memory item mem_missing');
  });

  it('counts retrievals on a storage that cannot count them itself', async () => {
    const { adapter } = memory();
    const plain = Object.assign(Object.create(adapter) as InMemoryAdapter, {
      countRetrieved: undefined,
    });
    const items = new MemoryItems({ adapter: plain, now: () => day(30) });
    const [jazz] = await items.write([said({ content: 'Ana likes jazz' })]);

    await items.noteRetrieved([jazz!.id, jazz!.id]);
    await items.noteRetrieved([jazz!.id], day(31));

    expect(await items.get(jazz!.id)).toMatchObject({
      timesRetrieved: 2,
      lastRetrievedAt: day(31),
    });
  });

  it('goes on writing after a write the storage refused, and says why it failed', async () => {
    const { adapter, items } = memory();
    vi.spyOn(adapter, 'putItem').mockResolvedValueOnce({ success: false, error: 'disk is full' });

    const [failed, next] = await Promise.allSettled([
      items.write([said({ content: 'Ana likes jazz' })]),
      items.write([said({ content: 'Ana plays chess' })]),
    ]);

    expect(failed).toMatchObject({ status: 'rejected', reason: { message: 'disk is full' } });
    expect(next.status).toBe('fulfilled');
    adapter.findItems = async () => ({ success: false, error: 'connection lost' });
    await expect(items.query({ scope })).rejects.toThrow('connection lost');
    await expect(items.write([said({ content: 'x' })])).rejects.toThrow('connection lost');
  });
});

describe('what a scope sees', () => {
  it('gives the newest items up to a limit, of the kinds and words asked for', async () => {
    const { items } = memory();
    await items.write([
      said({ content: 'Ana likes jazz', value: 'miles davis' }),
      said({ content: 'Ana likes tea', kind: 'preference' }),
      said({ content: 'Ana likes chess' }),
    ]);
    const found = async (query: object) =>
      (await items.query({ scope, ...query })).map((item) => item.content);

    expect(await found({ limit: 2 })).toEqual(['Ana likes tea', 'Ana likes chess']);
    expect(await found({ kinds: ['preference'] })).toEqual(['Ana likes tea']);
    expect(await found({ text: 'davis likes' })).toEqual(['Ana likes jazz']);
    expect(await found({ text: 'davis tea' })).toEqual([]);
  });

  it('links a name to the entity of the user in a thread, never to one of another user', async () => {
    const { adapter, items } = memory();
    const mine = await items.link(scope, ' Ana ', day(5), 'person');
    const inThread = await items.link({ ...scope, threadId: 't1' }, 'ana', day(3));
    const theirs = await items.link({ agentId: 'a', userId: 'u2' }, 'Ana', day(1));

    expect(mine).toMatchObject({ name: 'Ana', type: 'person', firstSeenAt: day(5) });
    expect(inThread).toEqual(mine);
    expect(theirs.id).not.toBe(mine.id);

    const later = await items.link(scope, 'Ana', day(9), 'robot');
    expect(later).toEqual({ ...mine, lastSeenAt: day(9) });
    const typed = await items.link({ agentId: 'a', userId: 'u2' }, 'Ana', day(0), 'person');
    expect(typed).toEqual({ ...theirs, type: 'person' });
    const stored = await adapter.findEntities({ agentId: 'a' });
    expect(stored.success && stored.data).toHaveLength(2);
  });

  it('takes the later state of a slot, and the narrower scope of two that start together', async () => {
    const { items } = memory();
    const state = (value: string, from: number, fields: Partial<MemoryItemScope> = {}) =>
      said({
        content: `Tone is ${value}`,
        slot: 'tone',
        value,
        sessionAt: day(from),
        scope: { agentId: 'a', ...fields },
      });
    const written = await items.write([
      state('formal', 5),
      state('casual', 5, { userId: 'u1' }),
      state('brief', 5, { projectId: 'p' }),
      state('silly', 5, { threadId: 't' }),
      said({ content: 'no slot' }),
    ]);
    const value = (states: typeof written) => onePerSlot(states).map((item) => item.value);
    const [formal, casual, brief, silly, plain] = written;

    expect(value([formal!, casual!])).toEqual(['casual']);
    expect(value([brief!, casual!])).toEqual(['brief']);
    expect(value([casual!, silly!, brief!])).toEqual(['silly']);
    expect(value([plain!, plain!, formal!])).toEqual([undefined, undefined, 'formal']);
    const [late] = await items.write([state('late', 6)]);
    expect(value([silly!, late!, casual!])).toEqual(['late']);
  });

  it('merges words said again only into an open item of the same kind and scope', async () => {
    const { items } = memory();
    const content = 'Ana likes jazz';
    const [fact] = await items.write([said({ content })]);
    const [stale, gone] = await items.write([
      said({ content: 'Ana has a cat' }),
      said({ content: 'Ana has a dog' }),
    ]);
    await items.markStale([stale!.id]);
    await items.expire([gone!.id]);

    const again = await items.write([
      said({ content }),
      said({ content, kind: 'event' }),
      said({ content, scope: { ...scope, threadId: 't1' } }),
      said({ content, scope: { agentId: 'a', userId: 'u2' } }),
      said({ content: 'Ana has a cat' }),
      said({ content: 'Ana has a dog' }),
    ]);

    expect(again.map((item) => item.id === fact!.id)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(new Set([...again, stale!, gone!].map((item) => item.id)).size).toBe(8);
  });

  it('weakens only the opinions of the scope that a more trusted source holds', async () => {
    const { items } = memory();
    const rating = (value: string, fields: Partial<NewMemoryItem> = {}) =>
      said({ kind: 'opinion', content: `Rated ${value}`, slot: 'rating', value, ...fields });
    const [user, wide] = await items.write([
      rating('great'),
      rating('great', { scope: { agentId: 'a' } }),
    ]);
    const [fact] = await items.write([rating('good', { kind: 'fact', slot: 'grade' })]);

    await items.write([
      rating('dull', { verified: false }),
      rating('bad', { trust: 'model', slot: 'grade' }),
    ]);
    const kept = async () =>
      Promise.all([user!, wide!, fact!].map(async ({ id }) => (await items.get(id))?.confidence));
    expect(await kept()).toEqual([0.9, 0.9, 0.9]);

    await items.write([rating('poor', { trust: 'model' })]);
    const [weakened, ...others] = await kept();
    expect(weakened).toBeCloseTo(0.7);
    expect(others).toEqual([0.9, 0.9]);
  });

  it('hides what belongs to a thread or project from every other one', () => {
    const asked = { agentId: 'a', userId: 'u', projectId: 'p', threadId: 't' };
    const sees = (own: Partial<MemoryItemScope>) =>
      visibleIn({ scope: { agentId: 'a', ...own } }, asked);

    expect([{}, { userId: 'u' }, { projectId: 'p' }, { threadId: 't' }].map(sees)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(
      [{ agentId: 'b' }, { userId: 'x' }, { projectId: 'x' }, { threadId: 'x' }].map(sees)
    ).toEqual([false, false, false, false]);
  });

  it('knows a storage of memory items by all it can do', () => {
    const { adapter } = memory();
    expect(isMemoryItemAdapter(adapter)).toBe(true);
    for (const operation of [
      'putItem',
      'getItem',
      'findItems',
      'deleteItems',
      'putEntity',
      'findEntities',
      'deleteEntities',
    ]) {
      expect(
        isMemoryItemAdapter(Object.assign(Object.create(adapter) as object, { [operation]: 1 }))
      ).toBe(false);
    }
  });
});
