import { describe, expect, it, vi } from 'vitest';
import { InMemoryAdapter } from '@cogitator-ai/memory';
import type { MemoryEntry, Message, RunOptions } from '@cogitator-ai/types';
import { RunMemory } from '../cogitator/run-memory';

const user = (content: string): Message => ({ role: 'user', content });
const assistant = (content: string): Message => ({ role: 'assistant', content });

async function setup(options: Partial<RunOptions> = {}) {
  const memory = new InMemoryAdapter();
  await memory.connect();
  const start = (more: Partial<RunOptions> = {}, threadId = 't') =>
    new RunMemory(
      () => memory,
      threadId,
      () => ({ input: 'hi', ...options, ...more })
    );
  const read = async (threadId = 't') => {
    const all = await memory.getEntries({ threadId, types: 'all', includeToolCalls: true });
    if (!all.success) throw new Error(all.error);
    return all.data;
  };
  return { memory, start, read };
}

const texts = (entries: readonly MemoryEntry[]) =>
  entries.map((entry) => String(entry.message.content));

describe('RunMemory', () => {
  it('writes nothing before it is opened, and is nowhere until then', async () => {
    const { start, read } = await setup();
    const run = start();

    await run.save('a', user('early'));
    expect(run.isOpen).toBe(false);
    expect(run.conversation).toBeUndefined();
    expect(run.summary()).toBeUndefined();
    expect(await read()).toEqual([]);

    run.open();
    expect(run.conversation).toEqual({ threadId: 't' });
  });

  it('writes in the order asked, each entry after the one before, however slow a write is', async () => {
    const { memory, start, read } = await setup();
    const add = memory.addEntry.bind(memory);
    let slow = true;
    vi.spyOn(memory, 'addEntry').mockImplementation(async (entry) => {
      if (slow) {
        slow = false;
        await new Promise((resolve) => setImmediate(resolve));
      }
      return add(entry);
    });
    const run = start();
    run.open();

    void run.saveUser('a', user('one'));
    void run.event('a', { type: 'interrupt', event: { reason: 'stop' } }, 'stopped');
    void run.save('a', assistant('two'));
    await run.settled();

    const entries = await read();
    expect(entries.map(({ type }) => type)).toEqual(['message', 'interrupt', 'message']);
    expect(entries.map(({ parentId }) => parentId ?? null)).toEqual([
      null,
      entries[0].id,
      entries[1].id,
    ]);
    expect(entries[1]).toMatchObject({
      message: { role: 'system', content: 'stopped' },
      event: { reason: 'stop' },
      tokenCount: 0,
    });
    expect(run.written).toBe(3);
    expect(run.summary()).toEqual({ threadId: 't', branchPoint: null, leafId: entries[2].id });
    expect(run.conversation).toEqual({ threadId: 't', leafId: entries[2].id, ownAfter: null });
  });

  it('goes on after a write that failed, telling the run which one', async () => {
    const failed: string[] = [];
    const { memory, start, read } = await setup({
      onMemoryError: (error, operation) => failed.push(`${operation}: ${error.message}`),
    });
    const run = start();
    run.open();
    vi.spyOn(memory, 'addEntry').mockResolvedValueOnce({ success: false, error: 'disk full' });
    const lost = user('lost');
    const kept = assistant('kept');

    await run.save('a', lost);
    await run.save('a', kept);

    expect(failed).toEqual(['save: Memory addEntry failed: disk full']);
    const entries = await read();
    expect(texts(entries)).toEqual(['kept']);
    expect(run.written).toBe(1);
    expect(run.entryOf(kept)).toBe(entries[0].id);
    expect(run.entryOf(lost)).toBeUndefined();
  });

  it('saves nothing, and is nowhere, for a run that uses no memory', async () => {
    const { start, read } = await setup();
    const run = start({ useMemory: false });
    run.open();

    await run.saveUser('a', user('secret'));

    expect(run.enabled).toBe(false);
    expect(run.conversation).toBeUndefined();
    expect(await read()).toEqual([]);
  });

  it('follows its branch while others write to the active one', async () => {
    const { memory, start, read } = await setup();
    const main = start();
    main.open();
    await main.save('a', user('root'));
    const root = (await read())[0].id;
    const branch = start({ branch: { fromEntryId: root, activate: false } });
    branch.open();
    expect(branch.aside).toBe(true);
    expect(branch.conversation).toEqual({ threadId: 't', leafId: root });

    await branch.save('a', user('aside 1'));
    await main.save('a', assistant('main'));
    await branch.save('a', assistant('aside 2'));

    const path = async (leafId?: string) => {
      const found = await memory.getPath({ threadId: 't', ...(leafId && { leafId }) });
      return found.success ? texts(found.data) : [];
    };
    expect(await path()).toEqual(['root', 'main']);
    expect(await path(branch.summary()?.leafId)).toEqual(['root', 'aside 1', 'aside 2']);
    expect(branch.placement).toEqual({
      parentId: branch.summary()?.leafId,
      activate: false,
      branchPoint: root,
    });
    expect(main.aside).toBe(false);
  });

  it('goes on from the place of a paused run', async () => {
    const { start, read } = await setup();
    const paused = start({ branch: { fromEntryId: null } });
    paused.open();
    expect(paused.placement).toEqual({ parentId: null, activate: true });
    await paused.save('a', user('one'));

    const resumed = start();
    expect(resumed.placement).toBeUndefined();
    resumed.open(paused.placement);
    await resumed.save('a', assistant('two'));

    const [one, two] = await read();
    expect(two.parentId).toBe(one.id);
    expect(resumed.summary()).toEqual({ threadId: 't', branchPoint: null, leafId: two.id });
  });

  it('names the user on their messages alone, and a durable run on all it writes', async () => {
    const { start, read } = await setup({ userId: 'ann' });
    const run = start();
    run.open();
    await run.saveUser('a', user('before'), { source: 'chat' });
    run.tag('run-1');
    await run.save('a', user('tagged'));
    run.epoch(3);
    const calls = [{ id: 'c', name: 'look', arguments: { at: 1 } }];
    await run.save('a', assistant('calls'), calls, undefined, { interrupted: true });

    expect(run.tagged).toBe('run-1');
    const entries = await read();
    expect(entries.map(({ metadata }) => metadata)).toEqual([
      { source: 'chat', userId: 'ann' },
      { durableRun: 'run-1', userId: 'ann' },
      { durableRun: 'run-1', durableEpoch: 3, interrupted: true },
    ]);
    expect(entries[2].toolCalls).toEqual(calls);
  });

  it('writes nothing once it is sealed, not even what was asked for before', async () => {
    const { start, read } = await setup();
    const run = start();
    run.open();
    await run.save('a', user('one'));

    const waiting = run.save('a', assistant('two'));
    run.seal();
    await waiting;
    await run.save('a', assistant('three'));

    expect(texts(await read())).toEqual(['one']);
    expect(run.written).toBe(1);
  });

  it('takes no file checkpoint once its lease is lost, and none for its own messages', async () => {
    const { start, read } = await setup();
    const run = start();
    run.open();
    const taken: string[] = [];
    run.checkpoints(async (entryId) => {
      taken.push(entryId);
      return undefined;
    });
    await run.save('a', assistant('answer'));
    await run.saveUser('a', user('question'));
    expect(taken).toHaveLength(1);

    run.guard(async () => {
      throw new Error('lease lost');
    });
    await expect(run.saveUser('a', user('late'))).rejects.toThrow('lease lost');
    expect(taken).toHaveLength(1);
    expect(texts(await read())).toEqual(['answer', 'question']);
  });
});
