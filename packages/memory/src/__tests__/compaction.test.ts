import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompactionConfig, MemoryAdapter, MemoryEntry, Message } from '@cogitator-ai/types';
import { InMemoryAdapter } from '../adapters/memory';
import {
  CompactionService,
  compactedHistory,
  HISTORY_ENTRY_TYPES,
  readCompactedHistory,
  sinceSummary,
  type SummarizeFn,
} from '../compaction';
import { countEntryTokens } from '../token-counter';

const threadId = 'session_telegram_user-1';

describe('CompactionService', () => {
  let adapter: InMemoryAdapter;
  let summarize: ReturnType<typeof vi.fn<SummarizeFn>>;
  let service: CompactionService;

  beforeEach(async () => {
    adapter = new InMemoryAdapter({ provider: 'memory' });
    await adapter.createThread('agent-1', {}, threadId);
    summarize = vi.fn<SummarizeFn>(async (messages) => `Summary of ${messages.length} messages`);
    service = new CompactionService({ adapter, summarize });
  });

  async function add(message: Message, fields: Partial<MemoryEntry> = {}): Promise<MemoryEntry> {
    const added = await adapter.addEntry({ threadId, message, tokenCount: 10, ...fields });
    if (!added.success) throw new Error(added.error);
    return added.data;
  }

  async function addMessages(count: number): Promise<MemoryEntry[]> {
    const added: MemoryEntry[] = [];
    for (let i = 1; i <= count; i++) {
      added.push(await add({ role: i % 2 === 1 ? 'user' : 'assistant', content: `Message ${i}` }));
    }
    return added;
  }

  async function entriesOf(source: MemoryAdapter = adapter): Promise<MemoryEntry[]> {
    const read = source.getPath
      ? await source.getPath({ threadId, types: HISTORY_ENTRY_TYPES, includeToolCalls: true })
      : await source.getEntries({ threadId, includeToolCalls: true });
    if (!read.success) throw new Error(read.error);
    return source.getPath ? compactedHistory(read.data) : read.data;
  }

  const contentsOf = async (source?: MemoryAdapter) =>
    (await entriesOf(source)).map((entry) => entry.message.content);

  /** The same thread behind an adapter that keeps no branches */
  const flat = (overrides: Partial<MemoryAdapter> = {}) =>
    Object.assign(Object.create(adapter) as InMemoryAdapter, { getPath: undefined }, overrides);

  const summary: CompactionConfig = { strategy: 'summary', threshold: 10, keepRecent: 4 };

  describe('with a tool result where the kept tail starts', () => {
    async function addToolTurns(turns: number) {
      for (let i = 1; i <= turns; i++) {
        await add({ role: 'user', content: `Question ${i}` });
        await add(
          { role: 'assistant', content: '' },
          { toolCalls: [{ id: `c${i}`, name: 'search', arguments: {} }] }
        );
        await add({ role: 'tool', content: `Result ${i}`, toolCallId: `c${i}`, name: 'search' });
        await add({ role: 'assistant', content: `Answer ${i}` });
      }
    }

    it.each<[CompactionConfig['strategy'], string[]]>([
      ['summary', ['system']],
      ['sliding-window', []],
      ['hybrid', ['system']],
    ])('%s keeps the call it answers', async (strategy, head) => {
      await addToolTurns(3);
      const result = await service.compact(threadId, { ...summary, strategy, keepRecent: 2 });

      const kept = await entriesOf();
      expect(kept.map((entry) => entry.message.role)).toEqual([
        ...head,
        'assistant',
        'tool',
        'assistant',
      ]);
      expect(result.compactedMessages).toBe(kept.length);
    });

    it('leaves a thread alone when nothing comes before the call', async () => {
      await add(
        { role: 'assistant', content: '' },
        { toolCalls: [{ id: 'c1', name: 'search', arguments: {} }] }
      );
      await add({ role: 'tool', content: 'Result', toolCallId: 'c1', name: 'search' });
      await add({ role: 'assistant', content: 'Answer' });

      const result = await service.compact(threadId, { ...summary, keepRecent: 2 });

      expect(summarize).not.toHaveBeenCalled();
      expect(await entriesOf()).toHaveLength(3);
      expect(result).toMatchObject({ originalMessages: 3, compactedMessages: 3 });
    });
  });

  it.each<[CompactionConfig['strategy'], number, (string | undefined)[], number]>([
    ['summary', 10, ['[Conversation summary]\nSummary of 6 messages'], 5],
    ['summary', 4, [], 4],
    ['sliding-window', 10, [], 4],
    ['hybrid', 10, ['[Conversation summary]\nSummary of 6 messages'], 5],
    ['hybrid', 9, [], 4],
  ])('%s of %i messages keeps the last four after %j', async (strategy, count, head, size) => {
    await addMessages(count);

    const result = await service.compact(threadId, { ...summary, strategy });

    expect(await contentsOf()).toEqual([
      ...head,
      ...[3, 2, 1, 0].map((back) => `Message ${count - back}`),
    ]);
    expect(result).toEqual({
      sessionId: threadId,
      originalMessages: count,
      compactedMessages: size,
      summaryTokens: head.length > 0 ? expect.any(Number) : 0,
    });
    expect(summarize).toHaveBeenCalledTimes(head.length);
    if (head.length > 0) expect(result.summaryTokens).toBeGreaterThan(0);
  });

  it('waits until the tokens reach the threshold', async () => {
    const entries = await addMessages(10);
    const tokens = entries.reduce((sum, entry) => sum + countEntryTokens(entry), 0);

    await service.compact(threadId, { ...summary, threshold: tokens + 1 });
    expect(summarize).not.toHaveBeenCalled();

    await service.compact(threadId, { ...summary, threshold: tokens });
    expect(summarize).toHaveBeenCalledOnce();
  });

  it('passes summaryModel and summaryPrompt to the summarizer', async () => {
    await addMessages(10);

    await service.compact(threadId, {
      ...summary,
      summaryModel: 'openai/gpt-4o-mini',
      summaryPrompt: 'List decisions only.',
    });

    expect(summarize).toHaveBeenCalledWith(expect.any(Array), {
      model: 'openai/gpt-4o-mini',
      prompt: 'List decisions only.',
    });
  });

  it('summarizes once when two callers compact a thread at the same time', async () => {
    await addMessages(10);

    const [first, second] = await Promise.all([
      service.compact(threadId, { ...summary, threshold: undefined, messageThreshold: 10 }),
      new CompactionService({ adapter, summarize }).compact(threadId, {
        ...summary,
        threshold: undefined,
        messageThreshold: 10,
      }),
    ]);

    expect(summarize).toHaveBeenCalledOnce();
    expect(first.compactedMessages).toBe(5);
    expect(second).toMatchObject({ originalMessages: 5, compactedMessages: 5, summaryTokens: 0 });
    expect(await contentsOf()).toHaveLength(5);
  });

  it('refuses a summary of an entry deleted or redacted while it was written', async () => {
    const [redactedBefore] = await addMessages(10);
    await adapter.redactEntry(redactedBefore!.id, { at: new Date() });
    await service.compact(threadId, summary);
    expect(await contentsOf()).toHaveLength(5);

    for (const forget of [
      (id: string) => adapter.redactEntry(id, { at: new Date() }),
      (id: string) => adapter.deleteEntry(id),
    ]) {
      await adapter.clearThread(threadId);
      const [, second] = await addMessages(10);
      const racing = new CompactionService({
        adapter,
        summarize: async () => {
          await forget(second!.id);
          return 'Summary';
        },
      });
      await expect(racing.compact(threadId, summary)).rejects.toThrow('compact it again');
      expect(await contentsOf()).not.toContain('[Conversation summary]\nSummary');
    }
  });

  it.each(['getPath', 'getEntry', 'addEntry'] as const)(
    'fails and leaves the conversation as it was when %s does',
    async (operation) => {
      await addMessages(10);
      const before = await contentsOf();
      const broken = Object.assign(Object.create(adapter) as InMemoryAdapter, {
        [operation]: async () => ({ success: false, error: 'disk is full' }),
      });

      await expect(
        new CompactionService({ adapter: broken, summarize }).compact(threadId, summary)
      ).rejects.toThrow('disk is full');
      expect(await contentsOf()).toEqual(before);
    }
  );

  describe('on an adapter without branches', () => {
    it('puts the summary in place of the old entries and keeps the others as they are', async () => {
      const entries = await addMessages(10);
      const plain = flat();

      await new CompactionService({ adapter: plain, summarize }).compact(threadId, summary);

      const after = await entriesOf(plain);
      expect(after[0]?.message.content).toBe('[Conversation summary]\nSummary of 6 messages');
      expect(after.slice(1).map(({ id }) => id)).toEqual(entries.slice(6).map(({ id }) => id));
    });

    it('compacts in the order entries were written, whatever order it gets them in', async () => {
      for (const day of [3, 1, 2]) {
        await add(
          { role: 'user', content: `Day ${day}` },
          { createdAt: new Date(`2026-01-0${day}`) }
        );
      }
      const all = await adapter.getEntries({ threadId });
      const plain = flat({
        getEntries: async () =>
          all.success ? { success: true, data: [...all.data].reverse() } : all,
      });

      await new CompactionService({ adapter: plain, summarize }).compact(threadId, {
        ...summary,
        threshold: 0,
        keepRecent: 1,
      });

      expect(summarize.mock.calls[0]![0].map(({ content }) => content)).toEqual(['Day 1', 'Day 2']);
    });

    it('moves the kept entries after the summary when the adapter dates entries itself', async () => {
      await addMessages(3);
      await add(
        { role: 'assistant', content: '' },
        { toolCalls: [{ id: 'c1', name: 'search', arguments: { q: 'x' } }] }
      );
      await add(
        { role: 'tool', content: 'found', toolCallId: 'c1' },
        { metadata: { runId: 'r1' }, tokenCount: 7 }
      );
      const before = await entriesOf();
      const plain = flat({
        addEntry: ({ createdAt: _ignored, ...entry }) => adapter.addEntry(entry),
      });

      await new CompactionService({ adapter: plain, summarize }).compact(threadId, {
        ...summary,
        keepRecent: 2,
      });

      const after = await entriesOf(plain);
      const content = ({ message, toolCalls, metadata, tokenCount }: MemoryEntry) => ({
        message,
        toolCalls,
        metadata,
        tokenCount,
      });
      expect(after[0]?.message.content).toBe('[Conversation summary]\nSummary of 3 messages');
      expect(after.slice(1).map(content)).toEqual(before.slice(3).map(content));
    });

    it('deletes nothing when the summary or a kept entry cannot be stored', async () => {
      const entries = await addMessages(10);
      for (const working of [0, 1]) {
        let writes = 0;
        const plain = flat({
          addEntry: async ({ createdAt: _ignored, ...entry }) =>
            writes++ < working
              ? adapter.addEntry(entry)
              : { success: false, error: 'disk is full' },
        });

        await expect(
          new CompactionService({ adapter: plain, summarize }).compact(threadId, summary)
        ).rejects.toThrow('disk is full');
        const left = (await entriesOf(plain)).map(({ id }) => id);
        expect(left).toEqual(expect.arrayContaining(entries.map(({ id }) => id)));
      }
    });

    it('deletes what a sliding window leaves out', async () => {
      const entries = await addMessages(6);
      const plain = flat();

      await new CompactionService({ adapter: plain, summarize }).compact(threadId, {
        ...summary,
        strategy: 'sliding-window',
      });

      const all = await adapter.getEntries({ threadId, types: 'all' });
      expect(all.success && all.data.map(({ id }) => id)).toEqual(
        entries.slice(2).map(({ id }) => id)
      );
    });
  });

  describe('the tail hierarchical compaction keeps', () => {
    const compactKeeping = async (config: Partial<CompactionConfig>) => {
      await new CompactionService({ adapter, summarize: async () => '[]' }).compact(threadId, {
        strategy: 'hierarchical',
        threshold: 0,
        keepRecent: 1,
        ...config,
      });
      return (await entriesOf())
        .filter((entry) => entry.type !== 'compaction')
        .map((entry) => entry.message.role);
    };

    it('opens with the call its tool results answer', async () => {
      await addMessages(4);
      await add(
        { role: 'assistant', content: '' },
        {
          toolCalls: [
            { id: 'c1', name: 'search', arguments: {} },
            { id: 'c2', name: 'search', arguments: {} },
          ],
        }
      );
      await add({ role: 'tool', content: 'one', toolCallId: 'c1' });
      await add({ role: 'tool', content: 'two', toolCallId: 'c2' });

      expect(await compactKeeping({})).toEqual(['assistant', 'tool', 'tool']);
    });

    it('is the whole last turn when that is over the token limit', async () => {
      await addMessages(4);
      await add({ role: 'user', content: 'Read it all' });
      await add({ role: 'assistant', content: 'word '.repeat(200) });

      expect(await compactKeeping({ keepRecentTokens: 20 })).toEqual(['user', 'assistant']);
    });

    it('is nothing when no user message opens a turn', async () => {
      await add({ role: 'assistant', content: 'Good morning' });
      await add({ role: 'assistant', content: 'Anyone here?' });

      expect(await compactKeeping({ keepRecentTokens: 3 })).toEqual([]);
    });

    it.each([-1, 1.5, Number.NaN])('cannot be %d tokens', async (keepRecentTokens) => {
      await expect(compactKeeping({ keepRecentTokens })).rejects.toThrow(
        'keepRecentTokens must be a whole number of 0 or more'
      );
    });
  });

  it('carries a plain summary into the tree when the strategy becomes hierarchical', async () => {
    await addMessages(10);
    summarize.mockResolvedValueOnce('They picked Postgres.');
    await service.compact(threadId, summary);
    summarize.mockResolvedValue('[]');

    await service.compact(threadId, {
      strategy: 'hierarchical',
      threshold: 0,
      keepRecent: 1,
    });

    const [handoff, ...rest] = await contentsOf();
    expect(handoff).toContain('They picked Postgres.');
    expect(rest).toEqual(['Message 10']);
  });
});

