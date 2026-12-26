import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChannelMessage, DebounceConfig } from '@cogitator-ai/types';
import { InboundDebouncer } from '../inbound-debounce';

function makeMsg(overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    id: 'm1',
    channelType: 'telegram',
    channelId: 'ch1',
    userId: 'user1',
    userName: 'Alice',
    text: 'hello',
    raw: {},
    ...overrides,
  };
}

describe('InboundDebouncer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function debounce(config: Partial<DebounceConfig> = {}) {
    const flushed: { merged: ChannelMessage; originals: ChannelMessage[] }[] = [];
    const debouncer = new InboundDebouncer(
      { enabled: true, delayMs: 500, ...config },
      async (merged, originals) => {
        flushed.push({ merged, originals });
      }
    );
    return { debouncer, flushed, texts: () => flushed.map(({ merged }) => merged.text) };
  }

  it('merges messages until the user pauses for the whole delay', () => {
    const { debouncer, texts } = debounce();
    debouncer.enqueue(makeMsg({ text: 'one' }));
    vi.advanceTimersByTime(400);
    debouncer.enqueue(makeMsg({ text: 'two' }));
    vi.advanceTimersByTime(499);
    expect(texts()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(texts()).toEqual(['one\ntwo']);

    debouncer.enqueue(makeMsg({ text: 'three' }));
    vi.advanceTimersByTime(500);
    expect(texts()).toEqual(['one\ntwo', 'three']);
  });

  it('keeps users, chats, topics and channels apart', () => {
    const { debouncer, texts } = debounce();
    const from: Partial<ChannelMessage>[] = [
      {},
      { userId: 'user2' },
      { channelId: 'ch2' },
      { topicId: '7' },
      { channelType: 'discord' },
    ];
    for (const place of from) debouncer.enqueue(makeMsg({ ...place, text: 'a' }));
    for (const place of from) debouncer.enqueue(makeMsg({ ...place, text: 'b' }));
    vi.advanceTimersByTime(500);
    expect(texts()).toEqual(from.map(() => 'a\nb'));
  });

  it('keeps what an answer needs when it merges, and hands the originals on', () => {
    const { debouncer, flushed } = debounce();
    const place = { topicId: '7', conversationId: 'thread:root', groupId: 'g1' };
    const originals = [
      makeMsg({
        ...place,
        id: 'm1',
        text: 'photo',
        attachments: [{ type: 'image', mimeType: 'image/jpeg' }],
      }),
      makeMsg({ ...place, id: 'm2', text: 'as I said', replyTo: '41' }),
      makeMsg({
        ...place,
        id: 'm3',
        text: 'voice',
        replyTo: '42',
        raw: { last: true },
        attachments: [{ type: 'audio', mimeType: 'audio/ogg' }],
      }),
    ];
    for (const msg of originals) debouncer.enqueue(msg);
    vi.advanceTimersByTime(500);

    expect(flushed).toEqual([
      {
        merged: {
          ...place,
          id: 'm1',
          channelType: 'telegram',
          channelId: 'ch1',
          userId: 'user1',
          userName: 'Alice',
          text: 'photo\nas I said\nvoice',
          replyTo: '41',
          raw: { last: true },
          attachments: [
            { type: 'image', mimeType: 'image/jpeg' },
            { type: 'audio', mimeType: 'audio/ogg' },
          ],
        },
        originals,
      },
    ]);
  });

  it('adds no fields the merged messages do not have', () => {
    const { debouncer, flushed } = debounce();
    debouncer.enqueue(makeMsg());
    debouncer.enqueue(makeMsg());
    vi.advanceTimersByTime(500);
    for (const key of ['topicId', 'conversationId', 'replyTo', 'attachments']) {
      expect(flushed[0]?.merged).not.toHaveProperty(key);
    }
  });

  it('passes a single message on as it is', () => {
    const { debouncer, flushed } = debounce();
    const msg = makeMsg({ topicId: '7', replyTo: '41' });
    debouncer.enqueue(msg);
    vi.advanceTimersByTime(500);
    expect(flushed[0]?.merged).toBe(msg);
  });

  it('waits as long as its channel says, 1500 ms when nothing does', () => {
    const { debouncer, texts } = debounce({ delayMs: undefined, byChannel: { discord: 300 } });
    debouncer.enqueue(makeMsg({ text: 'slow' }));
    debouncer.enqueue(makeMsg({ channelType: 'discord', text: 'fast' }));
    vi.advanceTimersByTime(300);
    expect(texts()).toEqual(['fast']);
    vi.advanceTimersByTime(1199);
    expect(texts()).toEqual(['fast']);
    vi.advanceTimersByTime(1);
    expect(texts()).toEqual(['fast', 'slow']);
  });

  it('flushAll hands on everything held, once', async () => {
    const { debouncer, texts } = debounce();
    debouncer.enqueue(makeMsg({ userId: 'a', text: 'x' }));
    debouncer.enqueue(makeMsg({ userId: 'b', text: 'y' }));
    await debouncer.flushAll();
    expect(texts()).toEqual(['x', 'y']);
    vi.advanceTimersByTime(1000);
    expect(texts()).toEqual(['x', 'y']);
  });

  it('hands nothing on after dispose', () => {
    const { debouncer, texts } = debounce();
    debouncer.enqueue(makeMsg());
    debouncer.dispose();
    vi.advanceTimersByTime(1000);
    expect(texts()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
