import { describe, it, expect } from 'vitest';
import {
  defaultThreadKey,
  findConversation,
  legacyThreadKey,
  readConversations,
  rememberConversation,
} from '../thread-key';

const at = (channelId: string, topicId?: string, conversationId?: string) => ({
  channelId,
  ...(topicId && { topicId }),
  ...(conversationId && { conversationId }),
});

describe('thread keys', () => {
  it('keys a thread by channel type, conversation and user', () => {
    const from = { channelType: 'test', userId: 'u1' };
    expect(defaultThreadKey({ ...from, ...at('chat') })).toBe('test:chat:u1');
    expect(defaultThreadKey({ ...from, ...at('chat', '7') })).toBe('test:chat:7:u1');
    expect(defaultThreadKey({ ...from, ...at('post:x', '7', 'thread:root') })).toBe(
      'test:thread:root:u1'
    );
    expect(legacyThreadKey(from)).toBe('test:u1');
  });
});

describe('stored conversations', () => {
  it('moves the conversation written in to the front, and says when nothing changes', () => {
    const stored = [at('a'), at('b', '1'), at('b', '2')];
    expect(rememberConversation(stored, at('b', '2'))).toEqual([
      at('b', '2'),
      at('a'),
      at('b', '1'),
    ]);
    expect(rememberConversation(stored, at('c'))).toEqual([at('c'), ...stored]);
    expect(rememberConversation(stored, at('a'))).toBeNull();
  });

  it('keeps the latest post of a conversation the channel names', () => {
    const stored = [at('post:1', undefined, 'thread:root')];
    expect(rememberConversation(stored, at('post:2', undefined, 'thread:root'))).toEqual([
      at('post:2', undefined, 'thread:root'),
    ]);
    expect(rememberConversation(stored, at('post:1', undefined, 'thread:other'))).toEqual([
      at('post:1', undefined, 'thread:other'),
      ...stored,
    ]);
  });

  it('forgets the one used longest ago past 50', () => {
    const stored = Array.from({ length: 50 }, (_, i) => at(`c${i}`));
    expect(rememberConversation(stored, at('new'))).toEqual([at('new'), ...stored.slice(0, 49)]);
  });

  it('reads back what is a conversation and skips the rest', () => {
    const conversations = [
      at('a', '1', 'x'),
      { topicId: '1' },
      'a',
      null,
      { channelId: '' },
      at('b'),
    ];
    expect(readConversations({ conversations })).toEqual([at('a', '1', 'x'), at('b')]);
    expect(readConversations({ conversations: 'a' })).toEqual([]);
    expect(readConversations(undefined)).toEqual([]);
  });

  it('finds the most recent conversation of a chat', () => {
    const stored = [at('a'), at('b', '2'), at('b', '1')];
    expect(findConversation(stored, 'b')).toEqual(at('b', '2'));
    expect(findConversation(stored, 'c')).toBeUndefined();
  });
});
