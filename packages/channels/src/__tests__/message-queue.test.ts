import { describe, it, expect, vi } from 'vitest';
import type { ChannelMessage, QueueMode } from '@cogitator-ai/types';
import { MessageQueue, type MessageProcessing } from '../message-queue';

function makeMsg(text: string, overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    id: text,
    channelType: 'test',
    channelId: 'c1',
    userId: 'u1',
    text,
    raw: {},
    ...overrides,
  };
}

/**
 * A queue whose processor holds each message until the test ends it. A run ends by itself when
 * its signal aborts, unless `ignoresAbort`
 */
function heldQueue(mode: QueueMode, options: { ignoresAbort?: boolean } = {}) {
  const calls: { msg: ChannelMessage; signal?: AbortSignal; processing?: MessageProcessing }[] = [];
  const ends = new Map<string, (result: boolean | Error) => void>();
  const rejected = vi.fn();
  const queue = new MessageQueue(
    mode,
    (msg, signal, processing) => {
      calls.push({ msg, signal, processing });
      return new Promise<boolean>((resolve, reject) => {
        ends.set(msg.text, (result) =>
          result instanceof Error ? reject(result) : resolve(result)
        );
        if (options.ignoresAbort) return;
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
    rejected
  );
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return {
    queue,
    calls,
    rejected,
    started: () => calls.map((call) => call.msg.text),
    push: (text: string, thread = 't', overrides: Partial<ChannelMessage> = {}) =>
      queue.push(makeMsg(text, overrides), thread),
    end: async (text: string, result: boolean | Error = true) => {
      ends.get(text)?.(result);
      await settle();
    },
  };
}

describe('MessageQueue', () => {
  it('parallel runs every message of a thread at once and tells which failed', async () => {
    const { push, started, end } = heldQueue('parallel');
    const results = ['a', 'b', 'c'].map((text) => push(text));

    expect(started()).toEqual(['a', 'b', 'c']);
    await end('a');
    await end('b', new Error('model down'));
    await end('c', false);
    expect(await Promise.all(results)).toEqual([true, false, false]);
  });

  it.each(['sequential', 'enqueue'] as const)(
    '%s runs the messages of a thread one after the other, going on after a failure',
    async (mode) => {
      const { push, started, end } = heldQueue(mode);
      const results = [push('a'), push('b'), push('c'), push('elsewhere', 'other')];
      expect(started()).toEqual(['a', 'elsewhere']);

      await end('a', new Error('model down'));
      expect(await results[0]).toBe(false);
      expect(started()).toEqual(['a', 'elsewhere', 'b']);
      await end('b', false);
      await end('c');
      await end('elsewhere');

      expect(started()).toEqual(['a', 'elsewhere', 'b', 'c']);
      expect(await Promise.all(results)).toEqual([false, false, true, true]);
    }
  );

  it('collect answers what waited as one message per topic, each with its own result', async () => {
    const { push, calls, end } = heldQueue('collect');
    const first = push('first', 't', { topicId: '7' });
    const waiting = [
      push('in 7', 't', { topicId: '7', replyTo: '41' }),
      push('in 9', 't', { topicId: '9' }),
      push('in 7 again', 't', { topicId: '7' }),
    ];
    await end('first');
    await end('in 7\nin 7 again', new Error('model down'));
    await end('in 9');

    expect(calls.map(({ msg }) => [msg.text, msg.topicId, msg.replyTo])).toEqual([
      ['first', '7', undefined],
      ['in 7\nin 7 again', '7', '41'],
      ['in 9', '9', undefined],
    ]);
    expect(await first).toBe(true);
    expect(await Promise.all(waiting)).toEqual([false, true, false]);
  });

  describe('interrupt', () => {
    it('stops the run going on, which counts as not handled even when it ends well', async () => {
      const { push, calls, started, end } = heldQueue('interrupt', { ignoresAbort: true });
      const old = push('old');
      expect(calls[0]?.signal?.aborted).toBe(false);
      const latest = push('new');

      expect(calls[0]?.signal?.aborted).toBe(true);
      expect(started()).toEqual(['old', 'new']);
      await end('old');
      expect(await old).toBe(false);

      const newest = push('newest');
      expect(calls[1]?.signal?.aborted).toBe(true);
      await end('new');
      await end('newest');
      expect(await latest).toBe(false);
      expect(await newest).toBe(true);
    });

    it('leaves a failed run not handled', async () => {
      const { push, end } = heldQueue('interrupt');
      const failed = push('a');
      await end('a', new Error('model down'));
      expect(await failed).toBe(false);
    });
  });

  it('reject refuses a message while its thread is busy and tells the listener', async () => {
    const { queue, push, rejected, started, end } = heldQueue('reject');
    const first = push('a');
    expect(queue.refuses('t')).toBe(true);
    expect(queue.refuses('u')).toBe(false);

    expect(await push('b')).toBe(false);
    expect(rejected.mock.calls).toEqual([[expect.objectContaining({ text: 'b' }), 't']]);
    const other = push('c', 'u');
    await end('a');
    await end('c');
    expect(await Promise.all([first, other])).toEqual([true, true]);

    const later = push('d');
    await end('d');
    expect(await later).toBe(true);
    expect(started()).toEqual(['a', 'c', 'd']);
  });

  describe('rollback', () => {
    it('waits until the stopped run ended, then names it in rollbackOf', async () => {
      const { push, calls, started, end } = heldQueue('rollback', { ignoresAbort: true });
      const first = push('a');
      await end('');
      const second = push('b');
      await end('');
      expect(calls[0]?.signal?.aborted).toBe(true);
      expect(started()).toEqual(['a']);

      await end('a');
      expect(await first).toBe(false);
      expect(started()).toEqual(['a', 'b']);
      expect(calls[1]?.processing?.rollbackOf).toBe(calls[0]?.signal);
      await end('b');
      expect(await second).toBe(true);
    });

    it('skips a message stopped before it ran and rolls back to the run before it', async () => {
      const { push, calls, started, end } = heldQueue('rollback');
      const first = push('a');
      await end('');
      const second = push('b');
      const third = push('c');
      expect(await Promise.all([first, second])).toEqual([false, false]);
      await end('c');

      expect(started()).toEqual(['a', 'c']);
      expect(calls[1]?.processing?.rollbackOf).toBe(calls[0]?.signal);
      expect(await third).toBe(true);
    });

    it('names nothing when the run before it finished, and leaves a failed run not handled', async () => {
      const { push, calls, end } = heldQueue('rollback');
      const first = push('a');
      await end('');
      await end('a');
      expect(await first).toBe(true);
      const second = push('b');
      await end('');
      await end('b', new Error('model down'));

      expect(calls[1]?.processing?.rollbackOf).toBeUndefined();
      expect(await second).toBe(false);
    });
  });

  it('dispose drops the messages waiting and lets the one running end', async () => {
    const { queue, push, started, end } = heldQueue('sequential');
    const running = push('running');
    const waiting = push('waiting');
    queue.dispose();
    expect(await waiting).toBe(false);
    await end('running');

    expect(await running).toBe(true);
    expect(started()).toEqual(['running']);
  });

  it.each(['interrupt', 'rollback'] as const)(
    'dispose stops the run of a %s queue',
    async (mode) => {
      const { queue, push } = heldQueue(mode);
      const running = push('running');
      await new Promise((resolve) => setImmediate(resolve));
      queue.dispose();
      expect(await running).toBe(false);
    }
  );

  it.each(['sequential', 'collect', 'interrupt', 'reject', 'rollback'] as const)(
    'keeps nothing of a thread once it is idle in %s mode',
    async (mode) => {
      const queue = new MessageQueue(mode, async () => true);
      await Promise.all([queue.push(makeMsg('a'), 't1'), queue.push(makeMsg('b'), 't2')]);
      await new Promise((resolve) => setImmediate(resolve));
      const { threads } = queue as unknown as { threads: Map<string, unknown> };
      expect(threads.size).toBe(0);
    }
  );
});
