import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChannelMessage } from '@cogitator-ai/types';

interface FakeMessage {
  id: string;
  content: string;
  edit: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  react: ReturnType<typeof vi.fn>;
}

const state = vi.hoisted(() => ({
  clients: [] as Array<{
    options: Record<string, unknown>;
    destroyed: boolean;
    emit: (event: string, ...args: unknown[]) => void;
  }>,
  messages: new Map<string, FakeMessage>(),
  sent: [] as Record<string, unknown>[],
  loginError: undefined as Error | undefined,
  nextId: 0,
}));

vi.mock('discord.js', () => {
  const textChannel = {
    id: 'chan',
    isTextBased: () => true,
    sendTyping: vi.fn().mockResolvedValue(undefined),
    send: vi.fn(async (opts: { content?: string }) => {
      state.sent.push(opts);
      const id = `d${++state.nextId}`;
      const message: FakeMessage = {
        id,
        content: opts.content ?? '',
        edit: vi.fn(async (content: string) => {
          message.content = content;
        }),
        delete: vi.fn(async () => {
          state.messages.delete(id);
        }),
        react: vi.fn().mockResolvedValue(undefined),
      };
      state.messages.set(id, message);
      return message;
    }),
    messages: {
      fetch: vi.fn(async (id: string) => {
        const found = state.messages.get(id);
        if (!found) throw new Error('Unknown Message');
        return found;
      }),
    },
  };

  class Client {
    user = { id: 'BOT' };
    channels = { fetch: vi.fn().mockResolvedValue(textChannel) };
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    constructor(public options: Record<string, unknown>) {
      state.clients.push(this);
    }
    on(event: string, cb: (...args: unknown[]) => void) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), cb]);
    }
    once(event: string, cb: (...args: unknown[]) => void) {
      this.on(event, cb);
    }
    emit(event: string, ...args: unknown[]) {
      for (const cb of this.listeners.get(event) ?? []) cb(...args);
    }
    destroyed = false;
    async login() {
      if (state.loginError) throw state.loginError;
      setTimeout(() => this.emit('clientReady'), 0);
    }
    async destroy() {
      this.destroyed = true;
    }
  }

  return {
    Client,
    GatewayIntentBits: { Guilds: 1, GuildMessages: 2, DirectMessages: 4, MessageContent: 8 },
    Partials: { Channel: 1 },
    Events: { ClientReady: 'clientReady' },
  };
});

const { DiscordChannel } = await import('../channels/discord');

function incoming(overrides: Record<string, unknown> = {}) {
  return {
    id: 'in1',
    content: 'hello',
    author: { id: 'u1', bot: false, username: 'ann', displayName: 'Ann' },
    channel: { id: 'chan' },
    guild: { id: 'g1' },
    ...overrides,
  };
}

