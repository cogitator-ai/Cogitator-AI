import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { GraphNode } from '@cogitator-ai/types';
import { InMemoryAdapter, MemoryItems, SQLiteGraphAdapter } from '@cogitator-ai/memory';
import { createMemoryTools, type MemoryToolsConfig } from '../tools/memory-tools';
import { createToolContext } from './helpers/tool-context';

describe('createMemoryTools', () => {
  let graph: SQLiteGraphAdapter;
  let core: Map<string, string>;

  beforeEach(async () => {
    graph = new SQLiteGraphAdapter({ path: ':memory:' });
    await graph.initialize();
    core = new Map();
  });

  afterEach(async () => {
    await graph.close();
  });

  const coreFacts: MemoryToolsConfig['coreFacts'] = {
    set: async (key, value) => void core.set(key, value),
    get: async (key) => core.get(key) ?? null,
    getAll: async () => Object.fromEntries(core),
  };

  /** Texts about pets point one way, all others the other */
  const embeddingFn = async (text: string) => (/cat|pet/i.test(text) ? [1, 0] : [0, 1]);

  function memoryTools(overrides: Partial<MemoryToolsConfig> = {}) {
    const [remember, recall, forget] = createMemoryTools({
      graphAdapter: graph,
      agentId: 'a1',
      ...overrides,
    });
    return { remember, recall, forget };
  }

  async function kept(agentId = 'a1'): Promise<GraphNode[]> {
    const nodes = await graph.queryNodes({ agentId, includeEmbedding: true });
    return nodes.success ? nodes.data : [];
  }

  const stubContext = createToolContext();

  describe('over the graph', () => {
    it('keeps a fact with its category, and finds it by its words', async () => {
      const { remember, recall } = memoryTools();
      const saved = await remember.execute(
        { fact: 'My birthday is March 15', category: 'personal' },
        stubContext
      );
      await remember.execute({ fact: 'Likes pizza' }, stubContext);

      const nodes = await kept();
      const birthday = nodes.find((node) => node.name === 'My birthday is March 15');
      expect(saved).toEqual({ saved: true, id: birthday?.id });
      expect(birthday).toMatchObject({
        type: 'concept',
        properties: { category: 'personal' },
        source: 'user',
        confidence: 1,
      });
      expect(birthday?.embedding).toBeUndefined();
      expect(nodes.find((node) => node.name === 'Likes pizza')?.properties).toEqual({});
      expect(await recall.execute({ query: 'BIRTHDAY' }, stubContext)).toEqual({
        results: [{ fact: 'My birthday is March 15', type: 'text', confidence: 1 }],
        coreFacts: {},
      });
    });

    it('finds a fact by its meaning when it can embed', async () => {
      const { remember, recall } = memoryTools({ embeddingFn });
      await remember.execute({ fact: 'Has a cat called Tom' }, stubContext);
      await remember.execute({ fact: 'Likes pizza' }, stubContext);

      expect(await recall.execute({ query: 'pets' }, stubContext)).toEqual({
        results: [{ fact: 'Has a cat called Tom', type: 'semantic', confidence: 1 }],
        coreFacts: {},
      });
    });

    it.each([
      ['by its words', undefined],
      ['by its meaning', async () => [1, 0]],
    ])('neither finds %s nor deletes the fact of another user', async (_how, embeddingFn) => {
      const { remember, recall, forget } = memoryTools({ ...(embeddingFn && { embeddingFn }) });
      const ann = createToolContext({ userId: 'ann' });
      const bo = createToolContext({ userId: 'bo' });
      for (let i = 0; i < 12; i++) await remember.execute({ fact: `Ann has pet ${i}` }, ann);
      await remember.execute({ fact: 'Bo has a pet' }, bo);
      await remember.execute({ fact: 'The office has a pet' }, stubContext);
      const found = async (context: typeof bo) =>
        (await recall.execute({ query: 'pet' }, context)).results.map(({ fact }) => fact).sort();

      expect(await found(bo)).toEqual(['Bo has a pet', 'The office has a pet']);
      expect(await found(stubContext)).toEqual(['The office has a pet']);
      expect(await found(ann)).toHaveLength(10);
      expect(await forget.execute({ query: 'has' }, bo)).toMatchObject({ deleted: 2 });
      expect(await kept()).toHaveLength(12);
    });

    it('forgets nothing when it is not told what', () => {
      const { forget } = memoryTools();
      for (const query of ['', '  ']) {
        expect(forget.parameters.safeParse({ query }).success).toBe(false);
      }
    });

    it('neither finds nor deletes the facts of another agent', async () => {
      await memoryTools({ agentId: 'a2' }).remember.execute({ fact: 'Likes pizza' }, stubContext);
      const byWords = memoryTools();
      const byMeaning = memoryTools({ embeddingFn });

      expect((await byWords.recall.execute({ query: 'pizza' }, stubContext)).results).toEqual([]);
      expect((await byMeaning.recall.execute({ query: 'pizza' }, stubContext)).results).toEqual([]);
      expect(await byWords.forget.execute({ query: 'pizza' }, stubContext)).toEqual({
        deleted: 0,
        items: [],
      });
      expect(await kept('a2')).toHaveLength(1);
    });

    it('deletes the facts that match, and names those it could not delete', async () => {
      const { remember, forget } = memoryTools();
      for (const fact of ['Old plan A', 'Old plan B', 'New plan']) {
        await remember.execute({ fact }, stubContext);
      }
      const locked = (await kept()).find((node) => node.name === 'Old plan B');
      const deleteNode = graph.deleteNode.bind(graph);
      graph.deleteNode = async (id) =>
        id === locked?.id ? { success: false, error: 'locked' } : deleteNode(id);

      expect(await forget.execute({ query: 'old plan' }, stubContext)).toEqual({
        deleted: 1,
        items: ['Old plan A'],
        failed: [{ id: locked?.id, name: 'Old plan B', error: 'locked' }],
      });
      expect((await kept()).map((node) => node.name).sort()).toEqual(['New plan', 'Old plan B']);
    });

    it('says so when the fact could not be kept, and keeps no part of it', async () => {
      const { remember, recall, forget } = memoryTools({
        coreFacts,
        graphAdapter: new SQLiteGraphAdapter({ path: '/nonexistent/graph.db' }),
      });

      expect(
        await remember.execute(
          { fact: 'John', isCoreFact: true, coreFactKey: 'user_name' },
          stubContext
        )
      ).toEqual({ saved: false, error: expect.any(String) });
      expect(core.size).toBe(0);
      expect(await recall.execute({ query: 'John' }, stubContext)).toEqual({
        results: [],
        coreFacts: {},
      });
      expect(await forget.execute({ query: 'John' }, stubContext)).toEqual({
        deleted: 0,
        items: [],
      });
    });
  });

  describe('core facts', () => {
    it('are kept by their key and come with every recall', async () => {
      const { remember, recall } = memoryTools({ coreFacts });
      await remember.execute(
        { fact: 'John', isCoreFact: true, coreFactKey: 'user_name' },
        stubContext
      );
      expect(
        await remember.execute({ fact: 'Likes pizza', coreFactKey: 'food' }, stubContext)
      ).toEqual({ saved: true, id: expect.any(String) });
      expect(await recall.execute({ query: 'nothing like it' }, stubContext)).toEqual({
        results: [],
        coreFacts: { user_name: 'John' },
      });
    });

    it('need a key before anything is kept', async () => {
      const { remember } = memoryTools({ coreFacts });
      expect(await remember.execute({ fact: 'John', isCoreFact: true }, stubContext)).toEqual({
        saved: false,
        error: 'coreFactKey is required when isCoreFact is true',
      });
      expect(await kept()).toEqual([]);
      expect(core.size).toBe(0);
    });

    it('are plain facts where no store keeps them', async () => {
      const args = { fact: 'John', isCoreFact: true, coreFactKey: 'user_name' };
      expect(await memoryTools().remember.execute(args, stubContext)).toEqual({
        saved: true,
        id: expect.any(String),
      });
    });
  });

  describe('grounded in the conversation', () => {
    async function conversation() {
      const adapter = new InMemoryAdapter({ provider: 'memory' });
      await adapter.createThread('a1', {}, 't1');
      const added = await adapter.addEntry({
        threadId: 't1',
        message: { role: 'user', content: 'Please remember: my sister is called Rita.' },
        tokenCount: 1,
        metadata: { userId: 'u1' },
      });
      if (!added.success) throw new Error(added.error);
      await adapter.addEntry({
        threadId: 't1',
        message: { role: 'assistant', content: 'Your favourite colour must be blue.' },
        tokenCount: 1,
      });
      return { adapter, items: new MemoryItems({ adapter }), said: added.data.id };
    }
    const context = createToolContext({ threadId: 't1', userId: 'u1' });

    it("keeps a fact as the user's when its quote is in a user message", async () => {
      const { adapter, items, said } = await conversation();
      const { remember } = memoryTools({ coreFacts, items, memory: adapter });

      const result = await remember.execute(
        {
          fact: "The user's sister is called Rita",
          quote: 'my sister is called Rita',
          isCoreFact: true,
          coreFactKey: 'sister',
        },
        context
      );

      expect(result).toMatchObject({ saved: true, status: 'active' });
      expect(result).not.toHaveProperty('note');
      expect(result).not.toHaveProperty('coreFact');
      const evidence = [{ entryId: said, quote: 'my sister is called Rita' }];
      expect(await kept()).toMatchObject([{ source: 'user', confidence: 1, evidence }]);
      expect(core.get('sister')).toBe("The user's sister is called Rita");
      const [item] = await items.query({ scope: { agentId: 'a1', userId: 'u1' } });
      expect(item).toMatchObject({ trust: 'user', verified: true, status: 'active', evidence });
    });

    it("takes a message that names no user for the user's", async () => {
      const { adapter, items } = await conversation();
      for (const metadata of [undefined, {}]) {
        const content = metadata ? 'I live in Porto.' : 'I work at night.';
        await adapter.addEntry({
          threadId: 't1',
          message: { role: 'user', content },
          tokenCount: 1,
          metadata,
        });
        const { remember } = memoryTools({ items, memory: adapter });
        expect(await remember.execute({ fact: content, quote: content }, context)).toMatchObject({
          status: 'active',
        });
      }
    });

    it('keeps a fact only as a suggestion when the user never said it', async () => {
      const { adapter, items } = await conversation();
      const { remember } = memoryTools({ coreFacts, items, memory: adapter });

      const result = await remember.execute(
        {
          fact: "The user's favourite colour is blue",
          quote: 'Your favourite colour must be blue',
          isCoreFact: true,
          coreFactKey: 'colour',
        },
        context
      );

      expect(result).toMatchObject({
        saved: true,
        status: 'suggested',
        coreFact: false,
        note: expect.stringContaining('not found'),
      });
      expect(await kept()).toMatchObject([{ source: 'inferred', confidence: 0.6 }]);
      expect(core.size).toBe(0);
      expect(await items.query({ scope: { agentId: 'a1', userId: 'u1' } })).toEqual([]);
    });

    it.each([
      ['another user of the thread said it', { threadId: 't1', userId: 'u2' }],
      ['it was said in another thread', { threadId: 't2', userId: 'u1' }],
      ['the run has no thread', { userId: 'u1' }],
    ])('keeps a fact only as a suggestion when %s', async (_why, run) => {
      const { adapter, items } = await conversation();
      const { remember } = memoryTools({ items, memory: adapter });
      expect(
        await remember.execute(
          { fact: 'Sister: Rita', quote: 'my sister is called Rita' },
          createToolContext(run)
        )
      ).toMatchObject({ saved: true, status: 'suggested' });
      expect(await kept()).toMatchObject([{ source: 'inferred' }]);
    });

    it("keeps the fact of a run without a user to the run's thread", async () => {
      const { adapter, items } = await conversation();
      const tools = memoryTools({ items, memory: adapter });
      const inThread = (threadId: string) => createToolContext({ threadId });
      const remembered = await tools.remember.execute(
        { fact: 'Sister: Rita', category: 'family', quote: 'my sister is called Rita' },
        inThread('t1')
      );
      expect(remembered).toMatchObject({ status: 'active' });
      const [item] = await items.query({ scope: { agentId: 'a1', threadId: 't1' } });
      expect(item).toMatchObject({
        scope: { agentId: 'a1', threadId: 't1' },
        metadata: { category: 'family' },
      });

      const memories = async (threadId: string) =>
        (await tools.recall.execute({ query: 'rita' }, inThread(threadId))).results.filter(
          (result) => result.type === 'memory'
        );
      expect(await memories('t1')).toHaveLength(1);
      expect(await memories('t2')).toEqual([]);
      expect(await tools.forget.execute({ query: 'rita' }, inThread('t2'))).not.toHaveProperty(
        'forgotten'
      );
      expect(await memories('t1')).toHaveLength(1);
      expect(await tools.forget.execute({ query: 'rita' }, inThread('t1'))).toMatchObject({
        forgotten: ['Sister: Rita'],
      });
    });

    it('recalls items by their words from a store it reads no conversation of', async () => {
      const { items } = await conversation();
      const tools = memoryTools({ items });
      const now = new Date();
      await items.write([
        {
          kind: 'fact',
          content: 'Sister: Rita',
          trust: 'system',
          confidence: 0.9,
          evidence: [],
          saidAt: now,
          sessionAt: now,
          scope: { agentId: 'a1', userId: 'u1' },
        },
      ]);
      const memories = async (userId: string) =>
        (
          await tools.recall.execute({ query: 'rita' }, createToolContext({ userId }))
        ).results.filter((result) => result.type === 'memory');
      expect(await memories('u1')).toEqual([
        { fact: 'Sister: Rita', type: 'memory', confidence: 0.9 },
      ]);
      expect(await memories('u2')).toEqual([]);
    });

    it('recalls memory items and lets forgotten ones go', async () => {
      const { adapter, items } = await conversation();
      const tools = memoryTools({ items, memory: adapter });
      await tools.remember.execute(
        { fact: 'Sister: Rita', quote: 'my sister is called Rita' },
        context
      );

      const recalled = await tools.recall.execute({ query: 'rita' }, context);
      expect(recalled.results).toContainEqual(
        expect.objectContaining({ fact: 'Sister: Rita', type: 'memory' })
      );

      const forgotten = await tools.forget.execute({ query: 'rita' }, context);
      expect(forgotten).toMatchObject({ forgotten: ['Sister: Rita'] });
      expect(await items.query({ scope: { agentId: 'a1', userId: 'u1' }, text: 'rita' })).toEqual(
        []
      );
    });
  });

  describe('forget over memory items', () => {
    it("lets go only the run's own items that hold the words", async () => {
      const adapter = new InMemoryAdapter({ provider: 'memory' });
      const items = new MemoryItems({ adapter });
      const fact = (content: string, scope: Record<string, string>) => ({
        kind: 'fact' as const,
        content,
        trust: 'system' as const,
        confidence: 1,
        evidence: [],
        saidAt: new Date(),
        sessionAt: new Date(),
        scope: { agentId: 'a1', ...scope },
      });
      await items.write([
        fact('Pricing is per seat', {}),
        fact('My pricing tier is pro', { userId: 'u1' }),
        fact('Bo likes apricots', { userId: 'u1' }),
        fact('Bo pays for pricing', { userId: 'u2' }),
      ]);
      const { forget } = memoryTools({ items });

      const result = await forget.execute(
        { query: 'pricing' },
        createToolContext({ userId: 'u1', threadId: 't1' })
      );

      expect(result).toMatchObject({ forgotten: ['My pricing tier is pro'] });
      const left = await items.query({ scope: { agentId: 'a1', userId: 'u1' } });
      expect(left.map((item) => item.content).sort()).toEqual([
        'Bo likes apricots',
        'Pricing is per seat',
      ]);
      expect(
        (await forget.execute({ query: 'a' }, createToolContext({ userId: 'u1' }))).forgotten
      ).toBeUndefined();
    });

    it('forgets past and suggested states, and words of scripts without spaces', async () => {
      const adapter = new InMemoryAdapter({ provider: 'memory' });
      const items = new MemoryItems({ adapter });
      const place = (content: string, value: string, day: number, attribute = 'street') => ({
        kind: 'fact' as const,
        content,
        subject: 'user',
        attribute,
        value,
        trust: 'user' as const,
        confidence: 0.9,
        evidence: [],
        verified: true,
        saidAt: new Date(2026, 0, day),
        sessionAt: new Date(2026, 0, day),
        scope: { agentId: 'a1', userId: 'u1' },
      });
      await items.write([place('I live on Baker St', 'Baker St', 1)]);
      await items.write([place('I live on Oak Ave', 'Oak Ave', 2)]);
      await items.write([place('私は東京に住んでいる', '東京', 3, 'city')]);
      const { forget } = memoryTools({ items });
      const context = createToolContext({ userId: 'u1' });

      expect(await forget.execute({ query: 'Baker St' }, context)).toMatchObject({
        forgotten: ['I live on Baker St'],
      });
      expect(await forget.execute({ query: '東京' }, context)).toMatchObject({
        forgotten: ['私は東京に住んでいる'],
      });
    });
  });
});
