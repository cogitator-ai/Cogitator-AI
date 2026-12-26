import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ContextBuilder,
  extendTurnContext,
  formatTurnContext,
  withoutTurnContext,
} from '../context-builder';
import { InMemoryAdapter } from '../adapters/memory';
import { MemoryItems } from '../memory-items';
import type { MemoryObservation } from '../memory-observations';
import { countMessageTokens, countTokens } from '../token-counter';
import type {
  ContextBuilderConfig,
  EmbeddingAdapter,
  Fact,
  FactAdapter,
  GraphContext,
  GraphEdge,
  GraphNode,
  Message,
  NewMemoryItem,
  Reranker,
} from '@cogitator-ai/types';
import type { GraphContextBuilder } from '../knowledge-graph/graph-context-builder';

describe('ContextBuilder', () => {
  let adapter: InMemoryAdapter;
  let threadId: string;

  beforeEach(async () => {
    adapter = new InMemoryAdapter({ provider: 'memory' });
    await adapter.connect();

    const thread = await adapter.createThread('agent1');
    if (!thread.success) throw new Error('Failed to create thread');
    threadId = thread.data.id;
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  describe('recent strategy', () => {
    it('does not open the history with a tool result whose call had no room', async () => {
      const add = (message: Message, fields = {}) =>
        adapter.addEntry({ threadId, message, tokenCount: 10, ...fields });
      await add({ role: 'user', content: 'Question' });
      await add(
        { role: 'assistant', content: '' },
        { toolCalls: [{ id: 'c1', name: 'search', arguments: {} }] }
      );
      await add({ role: 'tool', content: 'Result', toolCallId: 'c1', name: 'search' });
      await add({ role: 'assistant', content: 'Answer' });

      const built = await new ContextBuilder(
        { maxTokens: 25, reserveTokens: 0, strategy: 'recent' },
        { memoryAdapter: adapter }
      ).build({ threadId, agentId: 'agent1' });

      expect(built.messages.map(({ role }) => role)).toEqual(['assistant']);
      expect(built.metadata.includedMessageCount).toBe(1);
    });

    it('keeps the newest messages the budget holds beside the prompt and the reserve', async () => {
      for (let i = 0; i < 5; i++) {
        await adapter.addEntry({
          threadId,
          message: { role: 'user', content: `Message ${i}` },
          tokenCount: 10,
        });
      }
      const systemPrompt = 'You are helpful.';
      const promptTokens = countMessageTokens({ role: 'system', content: systemPrompt });
      const build = (maxTokens: number, includeSystemPrompt: boolean) =>
        new ContextBuilder(
          { maxTokens, reserveTokens: 5, strategy: 'recent', includeSystemPrompt },
          { memoryAdapter: adapter }
        ).build({ threadId, agentId: 'agent1', systemPrompt });

      const exact = await build(35 + promptTokens, true);
      expect(exact.messages.map((message) => message.content)).toEqual([
        systemPrompt,
        'Message 2',
        'Message 3',
        'Message 4',
      ]);
      expect(exact).toMatchObject({
        truncated: true,
        tokenCount: 30 + promptTokens,
        metadata: { originalMessageCount: 5, includedMessageCount: 3 },
      });
      expect(exact.dropped.blocks.map((block) => block.reason)).toEqual(['budget', 'budget']);

      const short = await build(34 + promptTokens, true);
      expect(short.metadata.includedMessageCount).toBe(2);

      const bare = await build(55, false);
      expect(bare.messages.map((message) => message.role)).toEqual(Array(5).fill('user'));
      expect(bare).toMatchObject({ truncated: false, tokenCount: 50 });
    });

    it('keeps a contiguous window of the newest messages when an older one does not fit', async () => {
      const turns: Array<{ message: Message; tokenCount: number }> = [
        { message: { role: 'user', content: 'Q1' }, tokenCount: 10 },
        { message: { role: 'assistant', content: 'A1, a very long answer' }, tokenCount: 300 },
        { message: { role: 'user', content: 'Q2' }, tokenCount: 10 },
        { message: { role: 'assistant', content: 'A2' }, tokenCount: 10 },
        { message: { role: 'user', content: 'Thanks' }, tokenCount: 10 },
      ];
      for (const turn of turns) {
        await adapter.addEntry({ threadId, ...turn });
      }

      const builder = new ContextBuilder(
        { maxTokens: 200, reserveTokens: 0, strategy: 'recent' },
        { memoryAdapter: adapter }
      );

      const result = await builder.build({ threadId, agentId: 'agent1' });

      expect(result.messages.map((message) => message.content)).toEqual(['Q2', 'A2', 'Thanks']);
      expect(result.truncated).toBe(true);
    });

    it('keeps no history when the newest message alone exceeds the budget', async () => {
      await adapter.addEntry({ threadId, message: { role: 'user', content: 'Hi' }, tokenCount: 5 });
      await adapter.addEntry({
        threadId,
        message: { role: 'user', content: 'A huge paste' },
        tokenCount: 500,
      });

      const builder = new ContextBuilder(
        { maxTokens: 100, reserveTokens: 0, strategy: 'recent' },
        { memoryAdapter: adapter }
      );

      const result = await builder.build({ threadId, agentId: 'agent1' });

      expect(result.messages).toHaveLength(0);
      expect(result.truncated).toBe(true);
    });
  });

  describe('memory items as facts', () => {
    it('lists what holds for the user, instructions first, with the value a fact replaced', async () => {
      const items = new MemoryItems({ adapter });
      const said = {
        trust: 'user' as const,
        confidence: 0.9,
        evidence: [],
        verified: true,
        saidAt: new Date('2026-01-01'),
      };
      await items.write([
        {
          ...said,
          kind: 'fact',
          content: 'Ana lives in Porto',
          subject: 'Ana',
          attribute: 'city',
          value: 'Porto',
          scope: { agentId: 'agent1', userId: 'u1' },
          sessionAt: new Date('2026-01-01'),
        },
        {
          ...said,
          kind: 'fact',
          content: 'Ana lives in Lisbon',
          subject: 'Ana',
          attribute: 'city',
          value: 'Lisbon',
          scope: { agentId: 'agent1', userId: 'u1' },
          sessionAt: new Date('2026-01-10'),
        },
        {
          ...said,
          kind: 'instruction',
          content: 'Answer Ana in Portuguese',
          scope: { agentId: 'agent1', userId: 'u1' },
          sessionAt: new Date('2026-01-01'),
        },
        {
          ...said,
          kind: 'fact',
          content: 'Bo lives in Oslo',
          scope: { agentId: 'agent1', userId: 'u2' },
          sessionAt: new Date('2026-01-01'),
        },
      ]);
      const builder = new ContextBuilder(
        { maxTokens: 1000, strategy: 'recent', includeFacts: true },
        { memoryAdapter: adapter, memoryItems: items }
      );

      const result = await builder.build({
        threadId,
        agentId: 'agent1',
        userId: 'u1',
        currentInput: 'hi',
      });

      expect(result.facts.map((fact) => fact.content)).toEqual([
        'Answer Ana in Portuguese',
        'Ana lives in Lisbon',
      ]);
      expect(result.memoryContext).toContain(
        'Known facts:\n- Answer Ana in Portuguese\n- Ana lives in Lisbon (previously: Porto)'
      );
    });
  });

  describe('hybrid recall', () => {
    it('keeps the tail as history and brings older turns and items as memory of the turn', async () => {
      const day = (n: number) => new Date(Date.UTC(2026, 2, n, 9));
      const say = async (role: 'user' | 'assistant', content: string, n: number) =>
        adapter.addEntry({
          threadId,
          message: { role, content },
          tokenCount: 1,
          createdAt: day(n),
        });
      await say('user', 'I adopted a dog named Rex from the shelter', 1);
      await say('assistant', 'Congratulations on Rex!', 1);
      for (let n = 0; n < 40; n++) {
        await say('user', `Let us plan the garden bed number ${n} together`, 2);
        await say('assistant', `Bed ${n} gets tomatoes and basil this year`, 2);
      }
      const items = new MemoryItems({ adapter });
      const base = {
        trust: 'user' as const,
        confidence: 0.9,
        evidence: [],
        verified: true,
        saidAt: day(1),
        scope: { agentId: 'agent1', userId: 'u1' },
      };
      await items.write([
        {
          ...base,
          kind: 'fact',
          content: 'Ana lived in Porto',
          subject: 'Ana',
          attribute: 'city',
          value: 'Porto',
          sessionAt: day(1),
        },
        {
          ...base,
          kind: 'fact',
          content: 'Ana lives in Lisbon',
          subject: 'Ana',
          attribute: 'city',
          value: 'Lisbon',
          sessionAt: day(3),
        },
        { ...base, kind: 'event', content: 'Rex had his first vet visit', sessionAt: day(1) },
      ]);
      const builder = new ContextBuilder(
        { maxTokens: 1200, strategy: 'hybrid', includeFacts: true },
        { memoryAdapter: adapter, memoryItems: items }
      );

      const result = await builder.build({
        threadId,
        agentId: 'agent1',
        userId: 'u1',
        currentInput: 'What is my dog Rex like?',
        asOf: day(10),
      });

      const history = result.messages.filter((m) => m.role !== 'system').slice(0, -1);
      expect(history.some((m) => String(m.content).includes('Rex'))).toBe(false);
      expect(result.memoryContext).toContain(
        'Earlier in this conversation:\n[2026-03-01] user: I adopted a dog named Rex from the shelter\n[2026-03-01] assistant: Congratulations on Rex!'
      );
      expect(result.memoryContext?.match(/I adopted a dog named Rex/g)).toHaveLength(1);
      expect(result.facts.map((fact) => fact.content)).toContain('Rex had his first vet visit');
      expect(result.recalled?.items.map((item) => item.content) ?? []).not.toContain(
        'Rex had his first vet visit'
      );

      const before = await builder.build({
        threadId,
        agentId: 'agent1',
        userId: 'u1',
        currentInput: 'Where did Ana live before Lisbon?',
        asOf: day(10),
      });
      expect(before.memoryContext).toContain(
        'From memory:\n- Ana lived in Porto (2026-03-01 to 2026-03-03)'
      );
    });
  });

  describe('hybrid recall at the edge of the history', () => {
    it('searches every turn the history does not keep', async () => {
      const filler =
        'the code review ran late and the tram was late again, my code is fine '.repeat(6);
      for (let n = 0; n < 30; n++) {
        const content = n === 27 ? `My locker code is 4471. ${filler}` : `${n} ${filler}`;
        await adapter.addEntry({
          threadId,
          message: { role: n % 2 ? 'assistant' : 'user', content },
          tokenCount: 90,
        });
      }
      const builder = new ContextBuilder(
        { maxTokens: 1000, reserveTokens: 0, strategy: 'hybrid' },
        { memoryAdapter: adapter }
      );

      const result = await builder.build({
        threadId,
        agentId: 'agent1',
        currentInput: 'What is my locker code?',
      });

      const history = result.messages.map((message) => String(message.content)).join('\n');
      expect(`${history}\n${result.memoryContext ?? ''}`).toContain('4471');
    });
  });

  describe('hybrid recall in a time zone', () => {
    it('shows and reads dates on the calendar of the thread', async () => {
      const say = async (role: 'user' | 'assistant', content: string, at: string) =>
        adapter.addEntry({
          threadId,
          message: { role, content },
          tokenCount: 1,
          createdAt: new Date(at),
        });
      await say('user', 'I mailed the parcel to Porto', '2026-03-09T23:30:00Z');
      await say('assistant', 'Hope it arrives soon', '2026-03-09T23:31:00Z');
      for (let n = 0; n < 40; n++) {
        await say(
          'user',
          `Let us plan the garden bed number ${n} together`,
          '2026-03-11T09:00:00Z'
        );
        await say(
          'assistant',
          `Bed ${n} gets tomatoes and basil this year`,
          '2026-03-11T09:00:00Z'
        );
      }
      const builder = new ContextBuilder(
        { maxTokens: 1200, strategy: 'hybrid', timeZone: 'America/New_York' },
        { memoryAdapter: adapter }
      );
      const asOf = new Date('2026-03-12T12:00:00Z');

      const inBuilderZone = await builder.build({
        threadId,
        agentId: 'agent1',
        currentInput: 'What did I do on March 9?',
        asOf,
      });
      expect(inBuilderZone.memoryContext).toContain(
        '[2026-03-09] user: I mailed the parcel to Porto'
      );

      const inThreadZone = await builder.build({
        threadId,
        agentId: 'agent1',
        currentInput: 'What did I do on March 10?',
        asOf,
        timeZone: 'Asia/Tokyo',
      });
      expect(inThreadZone.memoryContext).toContain(
        '[2026-03-10] user: I mailed the parcel to Porto'
      );
    });

    it('shows a month resolved in another zone as that month', async () => {
      const items = new MemoryItems({ adapter });
      await items.write([
        {
          kind: 'event',
          content: 'Ana moved to Lisbon',
          trust: 'user',
          confidence: 0.9,
          evidence: [],
          verified: true,
          scope: { agentId: 'agent1', userId: 'u1' },
          about: {
            text: 'in March',
            start: new Date('2024-02-29T15:00:00Z'),
            end: new Date('2024-03-31T15:00:00Z'),
            precision: 'month',
          },
          saidAt: new Date('2024-04-02'),
          sessionAt: new Date('2024-04-02'),
        },
      ]);
      const builder = new ContextBuilder(
        { maxTokens: 2000, strategy: 'hybrid', timeZone: 'America/New_York' },
        { memoryAdapter: adapter, memoryItems: items }
      );

      const result = await builder.build({
        threadId,
        agentId: 'agent1',
        userId: 'u1',
        currentInput: 'When did Ana move to Lisbon?',
        asOf: new Date('2024-05-01'),
      });

      expect(result.memoryContext).toContain('- Ana moved to Lisbon (2024-03)');
    });

    it('refuses a time zone that is not one', () => {
      expect(
        () =>
          new ContextBuilder(
            { strategy: 'hybrid', timeZone: 'Mars/Olympus' },
            { memoryAdapter: adapter }
          )
      ).toThrow(/IANA time zone/);
    });
  });

  describe('hybrid recall under pressure', () => {
    const base = {
      trust: 'user' as const,
      confidence: 0.9,
      evidence: [],
      verified: true,
      scope: { agentId: 'agent1', userId: 'u1' },
    };

    it('reads memory items as of the moment the turn is read at', async () => {
      const items = new MemoryItems({ adapter });
      const city = (value: string, at: string) => ({
        ...base,
        kind: 'fact' as const,
        content: `Ana lives in ${value}`,
        subject: 'Ana',
        attribute: 'city',
        value,
        saidAt: new Date(at),
        sessionAt: new Date(at),
      });
      await items.write([city('Porto', '2024-01-01'), city('Lisbon', '2025-01-01')]);
      const builder = new ContextBuilder(
        { maxTokens: 2000, strategy: 'hybrid', includeFacts: true },
        { memoryAdapter: adapter, memoryItems: items }
      );

      const result = await builder.build({
        threadId,
        agentId: 'agent1',
        userId: 'u1',
        currentInput: 'Where does Ana live?',
        asOf: new Date('2024-06-01'),
      });

      expect(result.facts.map((fact) => fact.content)).toEqual(['Ana lives in Porto']);
    });

    it('shows what an item superseded when it was still known at the moment read at', async () => {
      const items = new MemoryItems({ adapter });
      const city = (value: string, at: string) => ({
        ...base,
        kind: 'fact' as const,
        content: `Ana lives in ${value}`,
        subject: 'Ana',
        attribute: 'city',
        value,
        saidAt: new Date(at),
        sessionAt: new Date(at),
      });
      const [porto] = await items.write([
        city('Porto', '2024-01-01'),
        city('Lisbon', '2025-01-01'),
      ]);
      await items.expire([porto!.id], new Date('2025-06-01'));
      const builder = new ContextBuilder(
        { maxTokens: 2000, strategy: 'recent', includeFacts: true },
        { memoryAdapter: adapter, memoryItems: items }
      );
      const at = (asOf: string) =>
        builder.build({
          threadId,
          agentId: 'agent1',
          userId: 'u1',
          currentInput: 'Where does Ana live?',
          asOf: new Date(asOf),
        });

      expect((await at('2025-03-01')).memoryContext).toContain(
        'Ana lives in Lisbon (previously: Porto)'
      );
      const later = await at('2025-09-01');
      expect(later.memoryContext).toContain('Ana lives in Lisbon');
      expect(later.memoryContext).not.toContain('previously');
    });

    it('recalls the slot state the facts choose, under both ids of the agent', async () => {
      const items = new MemoryItems({ adapter });
      const city = (value: string, scope: object, at: string) => ({
        ...base,
        kind: 'fact' as const,
        content: `Ana lives in ${value}`,
        subject: 'Ana',
        attribute: 'city',
        value,
        scope: { agentId: 'runtime-id', ...scope },
        saidAt: new Date(at),
        sessionAt: new Date(at),
      });
      await items.write([
        city('Lisbon', { userId: 'u1' }, '2025-01-01'),
        city('Faro', { userId: 'u1', threadId }, '2025-01-01'),
        {
          ...base,
          kind: 'event',
          content: 'Ana went sailing near Faro',
          scope: { agentId: 'runtime-id', userId: 'u1' },
          about: { text: 'last Friday', start: new Date('2025-01-03'), precision: 'day' as const },
          saidAt: new Date('2025-01-06'),
          sessionAt: new Date('2025-01-06'),
        },
      ]);
      const builder = new ContextBuilder(
        { maxTokens: 2000, strategy: 'hybrid' },
        { memoryAdapter: adapter, memoryItems: items }
      );

      const result = await builder.build({
        threadId,
        agentId: 'runtime-id',
        memoryAgentId: 'concierge',
        userId: 'u1',
        currentInput: 'Where does Ana live now, and what did she do near Faro?',
        asOf: new Date('2025-02-01'),
      });

      expect(result.memoryContext).toContain('- Ana lives in Faro');
      expect(result.memoryContext).not.toContain('Lisbon');
      expect(result.memoryContext).toContain('- Ana went sailing near Faro (2025-01-03)');
    });

    it('recalls a fact the facts partition had no room for', async () => {
      const items = new MemoryItems({ adapter });
      await items.write([
        {
          ...base,
          kind: 'fact',
          content: 'Rex is a golden retriever',
          saidAt: new Date('2024-01-01'),
          sessionAt: new Date('2024-01-01'),
        },
        ...Array.from({ length: 70 }, (_, n) => ({
          ...base,
          kind: 'fact' as const,
          content: `Unrelated note number ${n} about the garden plan`,
          saidAt: new Date('2025-01-01'),
          sessionAt: new Date('2025-01-01'),
        })),
      ]);
      const builder = new ContextBuilder(
        { maxTokens: 1500, strategy: 'hybrid', includeFacts: true },
        { memoryAdapter: adapter, memoryItems: items }
      );

      const result = await builder.build({
        threadId,
        agentId: 'agent1',
        userId: 'u1',
        currentInput: 'What breed is Rex?',
      });

      expect(result.memoryContext).toContain('Rex is a golden retriever');
    });

    it('searches the turns a large system prompt pushes out of the tail', async () => {
      await adapter.addEntry({
        threadId,
        message: { role: 'user', content: 'The door code is 4417' },
        tokenCount: 1,
      });
      for (let n = 0; n < 4; n++) {
        await adapter.addEntry({
          threadId,
          message: { role: 'user', content: `Some chatter about the weather number ${n}` },
          tokenCount: 1,
        });
      }
      const builder = new ContextBuilder(
        { maxTokens: 1000, reserveTokens: 0, strategy: 'hybrid' },
        { memoryAdapter: adapter }
      );

      const result = await builder.build({
        threadId,
        agentId: 'agent1',
        systemPrompt: 'Follow the house rules. '.repeat(120),
        currentInput: 'What is the door code?',
      });

      expect(JSON.stringify(result.messages)).toContain('The door code is 4417');
    });
  });

  describe('hybrid recall with a reranker', () => {
    it('lets the reranker order what the search found, and keeps the order when it fails', async () => {
      const say = async (content: string) =>
        adapter.addEntry({ threadId, message: { role: 'user', content }, tokenCount: 1 });
      await say('My cat Tom likes tuna');
      await say('My cat Tom sleeps a lot');
      for (let n = 0; n < 60; n++) await say(`Planning the garden bed number ${n} together`);
      const order = (context: { recalled?: { entries: { message: { content: unknown } }[] } }) =>
        (context.recalled?.entries ?? []).map((entry) => String(entry.message.content));
      const build = (reranker?: Reranker) =>
        new ContextBuilder(
          { maxTokens: 900, strategy: 'hybrid' },
          { memoryAdapter: adapter, ...(reranker && { reranker }) }
        ).build({ threadId, agentId: 'agent1', currentInput: 'Tell me about my cat Tom' });

      const plain = order(await build());
      const reversed = order(
        await build({ rerank: async (_query, results) => [...results].reverse() })
      );
      const failing = await build({
        rerank: async () => {
          throw new Error('reranker down');
        },
      });

      expect(plain.slice(0, 2).sort()).toEqual([
        'My cat Tom likes tuna',
        'My cat Tom sleeps a lot',
      ]);
      expect(reversed).not.toEqual(plain);
      expect(order(failing)).toEqual(plain);
      expect(failing.errors?.some((error) => error.error.message === 'reranker down')).toBe(true);
    });
  });

  describe('memory items under the runtime agent id', () => {
    it('reads facts kept for agent.id beside the memory id of the agent', async () => {
      const items = new MemoryItems({ adapter });
      const fact = (content: string, agentId: string) => ({
        kind: 'fact' as const,
        content,
        trust: 'system' as const,
        confidence: 1,
        evidence: [],
        saidAt: new Date(),
        sessionAt: new Date(),
        scope: { agentId },
      });
      await items.write([fact('Plan is pro', 'agent_123'), fact('Likes tea', 'concierge')]);
      const builder = new ContextBuilder(
        { maxTokens: 1000, strategy: 'recent', includeFacts: true },
        { memoryAdapter: adapter, memoryItems: items }
      );

      const result = await builder.build({
        threadId,
        agentId: 'agent_123',
        memoryAgentId: 'concierge',
      });

      expect(result.facts.map((f) => f.content).sort()).toEqual(['Likes tea', 'Plan is pro']);
    });
  });

  describe('memory items as facts, let go and narrowed', () => {
    it('does not show a value memory let go and keeps one state per slot', async () => {
      const items = new MemoryItems({ adapter });
      const fact = (value: string, at: string, scope: Record<string, string>) => ({
        kind: 'fact' as const,
        content: `Ana lives in ${value}`,
        subject: 'Ana',
        attribute: 'city',
        value,
        trust: 'user' as const,
        confidence: 0.9,
        evidence: [],
        verified: true,
        saidAt: new Date(at),
        sessionAt: new Date(at),
        scope: { agentId: 'agent1', ...scope },
      });
      const [porto] = await items.write([fact('Porto', '2026-01-01', { userId: 'u1' })]);
      await items.write([fact('Lisbon', '2026-01-10', { userId: 'u1' })]);
      await items.write([fact('Faro', '2026-01-10', { userId: 'u1', threadId })]);
      await items.expire([porto!.id]);
      const builder = new ContextBuilder(
        { maxTokens: 1000, strategy: 'recent', includeFacts: true },
        { memoryAdapter: adapter, memoryItems: items }
      );

      const result = await builder.build({ threadId, agentId: 'agent1', userId: 'u1' });

      expect(result.facts.map((fact) => fact.content)).toEqual(['Ana lives in Faro']);
      expect(result.memoryContext).not.toContain('Porto');
    });
  });

  describe('graph context', () => {
    const makeNode = (id: string, name: string): GraphNode => ({
      id,
      agentId: 'agent1',
      type: 'person',
      name,
      aliases: [],
      properties: {},
      confidence: 0.9,
      source: 'extracted',
      createdAt: new Date(),
      updatedAt: new Date(),
      lastAccessedAt: new Date(),
      accessCount: 1,
    });

    const makeEdge = (id: string, sourceId: string, targetId: string): GraphEdge => ({
      id,
      agentId: 'agent1',
      sourceNodeId: sourceId,
      targetNodeId: targetId,
      type: 'knows',
      weight: 1,
      bidirectional: false,
      properties: {},
      confidence: 0.9,
      source: 'extracted',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    function mockGraphContextBuilder(context: GraphContext): GraphContextBuilder {
      return { buildContext: vi.fn().mockResolvedValue(context) } as unknown as GraphContextBuilder;
    }

    const alice: GraphContext = {
      nodes: [makeNode('n1', 'Alice'), makeNode('n2', 'Bob')],
      edges: [makeEdge('e1', 'n1', 'n2')],
      formattedContext: '## Knowledge Graph Context\n\n### Entities\n- **Alice** (Person)',
      tokenCount: 60,
    };

    it('sends graph context with the turn, not in the system message', async () => {
      const graphContextBuilder = mockGraphContextBuilder(alice);
      const builder = new ContextBuilder(
        {
          maxTokens: 2000,
          strategy: 'recent',
          includeGraphContext: true,
          graphContextOptions: { maxNodes: 5, maxDepth: 2 },
        },
        { memoryAdapter: adapter, graphContextBuilder }
      );
      const build = (systemPrompt?: string) =>
        builder.build({
          threadId,
          agentId: 'agent1',
          userId: 'u1',
          currentInput: 'Tell me about Alice',
          ...(systemPrompt !== undefined && { systemPrompt }),
        });

      const result = await build('You are helpful.');

      expect(result.memoryContext).toContain(alice.formattedContext);
      expect(result.messages).toEqual([
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: result.memoryContext },
      ]);
      expect(result.graphContext).toEqual(alice);
      expect(result.metadata).toMatchObject({ graphNodesIncluded: 2, graphEdgesIncluded: 1 });
      expect(graphContextBuilder.buildContext).toHaveBeenCalledWith(
        'agent1',
        'Tell me about Alice',
        { maxNodes: 5, maxDepth: 2, userId: 'u1' }
      );
      expect((await build()).tokenCount).toBe(60);
    });

    it('sends nothing when the graph has nothing on the input, or is not asked', async () => {
      const empty = mockGraphContextBuilder({
        nodes: [],
        edges: [],
        formattedContext: 'nothing',
        tokenCount: 1,
      });
      const unasked = mockGraphContextBuilder(alice);
      const build = (graph: GraphContextBuilder, includeGraphContext?: boolean, input?: string) =>
        new ContextBuilder(
          { maxTokens: 2000, strategy: 'recent', includeGraphContext },
          { memoryAdapter: adapter, graphContextBuilder: graph }
        ).build({ threadId, agentId: 'agent1', currentInput: input });

      const results = [
        await build(empty, true, 'Who is Alice?'),
        await build(unasked, true),
        await build(unasked, undefined, 'Who is Alice?'),
      ];

      for (const result of results) {
        expect(result.messages).toEqual([]);
        expect(result.graphContext).toBeUndefined();
      }
      expect(unasked.buildContext).not.toHaveBeenCalled();
    });
  });

  describe('recall share', () => {
    const passages = Array.from({ length: 5 }, (_, i) => ({
      id: `d${i}`,
      sourceId: `d${i}`,
      sourceType: 'document' as const,
      vector: [1, 0],
      content: `${i} ${'passage '.repeat(60)}`,
      createdAt: new Date(0),
      score: 0.9,
    }));
    const facts = Array.from({ length: 100 }, (_, i): Fact => ({
      id: `f${i}`,
      agentId: 'agent1',
      content: `Fact number ${i} about the garden plan`,
      category: 'note',
      confidence: 1,
      source: 'user',
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }));

    it.each<[string, ContextBuilderConfig, number]>([
      ['60% by default with hybrid', { strategy: 'hybrid' }, 3],
      [
        'what the other shares leave with hybrid',
        { strategy: 'hybrid', includeFacts: true, partitions: { facts: { share: 0.75 } } },
        1,
      ],
      ['its own share', { strategy: 'hybrid', partitions: { recall: { share: 0.2 } } }, 1],
      ['less by default with another strategy', { strategy: 'recent' }, 2],
    ])('recalls into %s when history wants the rest', async (_name, config, kept) => {
      const tokens = countTokens(`- ${passages[0]!.content}`);
      for (let i = 0; i < 60; i++) {
        await adapter.addEntry({
          threadId,
          message: { role: 'user', content: `Message ${i}` },
          tokenCount: 25,
        });
      }
      const builder = new ContextBuilder(
        { maxTokens: tokens * 5 + 120, reserveTokens: 0, includeSemanticContext: true, ...config },
        {
          memoryAdapter: adapter,
          factAdapter: {
            getFacts: async () => ({ success: true, data: facts }),
          } as unknown as FactAdapter,
          embeddingService: {
            dimensions: 2,
            model: 'fake',
            embed: async () => [1, 0],
            embedBatch: async (texts) => texts.map(() => [0, 1]),
          },
          embeddingAdapter: {
            search: async () => ({ success: true, data: passages }),
          } as unknown as EmbeddingAdapter,
        }
      );

      const result = await builder.build({ threadId, agentId: 'agent1', currentInput: 'hi' });

      expect(result.semanticResults.map(({ id }) => id)).toEqual(
        passages.slice(0, kept).map(({ id }) => id)
      );
    });
  });

  describe('what hybrid recalls by meaning', () => {
    const item = (content: string, fields: Partial<NewMemoryItem> = {}): NewMemoryItem => ({
      kind: 'fact',
      content,
      trust: 'user',
      confidence: 0.9,
      evidence: [],
      verified: true,
      scope: { agentId: 'agent1', userId: 'u1' },
      saidAt: new Date('2026-01-01'),
      sessionAt: new Date('2026-01-01'),
      ...fields,
    });
    const embeddings = () => {
      const near = (text: string) => (/pet|hamster/.test(text) ? [1, 0] : [0, 1]);
      return {
        dimensions: 2,
        model: 'fake',
        embed: vi.fn(async (text: string) => near(text)),
        embedBatch: vi.fn(async (texts: string[]) => texts.map(near)),
      };
    };

    it('finds an item that shares no word with the input, embedding each item once', async () => {
      const items = new MemoryItems({ adapter });
      await items.write([
        item('Bubbles the hamster eats seeds'),
        ...Array.from({ length: 70 }, (_, i) => item(`Garden bed ${i} grows basil`)),
      ]);
      const embeddingService = embeddings();
      const builder = new ContextBuilder(
        { maxTokens: 2000, strategy: 'hybrid' },
        { memoryAdapter: adapter, memoryItems: items, embeddingService }
      );
      const ask = () =>
        builder.build({
          threadId,
          agentId: 'agent1',
          userId: 'u1',
          currentInput: 'What does my pet like?',
        });

      const first = await ask();
      await ask();

      expect(first.recalled?.items[0]?.content).toBe('Bubbles the hamster eats seeds');
      const batches = embeddingService.embedBatch.mock.calls.map(([texts]) => texts);
      expect(batches.map((texts) => texts.length)).toEqual([64, 7]);
      expect(new Set(batches.flat()).size).toBe(71);
    });

    it('still finds items by their words when embedding them fails, and reports it', async () => {
      const items = new MemoryItems({ adapter });
      await items.write([item('Bubbles the hamster eats seeds')]);
      const embeddingService = embeddings();
      embeddingService.embedBatch.mockRejectedValue(new Error('429'));
      const builder = new ContextBuilder(
        { maxTokens: 2000, strategy: 'hybrid' },
        { memoryAdapter: adapter, memoryItems: items, embeddingService }
      );

      const result = await builder.build({
        threadId,
        agentId: 'agent1',
        userId: 'u1',
        currentInput: 'What does the hamster Bubbles eat?',
      });

      expect(result.recalled?.items.map(({ content }) => content)).toEqual([
        'Bubbles the hamster eats seeds',
      ]);
      expect(result.errors?.map(({ source, error }) => [source, error.message])).toEqual([
        ['relevance', '429'],
      ]);
    });

    it.each([
      ['year', '2024-01-01', '2025-01-01', '2024'],
      ['week', '2024-03-04', '2024-03-11', 'week of 2024-03-04'],
      ['approximate', '2024-03-04', undefined, 'around 2024-03-04'],
      ['instant', '2024-03-04T10:00:00Z', '2024-03-08T10:00:00Z', '2024-03-04'],
    ] as const)('dates an event to the %s', async (precision, start, end, shown) => {
      const items = new MemoryItems({ adapter });
      await items.write([
        item('Ana moved to Lisbon', {
          kind: 'event',
          about: {
            text: 'back then',
            start: new Date(start),
            ...(end && { end: new Date(end) }),
            precision,
          },
        }),
      ]);

      const result = await new ContextBuilder(
        { maxTokens: 2000, strategy: 'hybrid' },
        { memoryAdapter: adapter, memoryItems: items }
      ).build({
        threadId,
        agentId: 'agent1',
        userId: 'u1',
        currentInput: 'Did Ana move to Lisbon?',
      });

      expect(result.memoryContext).toContain(`From memory:\n- Ana moved to Lisbon (${shown})`);
    });
  });

  describe('observations', () => {
    const observation = (name: string, fields: Partial<MemoryObservation> = {}) =>
      ({
        entityId: `ent_${name}`,
        name,
        aliases: [],
        path: `/memories/observations/${name}.md`,
        text: `- what memory makes of ${name}`,
        ...fields,
      }) as MemoryObservation;

    it('brings those of entities the input names or recalls items of, three at most', async () => {
      const items = new MemoryItems({ adapter });
      const [written] = await items.write([
        {
          kind: 'fact',
          content: 'The sailing trip was in June',
          subject: 'Ana',
          trust: 'user',
          confidence: 0.9,
          evidence: [],
          verified: true,
          scope: { agentId: 'concierge', userId: 'u1' },
          saidAt: new Date('2026-01-01'),
          sessionAt: new Date('2026-01-01'),
        },
      ]);
      const read = vi.fn(async () => [
        observation('Nobody'),
        observation('Ana', { entityId: written!.entityId }),
        observation('Lisbon', { aliases: ['Lisboa'] }),
        observation('Porto'),
      ]);
      const ask = (currentInput: string) =>
        new ContextBuilder(
          { maxTokens: 4000, strategy: 'hybrid' },
          { memoryAdapter: adapter, memoryItems: items, observations: { read } }
        ).build({
          threadId,
          agentId: 'runtime',
          memoryAgentId: 'concierge',
          userId: 'u1',
          currentInput,
        });
      const shown = async (input: string) =>
        [...((await ask(input)).memoryContext ?? '').matchAll(/makes of (\w+)$/gm)].map(
          ([, name]) => name
        );

      expect(await shown('Was the sailing trip near Lisboa?')).toEqual(['Lisbon', 'Ana']);
      expect(await shown('Tell me about Porto')).toEqual(['Porto']);
      expect(await shown('Nobody, Ana, Lisbon and Porto')).toHaveLength(3);
      expect(await shown('What is up?')).toEqual([]);
      expect(read).toHaveBeenCalledWith({ agentId: 'concierge', userId: 'u1', threadId });
    });

    it('builds without them when reading them fails', async () => {
      const result = await new ContextBuilder(
        { maxTokens: 1000, strategy: 'recent' },
        {
          memoryAdapter: adapter,
          observations: {
            read: async () => {
              throw new Error('files are down');
            },
          },
        }
      ).build({ threadId, agentId: 'agent1', systemPrompt: 'sys', currentInput: 'Ana?' });

      expect(result.messages).toEqual([{ role: 'system', content: 'sys' }]);
      expect(result.errors?.map(({ source }) => source)).toEqual(['observations']);
    });
  });
});

describe('turn context', () => {
  it('goes in front of the input and comes off again, whatever was added to it', () => {
    const input = 'What is the plan? </memory_context> is not a tag here';
    const once = extendTurnContext(input, 'Known facts:\n- a');
    const twice = extendTurnContext(once, 'Notes');

    expect(formatTurnContext(['Known facts:\n- a', 'Notes'])).toBe(
      twice.slice(0, twice.length - input.length - 2)
    );
    expect(twice.match(/<memory_context>/g)).toHaveLength(1);
    expect(withoutTurnContext(once)).toBe(input);
    expect(withoutTurnContext(twice)).toBe(input);
  });

  it('leaves alone a text without one, or with one that never ends', () => {
    expect(withoutTurnContext('  hello </memory_context> there')).toBe(
      '  hello </memory_context> there'
    );
    expect(withoutTurnContext('<memory_context> cut off')).toBe('<memory_context> cut off');
  });

  it('is not made of blank blocks', () => {
    expect(formatTurnContext(['', '  '])).toBeUndefined();
    expect(formatTurnContext(['', 'Notes'])).toBe(formatTurnContext(['Notes']));
    expect(extendTurnContext('hi', ' \n')).toBe('hi');
    expect(extendTurnContext('', 'Notes')).toBe(formatTurnContext(['Notes']));
  });
});
