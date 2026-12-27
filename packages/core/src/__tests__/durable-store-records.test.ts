import { describe, expect, it } from 'vitest';
import { InMemoryAdapter } from '@cogitator-ai/memory';
import type { DurableRunRecord, DurableRunStore, Message } from '@cogitator-ai/types';
import { InMemoryDurableRunStore, ThreadDurableRunStore } from '../cogitator/durable-stores';

const ref = { runId: 'r1', threadId: 't1' };
const a = { owner: 'host', instance: 'a' };

function record(changes: Partial<DurableRunRecord> = {}): DurableRunRecord {
  return {
    ...ref,
    agentId: 'agent-1',
    agentName: 'clerk',
    checkpoint: {
      version: 1,
      status: 'running',
      runId: 'r1',
      agentId: 'agent-1',
      threadId: 't1',
      model: 'mock/m',
      input: 'Go',
      messages: [],
      toolCalls: [],
      turn: { toolCalls: [], decisions: {} },
      iterations: 1,
      lastToolCallSignature: '',
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
      reasoning: [],
      startedAt: 500,
    },
    journal: [],
    savedAt: 900,
    ...changes,
  };
}

async function connectedMemory(): Promise<InMemoryAdapter> {
  const memory = new InMemoryAdapter({ provider: 'memory' });
  await memory.connect();
  return memory;
}

async function metadataOf(memory: InMemoryAdapter, threadId: string) {
  const thread = await memory.getThread(threadId);
  if (!thread.success) throw new Error(thread.error);
  return thread.data?.metadata;
}

const user = (content: string): Message => ({ role: 'user', content });

const stores: [string, () => Promise<DurableRunStore>][] = [
  ['process memory', async () => new InMemoryDurableRunStore({ now: () => 0 })],
  [
    'thread metadata',
    async () => new ThreadDurableRunStore(await connectedMemory(), { now: () => 0 }),
  ],
];

describe.each(stores)('a durable run kept in %s', (_name, make) => {
  it('grows its base from the place a save names, dropping what was after it', async () => {
    const store = await make();
    await store.acquire(ref, a, 100);
    await store.save(record({ base: [user('1'), user('2'), user('3')] }), a);

    await store.save(record({ base: [user('two'), user('three')], baseFrom: 1 }), a);

    expect((await store.load(ref))?.base).toEqual([user('1'), user('two'), user('three')]);
    await store.save(record({ base: [user('new')] }), a);
    expect((await store.load(ref))?.base).toEqual([user('new')]);
  });

  it('is not written by the same instance under another owner', async () => {
    const store = await make();
    const other = { owner: 'elsewhere', instance: 'a' };
    await store.acquire(ref, a, 100);
    await store.save(record(), a);

    expect(await store.save(record({ savedAt: 1 }), other)).toBe(false);
    expect(await store.renew(ref, other, 100)).toBe(false);
    expect(await store.delete(ref, other)).toBe(false);
    expect((await store.load(ref))?.savedAt).toBe(900);
  });

  it('is found by its agent and its user', async () => {
    const store = await make();
    for (const [runId, agentId, userId] of [
      ['r1', 'one', 'ann'],
      ['r2', 'two', 'ann'],
      ['r3', 'one', 'bob'],
    ]) {
      await store.acquire({ runId, threadId: 't1' }, a, 100);
      await store.save(record({ runId, agentId, userId }), a);
    }
    const ids = async (filter: Parameters<DurableRunStore['list']>[0]) =>
      (await store.list(filter)).map((run) => run.runId).sort();

    expect(await ids({ agentId: 'one' })).toEqual(['r1', 'r3']);
    expect(await ids({ userId: 'ann' })).toEqual(['r1', 'r2']);
    expect(await ids({ agentId: 'one', userId: 'ann' })).toEqual(['r1']);
    expect(await ids({ threadId: 't1', runId: 'r3' })).toEqual(['r3']);
  });
});

