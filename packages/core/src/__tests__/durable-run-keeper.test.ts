import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CogitatorError,
  ErrorCode,
  type Message,
  type RunCheckpoint,
  type ToolCall,
} from '@cogitator-ai/types';
import {
  DurableRunKeeper,
  rebuildDurableRun,
  type DurableRunKeeperOptions,
} from '../cogitator/durable-runs';
import { InMemoryDurableRunStore } from '../cogitator/durable-stores';

const ref = { runId: 'r1', threadId: 't1' };
const owner = { ...ref, agentId: 'agent-1', agentName: 'clerk' };
const here = { owner: 'host', instance: 'here' };
const elsewhere = { owner: 'host', instance: 'elsewhere' };
const LEASE_MS = 30_000;

const checkpoint: RunCheckpoint = {
  version: 1,
  status: 'running',
  runId: 'r1',
  agentId: 'agent-1',
  threadId: 't1',
  model: 'mock/m',
  input: 'Go',
  messages: [{ role: 'user', content: 'Go' }],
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
  startedAt: 0,
};

/** A store whose `method` fails its next `times` calls */
class FailingStore extends InMemoryDurableRunStore {
  readonly tries: number[] = [];
  private failing: { method: string; times: number } | undefined;

  fail(method: 'acquire' | 'save' | 'append' | 'delete' | 'renew', times: number) {
    this.failing = { method, times };
  }

  private attempt(method: string) {
    if (this.failing?.method !== method) return;
    this.tries.push(Date.now());
    if (this.failing.times-- > 0) throw new Error('the store is down');
  }

  override async acquire(...args: Parameters<InMemoryDurableRunStore['acquire']>) {
    this.attempt('acquire');
    return super.acquire(...args);
  }
  override async save(...args: Parameters<InMemoryDurableRunStore['save']>) {
    this.attempt('save');
    return super.save(...args);
  }
  override async append(...args: Parameters<InMemoryDurableRunStore['append']>) {
    this.attempt('append');
    return super.append(...args);
  }
  override async delete(...args: Parameters<InMemoryDurableRunStore['delete']>) {
    this.attempt('delete');
    return super.delete(...args);
  }
  override async renew(...args: Parameters<InMemoryDurableRunStore['renew']>) {
    this.attempt('renew');
    return super.renew(...args);
  }
}

let store: FailingStore;
let stops: string[];

function keeperOf(options: Partial<DurableRunKeeperOptions> = {}) {
  return new DurableRunKeeper(store, owner, here, {
    leaseMs: LEASE_MS,
    retries: 2,
    onStoreError: 'suspend',
    stop: (error: CogitatorError) => stops.push(error.code),
    ...options,
  });
}

/** Runs `work` with the clock moving on until it settles */
async function settled<T>(work: Promise<T>): Promise<T | { code?: string; message: string }> {
  const outcome = work.catch((error: Error & { code?: string }) => error);
  await vi.advanceTimersByTimeAsync(5_000);
  return outcome;
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  store = new FailingStore();
  stops = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the lease of a durable run', () => {
  it('is kept while the run does nothing for longer than it lasts, and let go at its end', async () => {
    const keeper = keeperOf();
    await keeper.begin();
    await keeper.save(checkpoint, undefined);
    await vi.advanceTimersByTimeAsync(10 * LEASE_MS);
    expect(await store.acquire(ref, elsewhere, 100)).toBe(false);

    await keeper.end();
    expect(await store.load(ref)).not.toBeNull();
    expect(await store.acquire(ref, elsewhere, LEASE_MS)).toBe(2);
    await vi.advanceTimersByTimeAsync(LEASE_MS / 2);
    expect(stops).toEqual([]);
  });

  it('stops the run once another process took it, which then writes nothing more', async () => {
    const keeper = keeperOf();
    await keeper.begin();
    await keeper.save(checkpoint, undefined);
    await store.acquire(ref, elsewhere, LEASE_MS, { replacing: here.instance });

    await vi.advanceTimersByTimeAsync(LEASE_MS / 2);
    expect(stops).toEqual([ErrorCode.RUN_LEASED]);
    await expect(keeper.started('c1')).rejects.toMatchObject({ code: ErrorCode.RUN_LEASED });
    keeper.finish();
    await keeper.end();
    expect((await store.load(ref))?.lease?.instance).toBe('elsewhere');
    expect((await store.load(ref))?.journal).toEqual([]);
  });

  it('is let go by a run that gives up, which leaves the checkpoint as it is', async () => {
    const keeper = keeperOf();
    await keeper.begin();
    await keeper.save(checkpoint, undefined);
    const why = new CogitatorError({ message: 'went on elsewhere', code: ErrorCode.RUN_LEASED });
    await keeper.abandon(why);

    expect(await store.acquire(ref, elsewhere, LEASE_MS)).toBe(2);
    await expect(keeper.save({ ...checkpoint, iterations: 5 }, undefined)).rejects.toBe(why);
    keeper.finish();
    await keeper.end();
    expect((await store.load(ref))?.checkpoint.iterations).toBe(1);
  });

  it('is refused to a second process at once, without a retry', async () => {
    await store.acquire(ref, elsewhere, LEASE_MS);
    await expect(keeperOf().begin()).rejects.toMatchObject({ code: ErrorCode.RUN_LEASED });
  });
});

