import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChannelMessage } from '@cogitator-ai/types';

type Listener = (event: Record<string, unknown>) => Promise<void>;

const state = vi.hoisted(() => ({
  apps: [] as Array<{
    config: Record<string, unknown>;
    handler: Listener | null;
    mentionHandler: Listener | null;
    client: Record<string, Record<string, ReturnType<typeof import('vitest').vi.fn>>>;
  }>,
}));

vi.mock('@slack/bolt', () => {
  class App {
    handler: Listener | null = null;
    mentionHandler: Listener | null = null;
    client = {
      chat: {
        postMessage: vi.fn().mockResolvedValue({ ts: '200.1' }),
        update: vi.fn().mockResolvedValue({}),
        delete: vi.fn().mockResolvedValue({}),
      },
      files: { uploadV2: vi.fn().mockResolvedValue({}) },
      reactions: { add: vi.fn().mockResolvedValue({}) },
      users: { info: vi.fn().mockResolvedValue({ user: { real_name: 'Ann Lee' } }) },
    };
    constructor(readonly config: Record<string, unknown>) {
      state.apps.push(this);
    }
    message(h: Listener) {
      this.handler = h;
    }
    event(name: string, h: Listener) {
      if (name === 'app_mention') this.mentionHandler = h;
    }
    async start() {}
    async stop() {}
  }
  return { App };
});

const { SlackChannel } = await import('../channels/slack');
const { StreamBuffer } = await import('../stream-buffer');
const { adaptMarkdown, getPlatformLimit } = await import('../formatters/markdown');

