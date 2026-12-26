import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { BlackboardConfig } from '@cogitator-ai/types';
import { RedisBlackboard } from '../../communication/redis-blackboard';
import { asRedis, FakeRedisServer, redisIdle } from './__mocks__/fake-redis';

const PLAN = 'test:{swarm-1}:blackboard:plan';
const CHANGES = 'test:{swarm-1}:blackboard:changes';

describe('RedisBlackboard between nodes', () => {
  let server: FakeRedisServer;

  beforeEach(() => {
    server = new FakeRedisServer();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const create = (config: Partial<BlackboardConfig> = {}) =>
    new RedisBlackboard(
      { enabled: true, sections: {}, trackHistory: true, ...config },
      { redis: asRedis(server.client()), swarmId: 'swarm-1', keyPrefix: 'test' }
    );

  async function node(config: Partial<BlackboardConfig> = {}) {
    const board = create(config);
    await board.initialize();
    return board;
  }

  const stored = (key: string) => JSON.parse(server.strings.get(key) ?? 'null') as unknown;

  it('shows a write on every node, with who wrote it and its history', async () => {
    const [here, there] = [await node(), await node()];
    const handler = vi.fn();
    const listener = vi.fn();
    there.subscribe('plan', handler);
    there.onWrite(listener);

    here.write('plan', { step: 1 }, 'a');
    await redisIdle();
    expect(there.has('plan')).toBe(true);

    expect(there.getSection('plan')).toEqual(here.getSection('plan'));
    expect(there.getHistory('plan')).toEqual(here.getHistory('plan'));
    expect(handler.mock.calls).toEqual([[{ step: 1 }, 'a']]);
    expect(listener.mock.calls).toEqual([
      [{ section: 'plan', data: { step: 1 }, agentName: 'a', version: 1 }],
    ]);
    expect(stored(PLAN)).toMatchObject({ name: 'plan', data: { step: 1 }, version: 1 });
    expect(server.lists.get(`${PLAN}:history`)).toHaveLength(1);
  });

  it('keeps the last 1000 history entries of a section', async () => {
    const board = await node();
    for (let i = 1; i <= 1002; i++) board.write('plan', i, 'a');

    const history = board.getHistory('plan');

    expect(history).toHaveLength(1000);
    expect([history[0].value, history.at(-1)?.value]).toEqual([3, 1002]);
  });

  it('does not hear its own writes twice', async () => {
    const board = await node();
    const handler = vi.fn();
    board.subscribe('plan', handler);

    board.write('plan', 1, 'a');
    await redisIdle();
    expect(server.strings.has(PLAN)).toBe(true);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(board.getHistory('plan')).toHaveLength(1);
  });

  it('takes the version Redis gave a write that raced with another node', async () => {
    const [here, there] = [await node(), await node()];

    here.write('plan', 'here', 'a');
    there.write('plan', 'there', 'b');

    await redisIdle();
    expect(there.getSection('plan')?.version).toBe(2);
    expect(stored(PLAN)).toMatchObject({ data: 'there', version: 2 });
    expect(here.getSection('plan')).toMatchObject({ data: 'there', version: 2 });
  });

  it('joins with the sections another node already changed instead of its initial ones', async () => {
    const sections = { plan: 'draft' };
    const early = await node({ sections });
    early.write('plan', 'final', 'a');
    await redisIdle();
    expect(stored(PLAN)).toMatchObject({ version: 2 });

    const late = await node({ sections });

    expect(late.getSection('plan')).toMatchObject({ data: 'final', modifiedBy: 'a', version: 2 });
  });

  it('uses the initial section when the stored one is broken', async () => {
    server.strings.set(PLAN, 'not json');

    const board = await node({ sections: { plan: 'draft' } });

    expect(board.read('plan')).toBe('draft');
  });

  it('removes a deleted section on every node and in Redis', async () => {
    const [here, there] = [await node(), await node()];
    here.write('plan', 1, 'a');
    await redisIdle();
    expect(there.has('plan')).toBe(true);
    const listener = vi.fn();
    there.onWrite(listener);

    here.delete('plan');
    await redisIdle();
    expect(there.has('plan')).toBe(false);

    expect(there.getHistory('plan')).toEqual([]);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ section: 'plan', deleted: true, version: 1 })
    );
    expect(server.keys()).not.toContain(PLAN);
    expect(server.keys()).not.toContain(`${PLAN}:history`);
  });

  it('clears every section in Redis too', async () => {
    const board = await node({ sections: { plan: 1, notes: 2 } });

    board.clear();

    await redisIdle();
    expect(server.keys()).toEqual([]);
  });

  it('loads the stored sections on sync, without histories, broken or foreign ones', async () => {
    const early = await node();
    early.write('plan', 'v1', 'a');
    await redisIdle();
    expect(server.strings.has(PLAN)).toBe(true);
    server.strings.set('test:{swarm-1}:blackboard:broken', '{oops');
    server.strings.set('test:{swarm-1}:blackboard:alias', server.strings.get(PLAN)!);

    const late = await node();
    expect(late.has('plan')).toBe(false);
    await late.syncFromRedis();

    expect(late.getSections()).toEqual(['plan']);
    expect(late.read('plan')).toBe('v1');
  });

  it('keeps a write locally when Redis is down', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const board = await node();
    server.failing.set('eval', 1);

    board.write('plan', 1, 'a');

    expect(board.read('plan')).toBe(1);
    await redisIdle();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('goes on after a broken change arrives', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const [here, there] = [await node(), await node()];

    server.publish(CHANGES, '{oops');
    here.write('plan', 1, 'a');

    await redisIdle();
    expect(there.read('plan')).toBe(1);
  });

  it('hears nothing after close and can start again after a refused subscription', async () => {
    const [here, there] = [await node(), await node()];
    await there.close();
    await there.close();
    here.write('plan', 1, 'a');
    await redisIdle();
    expect(server.strings.has(PLAN)).toBe(true);
    expect(there.has('plan')).toBe(false);

    const retried = create();
    server.failing.set('subscribe', 1);
    await expect(retried.initialize()).rejects.toThrow('redis cannot subscribe');
    await retried.initialize();
    await retried.initialize();
    const heard = vi.fn();
    retried.onWrite(heard);
    here.write('plan', 2, 'a');

    await redisIdle();
    expect(retried.has('plan')).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
