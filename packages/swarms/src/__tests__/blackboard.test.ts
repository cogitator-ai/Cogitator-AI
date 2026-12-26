import { describe, it, expect, afterEach, vi } from 'vitest';
import type { BlackboardConfig } from '@cogitator-ai/types';
import { InMemoryBlackboard, type ObservableBlackboard } from '../communication/blackboard';
import { RedisBlackboard } from '../communication/redis-blackboard';
import { asRedis, FakeRedisServer } from './distributed/__mocks__/fake-redis';

type BoardFactory = (config?: Partial<BlackboardConfig>) => Promise<ObservableBlackboard>;

const inMemory: BoardFactory = async (config) =>
  new InMemoryBlackboard({ enabled: true, sections: {}, trackHistory: true, ...config });
const redis: BoardFactory = async (config) => {
  const board = new RedisBlackboard(
    { enabled: true, sections: {}, trackHistory: true, ...config },
    { redis: asRedis(new FakeRedisServer().client()), swarmId: 's' }
  );
  await board.initialize();
  return board;
};

describe.each([
  ['InMemoryBlackboard', inMemory],
  ['RedisBlackboard', redis],
])('%s', (_name, createBoard) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts with the configured sections as version 1 of the system', async () => {
    const board = await createBoard({ sections: { tasks: [], config: { retries: 3 } } });

    expect(board.getSections()).toEqual(['tasks', 'config']);
    expect(board.getSection('config')).toMatchObject({
      name: 'config',
      data: { retries: 3 },
      modifiedBy: 'system',
      version: 1,
    });
    expect(board.getHistory('config')).toEqual([
      { value: { retries: 3 }, writtenBy: 'system', version: 1, timestamp: expect.any(Number) },
    ]);
  });

  it('replaces a section on write, counting versions and keeping who wrote what', async () => {
    const board = await createBoard();
    const before = Date.now();

    board.write('plan', 'v1', 'a');
    board.write('plan', 'v2', 'b');

    expect(board.read('plan')).toBe('v2');
    expect(board.getSection('plan')).toMatchObject({ data: 'v2', modifiedBy: 'b', version: 2 });
    expect(board.getSection('plan')!.lastModified).toBeGreaterThanOrEqual(before);
    expect(board.getHistory('plan')).toMatchObject([
      { value: 'v1', writtenBy: 'a', version: 1 },
      { value: 'v2', writtenBy: 'b', version: 2 },
    ]);
  });

  it('returns a copy of the history, and none when it is not tracked', async () => {
    const board = await createBoard();
    board.write('plan', 1, 'a');
    board.getHistory('plan').pop();
    expect(board.getHistory('plan')).toHaveLength(1);

    const untracked = await createBoard({ sections: { plan: 0 }, trackHistory: false });
    untracked.write('plan', 1, 'a');
    expect(untracked.getHistory('plan')).toEqual([]);
  });

  it('knows no section that was never written', async () => {
    const board = await createBoard();

    expect(board.has('nope')).toBe(false);
    expect(board.getSection('nope')).toBeUndefined();
    expect(() => board.read('nope')).toThrow("Blackboard section 'nope' not found");
  });

  it('refuses reads and writes when it is disabled', async () => {
    const board = await createBoard({ enabled: false, sections: { plan: [] } });

    expect(() => board.read('plan')).toThrow('Blackboard is not enabled');
    expect(() => board.write('plan', 1, 'a')).toThrow('Blackboard is not enabled');
    expect(() => board.append('plan', 1, 'a')).toThrow('Blackboard is not enabled');
  });

  it('appends to an array, creates a missing one and refuses anything else', async () => {
    const board = await createBoard();

    board.append('list', 'one', 'a');
    const first = board.read<string[]>('list');
    board.append('list', 'two', 'b');
    board.write('text', 'not a list', 'a');

    expect(board.read('list')).toEqual(['one', 'two']);
    expect(first).toEqual(['one']);
    expect(() => board.append('text', 'x', 'a')).toThrow(
      "Section 'text' is not an array, cannot append"
    );
  });

  it('tells subscribers of a section about its writes until they unsubscribe', async () => {
    const board = await createBoard();
    const handler = vi.fn();
    const stop = board.subscribe('plan', handler);

    board.write('plan', 'v1', 'a');
    board.write('other', 'x', 'a');
    stop();
    board.write('plan', 'v2', 'a');

    expect(handler.mock.calls).toEqual([['v1', 'a']]);
  });

  it('tells write listeners about every write and deletion', async () => {
    const board = await createBoard();
    const listener = vi.fn();
    const handler = vi.fn();
    const stop = board.onWrite(listener);
    board.write('plan', 1, 'a');
    board.subscribe('plan', handler);

    board.delete('plan');
    board.delete('plan');
    stop();
    board.write('plan', 2, 'a');

    expect(listener.mock.calls.map(([write]) => write)).toEqual([
      { section: 'plan', data: 1, agentName: 'a', version: 1 },
      { section: 'plan', data: undefined, agentName: 'system', version: 1, deleted: true },
    ]);
    expect(handler.mock.calls).toEqual([[2, 'a']]);
  });

  it('forgets a deleted section with its history', async () => {
    const board = await createBoard();
    board.write('plan', 1, 'a');

    board.delete('plan');
    expect(board.has('plan')).toBe(false);
    expect(board.getHistory('plan')).toEqual([]);

    board.write('plan', 2, 'a');
    expect(board.getSection('plan')?.version).toBe(1);
  });

  it('forgets every section on clear but keeps subscriptions', async () => {
    const board = await createBoard();
    const handler = vi.fn();
    board.subscribe('plan', handler);
    board.write('plan', 'v1', 'a');

    board.clear();
    expect(board.getSections()).toEqual([]);
    expect(board.getHistory('plan')).toEqual([]);

    board.write('plan', 'v2', 'a');
    expect(handler).toHaveBeenLastCalledWith('v2', 'a');
  });

  it('writes even when a subscriber or a listener throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const board = await createBoard();
    const fail = () => {
      throw new Error('subscriber failure');
    };
    board.subscribe('plan', fail);
    board.onWrite(fail);

    board.write('plan', 1, 'a');

    expect(board.read('plan')).toBe(1);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