describe('SlackChannel', () => {
  beforeEach(() => {
    state.apps.length = 0;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function started(options: { mentionOnly?: boolean; appToken?: string } = {}) {
    const channel = new SlackChannel({ token: 'xoxb', signingSecret: 's', ...options });
    const handler = vi.fn().mockResolvedValue(undefined);
    channel.onMessage(handler);
    await channel.start();
    return { channel, handler, app: state.apps[0] };
  }

  it('sets groupId for channel messages but not for DMs, and resolves names', async () => {
    const { handler, app } = await started();

    await app.handler!({
      message: { ts: '1.1', channel: 'C1', channel_type: 'channel', user: 'U1', text: 'hey' },
    });
    await app.handler!({
      message: { ts: '1.2', channel: 'D1', channel_type: 'im', user: 'U1', text: 'dm' },
    });

    const [inChannel, inDm] = handler.mock.calls.map((c) => c[0] as ChannelMessage);
    expect(inChannel.groupId).toBe('C1');
    expect(inChannel.userName).toBe('Ann Lee');
    expect(inDm.groupId).toBeUndefined();
    expect(app.client.users.info).toHaveBeenCalledTimes(1);
  });

  it('answers an @mention delivered as app_mention, without the mention in the text', async () => {
    const { handler, app } = await started();

    await app.mentionHandler!({
      event: { ts: '7.1', channel: 'C1', user: 'U1', text: '<@B0T> what is up?' },
      context: { botUserId: 'B0T' },
    });

    const msg = handler.mock.calls[0][0] as ChannelMessage;
    expect(msg.text).toBe('what is up?');
    expect(msg.groupId).toBe('C1');
  });

  it('handles a mention once when it arrives as both message and app_mention', async () => {
    const { handler, app } = await started();
    const event = { ts: '8.1', channel: 'C1', user: 'U1', text: '<@B0T> hi' };

    await app.handler!({
      message: { ...event, channel_type: 'channel' },
      context: { botUserId: 'B0T' },
    });
    await app.mentionHandler!({ event, context: { botUserId: 'B0T' } });

    expect(handler).toHaveBeenCalledTimes(1);
    expect((handler.mock.calls[0][0] as ChannelMessage).text).toBe('hi');
  });

  it('with mentionOnly answers channel messages only when mentioned, and DMs always', async () => {
    const { handler, app } = await started({ mentionOnly: true });
    const context = { botUserId: 'B0T' };

    await app.handler!({
      message: { ts: '9.1', channel: 'C1', channel_type: 'channel', user: 'U1', text: 'chatter' },
      context,
    });
    await app.handler!({
      message: {
        ts: '9.2',
        channel: 'C1',
        channel_type: 'channel',
        user: 'U1',
        text: '<@B0T> hey',
      },
      context,
    });
    await app.handler!({
      message: { ts: '9.3', channel: 'D1', channel_type: 'im', user: 'U1', text: 'dm' },
      context,
    });

    expect(handler.mock.calls.map((c) => (c[0] as ChannelMessage).text)).toEqual(['hey', 'dm']);
  });

  it('checks requests with the signing secret, and uses Socket Mode only with an app token', async () => {
    await started({ appToken: 'xapp-1' });
    await started();

    expect(state.apps.map((app) => app.config)).toEqual([
      { token: 'xoxb', signingSecret: 's', socketMode: true, appToken: 'xapp-1' },
      { token: 'xoxb', signingSecret: 's' },
    ]);
  });

  it('replies into the thread root for thread messages', async () => {
    const { channel, app } = await started();
    await app.handler!({
      message: { ts: '5.5', thread_ts: '5.0', channel: 'C1', user: 'U1', text: 'in thread' },
    });

    await channel.sendText('C1', 'answer', { replyTo: '5.5' });

    expect(app.client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ thread_ts: '5.0' })
    );
  });

  it('names the Slack thread of a channel message as its topic, and none in DMs', async () => {
    const { handler, app } = await started();

    await app.handler!({
      message: { ts: '5.0', channel: 'C1', channel_type: 'channel', user: 'U1', text: 'start' },
    });
    await app.handler!({
      message: { ts: '5.5', thread_ts: '5.0', channel: 'C1', user: 'U1', text: 'in thread' },
    });
    await app.handler!({
      message: {
        ts: '6.0',
        thread_ts: '1.0',
        channel: 'D1',
        channel_type: 'im',
        user: 'U1',
        text: 'dm',
      },
    });

    const [root, reply, dm] = handler.mock.calls.map((c) => c[0] as ChannelMessage);
    expect(root.topicId).toBe('5.0');
    expect(reply).toMatchObject({ topicId: '5.0', replyTo: '5.0' });
    expect(dm.topicId).toBeUndefined();
  });

  it('posts into the thread its topic names when it replies to no message', async () => {
    const { channel, app } = await started();

    await channel.sendText('C1', 'reminder', { topicId: '5.0' });

    expect(app.client.chat.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'C1', thread_ts: '5.0' })
    );
  });

  it('answers a message once when Slack delivers it again', async () => {
    const { handler, app } = await started();
    const message = { ts: '4.1', channel: 'C1', channel_type: 'channel', user: 'U1', text: 'hi' };
    await app.handler!({ message });
    await app.handler!({ message });
    await app.handler!({ message: { ...message, channel: 'C2' } });
    expect(handler.mock.calls.map((c) => (c[0] as ChannelMessage).channelId)).toEqual(['C1', 'C2']);
  });

  it('answers in the thread its own message went to', async () => {
    const { channel, app } = await started();
    const own = await channel.sendText('C1', 'which one?', { topicId: '5.0' });
    await channel.sendText('C1', 'the first', { replyTo: own });
    await channel.sendText('C1', 'to nobody');

    expect(app.client.chat.postMessage.mock.calls.map(([sent]) => sent)).toEqual([
      { channel: 'C1', text: 'which one?', thread_ts: '5.0' },
      { channel: 'C1', text: 'the first', thread_ts: '5.0' },
      { channel: 'C1', text: 'to nobody' },
    ]);
  });

  it('edits, deletes and uploads until it is stopped, then refuses', async () => {
    const { channel, app } = await started();
    await channel.editText('C1', '5.0', 'new text');
    await channel.deleteMessage('C1', '5.0');
    const file = { type: 'file', mimeType: 'text/plain', filename: 'a.txt' } as const;
    await channel.sendFile('C1', { ...file, buffer: new Uint8Array([65]) });
    expect(app.client.chat.update).toHaveBeenCalledWith({
      channel: 'C1',
      ts: '5.0',
      text: 'new text',
    });
    expect(app.client.chat.delete).toHaveBeenCalledWith({ channel: 'C1', ts: '5.0' });
    expect(app.client.files.uploadV2).toHaveBeenCalledWith({
      channel_id: 'C1',
      filename: 'a.txt',
      file: Buffer.from('A'),
    });

    await channel.stop();
    await expect(channel.sendText('C1', 'x')).rejects.toThrow('not started');
  });

  it('streams an answer longer than Slack lets a message be edited to into several messages', async () => {
    const { channel, app } = await started();
    let sent = 0;
    app.client.chat.postMessage.mockImplementation(async () => ({ ts: `300.${++sent}` }));
    app.client.chat.update.mockImplementation(async ({ text }: { text: string }) => {
      if (text.length > 4000) throw new Error('msg_too_long');
      return {};
    });
    const answer = Array.from({ length: 700 }, (_, i) => `if (a${i} < b) x &= 1;`).join('\n');
    const buffer = new StreamBuffer(
      channel,
      'C1',
      { flushInterval: 1, minChunkSize: 1, maxMessageChars: getPlatformLimit('slack') },
      undefined,
      false,
      (text) => adaptMarkdown(text, 'slack')
    );

    buffer.start();
    for (let at = 0; at < answer.length; at += 400) {
      buffer.append(answer.slice(at, at + 400));
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await buffer.finish();

    const shown = new Map<string, string>();
    app.client.chat.postMessage.mock.calls.forEach(([{ text }], i) =>
      shown.set(`300.${i + 1}`, text as string)
    );
    for (const [{ ts, text }] of app.client.chat.update.mock.calls) shown.set(ts, text);
    const texts = [...shown.values()];
    expect(texts.length).toBeGreaterThan(1);
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(4000);
    expect(texts.join('\n').replace(/\s+/g, ' ')).toBe(
      adaptMarkdown(answer, 'slack').replace(/\s+/g, ' ')
    );
  });

  it('fails to send when Slack returns no timestamp', async () => {
    const { channel, app } = await started();
    app.client.chat.postMessage.mockResolvedValueOnce({});
    await expect(channel.sendText('C1', 'x')).rejects.toThrow('timestamp');
  });

  it('delivers the text when a file cannot be downloaded or a name not be read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', async () => new Response('<html>Sign in</html>', { status: 403 }));
    const { handler, app } = await started();
    app.client.users.info.mockRejectedValueOnce(new Error('missing_scope'));

    await app.handler!({
      message: {
        ts: '3',
        channel: 'C',
        user: 'U',
        subtype: 'file_share',
        text: 'see this',
        files: [{ url_private: 'https://files/a.png', mimetype: 'image/png' }, {}],
      },
    });

    const msg = handler.mock.calls[0][0] as ChannelMessage;
    expect(msg.text).toBe('see this');
    expect(msg).not.toHaveProperty('attachments');
    expect(msg).not.toHaveProperty('userName');
    log.mockRestore();
  });

  it('ignores bot messages and edits but accepts file shares', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(2)) })
    );
    const { handler, app } = await started();

    await app.handler!({ message: { ts: '1', channel: 'C', bot_id: 'B', user: 'UB', text: 'x' } });
    await app.handler!({
      message: { ts: '2', channel: 'C', user: 'U', subtype: 'message_changed', text: 'x' },
    });
    await app.handler!({
      message: {
        ts: '3',
        channel: 'C',
        user: 'U',
        subtype: 'file_share',
        text: '',
        files: [{ url_private: 'https://files/a.png', mimetype: 'image/png', name: 'a.png' }],
      },
    });

    expect(handler).toHaveBeenCalledTimes(1);
    const msg = handler.mock.calls[0][0] as ChannelMessage;
    expect(msg.attachments?.[0]).toEqual(
      expect.objectContaining({ type: 'image', mimeType: 'image/png', filename: 'a.png' })
    );
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1]).toEqual({
      headers: { Authorization: 'Bearer xoxb' },
    });
  });

  it('downloads URL attachments before uploading', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)) })
    );
    const { channel, app } = await started();

    await channel.sendFile('C1', {
      type: 'file',
      mimeType: 'application/pdf',
      url: 'https://x/a.pdf',
    });

    expect(app.client.files.uploadV2).toHaveBeenCalledWith({
      channel_id: 'C1',
      filename: 'file',
      file: Buffer.alloc(4),
    });

    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 404 } as Response);
    const file = { type: 'file', mimeType: 'application/pdf' } as const;
    await expect(channel.sendFile('C1', { ...file, url: 'https://x/b.pdf' })).rejects.toThrow(
      '404'
    );
    await expect(channel.sendFile('C1', file)).rejects.toThrow('buffer or a url');
    expect(app.client.files.uploadV2).toHaveBeenCalledTimes(1);
  });

  it('maps status emojis to Slack reaction names', async () => {
    const { channel, app } = await started();
    await channel.setReaction('C1', '1.1', '\u{1F44D}');
    await channel.setReaction('C1', '1.1', ':party_parrot:');
    expect(app.client.reactions.add.mock.calls.map(([added]) => added)).toEqual([
      { channel: 'C1', timestamp: '1.1', name: '+1' },
      { channel: 'C1', timestamp: '1.1', name: 'party_parrot' },
    ]);
  });
});
