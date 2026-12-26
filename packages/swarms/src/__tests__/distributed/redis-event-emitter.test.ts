import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RedisSwarmEventEmitter } from '../../communication/redis-event-emitter';
import { asRedis, FakeRedisServer, redisIdle } from './__mocks__/fake-redis';

const EVENTS = 'test:{swarm-1}:events';

describe('RedisSwarmEventEmitter between nodes', () => {
  let server: FakeRedisServer;

  beforeEach(() => {
    server = new FakeRedisServer();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const create = (maxEvents?: number) =>
    new RedisSwarmEventEmitter({
      redis: asRedis(server.client()),
      swarmId: 'swarm-1',
      keyPrefix: 'test',
      maxEvents,
    });

  async function node(maxEvents?: number) {
    const emitter = create(maxEvents);
    await emitter.initialize();
    return emitter;
  }

  it('hands an event to the handlers of every node once and keeps it in Redis', async () => {
    const [here, there] = [await node(), await node()];
    const heardHere = vi.fn();
    const heardThere = vi.fn();
    here.on('agent:start', heardHere);
    there.on('*', heardThere);

    await here.emitAsync('agent:start', { input: 'x' }, 'writer');

    const event = {
      type: 'agent:start',
      data: { input: 'x' },
      agentName: 'writer',
      timestamp: expect.any(Number),
    };
    expect(heardHere.mock.calls).toEqual([[event]]);
    expect(heardThere.mock.calls).toEqual([[event]]);
    expect(there.getEvents()).toEqual([event]);
    expect(server.lists.get(EVENTS)?.map((e) => JSON.parse(e))).toEqual([event]);
  });

  it('sends an event emitted without waiting to the other nodes too', async () => {
    const [here, there] = [await node(), await node()];

    here.emit('swarm:start');

    await redisIdle();
    expect(there.getEvents()).toHaveLength(1);
  });

  it('keeps the latest maxEvents events in Redis', async () => {
    const emitter = await node(2);

    for (const n of [1, 2, 3]) await emitter.emitAsync('agent:start', n);

    expect((await emitter.getEventsAsync()).map((e) => e.data)).toEqual([2, 3]);
  });

  it('reads the stored events without the broken ones', async () => {
    const emitter = await node();
    await emitter.emitAsync('swarm:start');
    server.list(EVENTS).push('not json', '{"type":"swarm:start"}', '{"timestamp":1}');

    expect((await emitter.getEventsAsync()).map((e) => e.type)).toEqual(['swarm:start']);
  });

  it('clears its own events and the stored ones', async () => {
    const emitter = await node();
    await emitter.emitAsync('swarm:start');

    await emitter.clearEventsAsync();

    expect(emitter.getEvents()).toEqual([]);
    expect(await emitter.getEventsAsync()).toEqual([]);
  });

  it('emits locally when Redis is down', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const emitter = await node();
    const handler = vi.fn();
    emitter.on('swarm:start', handler);
    server.failing.set('eval', 1);

    emitter.emit('swarm:start');

    expect(handler).toHaveBeenCalledTimes(1);
    await redisIdle();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('goes on after a broken event arrives', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const [here, there] = [await node(), await node()];

    server.publish(`${EVENTS}:live`, '{oops');
    await here.emitAsync('swarm:start');

    expect(there.getEvents()).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('listens once however often it is initialized, and not at all after close', async () => {
    const [here, there] = [await node(), await node()];
    await there.initialize();

    await here.emitAsync('swarm:start');
    expect(there.getEvents()).toHaveLength(1);

    await there.close();
    await there.close();
    await here.emitAsync('swarm:start');
    expect(there.getEvents()).toHaveLength(1);
  });

  it('can be initialized again after Redis refused the subscription', async () => {
    const here = await node();
    const there = create();
    server.failing.set('subscribe', 1);

    await expect(there.initialize()).rejects.toThrow('redis cannot subscribe');
    await there.initialize();
    await here.emitAsync('swarm:start');

    expect(there.getEvents()).toHaveLength(1);
  });
});
