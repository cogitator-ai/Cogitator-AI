import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:net';
import type { ChannelAction, ChannelMessage, ChannelStop } from '@cogitator-ai/types';
import { statusOfRawRequest } from './raw-request';

type Handler = (ctx: unknown) => Promise<void>;
type Middleware = (ctx: unknown, next: () => Promise<void>) => Promise<void>;
type RawFn = ReturnType<typeof import('vitest').vi.fn>;

const state = vi.hoisted(() => ({
  bots: [] as Array<{
    handlers: Map<string, Handler>;
    middleware: Middleware[];
    raw: Record<string, RawFn>;
    start: ReturnType<typeof import('vitest').vi.fn>;
    stop: ReturnType<typeof import('vitest').vi.fn>;
    init: ReturnType<typeof import('vitest').vi.fn>;
    failPolling: (err: Error) => void;
    updates: unknown[];
    handleUpdate: (update: unknown) => Promise<void>;
  }>,
  refuseWebhook: false,
}));

vi.mock('grammy', async (importOriginal) => {
  const { webhookCallback } = await importOriginal<typeof import('grammy')>();
  class Bot {
    handlers = new Map<string, Handler>();
    middleware: Middleware[] = [];
    raw: Record<string, RawFn> = {};
    api = {
      raw: new Proxy(this.raw, {
        get: (target, method: string) => {
          if (method === 'setWebhook' && state.refuseWebhook) {
            return () => Promise.reject(new Error('bad webhook'));
          }
          target[method] ??= vi
            .fn()
            .mockResolvedValue(method.startsWith('send') ? { message_id: 7 } : true);
          return target[method];
        },
      }),
    };
    start = vi.fn((opts: { onStart?: () => void }) => {
      opts.onStart?.();
      return new Promise<void>((_, reject) => (this.failPolling = reject));
    });
    failPolling: (err: Error) => void = () => {};
    stop = vi.fn().mockResolvedValue(undefined);
    init = vi.fn().mockResolvedValue(undefined);
    updates: unknown[] = [];
    isRunning = () => false;
    handleUpdate = async (update: unknown) => void this.updates.push(update);
    constructor(_token: string) {
      state.bots.push(this);
    }
    on(event: string, handler: Handler) {
      this.handlers.set(event, handler);
    }
    use(middleware: Middleware) {
      this.middleware.push(middleware);
    }
    catch() {}
  }
  class InputFile {
    constructor(
      public file: Uint8Array,
      public filename?: string
    ) {}
  }
  return { Bot, InputFile, webhookCallback };
});

const { TelegramChannel, telegramChatId, telegramKeyboard } = await import('../channels/telegram');

function ctx(message: Record<string, unknown>, chatType = 'private') {
  return {
    message: { message_id: 1, ...message },
    chat: { id: 100, type: chatType },
    from: { id: 5, first_name: 'Ann', last_name: 'Lee' },
  };
}

