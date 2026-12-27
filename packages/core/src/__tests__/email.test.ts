import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { sendEmail } from '../tools/email';
import { stalledResponse } from './helpers/stalled-response';
import { createToolContext } from './helpers/tool-context';

type Args = Parameters<typeof sendEmail.execute>[0];

const mail: Args = { to: 'ann@example.com', subject: 'Hello', body: 'World' };
const send = (args: Partial<Args> = {}, signal?: AbortSignal) =>
  sendEmail.execute({ ...mail, ...args }, createToolContext(signal && { signal }));

beforeEach(() => {
  for (const name of [
    'RESEND_API_KEY',
    'RESEND_FROM_EMAIL',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASS',
    'SMTP_FROM',
  ]) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('send_email arguments', () => {
  it.each([
    ['a header smuggled into an address', { to: 'ann@example.com\r\nBcc: eve@example.com' }],
    ['two addresses in one', { to: 'ann@example.com, eve@example.com' }],
    ['a header smuggled into the sender', { from: 'me@example.com\nBcc: eve@example.com' }],
    ['a copy to what is no address', { cc: ['bo@example.com', 'eve'] }],
  ])('refuse %s', (_name, args) => {
    expect(sendEmail.parameters.safeParse(mail).success).toBe(true);
    expect(sendEmail.parameters.safeParse({ ...mail, ...args }).success).toBe(false);
  });

  it('need a recipient', async () => {
    vi.stubEnv('RESEND_API_KEY', 'key');
    expect(await send({ to: [] })).toEqual({ error: 'At least one recipient required' });
  });
});

describe('send_email without a provider', () => {
  it.each([
    [undefined, 'No email provider configured'],
    ['resend', 'RESEND_API_KEY not set'],
    ['smtp', 'SMTP credentials not configured'],
  ] as const)('says what to set for provider %s', async (provider, message) => {
    expect(await send({ provider })).toMatchObject({ error: expect.stringContaining(message) });
  });

  it('does not take an SMTP host without a user for a provider', async () => {
    vi.stubEnv('SMTP_HOST', '127.0.0.1');
    expect(await send()).toMatchObject({
      error: expect.stringContaining('No email provider configured'),
    });
  });
});

describe('send_email through Resend', () => {
  let requests: { url: string; headers: unknown; body: unknown }[];

  beforeEach(() => {
    vi.stubEnv('RESEND_API_KEY', 'resend-key');
    vi.stubEnv('SMTP_HOST', '127.0.0.1');
    vi.stubEnv('SMTP_USER', 'me@example.com');
    requests = [];
    answer(() => Response.json({ id: 'msg_1' }));
  });

  function answer(respond: (init: RequestInit) => Response) {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url, headers: init.headers, body: JSON.parse(String(init.body)) });
      return respond(init);
    });
  }

  it('sends a plain mail with nothing in it nobody asked for', async () => {
    expect(await send()).toEqual({
      success: true,
      messageId: 'msg_1',
      provider: 'resend',
      to: ['ann@example.com'],
    });
    expect(requests).toEqual([
      {
        url: 'https://api.resend.com/emails',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer resend-key' },
        body: {
          from: 'onboarding@resend.dev',
          to: ['ann@example.com'],
          subject: 'Hello',
          text: 'World',
        },
      },
    ]);
  });

  it('reports a mail the API took as sent, whatever its answer says', async () => {
    const sent = { success: true, provider: 'resend', to: ['ann@example.com'] };
    answer(() => new Response('', { status: 200 }));
    expect(await send()).toEqual(sent);

    const controller = new AbortController();
    answer((init) => stalledResponse(init, () => controller.abort()));
    expect(await send({}, controller.signal)).toEqual(sent);
  });

  it('sends HTML, copies, the reply address and the configured sender', async () => {
    vi.stubEnv('RESEND_FROM_EMAIL', 'team@example.com');
    const args = {
      to: ['ann@example.com', 'bo@example.com'],
      html: true,
      cc: 'cy@example.com',
      bcc: ['di@example.com', 'ed@example.com'],
      replyTo: 'reply@example.com',
    };
    expect(await send(args)).toMatchObject({ to: ['ann@example.com', 'bo@example.com'] });
    expect(requests[0]?.body).toEqual({
      from: 'team@example.com',
      to: ['ann@example.com', 'bo@example.com'],
      subject: 'Hello',
      html: 'World',
      reply_to: 'reply@example.com',
      cc: ['cy@example.com'],
      bcc: ['di@example.com', 'ed@example.com'],
    });

    await send({ from: 'me@example.com' });
    expect(requests[1]?.body).toMatchObject({ from: 'me@example.com' });
  });

  it('hands the refusal of the API to the model', async () => {
    answer(() => new Response('The domain is not verified', { status: 403 }));
    expect(await send()).toEqual({
      error: 'Resend API error: 403 The domain is not verified',
      provider: 'resend',
    });
  });

  it('tells a stopped run from a network failure', async () => {
    const controller = new AbortController();
    answer((init) => {
      controller.abort();
      init.signal?.throwIfAborted();
      return Response.json({ id: 'sent anyway' });
    });
    expect(await send({}, controller.signal)).toEqual({
      error: 'Resend email request aborted',
      provider: 'resend',
    });

    answer(() => {
      throw new TypeError('fetch failed');
    });
    expect(await send()).toEqual({ error: 'fetch failed', provider: 'resend' });
  });
});

