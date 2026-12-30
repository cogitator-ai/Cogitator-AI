import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChannelMessage } from '@cogitator-ai/types';
import { defaultThreadKey } from '../thread-key';

type Listener = (payload: unknown) => void;

const state = vi.hoisted(() => ({
  sockets: [] as Array<{
    listeners: Map<string, Listener>;
    sendMessage: ReturnType<typeof import('vitest').vi.fn>;
    end: ReturnType<typeof import('vitest').vi.fn>;
    opts: Record<string, unknown>;
  }>,
}));

vi.mock('@whiskeysockets/baileys', async (importOriginal) => {
  const { normalizeMessageContent } =
    await importOriginal<typeof import('@whiskeysockets/baileys')>();
  const makeSocket = (opts: Record<string, unknown>) => {
    const listeners = new Map<string, Listener>();
    const socket = {
      opts,
      listeners,
      ev: { on: (event: string, cb: Listener) => listeners.set(event, cb) },
      sendMessage: vi.fn().mockResolvedValue({ key: { id: 'out1' } }),
      sendPresenceUpdate: vi.fn().mockResolvedValue(undefined),
      end: vi.fn(() => {
        listeners.get('connection.update')?.({
          connection: 'close',
          lastDisconnect: { error: { output: { statusCode: 428 } } },
        });
      }),
    };
    state.sockets.push(socket);
    return socket;
  };
  return {
    default: makeSocket,
    useMultiFileAuthState: vi.fn().mockResolvedValue({ state: {}, saveCreds: vi.fn() }),
    DisconnectReason: { loggedOut: 401 },
    downloadMediaMessage: vi.fn().mockResolvedValue(Buffer.from('img')),
    normalizeMessageContent,
  };
});

const { WhatsAppChannel } = await import('../channels/whatsapp');
const baileys = await import('@whiskeysockets/baileys');

function upsert(socketIndex: number, message: Record<string, unknown>, type = 'notify') {
  state.sockets[socketIndex].listeners.get('messages.upsert')!({ type, messages: [message] });
}

function connection(socketIndex: number, update: Record<string, unknown>) {
  state.sockets[socketIndex].listeners.get('connection.update')!(update);
}

const closed = (statusCode: number) => ({
  connection: 'close',
  lastDisconnect: { error: { output: { statusCode } } },
});