function apiError(code: number, description: string) {
  return Object.assign(new Error(description), { error_code: code });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

async function started(config: Record<string, unknown> = {}) {
  const channel = new TelegramChannel({ token: 't', ...config });
  await channel.start();
  const bot = state.bots[state.bots.length - 1]!;
  const raw = (method: string): RawFn => {
    bot.raw[method] ??= vi
      .fn()
      .mockResolvedValue(method.startsWith('send') ? { message_id: 7 } : true);
    return bot.raw[method];
  };
  return { channel, bot, raw };
}

describe('TelegramChannel', () => {
  beforeEach(() => {
    state.bots.length = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('incoming', () => {
    it('emits text messages with group, reply and topic metadata', async () => {
      const { channel, bot } = await started();
      const handler = vi.fn().mockResolvedValue(undefined);
      channel.onMessage(handler);

      await bot.handlers.get('message:text')!(
        ctx(
          {
            text: 'hi',
            reply_to_message: { message_id: 9 },
            message_thread_id: 44,
            is_topic_message: true,
          },
          'supergroup'
        )
      );

      expect(handler.mock.calls[0][0] as ChannelMessage).toEqual(
        expect.objectContaining({
          text: 'hi',
          userName: 'Ann Lee',
          groupId: '100',
          replyTo: '9',
          channelId: '100',
          topicId: '44',
        })
      );
    });

    it.each([
      ['photo', [{ file_id: 'small' }, { file_id: 'f' }], ['image', 'image/jpeg', undefined]],
      ['voice', { file_id: 'f' }, ['audio', 'audio/ogg', 'voice.ogg']],
      [
        'audio',
        { file_id: 'f', mime_type: 'audio/mp4', file_name: 'a.m4a' },
        ['audio', 'audio/mp4', 'a.m4a'],
      ],
      ['video', { file_id: 'f' }, ['video', 'video/mp4', undefined]],
      ['video_note', { file_id: 'f' }, ['video', 'video/mp4', 'video_note.mp4']],
      ['animation', { file_id: 'f', file_name: 'a.mp4' }, ['video', 'video/mp4', 'a.mp4']],
      ['document', { file_id: 'f', mime_type: 'image/png' }, ['image', 'image/png', undefined]],
      [
        'document',
        { file_id: 'f', file_name: 'a.bin' },
        ['file', 'application/octet-stream', 'a.bin'],
      ],
    ])('downloads a %s of %j', async (kind, file, [type, mimeType, filename]) => {
      const download = vi.fn(async (_url: string) => new Response(new Uint8Array([1, 2, 3])));
      vi.stubGlobal('fetch', download);
      const { channel, bot, raw } = await started();
      raw('getFile').mockResolvedValue({ file_path: 'dir/a' });
      const handler = vi.fn().mockResolvedValue(undefined);
      channel.onMessage(handler);

      await bot.handlers.get(`message:${kind}`)!(ctx({ [kind]: file, caption: 'look' }));

      expect(raw('getFile')).toHaveBeenCalledWith({ file_id: 'f' });
      expect(download).toHaveBeenCalledWith('https://api.telegram.org/file/bott/dir/a');
      const msg = handler.mock.calls[0][0] as ChannelMessage;
      expect(msg.text).toBe('look');
      expect(msg.attachments).toEqual([
        { type, mimeType, filename, buffer: Buffer.from([1, 2, 3]) },
      ]);
    });

    it('delivers the caption of a file it cannot download', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { channel, bot, raw } = await started();
      raw('getFile').mockRejectedValue(apiError(400, 'Bad Request: file is too big'));
      const handler = vi.fn().mockResolvedValue(undefined);
      channel.onMessage(handler);

      const document = { file_id: 'f' };
      await bot.handlers.get('message:document')!(ctx({ document, caption: 'sum this up' }));
      await bot.handlers.get('message:document')!(ctx({ document }));

      expect(handler).toHaveBeenCalledTimes(1);
      const msg = handler.mock.calls[0][0] as ChannelMessage;
      expect(msg.text).toBe('sum this up');
      expect(msg.attachments).toBeUndefined();
      expect(log).toHaveBeenCalledTimes(2);
      log.mockRestore();
    });

    it('takes a GIF once, though Telegram sends it as a document too', async () => {
      const { channel, bot } = await started();
      const handler = vi.fn().mockResolvedValue(undefined);
      channel.onMessage(handler);
      const file = { file_id: 'f' };
      await bot.handlers.get('message:document')!(ctx({ document: file, animation: file }));
      expect(handler).not.toHaveBeenCalled();
    });

    it('turns a button press into an action, and answers presses nobody handles', async () => {
      const { channel, bot, raw } = await started();
      const press = {
        callbackQuery: {
          id: 'q1',
          from: { id: 5, first_name: 'Ann' },
          data: 'pick:2',
          message: {
            message_id: 30,
            message_thread_id: 8,
            is_topic_message: true,
            chat: { id: -100200, type: 'supergroup' },
          },
        },
      };

      await bot.handlers.get('callback_query:data')!(press);
      expect(raw('answerCallbackQuery')).toHaveBeenCalledWith({ callback_query_id: 'q1' });

      const actions: ChannelAction[] = [];
      channel.onAction((action) => {
        actions.push(action);
        return Promise.resolve();
      });
      await bot.handlers.get('callback_query:data')!(press);
      expect(actions[0]).toEqual(
        expect.objectContaining({
          id: 'q1',
          channelId: '-100200',
          userId: '5',
          messageId: '30',
          topicId: '8',
          groupId: '-100200',
          data: 'pick:2',
        })
      );

      await channel.answerAction('q1', { text: 'Done', alert: true });
      expect(raw('answerCallbackQuery')).toHaveBeenLastCalledWith({
        callback_query_id: 'q1',
        text: 'Done',
        show_alert: true,
      });
    });

    it('gives a press in a plain group reply thread no topic, as its messages have none', async () => {
      const { channel, bot } = await started();
      const actions: ChannelAction[] = [];
      channel.onAction((action) => {
        actions.push(action);
        return Promise.resolve();
      });
      const handlers: ChannelMessage[] = [];
      channel.onMessage((msg) => {
        handlers.push(msg);
        return Promise.resolve();
      });
      const inReplyThread = {
        message_id: 31,
        message_thread_id: 12,
        chat: { id: -100300, type: 'supergroup' },
      };

      await bot.handlers.get('message:text')!({
        message: { ...inReplyThread, text: 'hi' },
        chat: inReplyThread.chat,
        from: { id: 5, first_name: 'Ann' },
      });
      await bot.handlers.get('callback_query:data')!({
        callbackQuery: {
          id: 'q2',
          from: { id: 5, first_name: 'Ann' },
          data: 'pick:1',
          message: inReplyThread,
        },
      });

      expect(handlers[0]?.topicId).toBeUndefined();
      expect(actions[0]?.topicId).toBeUndefined();
    });

    it('reports a stopped draft and lets every other update through', async () => {
      const { channel, bot } = await started();
      const stops: ChannelStop[] = [];
      channel.onStop((stop) => stops.push(stop));
      const next = vi.fn().mockResolvedValue(undefined);

      await bot.middleware[0]!(
        {
          update: {
            stopped_message_generation: { chat: { id: 77 }, draft_id: 12, message_thread_id: 3 },
          },
        },
        next
      );
      await bot.middleware[0]!({ update: { message: {} } }, next);

      expect(stops).toEqual([
        { channelType: 'telegram', channelId: '77', draftId: 12, topicId: '3' },
      ]);
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  describe('sending text', () => {
    it('sends Markdown as a rich message with everything the options ask for', async () => {
      const { channel, raw } = await started();

      const id = await channel.sendText('@paper', '# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |', {
        format: 'markdown',
        replyTo: '3',
        topicId: '9',
        silent: true,
        protect: true,
        effect: '5104841245755180586',
        visibleTo: '42',
        buttons: [
          [
            { text: 'Yes', data: 'yes', style: 'success' },
            { text: 'Docs', url: 'https://cogitator.app' },
          ],
          [
            { text: 'Copy', copyText: 'code' },
            { text: 'Later', disabled: true },
          ],
        ],
      });

      expect(id).toBe('7');
      expect(raw('sendRichMessage')).toHaveBeenCalledWith({
        chat_id: '@paper',
        rich_message: { markdown: '# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |' },
        message_thread_id: 9,
        reply_parameters: { message_id: 3, allow_sending_without_reply: true },
        disable_notification: true,
        protect_content: true,
        message_effect_id: '5104841245755180586',
        ephemeral_message_parameters: { receiver_user_id: 42 },
        reply_markup: {
          inline_keyboard: [
            [
              { text: 'Yes', style: 'success', callback_data: 'yes' },
              { text: 'Docs', url: 'https://cogitator.app' },
            ],
            [
              { text: 'Copy', copy_text: { text: 'code' } },
              { text: 'Later', disabled: {} },
            ],
          ],
        },
      });
    });

    it('falls back to classic Markdown, split at the limit, when a rich message is refused', async () => {
      const { channel, raw } = await started();
      raw('sendRichMessage').mockRejectedValueOnce(
        apiError(400, 'Bad Request: RICH_MESSAGE_INVALID')
      );
      raw('sendMessage')
        .mockResolvedValueOnce({ message_id: 1 })
        .mockResolvedValueOnce({ message_id: 2 });
      const long = `## Heading\n\n${'word '.repeat(1000)}`;

      const id = await channel.sendText('100', long, {
        format: 'markdown',
        replyTo: '3',
        buttons: [[{ text: 'Ok', data: 'ok' }]],
      });

      expect(id).toBe('1');
      const calls = raw('sendMessage').mock.calls.map((call) => call[0] as Record<string, unknown>);
      expect(calls).toHaveLength(2);
      expect(calls[0]).toEqual(
        expect.objectContaining({
          parse_mode: 'Markdown',
          reply_parameters: { message_id: 3, allow_sending_without_reply: true },
        })
      );
      expect(String(calls[0]!.text)).toMatch(/^\*Heading\*/);
      expect(calls[0]).not.toHaveProperty('reply_markup');
      expect(calls[1]).not.toHaveProperty('reply_parameters');
      expect(calls[1]).toHaveProperty('reply_markup');
      expect(String(calls[0]!.text).length).toBeLessThanOrEqual(4096);
    });

    it('splits a classic message between lines or words and loses none of it', async () => {
      const { channel, raw } = await started();
      const lines = Array.from({ length: 300 }, (_, i) => `line ${i} of the long answer`);
      await channel.sendText('100', lines.join('\n'));
      await channel.sendText('100', `${'x'.repeat(5000)} end`);

      const texts = raw('sendMessage').mock.calls.map(([sent]) => (sent as { text: string }).text);
      const end = texts.findIndex((text) => text.startsWith('x'));
      expect(end).toBeGreaterThan(1);
      expect(texts.slice(0, end).join('\n').split('\n')).toEqual(lines);
      expect(texts.slice(end)).toEqual(['x'.repeat(4096), `${'x'.repeat(904)} end`]);
      for (const text of texts) expect(text.length).toBeLessThanOrEqual(4096);
    });

    it('reports an error a simpler message would not get past', async () => {
      const { channel, raw } = await started();
      raw('sendRichMessage').mockRejectedValueOnce(apiError(403, 'Forbidden: bot was blocked'));
      raw('sendMessage').mockRejectedValueOnce(apiError(403, 'Forbidden: bot was blocked'));

      await expect(channel.sendText('100', 'x', { format: 'markdown' })).rejects.toThrow('blocked');
      expect(raw('sendMessage')).not.toHaveBeenCalled();
      await expect(channel.sendText('100', 'x', { format: 'html' })).rejects.toThrow('blocked');
      expect(raw('sendMessage')).toHaveBeenCalledTimes(1);
    });

    it('stops trying rich messages on a Bot API server that does not know them', async () => {
      const { channel, raw } = await started();
      raw('sendRichMessage').mockRejectedValueOnce(apiError(404, 'Not Found: method not found'));

      await channel.sendText('100', 'one', { format: 'markdown' });
      await channel.sendText('100', 'two', { format: 'markdown' });

      expect(raw('sendRichMessage')).toHaveBeenCalledTimes(1);
      expect(raw('sendMessage')).toHaveBeenCalledTimes(2);
      expect(channel.maxMessageChars).toBe(4096);
    });

    it('sends classic Markdown as written when rich messages are off', async () => {
      const { channel, raw } = await started({ richMessages: false });
      expect(channel.nativeMarkdown).toBe(false);
      expect(channel.maxMessageChars).toBe(4096);

      await channel.sendText('100', '*bold*', { format: 'markdown' });

      expect(raw('sendRichMessage')).not.toHaveBeenCalled();
      expect(raw('sendMessage')).toHaveBeenCalledWith(
        expect.objectContaining({ text: '*bold*', parse_mode: 'Markdown' })
      );
    });

    it('sends HTML with the HTML parse mode, and plain text when it cannot be parsed', async () => {
      const { channel, raw } = await started();
      raw('sendMessage').mockRejectedValueOnce(new Error("Bad Request: can't parse entities"));

      await channel.sendText('100', '<b>bold', { format: 'html', linkPreview: false });

      const [first, second] = raw('sendMessage').mock.calls.map(
        (call) => call[0] as Record<string, unknown>
      );
      expect(first).toEqual(
        expect.objectContaining({ parse_mode: 'HTML', link_preview_options: { is_disabled: true } })
      );
      expect(second).not.toHaveProperty('parse_mode');
    });

    it('takes numeric ids as numbers and public usernames as they are', () => {
      expect(telegramChatId('-1003921845978')).toBe(-1003921845978);
      expect(telegramChatId('42')).toBe(42);
      expect(telegramChatId('@dailypaper')).toBe('@dailypaper');
    });

    it('refuses a button with too much data or nothing to do', () => {
      expect(() => telegramKeyboard([[{ text: 'x', data: 'x'.repeat(65) }]])).toThrow('64 bytes');
      expect(() => telegramKeyboard([[{ text: 'x' }]])).toThrow('needs data');
    });
  });

  describe('editing', () => {
    it('edits as a rich message, ignores "not modified" and falls back to classic text', async () => {
      const { channel, raw } = await started();
      await channel.editText('1', '2', '**done**');
      expect(raw('editMessageText')).toHaveBeenLastCalledWith({
        chat_id: 1,
        message_id: 2,
        rich_message: { markdown: '**done**' },
      });

      raw('editMessageText').mockRejectedValueOnce(
        new Error('Bad Request: message is not modified')
      );
      await expect(channel.editText('1', '2', 'x')).resolves.toBeUndefined();

      raw('editMessageText').mockRejectedValueOnce(apiError(400, 'Bad Request: RICH_INVALID'));
      await channel.editText('1', '2', '**bold**');
      expect(raw('editMessageText')).toHaveBeenLastCalledWith({
        chat_id: 1,
        message_id: 2,
        text: '*bold*',
        parse_mode: 'Markdown',
      });

      raw('editMessageText').mockRejectedValueOnce(apiError(429, 'Too Many Requests'));
      await expect(channel.editText('1', '2', 'y')).rejects.toThrow('Too Many Requests');
    });

    it('edits as plain text what Telegram cannot parse', async () => {
      const { channel, raw } = await started({ richMessages: false });
      raw('editMessageText').mockRejectedValueOnce(new Error("Bad Request: can't parse entities"));
      await channel.editText('1', '2', 'a *b');
      expect(raw('editMessageText').mock.calls.map(([sent]) => sent)).toEqual([
        { chat_id: 1, message_id: 2, text: 'a *b', parse_mode: 'Markdown' },
        { chat_id: 1, message_id: 2, text: 'a *b' },
      ]);

      raw('editMessageText').mockRejectedValueOnce(apiError(400, 'message to edit not found'));
      await expect(channel.editText('1', '2', 'x')).rejects.toThrow('not found');
    });

    it('takes an edit that changes nothing for done, however the message is formatted', async () => {
      const unchanged = apiError(400, 'Bad Request: message is not modified');
      const { channel, raw } = await started({ richMessages: false });
      raw('editMessageText').mockRejectedValueOnce(unchanged);
      await channel.editText('1', '2', 'same');
      expect(raw('editMessageText')).toHaveBeenCalledTimes(1);

      raw('editMessageText')
        .mockRejectedValueOnce(new Error("Bad Request: can't parse entities"))
        .mockRejectedValueOnce(unchanged);
      await channel.editText('1', '2', 'a *b');
      expect(raw('editMessageText')).toHaveBeenCalledTimes(3);

      raw('editMessageReplyMarkup').mockRejectedValueOnce(unchanged);
      await channel.editButtons('1', '2', null);
      raw('editMessageReplyMarkup').mockRejectedValueOnce(apiError(429, 'Too Many Requests'));
      await expect(channel.editButtons('1', '2', null)).rejects.toThrow('Too Many Requests');
    });

    describe('a text over the classic limit', () => {
      const words = (count: number, word = 'word') =>
        Array.from({ length: count }, (_, i) => `${word}${i}`).join(' ');

      async function longMessages() {
        const { channel, raw } = await started({ richMessages: false });
        const shown = new Map<number, string>();
        let lastId = 10;
        raw('sendMessage').mockImplementation(async ({ text }: { text: string }) => {
          shown.set(++lastId, text);
          return { message_id: lastId };
        });
        raw('editMessageText').mockImplementation(
          async ({ message_id, text }: { message_id: number; text: string }) => {
            shown.set(message_id, text);
          }
        );
        raw('deleteMessage').mockImplementation(async ({ message_id }: { message_id: number }) => {
          if (!shown.delete(message_id)) throw apiError(400, 'message to delete not found');
        });
        return { channel, raw, shown: () => [...shown.values()] };
      }

      it('goes on in more messages of the topic as it grows, editing only what changed', async () => {
        const { channel, raw, shown } = await longMessages();
        const id = await channel.sendText('100', 'word0', { format: 'markdown' });
        await channel.editText('100', id, words(1000), { topicId: '7' });
        expect(raw('sendMessage')).toHaveBeenLastCalledWith(
          expect.objectContaining({ message_thread_id: 7 })
        );
        raw('editMessageText').mockClear();
        await channel.editText('100', id, words(1100), { topicId: '7' });
        expect(raw('editMessageText')).toHaveBeenCalledTimes(1);
        await channel.editText('100', id, words(2000), { topicId: '7' });

        expect(shown().length).toBeGreaterThan(2);
        for (const text of shown()) expect(text.length).toBeLessThanOrEqual(4096);
        expect(shown().join(' ')).toBe(words(2000));
      });

      it('takes the messages it no longer needs away, and all of them when deleted', async () => {
        const { channel, shown } = await longMessages();
        const id = await channel.sendText('100', words(1500), { format: 'markdown' });
        expect(shown().length).toBeGreaterThan(1);
        await channel.editText('100', id, 'short');
        expect(shown()).toEqual(['short']);

        await channel.editText('100', id, words(1500));
        await channel.deleteMessage('100', id);
        expect(shown()).toEqual([]);
      });

      it.each([1, 2, 4])('deletes what is left when delete call %i failed before', async (nth) => {
        const { channel, raw, shown } = await longMessages();
        const id = await channel.sendText('100', words(1500), { format: 'markdown' });
        expect(shown()).toHaveLength(4);
        const call = raw('deleteMessage').getMockImplementation() as (args: object) => unknown;
        for (let i = 1; i < nth; i++) raw('deleteMessage').mockImplementationOnce(call);
        raw('deleteMessage').mockRejectedValueOnce(apiError(429, 'Too Many Requests'));

        await expect(channel.deleteMessage('100', id)).rejects.toThrow('Too Many Requests');
        await channel.deleteMessage('100', id);
        expect(shown()).toEqual([]);
      });

      it('changes the buttons where they are, on its last message', async () => {
        const { channel, raw } = await longMessages();
        const id = await channel.sendText('100', words(1000), {
          format: 'markdown',
          buttons: [[{ text: 'Ok', data: 'ok' }]],
        });
        await channel.editButtons('100', id, null);
        expect(raw('editMessageReplyMarkup')).toHaveBeenCalledWith(
          expect.objectContaining({ message_id: Number(id) + 1 })
        );
      });

      it('keeps the buttons on its last message when it is edited', async () => {
        const { channel, raw } = await longMessages();
        const id = await channel.sendText('100', words(1500), { format: 'markdown' });
        const last = Number(id) + raw('sendMessage').mock.calls.length - 1;
        await channel.editText('100', id, words(1501), {
          buttons: [[{ text: 'Ok', data: 'ok' }]],
        });
        expect(raw('editMessageText').mock.calls.map(([sent]) => sent)).toEqual([
          expect.objectContaining({ message_id: last, reply_markup: expect.anything() }),
        ]);
      });

      it('takes a message somebody deleted already for gone, and reports other errors', async () => {
        const { channel, raw } = await longMessages();
        const id = await channel.sendText('100', words(1000), { format: 'markdown' });
        raw('deleteMessage').mockRejectedValueOnce(apiError(429, 'Too Many Requests'));
        await expect(channel.editText('100', id, 'short')).rejects.toThrow('Too Many Requests');
        raw('deleteMessage').mockRejectedValueOnce(apiError(400, 'message to delete not found'));
        await channel.editText('100', id, 'short');
        await channel.editText('100', id, 'short');
        expect(raw('deleteMessage')).toHaveBeenCalledTimes(2);
      });

      it('is one message again when Telegram takes it as a rich one', async () => {
        const { channel, raw } = await started();
        raw('editMessageText').mockRejectedValueOnce(apiError(400, 'Bad Request: RICH_INVALID'));
        raw('sendMessage').mockResolvedValue({ message_id: 9 });
        await channel.editText('100', '8', words(1000));
        expect(raw('sendMessage')).toHaveBeenCalledTimes(1);
        await channel.editText('100', '8', words(1001));
        expect(raw('deleteMessage').mock.calls).toEqual([[{ chat_id: 100, message_id: 9 }]]);
      });
    });

    it('replaces and removes buttons', async () => {
      const { channel, raw } = await started();
      await channel.editButtons('1', '2', [[{ text: 'Done', disabled: true, style: 'success' }]]);
      await channel.editButtons('1', '2', null);
      expect(raw('editMessageReplyMarkup').mock.calls.map((call) => call[0])).toEqual([
        {
          chat_id: 1,
          message_id: 2,
          reply_markup: { inline_keyboard: [[{ text: 'Done', style: 'success', disabled: {} }]] },
        },
        { chat_id: 1, message_id: 2, reply_markup: { inline_keyboard: [] } },
      ]);
    });
  });

  describe('files', () => {
    it('sends each kind with its method, a caption and the options', async () => {
      const { channel, raw } = await started();

      await channel.sendFile(
        '1',
        {
          type: 'image',
          mimeType: 'image/png',
          buffer: new Uint8Array([1]),
          filename: 'a.png',
          caption: '**Card**',
        },
        { format: 'markdown', buttons: [[{ text: 'Open', url: 'https://x.test' }]] }
      );
      await channel.sendFile('1', { type: 'image', mimeType: 'image/gif', url: 'https://g' });
      await channel.sendFile('1', { type: 'audio', mimeType: 'audio/ogg', url: 'https://v' });
      await channel.sendFile('1', { type: 'audio', mimeType: 'audio/mpeg', url: 'https://a' });
      await channel.sendFile('1', { type: 'video', mimeType: 'video/mp4', url: 'https://m' });

      expect(raw('sendPhoto')).toHaveBeenCalledWith(
        expect.objectContaining({
          chat_id: 1,
          photo: expect.objectContaining({ filename: 'a.png' }),
          caption: '*Card*',
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: 'Open', url: 'https://x.test' }]] },
        })
      );
      expect(raw('sendAnimation')).toHaveBeenCalledWith({ chat_id: 1, animation: 'https://g' });
      expect(raw('sendVoice')).toHaveBeenCalledWith({ chat_id: 1, voice: 'https://v' });
      expect(raw('sendAudio')).toHaveBeenCalledWith({ chat_id: 1, audio: 'https://a' });
      expect(raw('sendVideo')).toHaveBeenCalledWith({ chat_id: 1, video: 'https://m' });
      await expect(channel.sendFile('1', { type: 'file', mimeType: 'x/y' })).rejects.toThrow(
        'buffer or a url'
      );
    });

    it('sends a file whose caption Telegram cannot parse with the caption as written', async () => {
      const { channel, raw } = await started();
      raw('sendPhoto').mockRejectedValueOnce(apiError(400, "can't parse entities"));
      const image = { type: 'image', mimeType: 'image/png', url: 'https://x/a.png' } as const;
      const send = () =>
        channel.sendFile('1', { ...image, caption: 'a **bold_ claim' }, { format: 'markdown' });
      expect(await send()).toBe('7');
      expect(raw('sendPhoto').mock.calls[1]).toEqual([
        { chat_id: 1, photo: 'https://x/a.png', caption: 'a **bold_ claim' },
      ]);

      raw('sendPhoto').mockRejectedValueOnce(apiError(400, 'wrong file identifier'));
      await expect(send()).rejects.toThrow('wrong file identifier');
    });

    it('sends a caption too long for the file as its own message after it', async () => {
      const { channel, raw } = await started();
      await channel.sendFile('1', {
        type: 'file',
        mimeType: 'application/pdf',
        url: 'https://d',
        caption: 'x'.repeat(1500),
      });
      expect(raw('sendDocument')).toHaveBeenCalledWith({ chat_id: 1, document: 'https://d' });
      expect(raw('sendMessage')).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'x'.repeat(1500) })
      );
    });

    it('sends GIFs on their own and long album captions after the album', async () => {
      const { channel, raw } = await started();
      raw('sendMediaGroup').mockResolvedValueOnce([{ message_id: 20 }, { message_id: 21 }]);
      const ids = await channel.sendFiles('1', [
        { type: 'image', mimeType: 'image/jpeg', url: 'https://1', caption: 'x'.repeat(1100) },
        { type: 'image', mimeType: 'image/gif', url: 'https://2' },
        { type: 'image', mimeType: 'image/jpeg', url: 'https://3' },
        { type: 'video', mimeType: 'video/mp4', url: 'https://4' },
      ]);

      expect(raw('sendPhoto')).toHaveBeenCalledWith({ chat_id: 1, photo: 'https://1' });
      expect(raw('sendMessage')).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'x'.repeat(1100) })
      );
      expect(raw('sendAnimation')).toHaveBeenCalledWith({ chat_id: 1, animation: 'https://2' });
      expect(raw('sendMediaGroup')).toHaveBeenCalledWith({
        chat_id: 1,
        media: [
          { type: 'photo', media: 'https://3' },
          { type: 'video', media: 'https://4' },
        ],
      });
      expect(ids).toEqual(['7', '7', '20', '21']);
    });

    it('keeps an oversized caption of an album file as a message after the album', async () => {
      const { channel, raw } = await started();
      raw('sendMediaGroup').mockResolvedValueOnce([{ message_id: 10 }, { message_id: 11 }]);
      const ids = await channel.sendFiles('1', [
        { type: 'image', mimeType: 'image/jpeg', url: 'https://1', caption: 'y'.repeat(1100) },
        { type: 'image', mimeType: 'image/jpeg', url: 'https://2' },
      ]);
      expect(raw('sendMediaGroup').mock.calls[0]?.[0]).toEqual({
        chat_id: 1,
        media: [
          { type: 'photo', media: 'https://1' },
          { type: 'photo', media: 'https://2' },
        ],
      });
      expect(raw('sendMessage')).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'y'.repeat(1100) })
      );
      expect(ids).toEqual(['10', '11', '7']);
    });

    it('groups photos and videos into albums and keeps documents apart', async () => {
      const { channel, raw } = await started();
      await channel.sendFiles(
        '1',
        [
          { type: 'image', mimeType: 'image/jpeg', url: 'https://1', caption: 'first' },
          { type: 'video', mimeType: 'video/mp4', url: 'https://2' },
          { type: 'file', mimeType: 'application/pdf', url: 'https://3' },
          { type: 'file', mimeType: 'application/pdf', url: 'https://4' },
        ],
        { replyTo: '5' }
      );

      const albums = raw('sendMediaGroup').mock.calls.map(
        (call) => call[0] as Record<string, unknown>
      );
      expect(albums).toHaveLength(2);
      expect(albums[0]).toEqual({
        chat_id: 1,
        media: [
          { type: 'photo', media: 'https://1', caption: 'first' },
          { type: 'video', media: 'https://2' },
        ],
        reply_parameters: { message_id: 5, allow_sending_without_reply: true },
      });
      expect(albums[1]).toEqual({
        chat_id: 1,
        media: [
          { type: 'document', media: 'https://3' },
          { type: 'document', media: 'https://4' },
        ],
      });
    });
  });

  describe('drafts', () => {
    it('streams a rich draft with a stop button into a topic', async () => {
      const { channel, raw } = await started();
      await channel.sendDraft('77', 5, '**thinking**', {
        format: 'markdown',
        topicId: '2',
        canStop: true,
      });
      expect(raw('sendRichMessageDraft')).toHaveBeenCalledWith({
        chat_id: 77,
        draft_id: 5,
        message_thread_id: 2,
        can_stop: true,
        keep_on_stop: true,
        rich_message: { markdown: '**thinking**' },
      });
    });

    it('streams as plain text what Telegram cannot parse yet', async () => {
      const { channel, raw } = await started({ richMessages: false });
      raw('sendMessageDraft').mockRejectedValueOnce(apiError(400, "can't parse entities"));
      await channel.sendDraft('100', 3, 'half a *bo', { format: 'markdown' });
      expect(raw('sendMessageDraft').mock.calls.map(([sent]) => sent)).toEqual([
        { chat_id: 100, draft_id: 3, text: 'half a *bo', parse_mode: 'Markdown' },
        { chat_id: 100, draft_id: 3, text: 'half a *bo' },
      ]);
    });

    it('falls back to a classic draft, and refuses groups', async () => {
      const { channel, raw } = await started();
      raw('sendRichMessageDraft').mockRejectedValueOnce(apiError(400, 'Bad Request: RICH_INVALID'));

      await channel.sendDraft('77', 5, '**bold**', { format: 'markdown' });

      expect(raw('sendMessageDraft')).toHaveBeenCalledWith({
        chat_id: 77,
        draft_id: 5,
        text: '*bold*',
        parse_mode: 'Markdown',
      });
      await expect(channel.sendDraft('-100', 5, 'x')).rejects.toThrow('private chats');
    });
  });

  describe('commands and profile', () => {
    it('sets a command menu for one chat and refuses malformed commands', async () => {
      const { channel, raw } = await started();
      await channel.setCommands([{ command: 'status', description: 'What is going on' }], {
        chatId: '1234567890',
      });
      expect(raw('setMyCommands')).toHaveBeenCalledWith({
        commands: [{ command: 'status', description: 'What is going on' }],
        scope: { type: 'chat', chat_id: 1234567890 },
      });

      await channel.setCommandMenu([{ command: 'help', description: 'Help' }], {
        scope: { type: 'all_private_chats' },
        languageCode: 'en',
      });
      expect(raw('setMyCommands')).toHaveBeenLastCalledWith({
        commands: [{ command: 'help', description: 'Help' }],
        scope: { type: 'all_private_chats' },
        language_code: 'en',
      });

      await expect(channel.setCommands([{ command: 'Run-Now', description: 'x' }])).rejects.toThrow(
        'lowercase'
      );
    });

    it('sets only the profile fields it is given', async () => {
      const { channel, raw } = await started();
      await channel.setProfile({ name: 'Desk', shortDescription: 'Private' });
      expect(raw('setMyName')).toHaveBeenCalledWith({ name: 'Desk' });
      expect(raw('setMyShortDescription')).toHaveBeenCalledWith({ short_description: 'Private' });
      expect(raw('setMyDescription')).not.toHaveBeenCalled();
    });

    it('calls any Bot API method by name', async () => {
      const { channel, raw } = await started();
      await channel.call('sendPoll', { chat_id: 1, question: 'Q', options: [] });
      expect(raw('sendPoll')).toHaveBeenCalledWith({ chat_id: 1, question: 'Q', options: [] });
    });
  });

  it('names the topic it types in, the message it deletes and reacts to', async () => {
    const { channel, raw } = await started();
    await channel.sendTyping('-100', { topicId: '9' });
    await channel.deleteMessage('-100', '5');
    await channel.setReaction('-100', '5', '\u{1F440}');
    expect(raw('sendChatAction')).toHaveBeenCalledWith({
      chat_id: -100,
      action: 'typing',
      message_thread_id: 9,
    });
    expect(raw('deleteMessage')).toHaveBeenCalledWith({ chat_id: -100, message_id: 5 });
    expect(raw('setMessageReaction')).toHaveBeenCalledWith({
      chat_id: -100,
      message_id: 5,
      reaction: [{ type: 'emoji', emoji: '\u{1F440}' }],
    });
  });

  it('throws when used before start', async () => {
    const channel = new TelegramChannel({ token: 't' });
    await expect(channel.sendText('1', 'x')).rejects.toThrow('not started');
  });

  describe('polling that ends', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('goes on after a conflict with another instance, waiting longer each time and dropping no messages', async () => {
      const { channel, bot } = await started();
      expect(bot.start).toHaveBeenLastCalledWith(
        expect.objectContaining({ drop_pending_updates: true })
      );
      for (const [index, delay] of [1000, 2000, 4000].entries()) {
        bot.failPolling(apiError(409, 'Conflict: terminated by other getUpdates request'));
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(bot.start).toHaveBeenCalledTimes(index + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(bot.start).toHaveBeenCalledTimes(index + 2);
      }
      expect(bot.start).toHaveBeenLastCalledWith(
        expect.objectContaining({ drop_pending_updates: false })
      );

      await vi.advanceTimersByTimeAsync(60_000);
      bot.failPolling(apiError(409, 'Conflict'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(bot.start).toHaveBeenCalledTimes(5);
      await channel.stop();
    });

    it('says so and stays off when the token is refused, or the channel is stopped', async () => {
      const refused = await started();
      refused.bot.failPolling(apiError(401, 'Unauthorized'));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(refused.bot.start).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledTimes(1);

      const { channel, bot } = await started();
      bot.failPolling(apiError(409, 'Conflict'));
      await vi.advanceTimersByTimeAsync(500);
      await channel.stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(bot.start).toHaveBeenCalledTimes(1);
    });
  });

  describe('webhook', () => {
    async function listening() {
      const port = await freePort();
      const { channel, bot, raw } = await started({
        webhook: { url: 'https://bot.example.com/tg/hook', port, secretToken: 's3cret' },
      });
      const post = (path: string, secret?: string, method = 'POST') =>
        fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          ...(method === 'POST' ? { body: '{"update_id":1}' } : {}),
          headers: secret ? { 'X-Telegram-Bot-Api-Secret-Token': secret } : {},
        });
      return { channel, bot, raw, post };
    }

    it('registers itself and takes updates only with its secret, on its path', async () => {
      const { channel, bot, raw, post } = await listening();
      try {
        expect(raw('setWebhook')).toHaveBeenCalledWith(
          expect.objectContaining({
            url: 'https://bot.example.com/tg/hook',
            secret_token: 's3cret',
          })
        );

        expect((await post('/tg/hook')).status).toBe(401);
        expect((await post('/tg/hook', 'wrong!')).status).toBe(401);
        expect((await post('/other', 's3cret')).status).toBe(404);
        expect((await post('/tg/hook', 's3cret', 'GET')).status).toBe(404);
        expect(bot.updates).toEqual([]);

        expect((await post('/tg/hook', 's3cret')).status).toBe(200);
        expect(bot.updates).toEqual([{ update_id: 1 }]);
      } finally {
        await channel.stop();
      }
      await expect(post('/tg/hook', 's3cret')).rejects.toThrow();
    });

    it('answers a request line that is no address, and goes on', async () => {
      const port = await freePort();
      const { channel } = await started({
        webhook: { url: 'https://bot.example.com/tg/hook', port },
      });
      try {
        expect(await statusOfRawRequest(port, 'POST //% HTTP/1.1')).toContain('400');
        expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
      } finally {
        await channel.stop();
      }
    });

    it('answers 500 to an update it failed on, so Telegram sends it again', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { channel, bot, post } = await listening();
      try {
        bot.handleUpdate = () => Promise.reject(new Error('handler failed'));
        expect((await post('/tg/hook', 's3cret')).status).toBe(500);
      } finally {
        await channel.stop();
        log.mockRestore();
      }
    });

    it('does not start on a port that is taken', async () => {
      const other = createServer();
      const port = await freePort();
      await new Promise<void>((resolve) => other.listen(port, resolve));
      try {
        await expect(
          started({ webhook: { url: 'https://bot.example.com/', port } })
        ).rejects.toThrow('EADDRINUSE');
      } finally {
        await new Promise((resolve) => other.close(resolve));
      }
    });

    it('frees the port when Telegram refuses the webhook', async () => {
      const port = await freePort();
      const channel = new TelegramChannel({
        token: 't',
        webhook: { url: 'https://bot.example.com/', port },
      });
      state.refuseWebhook = true;
      await expect(channel.start()).rejects.toThrow('bad webhook');
      await expect(fetch(`http://127.0.0.1:${port}/`, { method: 'POST' })).rejects.toThrow();

      state.refuseWebhook = false;
      await channel.start();
      expect(state.bots).toHaveLength(2);
      await channel.stop();
    });
  });
});
