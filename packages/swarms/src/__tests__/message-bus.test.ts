import { describe, it, expect, afterEach, vi } from 'vitest';
import type { MessageBusConfig, SwarmMessage } from '@cogitator-ai/types';
import { InMemoryMessageBus, type ReadTrackingMessageBus } from '../communication/message-bus';
import { RedisMessageBus } from '../communication/redis-message-bus';
import { asRedis, FakeRedisServer } from './distributed/__mocks__/fake-redis';

type BusFactory = (config?: Partial<MessageBusConfig>) => ReadTrackingMessageBus;

const inMemory: BusFactory = (config) => new InMemoryMessageBus({ enabled: true, ...config });
const redis: BusFactory = (config) =>
  new RedisMessageBus(
    { enabled: true, ...config },
    { redis: asRedis(new FakeRedisServer().client()), swarmId: 's' }
  );

describe.each([
  ['InMemoryMessageBus', inMemory],
  ['RedisMessageBus', redis],
])('%s', (_name, createBus) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const post = (bus: ReadTrackingMessageBus, from: string, to: string, content = 'hi') =>
    bus.send({ swarmId: 's', from, to, type: 'request', content });

  const contents = (messages: SwarmMessage[]) => messages.map((m) => m.content);

  it('gives every message its own id and the time it was sent', async () => {
    const bus = createBus();
    const before = Date.now();

    const first = await post(bus, 'a', 'b', 'one');
    const second = await post(bus, 'a', 'b', 'two');

    expect(first).toMatchObject({ swarmId: 's', from: 'a', to: 'b', content: 'one' });
    expect(first.id).toMatch(/^msg_/);
    expect(second.id).not.toBe(first.id);
    expect(first.timestamp).toBeGreaterThanOrEqual(before);
    expect(bus.getAllMessages()).toEqual([first, second]);
  });

  it('lists what an agent sent, received or heard, the latest ones with a limit', async () => {
    const bus = createBus();
    await post(bus, 'a', 'b', 'received');
    await post(bus, 'c', 'a', 'of others');
    await bus.broadcast('c', 'heard', 'general');
    await post(bus, 'b', 'c', 'sent');

    expect(contents(bus.getMessages('b'))).toEqual(['received', 'heard', 'sent']);
    expect(contents(bus.getMessages('b', 2))).toEqual(['heard', 'sent']);
    expect(bus.getMessages('b', 0)).toEqual([]);
    expect(bus.getAllMessages()[2]).toMatchObject({
      to: 'broadcast',
      type: 'notification',
      channel: 'general',
    });
  });

  it('lists the conversation of two agents without the messages of others', async () => {
    const bus = createBus();
    await post(bus, 'a', 'b', 'question');
    await post(bus, 'c', 'b', 'aside');
    await post(bus, 'a', 'c', 'elsewhere');
    await post(bus, 'b', 'a', 'answer');

    expect(contents(bus.getConversation('a', 'b'))).toEqual(['question', 'answer']);
  });

  it('delivers a message to its recipient until it unsubscribes', async () => {
    const bus = createBus();
    const b: string[] = [];
    const c: string[] = [];
    const stop = bus.subscribe('b', (m) => {
      b.push(m.content);
    });
    bus.subscribe('c', (m) => {
      c.push(m.content);
    });

    await post(bus, 'a', 'b', 'first');
    stop();
    await post(bus, 'a', 'b', 'second');

    expect(b).toEqual(['first']);
    expect(c).toEqual([]);
  });

  it('delivers a broadcast to everyone but its sender', async () => {
    const bus = createBus();
    const heard: string[] = [];
    for (const name of ['a', 'b', 'c']) bus.subscribe(name, () => void heard.push(name));

    await bus.broadcast('a', 'all');

    expect(heard).toEqual(['b', 'c']);
  });

  it('tells bus-wide listeners about every message', async () => {
    const bus = createBus();
    const seen: string[] = [];
    const stop = bus.onMessage((m) => {
      seen.push(m.content);
    });

    await post(bus, 'a', 'b', 'direct');
    await bus.broadcast('a', 'all');
    stop();
    await post(bus, 'a', 'b', 'late');

    expect(seen).toEqual(['direct', 'all']);
  });

  it('sends a message even when a subscriber or a listener throws or rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bus = createBus();
    const reached = vi.fn();
    bus.subscribe('b', () => {
      throw new Error('thrown');
    });
    bus.subscribe('b', (async () => {
      throw new Error('rejected');
    }) as () => void);
    bus.subscribe('b', reached);
    bus.onMessage(() => {
      throw new Error('listener');
    });

    await expect(post(bus, 'a', 'b')).resolves.toMatchObject({ content: 'hi' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(reached).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('tracks unread messages per agent', async () => {
    const bus = createBus();
    const direct = await post(bus, 'a', 'b', 'direct');
    await bus.broadcast('a', 'everyone');

    expect(contents(bus.getUnreadMessages('b'))).toEqual(['direct', 'everyone']);
    expect(contents(bus.getUnreadMessages('c'))).toEqual(['everyone']);
    expect(bus.getUnreadMessages('a')).toEqual([]);

    bus.markAsRead('b', [direct.id]);

    expect(contents(bus.getUnreadMessages('b'))).toEqual(['everyone']);
    expect(contents(bus.getUnreadMessages('c'))).toEqual(['everyone']);
  });

  it('refuses to send when it is disabled', async () => {
    const bus = createBus({ enabled: false });

    await expect(post(bus, 'a', 'b')).rejects.toThrow('Message bus is not enabled');
    expect(bus.getAllMessages()).toEqual([]);
  });

  it('refuses a message over maxMessageLength and takes one of that length', async () => {
    const bus = createBus({ maxMessageLength: 5 });

    await expect(post(bus, 'a', 'b', '123456')).rejects.toThrow(
      'Message exceeds max length of 5 characters'
    );
    await post(bus, 'a', 'b', '12345');

    expect(contents(bus.getAllMessages())).toEqual(['12345']);
  });

  it('refuses messages past maxTotalMessages, without using up a turn quota', async () => {
    const bus = createBus({ maxMessagesPerTurn: 1, maxTotalMessages: 1 });

    await post(bus, 'x', 'y', '1');
    await expect(post(bus, 'z', 'y', '2')).rejects.toThrow('Max total messages (1) reached');

    bus.clear();
    expect(bus.getAllMessages()).toEqual([]);
    await post(bus, 'z', 'y', '3');
  });

  it('counts the messages of a turn per agent and resets one agent or all of them', async () => {
    const bus = createBus({ maxMessagesPerTurn: 2 });
    for (const from of ['a', 'a', 'c', 'c']) await post(bus, from, 'b');
    await expect(post(bus, 'a', 'b')).rejects.toThrow('Agent a exceeded max messages per turn (2)');

    bus.resetTurnCounts('a');
    await post(bus, 'a', 'b');
    await expect(post(bus, 'c', 'b')).rejects.toThrow('exceeded max messages per turn');

    bus.resetTurnCounts();
    await post(bus, 'c', 'b');
  });
});