describe('durable runs in the metadata of a thread', () => {
  it('keep what is readable of a thread whose metadata something else wrote', async () => {
    const memory = await connectedMemory();
    const store = new ThreadDurableRunStore(memory, { now: () => 0 });
    await store.acquire(ref, a, 100);
    await store.save(record(), a);
    const kept = (await metadataOf(memory, 't1'))?.durableRuns as Record<string, object>;
    await memory.updateThread('t1', {
      durableRuns: {
        ...kept,
        text: 'not a run',
        nothing: null,
        empty: {},
        noRecord: { kept: { base: [], journal: [] } },
        noRunId: { kept: { record: {}, base: [], journal: [] } },
        noBase: { kept: { record: { runId: 'noBase' }, journal: [] } },
        noJournal: { kept: { record: { runId: 'noJournal' }, base: [] } },
      },
    });

    expect((await store.list()).map((run) => run.runId)).toEqual(['r1']);
    expect(await store.load({ runId: 'noJournal', threadId: 't1' })).toBeNull();
    await memory.updateThread('t1', { durableRuns: ['r1'] });
    expect(await store.list({ threadId: 't1' })).toEqual([]);
  });

  it.each([
    ['owner', { instance: 'b', expiresAt: 100, epoch: 1 }],
    ['epoch', { owner: 'host', instance: 'b', expiresAt: 100 }],
  ])('can be taken when their lease names no %s', async (_missing, lease) => {
    const memory = await connectedMemory();
    const store = new ThreadDurableRunStore(memory, { now: () => 0 });
    await memory.createThread('agent-1', {}, 't1');
    await memory.updateThread('t1', { durableRuns: { r1: { lease, epoch: 4 } } });

    expect(await store.acquire(ref, a, 100)).toBe(5);
  });

  it('give a thread they have to create to the agent and user of the run', async () => {
    const memory = await connectedMemory();
    const store = new ThreadDurableRunStore(memory);
    await store.acquire({ ...ref, ...{ agentId: 'agent-1', userId: 'ann' } }, a, 100);
    await store.acquire({ runId: 'r2', threadId: 't2' }, a, 100);

    expect(await metadataOf(memory, 't1')).toMatchObject({ agentId: 'agent-1', userId: 'ann' });
    expect(await metadataOf(memory, 't2')).not.toHaveProperty('userId');
  });

  it('are all there after writes at the same time', async () => {
    const memory = await connectedMemory();
    const store = new ThreadDurableRunStore(memory, { now: () => 0 });
    const ids = ['r1', 'r2', 'r3', 'r4'];

    await Promise.all(
      ids.map(async (runId) => {
        await store.acquire({ runId, threadId: 't1' }, a, 100);
        await store.save(record({ runId }), a);
      })
    );

    expect((await store.list()).map((run) => run.runId).sort()).toEqual(ids);
  });

  it('are listed from every page of threads', async () => {
    const memory = await connectedMemory();
    const store = new ThreadDurableRunStore(memory, { now: () => 0 });
    for (const threadId of ['t1', 't2', 't3']) {
      await store.acquire({ runId: `run of ${threadId}`, threadId }, a, 100);
      await store.save(record({ runId: `run of ${threadId}`, threadId }), a);
    }
    const listThreads = memory.listThreads.bind(memory);
    memory.listThreads = (options) => listThreads({ ...options, limit: 1 });

    expect((await store.list()).map((run) => run.threadId).sort()).toEqual(['t1', 't2', 't3']);
  });

  it('tell of a memory that fails, and go on once it works again', async () => {
    const memory = await connectedMemory();
    const store = new ThreadDurableRunStore(memory, { now: () => 0 });
    const { getThread, createThread, updateThread, listThreads } = memory;
    const down = async () => ({ success: false as const, error: 'the database is down' });

    memory.getThread = down;
    await expect(store.acquire(ref, a, 100)).rejects.toThrow('the database is down');
    await expect(store.load(ref)).rejects.toThrow('the database is down');
    memory.getThread = getThread;
    memory.createThread = down;
    await expect(store.acquire(ref, a, 100)).rejects.toThrow('the database is down');
    memory.createThread = createThread;
    memory.updateThread = down;
    await expect(store.acquire(ref, a, 100)).rejects.toThrow('the database is down');
    memory.updateThread = updateThread;
    memory.listThreads = down;
    await expect(store.list()).rejects.toThrow('the database is down');
    memory.listThreads = listThreads;

    expect(await store.acquire(ref, a, 100)).toBe(1);
    expect(await store.save(record(), a)).toBe(true);
    expect(await store.list()).toHaveLength(1);
  });

  it('forget a run that never saved a checkpoint once its lease ran out', async () => {
    let now = 0;
    const memory = await connectedMemory();
    const store = new ThreadDurableRunStore(memory, { now: () => now });
    await store.acquire({ runId: 'never saved', threadId: 't1' }, a, 100);
    now = 200;
    await store.acquire(ref, a, 100);

    expect(Object.keys((await metadataOf(memory, 't1'))?.durableRuns as object)).toEqual(['r1']);
  });
});