describe('a store that fails under a durable run', () => {
  it('is tried again with a pause that doubles', async () => {
    const keeper = keeperOf({ retryDelayMs: 100 });
    await keeper.begin();
    store.fail('save', 2);
    const from = Date.now();
    expect(await settled(keeper.save(checkpoint, undefined))).toBeUndefined();

    expect(store.tries.map((at) => at - from)).toEqual([0, 100, 300]);
    expect(await store.load(ref)).not.toBeNull();
    await keeper.end();
  });

  it('suspends the run past the retries and keeps its last checkpoint, though the run ended', async () => {
    const keeper = keeperOf();
    await keeper.begin();
    await keeper.save(checkpoint, undefined);
    store.fail('append', 3);
    expect(
      await settled(keeper.finished('c1', { callId: 'c1', name: 'x', result: 1 }))
    ).toMatchObject({
      code: ErrorCode.RUN_SUSPENDED,
    });
    expect(stops).toEqual([ErrorCode.RUN_SUSPENDED]);
    expect(await settled(keeper.save({ ...checkpoint, iterations: 2 }, undefined))).toMatchObject({
      code: ErrorCode.RUN_SUSPENDED,
    });

    keeper.finish();
    await keeper.end();
    const kept = await store.load(ref);
    expect(kept?.checkpoint.iterations).toBe(1);
    expect(kept?.lease).toBeUndefined();
  });

  it('is not written to again by a run that goes on without checkpoints', async () => {
    const keeper = keeperOf({ onStoreError: 'continue' });
    await keeper.begin();
    store.fail('save', 3);
    expect(await settled(keeper.save(checkpoint, undefined))).toBeUndefined();
    expect(await settled(keeper.save(checkpoint, undefined))).toBeUndefined();
    await keeper.started('c1');

    expect(store.tries).toHaveLength(3);
    expect(stops).toEqual([]);
    expect(await store.load(ref)).toBeNull();
    await keeper.end();
  });

  it('lets the lease go when it cannot forget a run that ended', async () => {
    const keeper = keeperOf();
    await keeper.begin();
    await keeper.save(checkpoint, undefined);
    store.fail('delete', 3);
    keeper.finish();
    expect(await settled(keeper.end())).toBeUndefined();

    expect((await store.load(ref))?.lease).toBeUndefined();
    expect(await store.acquire(ref, elsewhere, 100)).toBe(2);
  });

  it('is not trusted to forget a run whose lease it once failed to give', async () => {
    const keeper = keeperOf();
    store.fail('acquire', 3);
    expect(await settled(keeper.begin())).toMatchObject({ message: 'the store is down' });
    await keeper.begin();
    await keeper.save(checkpoint, undefined);
    keeper.finish();
    await keeper.end();
    expect(await store.load(ref)).not.toBeNull();
  });
});

