import { describe, expect, it, vi } from 'vitest';
import type { MemoryResult } from '@cogitator-ai/types';
import { InMemoryAdapter } from '../adapters/memory';

function unwrap<T>(result: MemoryResult<T>): T {
  if (!result.success) throw new Error(result.error);
  return result.data;
}

describe('forkThread', () => {
  it('takes a fork that fails on the way back: no thread, and the origin does not list it', async () => {
    const memory = new InMemoryAdapter();
    await memory.connect();
    unwrap(await memory.createThread('agent', {}, 't'));
    unwrap(await memory.forkThread('t', unwrap(await say(memory, 'first')).id, 'kept'));
    const second = unwrap(await say(memory, 'second'));
    const add = memory.addEntry.bind(memory);
    let adds = 0;
    memory.addEntry = async (entry) =>
      entry.threadId === 'broken' && ++adds === 2
        ? { success: false, error: 'the store is full' }
        : add(entry);

    const failed = await memory.forkThread('t', second.id, 'broken');

    expect(failed).toEqual({ success: false, error: 'the store is full' });
    expect(unwrap(await memory.getThread('broken'))).toBeNull();
    expect(unwrap(await memory.getEntries({ threadId: 'broken' }))).toEqual([]);
    expect(unwrap(await memory.getThread('t'))?.metadata.memoryForks).toEqual(['kept']);
  });

  it('refuses a new id that names a thread already, before it changes anything', async () => {
    const memory = new InMemoryAdapter();
    await memory.connect();
    unwrap(await memory.createThread('agent', {}, 't'));
    const point = unwrap(await say(memory, 'first'));
    unwrap(await memory.createThread('agent', { mine: true }, 'taken'));
    unwrap(
      await memory.addEntry({
        threadId: 'taken',
        message: { role: 'user', content: 'keep' },
        tokenCount: 1,
      })
    );
    const add = memory.addEntry.bind(memory);
    memory.addEntry = async (entry) =>
      entry.threadId === 'taken' ? { success: false, error: 'the store is full' } : add(entry);

    const refused = await memory.forkThread('t', point.id, 'taken');

    expect(refused.success).toBe(false);
    expect(refused.success ? '' : refused.error).toContain('exists already');
    expect(unwrap(await memory.getThread('taken'))?.metadata).toEqual({ mine: true });
    const kept = unwrap(await memory.getEntries({ threadId: 'taken' }));
    expect(kept.map((entry) => entry.message.content)).toEqual(['keep']);
    expect(unwrap(await memory.getThread('t'))?.metadata.memoryForks).toBeUndefined();
  });

  it('puts pointMetadata on the copy of the point only', async () => {
    const memory = new InMemoryAdapter();
    await memory.connect();
    unwrap(await memory.createThread('agent', {}, 't'));
    unwrap(await say(memory, 'first'));
    const point = unwrap(await say(memory, 'second'));
    unwrap(await say(memory, 'after'));

    unwrap(await memory.forkThread('t', point.id, 'f', { pointMetadata: { note: 'here' } }));

    const copies = unwrap(await memory.getEntries({ threadId: 'f' }));
    expect(copies.map((entry) => [entry.message.content, entry.metadata?.note])).toEqual([
      ['first', undefined],
      ['second', 'here'],
    ]);
    expect(copies[1]?.metadata?.forkOf).toBe(point.id);
  });
});

describe('branches on a store that fails', () => {
  const OPERATIONS = ['getThread', 'getEntry', 'createThread', 'updateThread', 'addEntry'] as const;

  /** What the store holds of the conversation, as a reader of it sees it */
  async function stateOf(memory: InMemoryAdapter) {
    return {
      thread: unwrap(await memory.getThread('t')),
      entries: unwrap(
        await memory.getEntries({ threadId: 't', types: 'all', includeToolCalls: true })
      ),
      fork: unwrap(await memory.getThread('fork')),
    };
  }

  it.each<[string, (memory: InMemoryAdapter, ids: string[]) => Promise<MemoryResult<unknown>>]>([
    ['forkThread', (memory, ids) => memory.forkThread('t', ids[1]!, 'fork')],
    ['rewind', (memory, ids) => memory.rewind('t', ids[0]!)],
    ['checkout', (memory, ids) => memory.checkout('t', ids[0]!)],
    ['getPath', (memory, ids) => memory.getPath({ threadId: 't', leafId: ids[2]! })],
    [
      'getPath before an entry',
      (memory, ids) => memory.getPath({ threadId: 't', before: ids[2]! }),
    ],
    ['redactEntry', (memory, ids) => memory.redactEntry(ids[0]!, { at: new Date() })],
  ])('%s gives the error of any step and changes nothing', async (_name, run) => {
    let steps = 0;
    for (const operation of OPERATIONS) {
      for (let failing = 1; ; failing++) {
        const memory = new InMemoryAdapter();
        unwrap(await memory.createThread('agent', { title: 'Trip' }, 't'));
        const ids: string[] = [];
        for (const content of ['first', 'second', 'third']) {
          ids.push(unwrap(await say(memory, content)).id);
        }
        const before = await stateOf(memory);
        const real = memory[operation].bind(memory) as (...args: unknown[]) => Promise<unknown>;
        let calls = 0;
        const spy = vi
          .spyOn(memory, operation as 'getEntry')
          .mockImplementation((async (...args: unknown[]) =>
            ++calls === failing
              ? { success: false, error: 'the store is down' }
              : real(...args)) as InMemoryAdapter['getEntry']);

        const result = await run(memory, ids);
        const reached = calls >= failing;
        spy.mockRestore();
        if (!reached) {
          expect(result.success).toBe(true);
          break;
        }
        steps++;
        expect(result).toEqual({ success: false, error: 'the store is down' });
        const after = await stateOf(memory);
        expect(after.fork).toBeNull();
        expect(after.entries).toEqual(before.entries);
        expect(after.thread?.activeLeafId).toBe(before.thread?.activeLeafId);
        expect(after.thread?.metadata.memoryForks ?? []).toEqual([]);
      }
    }
    expect(steps).toBeGreaterThan(0);
  });

  it('fails for a thread or an entry that is not there', async () => {
    const memory = new InMemoryAdapter();
    unwrap(await memory.createThread('agent', {}, 't'));
    unwrap(await memory.createThread('agent', {}, 'other'));
    const { id } = unwrap(await say(memory, 'first'));

    for (const result of [
      await memory.forkThread('missing', id),
      await memory.forkThread('other', id, 'fork'),
      await memory.getPath({ threadId: 'missing' }),
      await memory.getPath({ threadId: 'other', leafId: id }),
      await memory.getPath({ threadId: 'other', before: id }),
      await memory.rewind('other', id),
      await memory.checkout('other', id),
    ]) {
      expect(result.success).toBe(false);
    }
    expect(unwrap(await memory.getThread('fork'))).toBeNull();
    expect(unwrap(await memory.getThread('other'))?.activeLeafId).toBeUndefined();
  });
});

function say(memory: InMemoryAdapter, content: string) {
  return memory.addEntry({
    threadId: 't',
    message: { role: 'user', content },
    tokenCount: 1,
  });
}
