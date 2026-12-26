import { describe, it, expect, vi } from 'vitest';
import type { MemoryEntry, Message, NewMemoryItem } from '@cogitator-ai/types';
import { InMemoryAdapter } from '../adapters/memory';
import { MemoryItems } from '../memory-items';
import { analyzeQuery, timeExpressionOf } from '../retrieval/query';
import { diversify, fuse, lexicalScore, recencyBias, wordsOf } from '../retrieval/rank';
import { MemoryRetriever, type RetrievalRequest } from '../retrieval/retriever';
import { BM25Index } from '../search/bm25';

const anchor = new Date('2026-03-15T12:00:00Z');

describe('analyzeQuery', () => {
  it('does not search for small talk', () => {
    for (const input of ['thanks!', 'ok', 'Hello', 'got it.', '  ']) {
      expect(analyzeQuery(input, anchor).retrieve).toBe(false);
    }
    expect(analyzeQuery('What did I order?', anchor).retrieve).toBe(true);
  });

  it('tells the kind of question', () => {
    expect(analyzeQuery('When did I start the course?', anchor).type).toBe('temporal');
    expect(analyzeQuery('How many books did I buy in total?', anchor).type).toBe('aggregate');
    expect(analyzeQuery('Where do I live now?', anchor).type).toBe('update');
    expect(analyzeQuery('Can you recommend a restaurant?', anchor).type).toBe('preference');
    expect(analyzeQuery('What is the name of my dog?', anchor).type).toBe('general');
  });

  it('resolves the time a question names from the date it is asked on', () => {
    const lastWeek = analyzeQuery('What did I cook last week?', anchor);
    expect(lastWeek.type).toBe('temporal');
    expect(lastWeek.time).toMatchObject({
      start: new Date('2026-03-02T00:00:00Z'),
      end: new Date('2026-03-09T00:00:00Z'),
      precision: 'week',
    });
    expect(timeExpressionOf('three days ago')).toEqual({
      text: 'three days ago',
      relative: { unit: 'day', amount: -3 },
    });
    expect(timeExpressionOf('back in May 2024')).toEqual({ text: 'may 2024', date: '2024-05' });
    expect(timeExpressionOf('in 2023')).toEqual({ text: '2023', date: '2023' });
    expect(timeExpressionOf('last friday')).toEqual({
      text: 'last friday',
      weekday: { day: 'friday', amount: -1 },
    });
    expect(timeExpressionOf('my favourite color')).toBeUndefined();
    const today = { year: 2026, month: 3, day: 15 };
    expect(timeExpressionOf('on March 9', today)).toEqual({ text: 'march 9', date: '2026-03-09' });
    expect(timeExpressionOf('the 2nd of May', today)).toEqual({
      text: '2nd of may',
      date: '2025-05-02',
    });
    expect(timeExpressionOf('in May', today)).toEqual({ text: 'may', date: '2025-05' });
    expect(timeExpressionOf('in mid-May', today)).toEqual({ text: 'may', date: '2025-05' });
    expect(timeExpressionOf('What did I plant in April?', today)?.date).toBe('2025-04');
  });

  it.each([
    ['yesterday', { relative: { unit: 'day', amount: -1 } }],
    ['tonight', { relative: { unit: 'day', amount: 0 } }],
    ['tomorrow', { relative: { unit: 'day', amount: 1 } }],
    ['this month', { relative: { unit: 'month', amount: 0 } }],
    ['next year', { relative: { unit: 'year', amount: 1 } }],
    ['next monday', { weekday: { day: 'monday', amount: 1 } }],
    ['this sunday', { weekday: { day: 'sunday', amount: 0 } }],
    ['march 9th, 2024', { date: '2024-03-09' }],
    ['3 march 2024', { date: '2024-03-03' }],
    ['march 15', { date: '2026-03-15' }],
    ['march 16', { date: '2025-03-16' }],
    ['December plans', { date: '2025-12' }],
  ])('reads "%s" as a time asked on March 15 2026', (text, expected) => {
    expect(timeExpressionOf(text, { year: 2026, month: 3, day: 15 })).toMatchObject(expected);
  });

  it('cannot place a day or month without a year when it does not know the date', () => {
    expect(timeExpressionOf('on March 9')).toBeUndefined();
    expect(timeExpressionOf('in April')).toBeUndefined();
  });

  it('reads the date a question is asked on in the time zone given', () => {
    const late = new Date('2026-03-15T23:30:00Z');
    const start = (zone?: string) => analyzeQuery('What is on today?', late, zone).time?.start;

    expect(start()).toEqual(new Date('2026-03-15T00:00:00Z'));
    expect(start('Asia/Tokyo')).toEqual(new Date('2026-03-15T15:00:00Z'));
  });

  it('does not take a verb or a number for a date', () => {
    const today = { year: 2026, month: 3, day: 15 };
    expect(timeExpressionOf('May I ask what I ordered?', today)).toBeUndefined();
    expect(timeExpressionOf('we may need to march on', today)).toBeUndefined();
    expect(timeExpressionOf('I ate 2000 calories', today)).toBeUndefined();
    expect(timeExpressionOf('Do you think this may work?', today)).toBeUndefined();
    expect(timeExpressionOf('a table of 2048 rows', today)).toBeUndefined();
    expect(timeExpressionOf('around 2000 people came', today)).toBeUndefined();
    expect(timeExpressionOf('What did I do last May?', today)?.date).toBe('2025-05');
  });
});