describe('the journal of a durable run', () => {
  it('waits for the first checkpoint, then keeps every mark in order with an id of its own', async () => {
    const keeper = keeperOf();
    await keeper.begin();
    keeper.queued([{ kind: 'steer', content: 'early', id: 'q1' }]);
    await keeper.save(checkpoint, undefined);
    await Promise.all([
      keeper.charged('clerk', 2),
      keeper.started('c1'),
      keeper.finished('c1', { callId: 'c1', name: 'x', result: 1 }),
      keeper.delivered({ kind: 'steer', content: 'early', id: 'q1' }, checkpoint.messages, 9),
    ]);

    const journal = (await store.load(ref))?.journal ?? [];
    expect(journal.map((mark) => mark.kind)).toEqual([
      'queue',
      'charged',
      'started',
      'finished',
      'delivered',
    ]);
    expect(journal.at(-1)).toMatchObject({ messages: checkpoint.messages, iterationLimit: 9 });
    expect(new Set(journal.map((mark) => mark.id)).size).toBe(5);
    await keeper.end();
  });

  it('keeps a result JSON cannot hold as text', async () => {
    const keeper = keeperOf();
    await keeper.begin();
    await keeper.save(checkpoint, undefined);
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    await keeper.finished('c1', { callId: 'c1', name: 'x', result: loop, error: 'half done' });
    await keeper.finished('c2', { callId: 'c2', name: 'x', result: { at: new Date(0) } });

    expect((await store.load(ref))?.journal).toMatchObject([
      { result: { callId: 'c1', name: 'x', result: '[object Object]', error: 'half done' } },
      { result: { callId: 'c2', result: { at: '1970-01-01T00:00:00.000Z' } } },
    ]);
    await keeper.end();
  });
});

describe('the checkpoints of a durable run', () => {
  const say = (content: string): Message => ({ role: 'user', content });
  const call: ToolCall = { id: 'c1', name: 'x', arguments: {} };
  const asked = { role: 'assistant', content: '', toolCalls: [call] } as Message;
  const kept = async () => {
    const record = await store.load(ref);
    if (!record) throw new Error('no checkpoint');
    return (await rebuildDurableRun(record, undefined)).checkpoint;
  };

  it('write only what is new, and come back whole', async () => {
    const sent: { base?: number; from?: number }[] = [];
    const save = store.save.bind(store);
    store.save = async (record, holder) => {
      sent.push({ base: record.base?.length, from: record.baseFrom });
      return save(record, holder);
    };
    const keeper = keeperOf();
    await keeper.begin();
    const messages = [say('Go'), asked];
    await keeper.save({ ...checkpoint, messages, toolCalls: [call] }, undefined);
    await keeper.save({ ...checkpoint, messages, toolCalls: [call] }, undefined);
    const longer = [...messages, say('more')];
    await keeper.save({ ...checkpoint, messages: longer, toolCalls: [call] }, undefined);

    expect(sent).toEqual([{ base: 2 }, {}, { base: 1, from: 2 }]);
    expect(await kept()).toMatchObject({ messages: longer, toolCalls: [call] });
    await keeper.end();
  });

  it('write the messages again once the run rewrote or cut them', async () => {
    const keeper = keeperOf();
    await keeper.begin();
    const [first, second, third] = [say('1'), say('2'), say('3')];
    await keeper.save({ ...checkpoint, messages: [first, second, third] }, undefined);
    const summary = say('a summary of 1 and 2');
    await keeper.save({ ...checkpoint, messages: [first, summary, third, say('4')] }, undefined);
    expect((await kept()).messages.map((message) => message.content)).toEqual([
      '1',
      'a summary of 1 and 2',
      '3',
      '4',
    ]);
    await keeper.save({ ...checkpoint, messages: [first] }, undefined);
    expect((await kept()).messages).toEqual([first]);
    await keeper.end();
  });

  it('keep a call no message holds anymore', async () => {
    const keeper = keeperOf();
    await keeper.begin();
    await keeper.save({ ...checkpoint, toolCalls: [call] }, undefined);
    expect((await kept()).toolCalls).toEqual([call]);
    await keeper.end();
  });
});
