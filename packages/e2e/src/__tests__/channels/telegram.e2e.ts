import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import http, { createServer, type Server } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import type { Tool } from '@cogitator-ai/types';
import { Gateway, TelegramChannel } from '@cogitator-ai/channels';
import { MockLLMBackend } from '@cogitator-ai/test-utils';

const TOKEN = '4242:e2e-token';
const ANN = { id: 7, is_bot: false, first_name: 'Ann', last_name: 'Lee' };

interface Call {
  method: string;
  fields: Record<string, unknown>;
  files: { field: string; filename: string; content: string }[];
  /** The id of the message a send made */
  sent?: number;
}

/**
 * The Bot API played by a local server: hands out queued updates to long polling until they are
 * confirmed by a later offset, and records every other method, read from JSON or a form.
 */
class FakeTelegram {
  readonly calls: Call[] = [];
  private updates: Record<string, unknown>[] = [];
  private server?: Server;
  private nextUpdate = 100;
  private nextMessage = 500;
  port = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.answer(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (status: number, value: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    const ok = (result: unknown) => reply(200, { ok: true, result });
    const method = req.url?.split(`/bot${TOKEN}/`)[1];
    if (!method) {
      reply(401, { ok: false, error_code: 401, description: 'Unauthorized' });
      return;
    }
    const call = await this.read(req, method);
    if (method === 'getMe') {
      ok({ id: 4242, is_bot: true, first_name: 'Cogi', username: 'cogi_bot' });
    } else if (method === 'getUpdates') {
      const from = Number(call.fields.offset ?? 0);
      this.updates = this.updates.filter((update) => Number(update.update_id) >= from);
      if (this.updates.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
      ok(this.updates);
    } else {
      const sent = method.startsWith('send') ? ++this.nextMessage : undefined;
      this.calls.push({ ...call, ...(sent && { sent }) });
      ok(sent ? { message_id: sent } : true);
    }
  }

  private async read(req: http.IncomingMessage, method: string): Promise<Call> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf-8');
    const boundary = /^multipart\/form-data;\s*boundary=(.+)$/.exec(
      req.headers['content-type'] ?? ''
    )?.[1];
    if (!boundary) {
      return { method, fields: body ? (JSON.parse(body) as Call['fields']) : {}, files: [] };
    }
    const call: Call = { method, fields: {}, files: [] };
    for (const part of body.split(`--${boundary}`).slice(1, -1)) {
      const [head, content] = part.trim().split('\r\n\r\n') as [string, string];
      const name = /[; ]name="([^"]+)"/.exec(head)![1]!;
      const filename = /filename="?([^"\r\n]+)"?/.exec(head)?.[1];
      if (filename) call.files.push({ field: name, filename, content });
      else call.fields[name] = content;
    }
    return call;
  }

  message(text: string, id: number): void {
    this.updates.push({
      update_id: ++this.nextUpdate,
      message: { message_id: id, date: 1, chat: { id: 7, type: 'private' }, from: ANN, text },
    });
  }

  press(data: string, messageId: number): void {
    this.updates.push({
      update_id: ++this.nextUpdate,
      callback_query: {
        id: 'press-1',
        from: ANN,
        chat_instance: '1',
        data,
        message: { message_id: messageId, date: 1, chat: { id: 7, type: 'private' }, text: '?' },
      },
    });
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }
}

