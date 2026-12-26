import { describe, it, expect, expectTypeOf, vi } from 'vitest';
import type {
  AgentErrorEvent,
  ApprovalResolvedEvent,
  ChannelMessage,
  MessageHookEvent,
} from '@cogitator-ai/types';
import { createHookRegistry, type HookHandler, type HookName } from '../hooks';

const msg: ChannelMessage = {
  id: 'm1',
  channelType: 'telegram',
  channelId: 'c1',
  userId: 'u1',
  text: 'hello',
  raw: {},
};
const base: MessageHookEvent = { msg, threadId: 'telegram:u1' };

describe('HookRegistry', () => {
  it('waits for the handlers of a hook one after the other, in the order they came', async () => {
    const registry = createHookRegistry();
    const seen: unknown[] = [];
    registry.on('stream:started', async (event) => {
      await new Promise((resolve) => setImmediate(resolve));
      seen.push('first', event);
    });
    registry.on('stream:started', () => void seen.push('second'));
    registry.on('stream:finished', () => void seen.push('another hook'));

    await registry.emit('stream:started', base);

    expect(seen).toEqual(['first', base, 'second']);
  });

  it('goes on to the other handlers when one throws or rejects', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const registry = createHookRegistry();
    const last = vi.fn();
    registry.on('message:sent', () => {
      throw new Error('boom');
    });
    registry.on('message:sent', async () => {
      throw new Error('async boom');
    });
    registry.on('message:sent', last);

    await registry.emit('message:sent', { ...base, text: 'hi', messageId: '1' });

    expect(last).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it('calls a handler registered twice once, and never after off', async () => {
    const registry = createHookRegistry();
    const handler = vi.fn();
    registry.off('stream:started', handler);
    registry.on('stream:started', handler);
    registry.on('stream:started', handler);
    await registry.emit('stream:started', base);
    expect(handler).toHaveBeenCalledTimes(1);

    registry.off('stream:started', handler);
    await registry.emit('stream:started', base);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('types each handler with the payload of its hook, and takes untyped ones', async () => {
    const registry = createHookRegistry();
    const seen: unknown[] = [];
    registry.on('agent:error', (event) => {
      expectTypeOf(event).toEqualTypeOf<AgentErrorEvent>();
      seen.push(event.error.message);
    });
    registry.on('approval:resolved', (event) => {
      expectTypeOf(event).toEqualTypeOf<ApprovalResolvedEvent>();
    });
    const untyped: HookHandler = (event) => void seen.push(event);
    const hooks: HookName[] = ['stream:started', 'agent:after_run'];
    for (const hook of hooks) registry.on(hook, untyped);

    await registry.emit('agent:error', { ...base, error: new Error('run failed') });
    await registry.emit('stream:started', base);

    expect(seen).toEqual(['run failed', base]);
  });
});
