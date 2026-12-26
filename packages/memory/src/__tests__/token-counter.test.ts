import { describe, it, expect } from 'vitest';
import type { MemoryEntry, Message, ToolCall } from '@cogitator-ai/types';
import {
  countEntryTokens,
  countMessageTokens,
  countMessagesTokens,
  countTokens,
  countToolCallsTokens,
  truncateToTokens,
} from '../token-counter';

const calls: ToolCall[] = [{ id: 'c1', name: 'search_docs', arguments: { query: 'refund' } }];

describe('token estimates', () => {
  it.each([
    ['', 0],
    ['Hell', 1],
    ['Hello', 2],
    ['Привет', 2],
  ])('counts a token per started four characters of %j', (text, tokens) => {
    expect(countTokens(text)).toBe(tokens);
  });

  it('counts an overhead of 4 per message', () => {
    const messages: Message[] = [
      { role: 'system', content: '' },
      { role: 'user', content: 'Hello' },
    ];

    expect(countMessagesTokens(messages)).toBe(4 + 6);
  });

  it('counts the name and the arguments of a tool call, and its overhead of 8', () => {
    expect(countToolCallsTokens(calls)).toBe(8 + 3 + 5);
    expect(countToolCallsTokens([...calls, ...calls])).toBe(32);
    const message = { role: 'assistant', content: 'Hello', toolCalls: calls } as Message;
    expect(countMessageTokens(message)).toBe(6 + 16);
  });

  it('counts images at their upper price, low detail ones at 85', () => {
    const url = 'https://x.test/a.png';
    const priced = (...content: Extract<Message['content'], unknown[]>) =>
      countMessageTokens({ role: 'user', content }) - 4;

    expect(priced({ type: 'image_url', image_url: { url } })).toBe(1600);
    expect(priced({ type: 'image_url', image_url: { url, detail: 'low' } })).toBe(85);
    expect(
      priced(
        { type: 'text', text: 'Hello' },
        { type: 'image_base64', image_base64: { data: 'aGk=', media_type: 'image/png' } }
      )
    ).toBe(1602);
  });

  it('takes the larger of the stored count of an entry and its own estimate', () => {
    const entry: MemoryEntry = {
      id: 'e',
      threadId: 't',
      message: { role: 'assistant', content: 'Hello' },
      toolCalls: calls,
      tokenCount: 1,
      createdAt: new Date(0),
    };

    expect(countEntryTokens(entry)).toBe(22);
    expect(countEntryTokens({ ...entry, tokenCount: 500 })).toBe(500);
    const inMessage = { ...entry.message, toolCalls: calls } as Message;
    expect(countEntryTokens({ ...entry, message: inMessage })).toBe(22);
  });
});

describe('truncateToTokens', () => {
  it.each([
    ['Hello world', 3, 'Hello world'],
    ['Hello world', 2, 'Hello wo'],
    ['Hi', 0, ''],
  ])('cuts %j to %i tokens', (text, limit, expected) => {
    expect(truncateToTokens(text, limit)).toBe(expected);
  });
});