describe('Telegram channel on grammY and the Bot API wire', () => {
  const telegram = new FakeTelegram();
  let gateway: Gateway | undefined;
  let cogitator: Cogitator | undefined;

  beforeAll(async () => {
    await telegram.start();
    vi.spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
      onResponse?: (res: http.IncomingMessage) => void
    ) => {
      expect(options.hostname ?? options.host).toBe('api.telegram.org');
      const { path, method, headers } = options;
      const target = { host: '127.0.0.1', port: telegram.port, path, method, headers };
      return http.request(target, onResponse);
    }) as typeof https.request);
  });

  afterEach(async () => {
    await gateway?.stop();
    await cogitator?.close();
    gateway = undefined;
    cogitator = undefined;
    telegram.calls.length = 0;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await telegram.stop();
  });

  async function serve(backend: MockLLMBackend, tools: Tool[] = []): Promise<void> {
    cogitator = new Cogitator({
      llm: { backends: { mock: backend }, retry: false },
      memory: { adapter: 'memory' },
    });
    gateway = new Gateway({
      agent: new Agent({
        name: 'telegram-e2e',
        model: 'mock/scripted',
        instructions: 'Help.',
        tools,
      }),
      cogitator,
      channels: [new TelegramChannel({ token: TOKEN })],
    });
    await gateway.start();
  }

  const sent = () => telegram.calls.filter((call) => /^send(Rich)?Message$/.test(call.method));

  it('answers each polled message once, in its chat, quoting it', async () => {
    const backend = new MockLLMBackend();
    backend.setResponses([{ content: '**Friday** at noon.' }, { content: 'Yes.' }]);
    await serve(backend);

    telegram.message('When is the report due?', 11);
    await vi.waitFor(() => expect(sent()).toHaveLength(1), 5_000);
    telegram.message('This week?', 12);
    await vi.waitFor(() => expect(sent()).toHaveLength(2), 5_000);

    const quoted = (id: number) => ({ message_id: id, allow_sending_without_reply: true });
    expect(sent()).toMatchObject([
      {
        method: 'sendRichMessage',
        fields: {
          chat_id: 7,
          rich_message: { markdown: '**Friday** at noon.' },
          reply_parameters: quoted(11),
        },
        files: [],
      },
      {
        method: 'sendRichMessage',
        fields: {
          chat_id: 7,
          rich_message: { markdown: 'Yes.' },
          reply_parameters: quoted(12),
        },
        files: [],
      },
    ]);
    expect(backend.getCallCount()).toBe(2);
  });

  it('asks with buttons and runs the tool once Approve is pressed', async () => {
    const refunds: string[] = [];
    const backend = new MockLLMBackend();
    backend.setResponses([
      {
        content: '',
        toolCalls: [{ id: 'call-1', name: 'refund_order', arguments: { order: 'A-17' } }],
        finishReason: 'tool_calls',
      },
      { content: 'Refunded.' },
    ]);
    await serve(backend, [
      tool({
        name: 'refund_order',
        description: 'Refund an order',
        parameters: z.object({ order: z.string() }),
        requiresApproval: true,
        execute: async ({ order }) => {
          refunds.push(order);
          return { refunded: order };
        },
      }),
    ]);

    telegram.message('Refund A-17', 21);
    const prompt = await vi.waitFor(() => {
      const asked = telegram.calls.find((call) => call.fields.reply_markup);
      expect(asked).toBeDefined();
      return asked!;
    }, 5_000);
    expect(refunds).toEqual([]);
    const { inline_keyboard: rows } = prompt.fields.reply_markup as {
      inline_keyboard: { text: string; callback_data: string }[][];
    };
    const approve = rows.flat().find((button) => /approve/i.test(button.text))!;
    telegram.press(approve.callback_data, prompt.sent!);
    await vi.waitFor(() => expect(JSON.stringify(sent().at(-1))).toContain('Refunded.'), 5_000);

    expect(refunds).toEqual(['A-17']);
    expect(telegram.calls.find((call) => call.method === 'answerCallbackQuery')).toMatchObject({
      fields: { callback_query_id: 'press-1' },
    });
  });

  it('uploads a photo as a multipart form with its caption', async () => {
    const channel = new TelegramChannel({ token: TOKEN });
    await channel.start();
    try {
      const id = await channel.sendFile('7', {
        type: 'image',
        mimeType: 'image/png',
        buffer: Buffer.from('png bytes'),
        filename: 'dot.png',
        caption: 'A dot',
      });

      const upload = telegram.calls.find((call) => call.method === 'sendPhoto')!;
      expect(id).toBe(String(upload.sent));
      expect(upload.fields).toMatchObject({ chat_id: '7', caption: 'A dot' });
      expect(upload.files).toEqual([
        {
          field: String(upload.fields.photo).replace('attach://', ''),
          filename: 'dot.png',
          content: 'png bytes',
        },
      ]);
    } finally {
      await channel.stop();
    }
  });
});