describe('ranking', () => {
  it('fuses channels by weighted reciprocal rank', () => {
    const fused = fuse([
      { channel: 'a', ids: ['x', 'y'], weight: 1 },
      { channel: 'b', ids: ['y', 'z'], weight: 2 },
    ]);
    expect([...fused.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)).toEqual([
      'y',
      'z',
      'x',
    ]);
  });

  it('scores the share of terms a text holds, rare terms counting more', () => {
    const df = (term: string) => (term === 'dog' ? 10 : 1);
    expect(lexicalScore(['dog', 'rex'], 'my dog rex', df)).toBe(1);
    expect(lexicalScore(['dog', 'rex'], 'my dog', df)).toBeLessThan(0.1);
    expect(lexicalScore([], 'anything')).toBe(0);
  });

  it('leans toward recent turns without leaving old ones out', () => {
    expect(recencyBias(0)).toBe(1);
    expect(recencyBias(200)).toBeCloseTo(0.75);
    expect(recencyBias(1e9)).toBeCloseTo(0.5);
  });

  it('puts a near copy behind a different hit of a lower score', () => {
    const ranked = diversify([
      { id: 'a', score: 1, words: wordsOf('ana lives in porto with her dog') },
      { id: 'b', score: 0.95, words: wordsOf('ana lives in porto with her dog rex') },
      { id: 'c', score: 0.6, words: wordsOf('the meeting moved to friday') },
    ]);
    expect(ranked.map((candidate) => candidate.id)).toEqual(['a', 'c', 'b']);
  });
});

