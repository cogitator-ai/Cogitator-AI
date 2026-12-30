import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StreamBuffer } from '../stream-buffer';
import { adaptMarkdown } from '../formatters/markdown';
import type { Channel, StreamConfig } from '@cogitator-ai/types';

function createChannel(options: { draft?: boolean } = {}) {
  const messages = new Map<string, string>();
  const channel = {
    type: 'test',
    start: vi.fn(),
    stop: vi.fn(),
    onMessage: vi.fn(),
    sendText: vi.fn<Channel['sendText']>(async (_chat, text) => {
      const id = `m${messages.size + 1}`;
      messages.set(id, text);
      return id;
    }),
    editText: vi.fn<Channel['editText']>(async (_chat, id, text) => {
      messages.set(id, text);
    }),
    deleteMessage: vi.fn(async (_chat: string, id: string) => {
      messages.delete(id);
    }),
    sendFile: vi.fn(),
    sendTyping: vi.fn(),
  };
  const sendDraft = vi.fn<NonNullable<Channel['sendDraft']>>(async () => {});
  return {
    ...channel,
    ...(options.draft && { sendDraft }),
    drafts: sendDraft,
    shown: () => [...messages.values()],
  };
}

const EVERY_100MS = { flushInterval: 100, minChunkSize: 1 };
const ONLY_ON_FINISH = { flushInterval: 1_000_000, minChunkSize: 1 };