describe('sinceSummary', () => {
  const entry = (id: string, at: number, fields: Partial<MemoryEntry> = {}): MemoryEntry => ({
    id,
    threadId,
    message: { role: 'user', content: id },
    tokenCount: 1,
    createdAt: new Date(at),
    ...fields,
  });
  const ids = (entries: MemoryEntry[]) => sinceSummary(entries).map(({ id }) => id);

  it('leaves out the tail the summary kept, by place on the branch, else by time', () => {
    expect(
      ids([
        entry('sum', 0, { type: 'compaction', seq: 5 }),
        entry('kept', 9, { seq: 4 }),
        entry('new', 0, { seq: 6 }),
      ])
    ).toEqual(['new']);
    expect(
      ids([
        entry('sum', 5, { metadata: { compactionSummary: true } }),
        entry('kept', 5, { seq: 9 }),
        entry('new', 6),
      ])
    ).toEqual(['new']);
  });

  it('is the whole conversation without a summary', () => {
    expect(ids([entry('a', 2), entry('b', 1)])).toEqual(['a', 'b']);
    expect(ids([])).toEqual([]);
  });
});

describe('readCompactedHistory', () => {
  it('reads a long branch without a compaction to its root, in order', async () => {
    const adapter = new InMemoryAdapter({ provider: 'memory' });
    await adapter.createThread('agent-1', {}, threadId);
    const ids: string[] = [];
    for (let i = 0; i < 450; i++) {
      const added = await adapter.addEntry({
        threadId,
        message: { role: 'user', content: `m${i}` },
        tokenCount: 1,
      });
      if (added.success) ids.push(added.data.id);
    }

    const whole = await readCompactedHistory(adapter, { threadId });
    const branch = await readCompactedHistory(adapter, { threadId, leafId: ids[399] });

    expect(whole.success && whole.data.map(({ id }) => id)).toEqual(ids);
    expect(branch.success && branch.data.map(({ id }) => id)).toEqual(ids.slice(0, 400));
  });
});