describe('WhatsAppChannel', () => {
  beforeEach(() => {
    state.sockets.length = 0;
  });

  it('does not pass the deprecated printQRInTerminal option and forwards QR codes', async () => {
    const qrCallback = vi.fn();
    const channel = new WhatsAppChannel({ qrCallback });
    await channel.start();

    expect(state.sockets[0].opts).not.toHaveProperty('printQRInTerminal');
    state.sockets[0].listeners.get('connection.update')!({ qr: 'QR-DATA' });
    await vi.waitFor(() => expect(qrCallback).toHaveBeenCalledWith('QR-DATA'));
  });

  it('saves its login whenever WhatsApp renews it, so a restart needs no new QR code', async () => {
    const saveCreds = vi.fn().mockResolvedValue(undefined);
    vi.mocked(baileys.useMultiFileAuthState).mockResolvedValueOnce({
      state: {},
      saveCreds,
    } as never);
    const channel = new WhatsAppChannel({ printQr: false, sessionPath: '/sessions/wa' });
    await channel.start();
    expect(baileys.useMultiFileAuthState).toHaveBeenLastCalledWith('/sessions/wa');
    expect(saveCreds).not.toHaveBeenCalled();

    state.sockets[0].listeners.get('creds.update')?.({});
    expect(saveCreds).toHaveBeenCalledTimes(1);
    await channel.stop();
  });

  describe('when the connection closes', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function connected() {
      const channel = new WhatsAppChannel({ printQr: false });
      await channel.start();
      return channel;
    }

    it('connects again, waiting twice as long each time until it is open', async () => {
      const channel = await connected();
      for (const [index, delay] of [1000, 2000, 4000].entries()) {
        connection(index, closed(500));
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(state.sockets).toHaveLength(index + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(state.sockets).toHaveLength(index + 2);
      }

      connection(3, { connection: 'open' });
      connection(3, closed(500));
      await vi.advanceTimersByTimeAsync(1000);
      expect(state.sockets).toHaveLength(5);
      await channel.sendText('1@s.whatsapp.net', 'back');
      expect(state.sockets[4].sendMessage).toHaveBeenCalledTimes(1);
      await channel.stop();
    });

    it('tries again when it cannot connect, waiting longer', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const channel = await connected();
      vi.mocked(baileys.useMultiFileAuthState).mockRejectedValueOnce(new Error('EMFILE'));
      connection(0, closed(500));
      await vi.advanceTimersByTimeAsync(1000);
      expect(log).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1999);
      expect(state.sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.sockets).toHaveLength(2);
      await channel.stop();
      log.mockRestore();
    });

    it('opens no connection when it is stopped while it reads its login', async () => {
      const channel = await connected();
      let read = () => {};
      vi.mocked(baileys.useMultiFileAuthState).mockReturnValueOnce(
        new Promise((resolve) => {
          read = () => resolve({ state: {}, saveCreds: vi.fn() } as never);
        })
      );
      connection(0, closed(500));
      await vi.advanceTimersByTimeAsync(1000);
      await channel.stop();
      await channel.start();
      expect(state.sockets).toHaveLength(2);
      read();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(state.sockets).toHaveLength(2);
      await channel.stop();
    });

    it('waits at most a minute', async () => {
      const channel = await connected();
      for (let index = 0; index < 12; index++) {
        connection(index, closed(500));
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect(state.sockets).toHaveLength(13);
      await channel.stop();
    });

    it('stays closed after a logout, a stop, and a stop while it waits', async () => {
      await connected();
      connection(0, closed(401));

      await (await connected()).stop();
      expect(state.sockets[1].end).toHaveBeenCalledTimes(1);

      const waiting = await connected();
      connection(2, closed(500));
      await waiting.stop();

      await vi.advanceTimersByTimeAsync(120_000);
      expect(state.sockets).toHaveLength(3);
      await expect(waiting.sendText('1@s.whatsapp.net', 'x')).rejects.toThrow('not connected');
    });

    it('keeps its connection through other updates, and the close of one it already replaced', async () => {
      const channel = await connected();
      connection(0, closed(500));
      await vi.advanceTimersByTimeAsync(1000);
      connection(0, closed(500));
      connection(1, { connection: 'connecting' });
      connection(1, { receivedPendingNotifications: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(state.sockets).toHaveLength(2);
      await channel.stop();
    });
  });

  it('answers only new messages of others that say something', async () => {
    const channel = new WhatsAppChannel({ printQr: false });
    const handler = vi.fn().mockResolvedValue(undefined);
    channel.onMessage(handler);
    await channel.start();
    const from = { remoteJid: '1@s.whatsapp.net' };
    const text = { conversation: 'hi' };

    upsert(0, { key: { ...from, id: 'old' }, message: text }, 'append');
    upsert(0, { key: { ...from, id: 'own', fromMe: true }, message: text });
    upsert(0, { key: { ...from, id: 'deleted' }, message: null });
    upsert(0, { key: { ...from, id: 'empty' }, message: {} });
    upsert(0, { key: from, message: text });
    upsert(0, { key: { ...from, id: 'new' }, message: { extendedTextMessage: { text: 'hi' } } });
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));

    expect(handler.mock.calls.map(([msg]) => (msg as ChannelMessage).id)).toEqual(['new']);
    expect(handler.mock.calls[0][0]).toMatchObject({ text: 'hi', userName: '1' });
  });

  it('delivers the caption when the media cannot be downloaded', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(baileys.downloadMediaMessage).mockRejectedValueOnce(new Error('gone'));
    const channel = new WhatsAppChannel({ printQr: false });
    const handler = vi.fn().mockResolvedValue(undefined);
    channel.onMessage(handler);
    await channel.start();
    upsert(0, {
      key: { remoteJid: '1@s.whatsapp.net', id: 'm1' },
      message: { documentMessage: { caption: 'the report' } },
    });
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());

    expect(handler.mock.calls[0][0]).toMatchObject({ text: 'the report' });
    expect(handler.mock.calls[0][0]).not.toHaveProperty('attachments');
    log.mockRestore();
  });

  it('identifies users by phone number when Baileys 7 addresses them by LID', async () => {
    const channel = new WhatsAppChannel({ printQr: false });
    const handler = vi.fn().mockResolvedValue(undefined);
    channel.onMessage(handler);
    await channel.start();

    upsert(0, {
      key: { remoteJid: '9001@lid', remoteJidAlt: '79990001122@s.whatsapp.net', id: 'd1' },
      message: { conversation: 'hi' },
    });
    upsert(0, {
      key: {
        remoteJid: '123@g.us',
        id: 'g1',
        participant: '9002@lid',
        participantAlt: '79990003344@s.whatsapp.net',
      },
      message: { conversation: 'hello group' },
    });
    upsert(0, {
      key: { remoteJid: '9003@lid', id: 'd2' },
      message: { conversation: 'no phone shared' },
    });
    upsert(0, {
      key: { remoteJid: '79990001122@s.whatsapp.net', id: 'd3' },
      message: { conversation: 'by phone' },
    });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(4));

    const [direct, group, hidden, byPhone] = handler.mock.calls.map(
      ([msg]) => msg as ChannelMessage
    );
    expect(direct).toMatchObject({
      userId: '79990001122',
      channelId: '9001@lid',
      conversationId: '79990001122@s.whatsapp.net',
    });
    expect(group).toMatchObject({ userId: '79990003344', channelId: '123@g.us' });
    expect(group.conversationId).toBeUndefined();
    expect(hidden).toMatchObject({ userId: '9003', channelId: '9003@lid' });
    expect(hidden.conversationId).toBeUndefined();
    expect(byPhone).toMatchObject({
      userId: '79990001122',
      channelId: '79990001122@s.whatsapp.net',
    });
    expect(byPhone.conversationId).toBeUndefined();
    expect(defaultThreadKey(direct)).toBe(defaultThreadKey(byPhone));
  });

  it('extracts captions and media attachments', async () => {
    const channel = new WhatsAppChannel({ printQr: false });
    const handler = vi.fn().mockResolvedValue(undefined);
    channel.onMessage(handler);
    await channel.start();

    upsert(0, {
      key: { remoteJid: '123@g.us', id: 'm1', participant: '555@s.whatsapp.net' },
      pushName: 'Ann',
      message: { imageMessage: { caption: 'look', mimetype: 'image/jpeg' } },
    });
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());

    const msg = handler.mock.calls[0][0] as ChannelMessage;
    expect(msg).toEqual(
      expect.objectContaining({ text: 'look', userId: '555', groupId: '123@g.us', userName: 'Ann' })
    );
    expect(msg.attachments?.[0]).toEqual(
      expect.objectContaining({ type: 'image', mimeType: 'image/jpeg' })
    );
  });

  it.each([
    [
      'a text in a chat with disappearing messages',
      { ephemeralMessage: { message: { extendedTextMessage: { text: 'hi' } } } },
      { text: 'hi' },
    ],
    [
      'a document sent with a caption',
      {
        documentWithCaptionMessage: {
          message: {
            documentMessage: {
              caption: 'the report',
              mimetype: 'application/pdf',
              fileName: 'q3.pdf',
            },
          },
        },
      },
      {
        text: 'the report',
        attachments: [{ type: 'file', mimeType: 'application/pdf', filename: 'q3.pdf' }],
      },
    ],
    [
      'a document with a caption in a chat with disappearing messages',
      {
        ephemeralMessage: {
          message: {
            documentWithCaptionMessage: { message: { documentMessage: { caption: 'both' } } },
          },
        },
      },
      { text: 'both', attachments: [{ type: 'file' }] },
    ],
    [
      'a picture to view once',
      { viewOnceMessage: { message: { imageMessage: { mimetype: 'image/png' } } } },
      { text: '', attachments: [{ type: 'image', mimeType: 'image/png' }] },
    ],
  ])('reads %s', async (_name, message, expected) => {
    const channel = new WhatsAppChannel({ printQr: false });
    const handler = vi.fn().mockResolvedValue(undefined);
    channel.onMessage(handler);
    await channel.start();
    const received = { key: { remoteJid: '1@s.whatsapp.net', id: 'm1' }, message };

    upsert(0, received);
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());

    expect(handler.mock.calls[0][0]).toMatchObject({ ...expected, raw: received });
  });

  it('quotes replies and edits with the correct key shape', async () => {
    const channel = new WhatsAppChannel({ printQr: false });
    channel.onMessage(vi.fn().mockResolvedValue(undefined));
    await channel.start();
    const original = {
      key: { remoteJid: '1@s.whatsapp.net', id: 'in1' },
      message: { conversation: 'hi' },
    };
    upsert(0, original);
    await new Promise((r) => setTimeout(r, 0));

    const id = await channel.sendText('1@s.whatsapp.net', '**hey**', { replyTo: 'in1' });
    await channel.editText('1@s.whatsapp.net', id, 'edited');

    const sock = state.sockets[0];
    expect(sock.sendMessage.mock.calls[0]).toEqual([
      '1@s.whatsapp.net',
      { text: '*hey*' },
      { quoted: original },
    ]);
    expect(sock.sendMessage.mock.calls[1][1]).toEqual({
      text: 'edited',
      edit: { remoteJid: '1@s.whatsapp.net', id: 'out1', fromMe: true },
    });
  });

  it.each([
    ['image', { image: Buffer.from([1]), mimetype: 'a/b' }],
    ['audio', { audio: Buffer.from([1]), mimetype: 'a/b' }],
    ['video', { video: Buffer.from([1]), mimetype: 'a/b' }],
    ['file', { document: Buffer.from([1]), mimetype: 'a/b', fileName: 'f.bin' }],
  ] as const)('sends an attachment of type %s as such', async (type, content) => {
    const channel = new WhatsAppChannel({ printQr: false });
    await channel.start();
    await channel.sendFile('1@s.whatsapp.net', {
      type,
      mimeType: 'a/b',
      filename: 'f.bin',
      buffer: new Uint8Array([1]),
    });
    expect(state.sockets[0].sendMessage.mock.calls[0]).toEqual(['1@s.whatsapp.net', content]);
  });

  it('refuses a file it cannot download and one without content', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));
    const channel = new WhatsAppChannel({ printQr: false });
    await channel.start();
    const file = { type: 'file', mimeType: 'a/b' } as const;
    await expect(channel.sendFile('1', { ...file, url: 'https://x.test/f' })).rejects.toThrow(
      'HTTP 404'
    );
    await expect(channel.sendFile('1', file)).rejects.toThrow('buffer or a url');
    expect(state.sockets[0].sendMessage).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('throws a clear error when Baileys returns no message', async () => {
    const channel = new WhatsAppChannel({ printQr: false });
    await channel.start();
    state.sockets[0].sendMessage.mockResolvedValueOnce(undefined);
    await expect(channel.sendText('1@s.whatsapp.net', 'x')).rejects.toThrow('message id');
  });
});
