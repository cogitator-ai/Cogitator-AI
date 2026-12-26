import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { MessageBusConfig } from '@cogitator-ai/types';
import { RedisMessageBus } from '../../communication/redis-message-bus';
import { asRedis, FakeRedis, FakeRedisServer, redisIdle } from './__mocks__/fake-redis';

describe('RedisMessageBus between nodes', () => {
  let server: FakeRedisServer;
  let client: FakeRedis;

  beforeEach(() => {
    server = new FakeRedisServer();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function node(config: Partial<MessageBusConfig> = {}, swarmId = 'swarm-1') {
    client = server.client();
    const bus = new RedisMessageBus(
      { enabled: true, ...config },
      { redis: asRedis(client), swarmId, keyPrefix: 'test' }
    );
    await bus.initialize();
    return bus;
  }

  const post = (bus: RedisMessageBus, to: string, content: string) =>
    bus.send({ swarmId: 'ignored', from: 'a', to, type: 'request', content });

  const contents = (bus: RedisMessageBus) => bus.getAllMessages().map((m) => m.content);

  it('delivers a message once on every node of its swarm and keeps it in Redis', async () => {
    const [here, there, elsewhere] = [await node(), await node(), await node({}, 'swarm-2')];
    const heardHere: string[] = [];
    const heardThere: string[] = [];
    here.subscribe('b', (m) => void heardHere.push(m.content));
    there.subscribe('b', (m) => void heardThere.push(m.content));
    there.onMessage((m) => void heardThere.push(`any: ${m.content}`));

    const sent = await post(here, 'b', 'hello');
    await here.broadcast('a', 'all');

    expect(sent.swarmId).toBe('swarm-1');
    expect(heardHere).toEqual(['hello', 'all']);
    expect(heardThere).toEqual(['hello', 'any: hello', 'all', 'any: all']);
    expect(there.getAllMessages()).toEqual(here.getAllMessages());
    expect(contents(elsewhere)).toEqual([]);
    expect(server.lists.get('test:{swarm-1}:messages')?.map((m) => JSON.parse(m))).toEqual(
      here.getAllMessages()
    );
  });

  it('keeps the latest maxTotalMessages when other nodes send more', async () => {
    const [here, there] = [await node(), await node({ maxTotalMessages: 2 })];

    for (const content of ['1', '2', '3']) await post(here, 'b', content);

    expect(contents(there)).toEqual(['2', '3']);
  });

  it('catches up on the messages stored before it joined, skipping broken ones', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const early = await node();
    for (const content of ['1', '2', '3']) await post(early, 'b', content);
    server.list('test:{swarm-1}:messages').push('not json', '{"id":1}');

    const late = await node();
    const limited = await node({ maxTotalMessages: 2 });
    await late.syncFromRedis();
    await limited.syncFromRedis();

    expect(late.getAllMessages()).toEqual(early.getAllMessages());
    expect(contents(limited)).toEqual(['2', '3']);
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it('delivers a message once when Redis repeats it', async () => {
    const [here, there] = [await node(), await node()];
    const heard = vi.fn();
    there.subscribe('b', heard);
    const sent = await post(here, 'b', 'hello');

    server.publish('test:{swarm-1}:channel:b', JSON.stringify(sent));

    expect(heard).toHaveBeenCalledTimes(1);
    expect(contents(there)).toEqual(['hello']);
  });

  it('goes on after a broken message arrives', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const [here, there] = [await node(), await node()];

    server.publish('test:{swarm-1}:channel:b', '{oops');
    await post(here, 'b', 'fine');

    expect(contents(there)).toEqual(['fine']);
    expect(warn).toHaveBeenCalled();
  });

  it('clears the stored messages too', async () => {
    const bus = await node();
    await post(bus, 'b', 'hello');

    bus.clear();
    await redisIdle();
    expect(server.lists.has('test:{swarm-1}:messages')).toBe(false);
  });

  it('listens once however often it is initialized, and not at all after close', async () => {
    const [here, there] = [await node(), await node()];
    await there.initialize();
    const heard = vi.fn();
    there.subscribe('b', heard);

    await post(here, 'b', 'one');
    expect(heard).toHaveBeenCalledTimes(1);

    await there.close();
    await there.close();
    await post(here, 'b', 'two');
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('can be initialized again after Redis refused the subscription', async () => {
    const here = await node();
    server.failing.set('psubscribe', 1);
    const there = new RedisMessageBus(
      { enabled: true },
      { redis: asRedis(server.client()), swarmId: 'swarm-1', keyPrefix: 'test' }
    );
    const heard = vi.fn();
    there.subscribe('b', heard);

    await expect(there.initialize()).rejects.toThrow('redis cannot psubscribe');
    await there.initialize();
    await post(here, 'b', 'one');

    expect(heard).toHaveBeenCalledTimes(1);
  });
});
