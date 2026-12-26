import { describe, it, expect, afterEach, vi } from 'vitest';
import type { SwarmEvent } from '@cogitator-ai/types';
import {
  SwarmEventEmitterImpl,
  type QueryableSwarmEventEmitter,
} from '../communication/event-emitter';
import { RedisSwarmEventEmitter } from '../communication/redis-event-emitter';
import { asRedis, FakeRedisServer } from './distributed/__mocks__/fake-redis';

type EmitterFactory = (maxEvents?: number) => QueryableSwarmEventEmitter;

const inMemory: EmitterFactory = (maxEvents) => new SwarmEventEmitterImpl(maxEvents);
const redis: EmitterFactory = (maxEvents) =>
  new RedisSwarmEventEmitter({
    redis: asRedis(new FakeRedisServer().client()),
    swarmId: 's',
    maxEvents,
  });

describe.each([
  ['SwarmEventEmitterImpl', inMemory],
  ['RedisSwarmEventEmitter', redis],
])('%s', (_name, createEmitter) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function recorder() {
    const events: SwarmEvent[] = [];
    return { events, handler: (event: SwarmEvent) => void events.push(event) };
  }

  const types = (events: SwarmEvent[]) => events.map((e) => e.type);

  it('calls the handlers of an event at once, with its data, agent and time', () => {
    const emitter = createEmitter();
    const { events, handler } = recorder();
    const before = Date.now();
    emitter.on('agent:start', handler);

    emitter.emit('agent:start', { input: 'x' }, 'writer');
    emitter.emit('agent:complete');

    expect(events).toEqual([
      {
        type: 'agent:start',
        data: { input: 'x' },
        agentName: 'writer',
        timestamp: expect.any(Number),
      },
    ]);
    expect(events[0].timestamp).toBeGreaterThanOrEqual(before);
  });

  it('gives a wildcard handler every event', () => {
    const emitter = createEmitter();
    const { events, handler } = recorder();
    emitter.on('*', handler);

    emitter.emit('swarm:start');
    emitter.emit('debate:turn');

    expect(types(events)).toEqual(['swarm:start', 'debate:turn']);
  });

  it('removes a handler with off, with what on returned, and after once', () => {
    const emitter = createEmitter();
    const { events, handler } = recorder();
    const kept = vi.fn();
    emitter.on('swarm:paused', kept);
    emitter.once('swarm:paused', handler);
    emitter.on('swarm:resumed', handler);
    const stop = emitter.on('swarm:reset', handler);

    for (let i = 0; i < 2; i++) {
      emitter.emit('swarm:paused');
      emitter.emit('swarm:resumed');
      emitter.emit('swarm:reset');
      emitter.off('swarm:resumed', handler);
      stop();
    }

    expect(types(events)).toEqual(['swarm:paused', 'swarm:resumed', 'swarm:reset']);
    expect(kept).toHaveBeenCalledTimes(2);
  });

  it('removes all handlers of one event, or of every event', () => {
    const emitter = createEmitter();
    const { events, handler } = recorder();
    emitter.on('swarm:paused', handler);
    emitter.on('swarm:resumed', handler);
    emitter.on('*', handler);

    emitter.removeAllListeners('swarm:paused');
    emitter.emit('swarm:paused');
    emitter.emit('swarm:resumed');
    expect(types(events)).toEqual(['swarm:paused', 'swarm:resumed', 'swarm:resumed']);

    emitter.removeAllListeners();
    emitter.emit('swarm:resumed');
    expect(events).toHaveLength(3);
  });

  it('goes on to the next handler after one throws or rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const emitter = createEmitter();
    const after = vi.fn();
    const fail = () => {
      throw new Error('bad handler');
    };
    emitter.on('swarm:start', fail);
    emitter.once('swarm:start', fail);
    emitter.on('swarm:start', async () => fail());
    emitter.on('swarm:start', after);
    emitter.on('*', fail);
    emitter.on('*', after);

    emitter.emit('swarm:start');
    await new Promise((resolve) => setImmediate(resolve));

    expect(after).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it('keeps the latest maxEvents events, to read by type and by agent', () => {
    const emitter = createEmitter(3);
    emitter.emit('swarm:start');
    emitter.emit('agent:start', {}, 'a');
    emitter.emit('agent:start', {}, 'b');
    emitter.emit('agent:complete', {}, 'a');

    expect(types(emitter.getEvents())).toEqual(['agent:start', 'agent:start', 'agent:complete']);
    expect(emitter.getEventsByType('agent:start').map((e) => e.agentName)).toEqual(['a', 'b']);
    expect(types(emitter.getEventsByAgent('a'))).toEqual(['agent:start', 'agent:complete']);

    emitter.getEvents().pop();
    expect(emitter.getEvents()).toHaveLength(3);

    emitter.clearEvents();
    expect(emitter.getEvents()).toEqual([]);
  });
});
