import { vi } from 'vitest';
import type { Channel, ChannelMessage, MiddlewareContext } from '@cogitator-ai/types';

function chatMessage(overrides: Partial<ChannelMessage>): ChannelMessage {
  return {
    id: 'msg_1',
    channelType: 'telegram',
    channelId: 'ch_1',
    userId: 'user_1',
    text: 'Hello',
    raw: {},
    ...overrides,
  };
}

/** Puts one message through a middleware: what it replied, and whether the message went on */
export async function pass(
  middleware: {
    handle(msg: ChannelMessage, ctx: MiddlewareContext, next: () => Promise<void>): Promise<void>;
  },
  overrides: Partial<ChannelMessage> = {}
): Promise<{ passed: boolean; replies: string[] }> {
  const replies: string[] = [];
  const msg = chatMessage(overrides);
  const channel: Channel = {
    type: msg.channelType,
    start: vi.fn(),
    stop: vi.fn(),
    onMessage: vi.fn(),
    sendText: async (_channelId, text) => {
      replies.push(text);
      return `sent_${replies.length}`;
    },
    editText: vi.fn(),
    sendFile: vi.fn(),
    sendTyping: vi.fn(),
  };
  const store = new Map<string, unknown>();
  let passed = false;
  await middleware.handle(
    msg,
    {
      threadId: 'thread_1',
      user: { id: msg.userId, channelType: msg.channelType },
      channel,
      set: (key, value) => void store.set(key, value),
      get: <T>(key: string) => store.get(key) as T | undefined,
    },
    async () => {
      passed = true;
    }
  );
  return { passed, replies };
}

/** The pairing code a reply shows to a user who is not approved yet */
export function pairingCode(replies: readonly string[]): string {
  return /`(?:\/pair )?(\S+)`/.exec(replies.at(-1) ?? '')?.[1] ?? '';
}