describe('DiscordChannel', () => {
  beforeEach(() => {
    state.clients.length = 0;
    state.messages.clear();
    state.sent.length = 0;
    state.loginError = undefined;
    state.nextId = 0;
  });

  it('enables DM partials and waits for ready', async () => {
    const channel = new DiscordChannel({ token: 't' });
    await channel.start();
    expect(state.clients[0].options.partials).toEqual([1]);
  });

  it('mentionOnly accepts nickname mentions and strips them', async () => {
    const channel = new DiscordChannel({ token: 't', mentionOnly: true });
    const handler = vi.fn().mockResolvedValue(undefined);
    channel.onMessage(handler);
    await channel.start();

    state.clients[0].emit('messageCreate', incoming({ content: 'no mention' }));
    state.clients[0].emit('messageCreate', incoming({ content: '<@!BOT> ping' }));
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));

    expect((handler.mock.calls[0][0] as ChannelMessage).text).toBe('ping');
  });

  it('takes no messages of bots, its own among them, and none that are empty', async () => {
    const channel = new DiscordChannel({ token: 't' });
    const handler = vi.fn().mockResolvedValue(undefined);
    channel.onMessage(handler);
    await channel.start();
    const { emit } = state.clients[0];
    const say = (overrides: Record<string, unknown>) =>
      emit.call(state.clients[0], 'messageCreate', incoming(overrides));

    say({ author: { id: 'BOT', bot: true, username: 'me' } });
    say({ content: '<@BOT>' });
    say({ content: 'a reply', reference: { messageId: 'd7' } });
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toMatchObject({
      id: 'in1',
      channelId: 'chan',
      userId: 'u1',
      userName: 'Ann',
      groupId: 'g1',
      text: 'a reply',
      replyTo: 'd7',
    });
  });

  it('can start again after a failed login', async () => {
    const channel = new DiscordChannel({ token: 'bad' });
    state.loginError = new Error('TokenInvalid');
    await expect(channel.start()).rejects.toThrow('TokenInvalid');
    expect(state.clients[0].destroyed).toBe(true);

    state.loginError = undefined;
    await channel.start();
    expect(state.clients).toHaveLength(2);
    await channel.stop();
    expect(state.clients[1].destroyed).toBe(true);
    await expect(channel.sendText('chan', 'x')).rejects.toThrow('not started');
  });

  it('quotes the message it answers in the first part of a long answer only', async () => {
    const channel = new DiscordChannel({ token: 't' });
    await channel.start();
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    await channel.sendText('chan', lines.join('\n'), { replyTo: 'in1' });

    expect(state.sent.map((message) => message.reply)).toEqual([
      { messageReference: 'in1', failIfNotExists: false },
      undefined,
    ]);
    expect(
      state.sent
        .map((message) => message.content)
        .join('\n')
        .split('\n')
    ).toEqual(lines);
  });

  it('maps attachments and allows attachment-only messages', async () => {
    const channel = new DiscordChannel({ token: 't' });
    const handler = vi.fn().mockResolvedValue(undefined);
    channel.onMessage(handler);
    await channel.start();

    const attachments = new Map([
      ['a', { url: 'https://cdn/v.ogg', name: 'voice.ogg', contentType: 'audio/ogg' }],
    ]);
    state.clients[0].emit('messageCreate', incoming({ content: '', guild: null, attachments }));
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());

    const msg = handler.mock.calls[0][0] as ChannelMessage;
    expect(msg.groupId).toBeUndefined();
    expect(msg.attachments).toEqual([
      { type: 'audio', url: 'https://cdn/v.ogg', mimeType: 'audio/ogg', filename: 'voice.ogg' },
    ]);
  });

  it('sendText returns the first message id and editText updates continuations in place', async () => {
    const channel = new DiscordChannel({ token: 't' });
    await channel.start();

    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const id = await channel.sendText('chan', long);
    expect(id).toBe('d1');
    const sentAfterSend = state.nextId;
    expect(sentAfterSend).toBeGreaterThan(1);

    await channel.editText('chan', id, `${long}\nmore`);
    await channel.editText('chan', id, `${long}\nmore and more`);
    expect(state.nextId).toBe(sentAfterSend);
    const shown = () => [...state.messages.values()].map((message) => message.content).join('\n');
    expect(shown()).toBe(`${long}\nmore and more`);

    await channel.editText('chan', id, `${long}\n${long}`);
    expect(state.nextId).toBeGreaterThan(sentAfterSend);
    expect(shown()).toBe(`${long}\n${long}`);

    await channel.editText('chan', id, 'short now');
    expect(state.messages.size).toBe(1);
    expect(state.messages.get('d1')?.content).toBe('short now');
  });

  it('deleteMessage removes continuation messages too', async () => {
    const channel = new DiscordChannel({ token: 't' });
    await channel.start();
    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const id = await channel.sendText('chan', long);

    await channel.deleteMessage('chan', id);

    expect(state.messages.size).toBe(0);
  });

  it('sendFile accepts buffers and rejects empty attachments', async () => {
    const channel = new DiscordChannel({ token: 't' });
    await channel.start();
    await channel.sendFile('chan', {
      type: 'file',
      mimeType: 'text/plain',
      buffer: new Uint8Array([65]),
      filename: 'a.txt',
    });
    expect(state.sent).toEqual([{ files: [{ attachment: Buffer.from('A'), name: 'a.txt' }] }]);
    await expect(channel.sendFile('chan', { type: 'file', mimeType: 'x' })).rejects.toThrow(
      'buffer or a url'
    );
  });
});