describe('StreamBuffer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the first text as a message and later text as edits of it', async () => {
    const channel = createChannel();
    const buffer = new StreamBuffer(channel, 'ch1', EVERY_100MS);

    buffer.start();
    buffer.append('Hello');
    await vi.advanceTimersByTimeAsync(99);
    expect(channel.sendText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(channel.sendText).toHaveBeenCalledWith('ch1', 'Hello', {
      replyTo: undefined,
      format: 'markdown',
    });

    buffer.append(' wor');
    await vi.advanceTimersByTimeAsync(100);
    expect(channel.editText).toHaveBeenLastCalledWith('ch1', 'm1', 'Hello wor');

    buffer.append('ld');
    expect(await buffer.finish()).toBe('m1');
    expect(channel.shown()).toEqual(['Hello world']);
    expect(channel.sendText).toHaveBeenCalledTimes(1);
  });

  it('does not edit a message whose text did not change', async () => {
    const channel = createChannel();
    const buffer = new StreamBuffer(channel, 'ch1', EVERY_100MS);

    buffer.start();
    buffer.append('Hello');
    await vi.advanceTimersByTimeAsync(300);
    await buffer.finish();

    expect(channel.sendText).toHaveBeenCalledTimes(1);
    expect(channel.editText).not.toHaveBeenCalled();
  });

  it('holds text shorter than minChunkSize until finish', async () => {
    const channel = createChannel();
    const buffer = new StreamBuffer(channel, 'ch1', { flushInterval: 100, minChunkSize: 10 });

    buffer.start();
    buffer.append('Short');
    await vi.advanceTimersByTimeAsync(300);
    expect(channel.sendText).not.toHaveBeenCalled();

    await buffer.finish();
    expect(channel.shown()).toEqual(['Short']);
  });

  it('holds only the first message until it has minInitialChars, and finish does not wait', async () => {
    const channel = createChannel();
    const config = { ...EVERY_100MS, minInitialChars: 5 };
    const buffer = new StreamBuffer(channel, 'ch1', config);

    buffer.start();
    buffer.append('Hey');
    await vi.advanceTimersByTimeAsync(100);
    expect(channel.sendText).not.toHaveBeenCalled();
    buffer.append(' you');
    await vi.advanceTimersByTimeAsync(100);
    expect(channel.shown()).toEqual(['Hey you']);
    await buffer.finish();

    const short = new StreamBuffer(channel, 'ch1', config);
    short.append('Ok');
    await short.finish();
    expect(channel.shown()).toEqual(['Hey you', 'Ok']);
  });

  it('sends nothing after abort, not even text appended later', async () => {
    const channel = createChannel();
    const buffer = new StreamBuffer(channel, 'ch1', EVERY_100MS);

    buffer.start();
    buffer.append('Hello');
    await buffer.abort();
    buffer.append(' again');
    await vi.advanceTimersByTimeAsync(1000);

    expect(channel.sendText).not.toHaveBeenCalled();
  });

  it('sends nothing and names no message when it finishes empty', async () => {
    const channel = createChannel();
    const buffer = new StreamBuffer(channel, 'ch1', EVERY_100MS);

    expect(await buffer.finish()).toBe('');
    expect(channel.sendText).not.toHaveBeenCalled();
    expect(buffer.getMessageIds()).toEqual([]);
  });

  it('formats every outgoing text while deduplicating on raw text', async () => {
    const channel = createChannel();
    const buffer = new StreamBuffer(channel, 'c', EVERY_100MS, undefined, false, (text) =>
      text.toUpperCase()
    );

    buffer.start();
    buffer.append('hello');
    await vi.advanceTimersByTimeAsync(200);
    expect(channel.shown()).toEqual(['HELLO']);
    expect(channel.editText).not.toHaveBeenCalled();
    buffer.append(' world');
    await buffer.finish();

    expect(channel.shown()).toEqual(['HELLO WORLD']);
  });

  describe('rate of updates', () => {
    it('waits flushInterval after a slow call ends before the next one', async () => {
      const channel = createChannel();
      const edits: number[] = [];
      channel.sendText.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return 'm1';
      });
      channel.editText.mockImplementation(async () => {
        edits.push(Date.now());
      });
      const buffer = new StreamBuffer(channel, 'ch1', EVERY_100MS);
      const started = Date.now();

      buffer.start();
      for (let i = 0; i < 6; i++) {
        buffer.append('more ');
        await vi.advanceTimersByTimeAsync(100);
      }
      await buffer.abort();

      expect(channel.sendText).toHaveBeenCalledTimes(1);
      expect(edits.map((at) => at - started)).toEqual([450, 550]);
    });

    it('waits for the call in flight before it finishes with the complete text', async () => {
      const channel = createChannel();
      let delivered = () => {};
      channel.sendText.mockImplementation(
        () =>
          new Promise((resolve) => {
            delivered = () => resolve('m1');
          })
      );
      const buffer = new StreamBuffer(channel, 'ch1', EVERY_100MS);

      buffer.start();
      buffer.append('Hello');
      await vi.advanceTimersByTimeAsync(100);
      buffer.append(' world');
      const finished = buffer.finish();
      await vi.advanceTimersByTimeAsync(100);
      expect(channel.editText).not.toHaveBeenCalled();
      delivered();

      expect(await finished).toBe('m1');
      expect(channel.sendText).toHaveBeenCalledTimes(1);
      expect(channel.editText.mock.calls).toEqual([['ch1', 'm1', 'Hello world']]);
    });
  });

  it('checks for new text once per interval while there is nothing to send', async () => {
    const buffer = new StreamBuffer(createChannel(), 'ch1', {
      flushInterval: 100,
      minChunkSize: 5,
    });
    buffer.start();
    buffer.append('Hello');
    await vi.advanceTimersByTimeAsync(100);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await vi.advanceTimersByTimeAsync(1000);
    expect(timers).toHaveBeenCalledTimes(10);
    timers.mockRestore();
    await buffer.finish();
  });

  describe('failed deliveries', () => {
    it('sends the text again after a failed first message', async () => {
      const channel = createChannel();
      channel.sendText.mockRejectedValueOnce(new Error('429'));
      const buffer = new StreamBuffer(channel, 'ch1', EVERY_100MS);

      buffer.start();
      buffer.append('Hello');
      await vi.advanceTimersByTimeAsync(200);

      expect(channel.shown()).toEqual(['Hello']);
      await buffer.finish();
      expect(channel.sendText).toHaveBeenCalledTimes(2);
    });

    it('catches up with the complete text after a failed edit', async () => {
      const channel = createChannel();
      channel.editText.mockRejectedValueOnce(new Error('429'));
      const buffer = new StreamBuffer(channel, 'ch1', EVERY_100MS);

      buffer.start();
      buffer.append('Hello');
      await vi.advanceTimersByTimeAsync(100);
      buffer.append(' world');
      await vi.advanceTimersByTimeAsync(100);
      await buffer.finish();

      expect(channel.shown()).toEqual(['Hello world']);
    });

    it('splits by the length of the formatted text, which can be longer than what was written', async () => {
      const channel = createChannel();
      const escape = (text: string) => text.replace(/</g, '&lt;');
      const buffer = new StreamBuffer(
        channel,
        'c',
        { ...ONLY_ON_FINISH, maxMessageChars: 12 },
        undefined,
        false,
        escape
      );

      for (const token of ['ab ', '<<<', ' cd', ' <<', '< ', 'ef', '<<<<<<<']) buffer.append(token);
      await buffer.finish();

      const shown = channel.shown();
      for (const text of shown) expect(text.length).toBeLessThanOrEqual(12);
      expect(shown.join('').replace(/\s/g, '')).toBe(escape('ab<<<cd<<<ef<<<<<<<'));
    });

    it.each([
      ['when it finishes', async (buffer: StreamBuffer) => void (await buffer.finish())],
      ['in an edit', () => vi.advanceTimersByTimeAsync(100).then(() => undefined)],
      [
        'before a new message',
        async (buffer: StreamBuffer) => {
          buffer.forceNewMessage();
          await buffer.finish();
        },
      ],
    ])('measures again %s what a closed code fence made longer', async (_name, send) => {
      const channel = createChannel();
      const slack = (text: string) => adaptMarkdown(text, 'slack');
      const buffer = new StreamBuffer(
        channel,
        'c',
        { ...EVERY_100MS, maxMessageChars: 4000 },
        undefined,
        false,
        slack
      );

      buffer.start();
      buffer.append(`\`\`\`\n${'**&**'.repeat(500)}`);
      buffer.append('\n```');
      await send(buffer);

      expect(channel.shown().join('').match(/&amp;/g)).toHaveLength(500);
      for (const text of channel.shown()) expect(text.length).toBeLessThanOrEqual(4000);
    });

    it('sends a full message again that failed, before the text after it', async () => {
      const channel = createChannel();
      channel.sendText.mockRejectedValueOnce(new Error('429'));
      const buffer = new StreamBuffer(
        channel,
        'c',
        { ...ONLY_ON_FINISH, maxMessageChars: 6 },
        'orig'
      );

      buffer.append('aaaa bbbb cccc');
      await buffer.finish();

      expect(channel.shown()).toEqual(['aaaa', 'bbbb', 'cccc']);
      expect(channel.sendText.mock.calls.map(([, , options]) => options?.replyTo)).toEqual([
        'orig',
        'orig',
        undefined,
        undefined,
      ]);
    });

    it.each([
      ['being sent', 0],
      ['sent again after it failed', 1],
    ])('loses no text split off while the message before it is %s', async (_name, failures) => {
      const channel = createChannel();
      const send = channel.sendText.getMockImplementation()!;
      let release = () => {};
      for (let i = 0; i < failures; i++) channel.sendText.mockRejectedValueOnce(new Error('429'));
      channel.sendText.mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => (release = resolve));
        return send(...args);
      });
      const buffer = new StreamBuffer(channel, 'c', { ...EVERY_100MS, maxMessageChars: 10 });

      buffer.start();
      buffer.append('0123456789hello');
      await vi.advanceTimersByTimeAsync(100);
      buffer.append('WorldMoreData');
      release();
      await buffer.finish();

      expect(channel.shown()).toEqual(['0123456789', 'helloWorld', 'MoreData']);
    });

    it('throws from finish when a full message was never delivered, sending nothing after it', async () => {
      const channel = createChannel();
      channel.sendText.mockImplementation(async (_chat, text) => {
        if (text === 'bbbb') throw new Error('network down');
        return text;
      });
      const buffer = new StreamBuffer(channel, 'c', { ...ONLY_ON_FINISH, maxMessageChars: 6 });

      buffer.append('aaaa bbbb cccc');
      await expect(buffer.finish()).rejects.toThrow('network down');
      expect(buffer.getMessageIds()).toEqual(['aaaa']);
    });

    it('throws from finish when the final text was not delivered', async () => {
      const channel = createChannel();
      channel.sendText.mockRejectedValueOnce(new Error('network down'));
      const buffer = new StreamBuffer(channel, 'c', ONLY_ON_FINISH);

      buffer.append('hello');
      await expect(buffer.finish()).rejects.toThrow('network down');
    });
  });

  describe('drafts', () => {
    const drafting = (channel: Channel, config: StreamConfig = EVERY_100MS, replyTo?: string) =>
      new StreamBuffer(channel, 'ch1', config, replyTo, true);

    it('streams into one draft and sends only the finished text as a message', async () => {
      const channel = createChannel({ draft: true });
      const buffer = drafting(channel, EVERY_100MS, 'q1');

      buffer.start();
      buffer.append('Hi');
      await vi.advanceTimersByTimeAsync(100);
      buffer.append(' there');
      await vi.advanceTimersByTimeAsync(100);
      expect(channel.sendText).not.toHaveBeenCalled();
      await buffer.finish();

      expect(buffer.draftId).toBeGreaterThan(0);
      expect(channel.drafts.mock.calls).toEqual([
        ['ch1', buffer.draftId, 'Hi', { format: 'markdown' }],
        ['ch1', buffer.draftId, 'Hi there', { format: 'markdown' }],
      ]);
      expect(channel.sendText.mock.calls).toEqual([
        ['ch1', 'Hi there', { replyTo: 'q1', format: 'markdown' }],
      ]);
      expect(channel.editText).not.toHaveBeenCalled();
    });

    it('streams by editing a message once a draft fails', async () => {
      const channel = createChannel({ draft: true });
      channel.drafts.mockRejectedValueOnce(new Error('draft not supported'));
      const buffer = drafting(channel);

      buffer.start();
      buffer.append('Hello');
      await vi.advanceTimersByTimeAsync(100);
      buffer.append(' world');
      await vi.advanceTimersByTimeAsync(100);
      expect(channel.shown()).toEqual(['Hello world']);
      expect(buffer.draftId).toBeNull();
      buffer.append('!');
      await buffer.finish();

      expect(channel.shown()).toEqual(['Hello world!']);
      expect(channel.drafts).toHaveBeenCalledTimes(1);
    });

    it('streams by editing a message when the channel has no drafts', async () => {
      const channel = createChannel();
      const buffer = drafting(channel);

      buffer.start();
      buffer.append('Hello');
      await vi.advanceTimersByTimeAsync(100);

      expect(buffer.draftId).toBeNull();
      expect(channel.shown()).toEqual(['Hello']);
      await buffer.abort();
    });

    it('sends text past the limit as real messages', async () => {
      const channel = createChannel({ draft: true });
      const buffer = drafting(channel, { ...ONLY_ON_FINISH, maxMessageChars: 10 });

      buffer.append('alpha beta gamma delta');
      await buffer.finish();

      expect(channel.shown()).toEqual(['alpha beta', 'gamma', 'delta']);
    });
  });

  describe('several messages', () => {
    it('starts a new message on forceNewMessage and never sends the old text again', async () => {
      const channel = createChannel();
      const buffer = new StreamBuffer(channel, 'ch1', EVERY_100MS);

      buffer.start();
      buffer.append('First');
      await vi.advanceTimersByTimeAsync(100);
      buffer.append(' part');
      buffer.forceNewMessage();
      buffer.append('Second');
      await vi.advanceTimersByTimeAsync(100);
      await buffer.finish();

      expect(channel.shown()).toEqual(['First part', 'Second']);
      expect(buffer.getMessageIds()).toEqual(['m1', 'm2']);
    });

    it('keeps the id of a message whose send ends after the next one was started', async () => {
      const channel = createChannel();
      channel.sendText.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return 'late';
      });
      const buffer = new StreamBuffer(channel, 'ch1', EVERY_100MS);

      buffer.start();
      buffer.append('First');
      await vi.advanceTimersByTimeAsync(100);
      buffer.forceNewMessage();
      buffer.append('Second');
      await vi.advanceTimersByTimeAsync(1000);
      await buffer.finish();

      expect(buffer.getMessageIds()).toEqual(['late', 'm1']);
      expect(channel.shown()).toEqual(['Second']);
      expect(channel.editText).not.toHaveBeenCalled();
    });

    it('splits past the limit without losing text, editing what was already shown', async () => {
      const channel = createChannel();
      const buffer = new StreamBuffer(channel, 'ch1', { ...EVERY_100MS, maxMessageChars: 10 });

      buffer.start();
      buffer.append('Short');
      await vi.advanceTimersByTimeAsync(100);
      buffer.append(' and now exceeding the limit heavily');
      await buffer.finish();

      expect(channel.shown()).toEqual(['Short and', 'now', 'exceeding', 'the limit', 'heavily']);
      expect(channel.editText).toHaveBeenCalledWith('ch1', 'm1', 'Short and');
    });

    it.each([
      [
        'a line end in the second half of the limit',
        'one two\nthree four',
        ['one two', 'three four'],
      ],
      ['a space before an early line end', 'a\nbcd efghijk', ['a\nbcd', 'efghijk']],
      ['an early line end when there is no space', 'ab\ncdefghijkl', ['ab', 'cdefghijkl']],
      ['the limit when the text has no break', 'abcdefghijklmno', ['abcdefghij', 'klmno']],
    ])('splits at %s', async (_name, text, expected) => {
      const channel = createChannel();
      const buffer = new StreamBuffer(channel, 'c', { ...ONLY_ON_FINISH, maxMessageChars: 10 });

      buffer.append(text);
      await buffer.finish();

      expect(channel.shown()).toEqual(expected);
    });

    it('quotes the question only in the first message', async () => {
      const channel = createChannel();
      const buffer = new StreamBuffer(
        channel,
        'c',
        { ...ONLY_ON_FINISH, maxMessageChars: 6 },
        'orig'
      );

      buffer.append('aaaa bbbb cccc');
      await buffer.finish();

      expect(channel.sendText.mock.calls.map(([, , options]) => options?.replyTo)).toEqual([
        'orig',
        undefined,
        undefined,
      ]);
    });
  });

  describe('abort', () => {
    it.each([
      [true, []],
      [false, ['First', 'Second']],
    ])('with deleteOnAbort %s leaves %j in the chat', async (deleteOnAbort, left) => {
      const channel = createChannel();
      const buffer = new StreamBuffer(channel, 'ch1', { ...EVERY_100MS, deleteOnAbort });

      buffer.start();
      buffer.append('First');
      await vi.advanceTimersByTimeAsync(100);
      buffer.forceNewMessage();
      buffer.append('Second');
      await vi.advanceTimersByTimeAsync(100);
      await buffer.abort();

      expect(channel.shown()).toEqual(left);
    });

    it('deletes the other messages when one cannot be deleted', async () => {
      const channel = createChannel();
      channel.deleteMessage.mockRejectedValueOnce(new Error('too old'));
      const buffer = new StreamBuffer(channel, 'ch1', { ...EVERY_100MS, deleteOnAbort: true });

      buffer.start();
      buffer.append('First');
      buffer.forceNewMessage();
      buffer.append('Second');
      await vi.advanceTimersByTimeAsync(100);
      await buffer.abort();

      expect(channel.shown()).toEqual(['First']);
    });
  });

  it('streams into the topic and marks the draft as one that can be stopped', async () => {
    const channel = createChannel({ draft: true });
    const buffer = new StreamBuffer(channel, 'c', EVERY_100MS, undefined, true, undefined, {
      topicId: '7',
      canStop: true,
    });

    buffer.start();
    buffer.append('Hello');
    await vi.advanceTimersByTimeAsync(100);
    await buffer.finish();

    expect(channel.drafts.mock.calls[0]?.[3]).toEqual({
      format: 'markdown',
      topicId: '7',
      canStop: true,
    });
    expect(channel.sendText.mock.calls[0]?.[2]).toMatchObject({ topicId: '7' });
  });
});