describe('MemoryRetriever', () => {
  const at = (day: number) => new Date(Date.UTC(2026, 2, day, 10));
  const entry = (id: string, role: 'user' | 'assistant', content: string, day: number) =>
    ({
      id,
      threadId: 't',
      message: { role, content } as Message,
      tokenCount: 0,
      createdAt: at(day),
    }) as MemoryEntry;
  const history = [
    entry('e0', 'user', 'I adopted a dog named Rex from the shelter', 1),
    entry('e1', 'assistant', 'Congratulations on adopting Rex!', 1),
    entry('e2', 'user', 'The weather is lovely today', 5),
    entry('e3', 'assistant', 'Enjoy the sunshine.', 5),
    entry('e4', 'user', 'I booked flights to Lisbon for the conference', 9),
    entry('e5', 'assistant', 'Have a great trip to Lisbon.', 9),
    entry('e6', 'user', 'Any tips for packing?', 14),
    entry('e7', 'assistant', 'Roll your clothes.', 14),
  ];

  it('finds a turn by its words and brings the question an answer replies to', async () => {
    const retrieval = await new MemoryRetriever().retrieve({
      input: 'What is the name of my dog?',
      anchor,
      history,
      held: new Set(['e6', 'e7']),
    });

    const first = retrieval.hits[0];
    expect(first?.kind).toBe('entry');
    if (first?.kind !== 'entry') return;
    expect(['e0', 'e1']).toContain(first.hit.entry.id);
    const ids = retrieval.hits.flatMap((hit) => (hit.kind === 'entry' ? [hit.hit.entry.id] : []));
    expect(ids).not.toContain('e6');
  });

  it('finds the turns of the time a question names', async () => {
    const retrieval = await new MemoryRetriever().retrieve({
      input: 'What did I do on March 9 2026?',
      anchor,
      history,
    });
    expect(retrieval.analysis.type).toBe('temporal');
    const top = retrieval.hits[0];
    expect(top?.kind === 'entry' && ['e4', 'e5'].includes(top.hit.entry.id)).toBe(true);
  });

  it('keeps the turns of a busy day that hold the question in the time channel', async () => {
    const busy = Array.from({ length: 60 }, (_, at) =>
      entry(`n${at}`, at % 2 ? 'assistant' : 'user', `note number ${at}`, 9)
    );
    const retrieval = await new MemoryRetriever().retrieve({
      input: 'Where did the parcel go on March 9 2026?',
      anchor,
      history: [...busy, entry('p', 'user', 'The parcel went to Porto', 9)],
    });
    const parcel = retrieval.hits.find((hit) => hit.kind === 'entry' && hit.hit.entry.id === 'p');
    expect(parcel?.kind === 'entry' && parcel.hit.channels).toContain('time');
  });

  it('finds an entity only by whole words of its name', async () => {
    const adapter = new InMemoryAdapter({ provider: 'memory' });
    const items = new MemoryItems({ adapter });
    const scope = { agentId: 'a', userId: 'u1' };
    await items.write([
      {
        kind: 'fact',
        content: 'Ana works at Acme',
        subject: 'Ana',
        attribute: 'employer',
        trust: 'user',
        confidence: 0.9,
        scope,
        evidence: [],
        verified: true,
        saidAt: at(1),
        sessionAt: at(1),
      },
    ]);

    const retrieval = await new MemoryRetriever().retrieve({
      input: 'What did Ana tell me?',
      anchor,
      history: [
        entry('b', 'user', 'I baked banana bread', 2),
        entry('c', 'user', 'Ana told me about her new job', 3),
      ],
      items,
      itemAdapter: adapter,
      scope,
    });
    const byEntity = retrieval.hits.flatMap((hit) =>
      hit.kind === 'entry' && hit.hit.channels.includes('entity') ? [hit.hit.entry.id] : []
    );
    expect(byEntity).toEqual(['c']);
  });

  it('lets vectors in only above the absolute and the relative bar', async () => {
    const retrieval = await new MemoryRetriever().retrieve({
      input: 'something unrelated entirely',
      anchor,
      history,
      cosines: new Map([
        ['e2', 0.9],
        ['e4', 0.5],
        ['e6', 0.3],
      ]),
    });
    const vectorHits = retrieval.hits.flatMap((hit) =>
      hit.kind === 'entry' && hit.hit.channels.includes('vector') ? [hit.hit.entry.id] : []
    );
    expect(vectorHits).toEqual(['e2']);
  });

  it('finds a turn through the evidence of an item about it', async () => {
    const adapter = new InMemoryAdapter({ provider: 'memory' });
    const items = new MemoryItems({ adapter });
    const scope = { agentId: 'a', userId: 'u1' };
    await items.write([
      {
        kind: 'fact',
        content: 'The user owns a golden retriever',
        trust: 'user',
        confidence: 0.9,
        scope,
        evidence: [{ entryId: 'e0', quote: 'a dog named Rex' }],
        verified: true,
        saidAt: at(1),
        sessionAt: at(1),
      },
    ]);

    const retrieval = await new MemoryRetriever().retrieve({
      input: 'What breed is my retriever?',
      anchor,
      history,
      items,
      itemAdapter: adapter,
      scope,
    });

    const turn = retrieval.hits.find((hit) => hit.kind === 'entry' && hit.hit.entry.id === 'e0');
    expect(turn?.kind === 'entry' && turn.hit.channels).toContain('evidence');
  });

  it('keeps a thread keyword index across branches and finds only turns of the branch', async () => {
    const retriever = new MemoryRetriever();
    const added = vi.spyOn(BM25Index.prototype, 'addDocument');
    const branchA = [...history, entry('a1', 'user', 'The parcel went to Porto', 14)];
    const branchB = [...history, entry('b1', 'user', 'The parcel went to Faro', 14)];

    await retriever.retrieve({ input: 'Where did the parcel go?', anchor, history: branchA });
    const first = added.mock.calls.length;
    const onB = await retriever.retrieve({
      input: 'Where did the parcel go?',
      anchor,
      history: branchB,
    });

    expect(added.mock.calls.length - first).toBe(1);
    const ids = onB.hits.flatMap((hit) => (hit.kind === 'entry' ? [hit.hit.entry.id] : []));
    expect(ids).toContain('b1');
    expect(ids).not.toContain('a1');
    added.mockRestore();
  });

  it('keeps the state that holds at the anchor over one still to come', async () => {
    const adapter = new InMemoryAdapter({ provider: 'memory' });
    const items = new MemoryItems({ adapter });
    const scope = { agentId: 'a', userId: 'u1' };
    const city = (value: string, from: Date) => ({
      kind: 'fact' as const,
      content: `The user lives in ${value}`,
      subject: 'user',
      attribute: 'city',
      value,
      trust: 'user' as const,
      confidence: 0.9,
      scope,
      evidence: [],
      verified: true,
      saidAt: at(1),
      sessionAt: at(1),
      about: { start: from, precision: 'day' as const },
    });
    await items.write([
      city('Lisbon', new Date('2026-01-01')),
      city('Berlin', new Date('2026-04-01')),
    ]);

    const retrieval = await new MemoryRetriever().retrieve({
      input: 'Where did I live in March?',
      anchor,
      history: [],
      items,
      itemAdapter: adapter,
      scope,
    });

    const found = retrieval.hits.flatMap((hit) =>
      hit.kind === 'item' ? [hit.hit.item.value] : []
    );
    expect(found).toContain('Lisbon');
  });

  it('finds an entity named in a script written without spaces', async () => {
    const adapter = new InMemoryAdapter({ provider: 'memory' });
    const items = new MemoryItems({ adapter });
    const scope = { agentId: 'a', userId: 'u1' };
    await items.write([
      {
        kind: 'fact',
        content: '東京は首都です',
        subject: '東京',
        attribute: 'role',
        trust: 'user',
        confidence: 0.9,
        scope,
        evidence: [],
        verified: true,
        saidAt: at(1),
        sessionAt: at(1),
      },
    ]);

    const retrieval = await new MemoryRetriever().retrieve({
      input: '東京 について',
      anchor,
      history: [entry('j', 'user', '私は東京に住んでいます', 2)],
      items,
      itemAdapter: adapter,
      scope,
    });
    const turn = retrieval.hits.find((hit) => hit.kind === 'entry' && hit.hit.entry.id === 'j');
    expect(turn?.kind === 'entry' && turn.hit.channels).toContain('entity');
  });

  it('finds an item by meaning when its words differ from the question', async () => {
    const adapter = new InMemoryAdapter({ provider: 'memory' });
    const items = new MemoryItems({ adapter });
    const scope = { agentId: 'a', userId: 'u1' };
    const [peanuts] = await items.write([
      {
        kind: 'fact',
        content: 'The user is allergic to peanuts',
        trust: 'user',
        confidence: 0.9,
        scope,
        evidence: [],
        verified: true,
        saidAt: at(1),
        sessionAt: at(1),
      },
    ]);

    const retrieval = await new MemoryRetriever().retrieve({
      input: 'Which food allergy do I have?',
      anchor,
      history: [],
      items,
      itemAdapter: adapter,
      scope,
      itemCosines: async (found) => new Map(found.map((item) => [item.id, 0.8])),
    });

    const hit = retrieval.hits.find((found) => found.kind === 'item');
    expect(hit?.kind === 'item' && hit.hit.item.id).toBe(peanuts!.id);
    expect(hit?.kind === 'item' && hit.hit.channels).toEqual(['itemVector']);
  });

  it('skips small talk', async () => {
    const retrieval = await new MemoryRetriever().retrieve({ input: 'thanks!', anchor, history });
    expect(retrieval.hits).toEqual([]);
  });

  it('finds memory items by words, the entities named and the graph around them', async () => {
    const adapter = new InMemoryAdapter({ provider: 'memory' });
    const items = new MemoryItems({ adapter });
    const scope = { agentId: 'a', userId: 'u1' };
    const said = (fields: Partial<NewMemoryItem> & Pick<NewMemoryItem, 'content'>) => ({
      kind: 'fact' as const,
      trust: 'user' as const,
      confidence: 0.9,
      scope,
      evidence: [],
      verified: true,
      saidAt: at(1),
      sessionAt: at(1),
      ...fields,
    });
    await items.write([
      said({ content: 'Rex is a golden retriever', subject: 'Rex', attribute: 'breed' }),
      said({ content: 'Rex sleeps in the kitchen with Ana', subject: 'Rex' }),
      said({ content: 'Ana works at Acme', subject: 'Ana', attribute: 'employer' }),
      said({ content: 'The user prefers window seats', kind: 'preference' }),
    ]);

    const retrieval = await new MemoryRetriever().retrieve({
      input: 'Tell me about Rex',
      anchor,
      history: [],
      items,
      itemAdapter: adapter,
      scope,
    });

    const found = retrieval.hits.flatMap((hit) => (hit.kind === 'item' ? [hit.hit] : []));
    expect(
      found
        .slice(0, 2)
        .map((hit) => hit.item.content)
        .sort()
    ).toEqual(['Rex is a golden retriever', 'Rex sleeps in the kitchen with Ana']);
    expect(found.some((hit) => hit.channels.includes('itemEntity'))).toBe(true);
    expect(found.some((hit) => hit.channels.includes('graph'))).toBe(true);
    const ana = found.find((hit) => hit.item.content === 'Ana works at Acme');
    expect(ana?.channels).toEqual(['graph']);
  });

  describe('over many turns and items', () => {
    const scope = { agentId: 'a', userId: 'u1' };
    const item = (content: string, fields: Partial<NewMemoryItem> = {}): NewMemoryItem => ({
      kind: 'fact',
      content,
      trust: 'user',
      confidence: 0.9,
      scope,
      evidence: [],
      verified: true,
      saidAt: at(1),
      sessionAt: at(1),
      ...fields,
    });
    const search = async (
      input: string,
      options: {
        history?: MemoryEntry[];
        items?: NewMemoryItem[];
        prepare?: (items: MemoryItems, ids: string[]) => Promise<void>;
      } & Partial<Omit<RetrievalRequest, 'items' | 'history'>>
    ) => {
      const { items: given = [], prepare, history: turns = [], ...rest } = options;
      const adapter = new InMemoryAdapter({ provider: 'memory' });
      const items = new MemoryItems({ adapter });
      const written = await items.write(given);
      await prepare?.(
        items,
        written.map(({ id }) => id)
      );
      const { hits } = await new MemoryRetriever().retrieve({
        input,
        anchor,
        history: turns,
        items,
        itemAdapter: adapter,
        scope,
        ...rest,
      });
      return {
        entries: hits.flatMap((hit) => (hit.kind === 'entry' ? [hit.hit] : [])),
        items: hits.flatMap((hit) => (hit.kind === 'item' ? [hit.hit] : [])),
      };
    };
    const contents = (found: { item: { content: string } }[]) =>
      found.map((hit) => hit.item.content);

    it('reads a question with its answer and an answer with its question, unless held', async () => {
      const turns = [
        entry('q1', 'user', 'Where is the parcel?', 1),
        entry('a1', 'assistant', 'It went to Porto.', 1),
        entry('q2', 'user', 'And the letter?', 2),
        entry('q3', 'user', 'Hello, about the letter', 2),
        entry('a3', 'assistant', '', 2),
        entry('a4', 'assistant', 'Sent.', 2),
      ];
      const next = async (input: string, id: string, held?: Set<string>) =>
        (await search(input, { history: turns, ...(held && { held }) })).entries
          .find((hit) => hit.entry.id === id)
          ?.neighbors.map((neighbor) => neighbor.id);

      expect(await next('parcel', 'q1')).toEqual(['a1']);
      expect(await next('Porto', 'a1')).toEqual(['q1']);
      expect(await next('Porto', 'a1', new Set(['q1']))).toEqual([]);
      expect(await next('letter', 'q2')).toEqual([]);
      expect(await next('letter', 'q3')).toEqual(['a4']);
    });

    it('puts the later of two turns that say the same first', async () => {
      const filler = Array.from({ length: 400 }, (_, i) =>
        entry(`f${i}`, i % 2 ? 'assistant' : 'user', `filler ${i}`, 2)
      );
      const found = await search('parcel', {
        history: [
          entry('old', 'user', 'parcel sent', 1),
          ...filler,
          entry('new', 'user', 'parcel sent', 3),
        ],
      });

      expect(found.entries.map((hit) => hit.entry.id)).toEqual(['new', 'old']);
    });

    it('gives at most fifty turns a channel, the closest ones', async () => {
      const turns = Array.from({ length: 80 }, (_, i) => entry(`t${i}`, 'user', `turn ${i}`, 1));
      const found = await search('something else', {
        history: turns,
        cosines: new Map(turns.map((turn, i) => [turn.id, 0.5 + i / 200])),
      });

      expect(found.entries).toHaveLength(50);
      expect(found.entries.map((hit) => hit.entry.id)).not.toContain('t29');
      expect(found.entries[0]?.entry.id).toBe('t79');
    });

    it('holds a vector hit to a share of the best one, the bar included', async () => {
      const turns = ['a', 'b', 'c', 'd'].map((id) => entry(id, 'user', `turn ${id}`, 1));
      const ids = async (cosines: [string, number][]) =>
        (await search('something else', { history: turns, cosines: new Map(cosines) })).entries.map(
          (hit) => hit.entry.id
        );

      expect(
        await ids([
          ['a', 0.45],
          ['b', 0.449],
        ])
      ).toEqual(['a']);
      expect(
        await ids([
          ['a', 1],
          ['b', 0.6],
          ['c', 0.59],
        ])
      ).toEqual(['a', 'b']);
    });

    it('finds the items about, valid from or said in the time a question names', async () => {
      const early = { sessionAt: at(1), saidAt: at(1) };
      const found = await search('What about March 9 2026?', {
        items: [
          item('trip', {
            ...early,
            about: { text: '', start: at(8), end: at(10), precision: 'day' },
          }),
          item('job', { ...early, slot: 'user:job', validFrom: at(9) }),
          item('said then', { sessionAt: at(9), saidAt: at(9) }),
          item('later', { sessionAt: at(10), saidAt: at(10) }),
          item('earlier', early),
        ],
      });

      const byTime = found.items.filter((hit) => hit.channels.includes('itemTime'));
      expect(contents(byTime).sort()).toEqual(['job', 'said then', 'trip']);
    });

    it('brings the states that held before only for questions about time or many things', async () => {
      const city = (value: string, day: number) =>
        item(`The user lives in ${value}`, {
          subject: 'user',
          attribute: 'city',
          value,
          sessionAt: at(day),
          saidAt: at(day),
        });
      const items = [city('Porto', 1), city('Lisbon', 5)];
      const lives = async (input: string) =>
        contents((await search(input, { items })).items).sort();

      expect(await lives('What city does the user live in?')).toEqual(['The user lives in Lisbon']);
      expect(await lives('List every city the user lived in')).toEqual([
        'The user lives in Lisbon',
        'The user lives in Porto',
      ]);
    });

    it('prefers what was used before, and preferences when asked for advice', async () => {
      const used = await search('coffee', {
        items: [item('coffee beans'), item('coffee cups')],
        prepare: async (items, ids) => {
          await items.noteRetrieved([ids[1]!]);
          await items.noteRetrieved([ids[1]!]);
        },
      });
      expect(contents(used.items)).toEqual(['coffee cups', 'coffee beans']);

      const items = [item('coffee fact'), item('coffee wish', { kind: 'preference' })];
      expect(contents((await search('coffee', { items })).items)[0]).toBe('coffee fact');
      expect(contents((await search('Any coffee tips?', { items })).items)[0]).toBe('coffee wish');
    });

    it("reads the memory of every agent asked for, never another user's", async () => {
      const items = [
        item('coffee of a'),
        item('coffee of b', { scope: { agentId: 'b', userId: 'u1' } }),
        item('coffee of c', { scope: { agentId: 'c', userId: 'u1' } }),
        item('coffee of another user', { scope: { agentId: 'b', userId: 'u2' } }),
      ];

      expect(contents((await search('coffee', { items })).items)).toEqual(['coffee of a']);
      expect(
        contents((await search('coffee', { items, agentIds: ['a', 'b'] })).items).sort()
      ).toEqual(['coffee of a', 'coffee of b']);
      const nameless = await search('coffee', { items, scope: undefined });
      expect(nameless.items).toEqual([]);
    });

    it('finds a turn by an entity of two words or an alias, not by a name too short', async () => {
      const found = await search('What did Ana Lima and Bo say?', {
        items: [
          item('Ana Lima teaches', { subject: 'Ana Lima' }),
          item('Bo runs', { subject: 'Bo' }),
        ],
        history: [
          entry('ana', 'user', 'Saw ana lima, again', 1),
          entry('bo', 'user', 'bo', 1),
          entry('other', 'user', 'Ana Limassol', 1),
        ],
      });

      const byEntity = found.entries.filter((hit) => hit.channels.includes('entity'));
      expect(byEntity.map((hit) => hit.entry.id)).toEqual(['ana']);
    });
  });
});