describe('send_email through SMTP', () => {
  interface Received {
    auth?: string;
    from?: string;
    to: string[];
    headers: string[];
    body: string;
  }
  let server: Server;
  let received: Received[];
  let refuse: string | undefined;
  let refused: string | undefined;

  beforeEach(async () => {
    received = [];
    refuse = undefined;
    refused = undefined;
    server = createServer((socket) => {
      const mail: Received = { to: [], headers: [], body: '' };
      let content: string[] | undefined;
      let rest = '';
      const reply = (line: string) => socket.write(`${line}\r\n`);
      const command = (line: string) => {
        if (line.startsWith('EHLO')) return reply('250-test\r\n250 AUTH PLAIN');
        if (line.startsWith('AUTH PLAIN ')) {
          mail.auth = Buffer.from(line.slice(11), 'base64').toString();
          return reply('235 ok');
        }
        if (line.startsWith('MAIL FROM:')) mail.from = /<(.*?)>/.exec(line)?.[1];
        if (line.startsWith('RCPT TO:')) {
          if (refuse && (!refused || line.includes(refused))) return reply(refuse);
          mail.to.push(/<(.*?)>/.exec(line)?.[1] ?? '');
        }
        if (line === 'DATA') {
          content = [];
          return reply('354 go on');
        }
        return reply('250 ok');
      };
      socket.on('error', () => undefined);
      reply('220 test');
      socket.on('data', (chunk) => {
        const lines = (rest + chunk.toString()).split('\r\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
          if (!content) {
            command(line);
          } else if (line === '.') {
            const end = content.indexOf('');
            mail.headers = content.slice(0, end);
            mail.body = content.slice(end + 1).join('\n');
            received.push(mail);
            content = undefined;
            reply('250 queued');
          } else {
            content.push(line);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('SMTP_HOST', '127.0.0.1');
    vi.stubEnv('SMTP_PORT', String((server.address() as AddressInfo).port));
    vi.stubEnv('SMTP_USER', 'me@example.com');
    vi.stubEnv('SMTP_PASS', 'secret');
  });

  afterEach(() => {
    server.close();
  });

  it('signs in and sends a plain mail from the user of the server', async () => {
    const result = await send();

    expect(result).toEqual({
      success: true,
      messageId: expect.stringMatching(/^<.+@.+>$/),
      provider: 'smtp',
      to: ['ann@example.com'],
    });
    expect(received).toMatchObject([
      {
        auth: '\0me@example.com\0secret',
        from: 'me@example.com',
        to: ['ann@example.com'],
        headers: expect.arrayContaining([
          'From: me@example.com',
          'To: ann@example.com',
          'Subject: Hello',
          expect.stringContaining('text/plain'),
        ]),
        body: 'World',
      },
    ]);
  });

  it('says which addresses the server refused', async () => {
    refuse = '550 no such user';
    refused = 'gone@example.com';
    expect(await send({ to: ['ann@example.com', refused] })).toMatchObject({
      success: true,
      to: ['ann@example.com'],
      rejected: ['gone@example.com'],
    });
  });

  it('delivers to hidden copies without naming them', async () => {
    vi.stubEnv('SMTP_FROM', 'team@example.com');
    await send({
      to: ['ann@example.com', 'bo@example.com'],
      html: true,
      cc: 'cy@example.com',
      bcc: ['di@example.com'],
      replyTo: 'reply@example.com',
    });

    const [mail] = received;
    expect(mail?.from).toBe('team@example.com');
    expect(mail?.to).toEqual([
      'ann@example.com',
      'bo@example.com',
      'cy@example.com',
      'di@example.com',
    ]);
    expect(mail?.headers).toEqual(
      expect.arrayContaining([
        'To: ann@example.com, bo@example.com',
        'Cc: cy@example.com',
        'Reply-To: reply@example.com',
        expect.stringContaining('text/html'),
      ])
    );
    expect(mail?.headers.join('\n')).not.toContain('di@example.com');
  });

  it('lets no header in through the subject', async () => {
    await send({ subject: 'Hi\r\nBcc: eve@example.com\r\n\r\nInjected' });

    expect(received[0]?.to).toEqual(['ann@example.com']);
    expect(received[0]?.headers.filter((line) => /^(bcc|injected)/i.test(line))).toEqual([]);
    expect(received[0]?.body).toBe('World');
  });

  it('hands the refusal of the server to the model', async () => {
    refuse = '550 no such user';
    expect(await send()).toEqual({
      error: expect.stringContaining('550 no such user'),
      provider: 'smtp',
    });
    expect(received).toEqual([]);
  });

  it.each(['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'])('needs %s', async (name) => {
    vi.stubEnv(name, undefined);
    expect(await send({ provider: 'smtp' })).toMatchObject({
      error: expect.stringContaining('SMTP credentials not configured'),
    });
  });

  it('sends nothing for a run that was stopped', async () => {
    expect(await send({}, AbortSignal.abort())).toEqual({
      error: 'SMTP email request aborted',
      provider: 'smtp',
    });
    expect(received).toEqual([]);
  });
});
