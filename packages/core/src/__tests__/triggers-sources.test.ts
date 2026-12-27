import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  EmailTriggerSpec,
  GitHubTriggerSpec,
  SlackTriggerSpec,
  TriggerHttpRequest,
  WebhookTriggerSpec,
} from '@cogitator-ai/types';
import {
  headerValue,
  matchesGitHubFilter,
  MAX_FIRE_TEXT,
  readApiFire,
  readEmail,
  readGitHub,
  readSlack,
  readWebhook,
  type SourceOutcome,
} from '../triggers/sources';
import { hashTriggerToken } from '../triggers/verify';

const target = { triggerId: 'r.t', routineId: 'r' };
const SECRET = 'shared-secret';
const UNSET = { env: 'COGITATOR_TEST_UNSET_SECRET' };

const hmac = (algorithm: string, secret: string, ...parts: Array<string | Uint8Array>) => {
  const mac = createHmac(algorithm, secret);
  for (const part of parts) mac.update(part);
  return mac.digest('hex');
};

const post = (
  rawBody: string | Uint8Array,
  headers: TriggerHttpRequest['headers'] = {}
): TriggerHttpRequest => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  rawBody,
});

const form = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  post(new URLSearchParams(fields).toString(), {
    'content-type': 'application/x-www-form-urlencoded',
    ...headers,
  });

const statusOf = (outcome: SourceOutcome) =>
  outcome.kind === 'answer' ? outcome.response.status : 'event';

function eventOf(outcome: SourceOutcome) {
  if (outcome.kind !== 'event') throw new Error(JSON.stringify(outcome.response));
  return outcome.event;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('request headers', () => {
  it('are found in any case, the first of several values taken', () => {
    expect(headerValue({ 'X-Signature': ['a', 'b'] }, 'x-signature')).toBe('a');
    expect(headerValue({ 'x-signature': undefined, 'X-SIGNATURE': 'c' }, 'X-Signature')).toBe('c');
    expect(headerValue({ 'x-signature': [] }, 'x-signature')).toBeUndefined();
    expect(headerValue({ 'x-signature-256': 'a' }, 'x-signature')).toBeUndefined();
  });
});

describe('a call of an API trigger', () => {
  const spec = { kind: 'api', token: SECRET } as const;
  const call = (body: string, headers: Record<string, string> = {}) =>
    readApiFire(spec, null, post(body, { authorization: `Bearer ${SECRET}`, ...headers }), target);

  it.each<[string, string | undefined]>([
    ['no header', undefined],
    ['another scheme', `Basic ${SECRET}`],
    ['the token alone', SECRET],
    ['a shorter token', `Bearer ${SECRET.slice(0, -1)}`],
    ['two schemes', `Basic Bearer ${SECRET}`],
  ])('is refused with %s', (_label, authorization) => {
    const request = post('{}', authorization === undefined ? {} : { authorization });
    expect(statusOf(readApiFire(spec, null, request, target))).toBe(401);
  });

  it('takes the token the manager issued by its hash, and no hash in its place', () => {
    const state = { id: 'r.t', routineId: 'r', fireCount: 0, tokenHash: hashTriggerToken('cgt_a') };
    const fire = (token: string, kept: typeof state | null = state) =>
      statusOf(
        readApiFire({ kind: 'api' }, kept, post('', { authorization: `bearer ${token}` }), target)
      );
    expect(fire('cgt_a')).toBe('event');
    expect(fire('cgt_b')).toBe(401);
    expect(fire(state.tokenHash)).toBe(401);
    expect(fire('cgt_a', null)).toBe(401);
  });

  it.each<[string, string, number]>([
    ['broken JSON', '{"text":', 400],
    ['a list', '[]', 400],
    ['a text that is no string', '{"text":1}', 400],
    ['a text past the limit', JSON.stringify({ text: 'x'.repeat(MAX_FIRE_TEXT + 1) }), 413],
  ])('is refused with a body of %s', (_label, body, status) => {
    expect(statusOf(call(body))).toBe(status);
  });

  it('brings its text up to the limit and its idempotency key, or nothing', () => {
    const text = 'x'.repeat(MAX_FIRE_TEXT);
    expect(eventOf(call(JSON.stringify({ text }), { 'idempotency-key': 'k1' }))).toMatchObject({
      source: 'api',
      triggerId: 'r.t',
      routineId: 'r',
      text,
      dedupKey: 'k1',
      untrusted: true,
      verified: { method: 'bearer', ok: true },
    });
    const empty = eventOf(call(' \n'));
    expect(empty).not.toHaveProperty('text');
    expect(empty).not.toHaveProperty('dedupKey');
  });
});

describe('a generic webhook', () => {
  const spec: WebhookTriggerSpec = { kind: 'webhook', secret: SECRET };
  const body = '{"a":1}';
  const read = (signature: string | undefined, extra: Partial<WebhookTriggerSpec> = {}) =>
    readWebhook(
      { ...spec, ...extra },
      post(body, signature === undefined ? {} : { 'x-signature': signature }),
      target
    );

  it.each<[string, string | undefined, Partial<WebhookTriggerSpec>, SourceOutcome['kind']]>([
    ['bare hex', hmac('sha256', SECRET, body), {}, 'event'],
    ['uppercase hex', `SHA256=${hmac('sha256', SECRET, body).toUpperCase()}`, {}, 'event'],
    ['sha512', `sha512=${hmac('sha512', SECRET, body)}`, { algorithm: 'sha512' }, 'event'],
    ['no signature', undefined, {}, 'answer'],
    ['an empty signature', '', {}, 'answer'],
    ['another secret', hmac('sha256', 'other', body), {}, 'answer'],
    ['another body', hmac('sha256', SECRET, '{"a":2}'), {}, 'answer'],
    [
      'a weaker algorithm than set',
      hmac('sha256', SECRET, body),
      { algorithm: 'sha512' },
      'answer',
    ],
  ])('signed with %s', (_label, signature, extra, kind) => {
    expect(read(signature, extra).kind).toBe(kind);
  });

  it('is read by the header the trigger names, not the default one', () => {
    const signature = hmac('sha256', SECRET, body);
    const named = { ...spec, signatureHeader: 'X-Hook-Mac' };
    expect(statusOf(readWebhook(named, post(body, { 'x-hook-mac': signature }), target))).toBe(
      'event'
    );
    expect(statusOf(readWebhook(named, post(body, { 'x-signature': signature }), target))).toBe(
      401
    );
  });

  it('is checked over the raw bytes, which need not be text', () => {
    const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x41]);
    const signature = hmac('sha256', SECRET, bytes);
    const request = (raw: Uint8Array) =>
      post(raw, { 'content-type': 'application/octet-stream', 'x-signature': signature });
    expect(statusOf(readWebhook(spec, request(bytes), target))).toBe('event');
    const sameText = new Uint8Array([0xfd, 0xfe, 0x00, 0x41]);
    expect(Buffer.from(sameText).toString()).toBe(Buffer.from(bytes).toString());
    expect(statusOf(readWebhook(spec, request(sameText), target))).toBe(401);
  });

  it('brings JSON parsed and anything else as text, with its delivery id', () => {
    const signed = (raw: string, headers: Record<string, string>) =>
      readWebhook(
        { ...spec, deliveryHeader: 'x-delivery' },
        post(raw, { 'x-signature': hmac('sha256', SECRET, raw), ...headers }),
        target
      );
    expect(eventOf(signed(body, { 'x-delivery': 'd1' }))).toMatchObject({
      payload: { a: 1 },
      dedupKey: 'd1',
      verified: { method: 'hmac', ok: true },
    });
    expect(eventOf(signed('up', { 'content-type': 'text/plain' }))).toMatchObject({
      payload: 'up',
      text: 'up',
    });
    expect(statusOf(signed('{"a":', {}))).toBe(400);
  });
});

describe('a GitHub delivery', () => {
  const spec: GitHubTriggerSpec = { kind: 'github', secret: SECRET };
  const deliver = (
    raw: string,
    headers: Record<string, string> = {},
    extra: Partial<GitHubTriggerSpec> = {}
  ) =>
    readGitHub(
      { ...spec, ...extra },
      post(raw, {
        'x-github-event': 'issues',
        'x-hub-signature-256': `sha256=${hmac('sha256', SECRET, raw)}`,
        ...headers,
      }),
      target
    );

  it('is refused unsigned, or signed the old SHA-1 way', () => {
    const request = post('{}', {
      'x-github-event': 'issues',
      'x-hub-signature': `sha1=${hmac('sha1', SECRET, '{}')}`,
    });
    expect(statusOf(readGitHub(spec, request, target))).toBe(401);
    expect(
      statusOf(deliver('{}', { 'x-hub-signature-256': `sha1=${hmac('sha1', SECRET, '{}')}` }))
    ).toBe(401);
  });

  it('reads the JSON of a form body, signed as it was sent', () => {
    const payload = JSON.stringify({ action: 'opened', issue: { title: 'a & b' } });
    const raw = new URLSearchParams({ payload }).toString();
    const headers = { 'content-type': 'application/x-www-form-urlencoded' };
    expect(eventOf(deliver(raw, headers))).toMatchObject({
      name: 'issues.opened',
      payload: { issue: { title: 'a & b' } },
    });
    expect(statusOf(deliver('payload=%7B', headers))).toBe(400);
    expect(statusOf(deliver('{"action":'))).toBe(400);
  });

  it.each<[string[], string, number | 'event']>([
    [['issues'], 'opened', 'event'],
    [['issues.closed', 'push'], 'opened', 202],
    [['issues.opened'], '', 202],
    [[], 'opened', 202],
  ])('takes the events %j for the action "%s"', (events, action, status) => {
    const raw = JSON.stringify(action ? { action } : {});
    expect(statusOf(deliver(raw, {}, { events }))).toBe(status);
  });

  it('takes only what every filter matches', () => {
    const raw = JSON.stringify({ a: 1, b: 2 });
    const both = [
      { field: 'a', equals: 1 },
      { field: 'b', equals: 2 },
    ];
    expect(statusOf(deliver(raw, {}, { filters: both }))).toBe('event');
    expect(statusOf(deliver(raw, {}, { filters: [both[0], { field: 'b', equals: 3 }] }))).toBe(202);
  });

  it('brings what people wrote as its text', () => {
    const text = (payload: unknown) => eventOf(deliver(JSON.stringify(payload))).text;
    expect(
      text({
        issue: { title: 'Crash', body: 'It crashes' },
        comment: { body: 'Same here' },
      })
    ).toBe('Crash\n\nIt crashes\n\nSame here');
    expect(text({ release: { name: 'v2', body: 'Notes' }, review: { body: 'LGTM' } })).toBe(
      'v2\n\nNotes\n\nLGTM'
    );
    expect(text({ issue: { title: '', body: null } })).toBeUndefined();
  });
});

describe('matchesGitHubFilter', () => {
  const payload = {
    n: 12,
    draft: false,
    title: 'fix: crash',
    labels: [{ name: 'bug' }, 'plain'],
    release: { tag: 'v1.2' },
  };
  it.each([
    [{ field: 'title', contains: 'crash' }, true],
    [{ field: 'title', contains: 'Crash' }, false],
    [{ field: 'labels', contains: 'bug' }, true],
    [{ field: 'labels', contains: 'plain' }, true],
    [{ field: 'labels', contains: 'bu' }, false],
    [{ field: 'n', contains: '1' }, false],
    [{ field: 'n', matches: '\\d+' }, true],
    [{ field: 'release.tag', matches: 'v1|v2' }, false],
    [{ field: 'release.tag.length', matches: '\\d' }, false],
    [{ field: 'labels', matches: '.*' }, false],
    [{ field: 'release.tag', matches: 'v1\\..+' }, true],
    [{ field: 'title', matches: 'fix: .*', contains: 'docs' }, false],
    [{ field: 'title', matches: '(' }, false],
  ])('%j gives %s', (filter, expected) => {
    expect(matchesGitHubFilter(payload, filter)).toBe(expected);
  });
});

describe('inbound mail', () => {
  const now = Date.parse('2026-03-02T09:00:00Z');
  const mailgun: EmailTriggerSpec = {
    kind: 'email',
    provider: 'mailgun',
    signingKey: SECRET,
  } as EmailTriggerSpec;
  const signed = (ageSeconds: number, fields: Record<string, string> = {}) => {
    const timestamp = String(now / 1000 - ageSeconds);
    return form({
      timestamp,
      token: 'tok',
      signature: hmac('sha256', SECRET, timestamp, 'tok'),
      ...fields,
    });
  };
  const frozen = () => vi.useFakeTimers({ now, toFake: ['Date'] });

  it.each<[number, number | undefined, number | 'event']>([
    [300, undefined, 'event'],
    [301, undefined, 401],
    [-300, undefined, 'event'],
    [-301, undefined, 401],
    [60, 30, 401],
    [900, 1_000, 'event'],
  ])(
    'a Mailgun signature %d s old, with maxAgeSeconds %s, gives %s',
    async (age, maxAgeSeconds, status) => {
      frozen();
      const spec = { ...mailgun, ...(maxAgeSeconds !== undefined && { maxAgeSeconds }) };
      expect(statusOf(await readEmail(spec, signed(age), target))).toBe(status);
    }
  );

  it('a Mailgun signature may start one run for as long as it is taken, in any case of its hex', async () => {
    frozen();
    const replayOf = async (request: TriggerHttpRequest) => {
      const outcome = await readEmail({ ...mailgun, maxAgeSeconds: 60 }, request, target);
      return outcome.kind === 'event' ? outcome.replay : undefined;
    };
    const first = await replayOf(signed(0));
    const timestamp = String(now / 1000);
    const upper = signed(0, {
      signature: hmac('sha256', SECRET, timestamp, 'tok').toUpperCase(),
    });
    expect(first?.ttlMs).toBe(120_000);
    expect(await replayOf(upper)).toEqual(first);
    expect(await replayOf(signed(1))).not.toEqual(first);
  });

  it('Mailgun mail with an empty signature is refused', async () => {
    frozen();
    expect(statusOf(await readEmail(mailgun, signed(0, { signature: '' }), target))).toBe(401);
  });

  it('Mailgun JSON is signed over its body, by its headers', async () => {
    frozen();
    const body = JSON.stringify({ from: 'a@example.com', subject: 'Hi', 'body-plain': 'Text' });
    const timestamp = String(now / 1000);
    const request = (raw: string) =>
      post(raw, {
        'x-mailgun-timestamp': timestamp,
        'x-mailgun-signature': hmac('sha256', SECRET, timestamp, body),
      });
    expect(eventOf(await readEmail(mailgun, request(body), target))).toMatchObject({
      actor: 'a@example.com',
      text: 'Subject: Hi\n\nText',
      verified: { method: 'mailgun', ok: true },
    });
    expect(statusOf(await readEmail(mailgun, request(body.replace('Text', 'Fake')), target))).toBe(
      401
    );
  });

  const postmark = (extra: Partial<EmailTriggerSpec>): EmailTriggerSpec =>
    ({ kind: 'email', provider: 'postmark', ...extra }) as EmailTriggerSpec;
  const basic = (credentials: string) => ({
    authorization: `Basic ${Buffer.from(credentials).toString('base64')}`,
  });

  it.each<[string, Partial<EmailTriggerSpec>, TriggerHttpRequest, number | 'event']>([
    [
      'the token in the URL',
      { token: SECRET },
      { ...post('{}'), query: { token: SECRET } },
      'event',
    ],
    ['a wrong token', { token: SECRET }, { ...post('{}'), query: { token: 'x' } }, 401],
    ['nothing set to check', {}, { ...post('{}'), query: { token: '' } }, 503],
    ['a token whose variable is not set', { token: UNSET }, { ...post('{}'), query: {} }, 503],
    ['an empty token', { token: '' }, { ...post('{}'), query: { token: '' } }, 503],
    [
      'basic auth',
      { basicAuth: { username: 'u', password: 'p:q' } },
      post('{}', basic('u:p:q')),
      'event',
    ],
    [
      'a basic password whose variable is not set',
      { basicAuth: { username: 'u', password: UNSET } },
      post('{}', basic('u:undefined')),
      503,
    ],
    [
      'basic auth after a wrong token',
      { token: SECRET, basicAuth: { username: 'u', password: 'p' } },
      post('{}', { 'x-webhook-token': 'x', ...basic('u:p') }),
      'event',
    ],
  ])('from Postmark with %s', async (_label, spec, request, status) => {
    expect(statusOf(await readEmail(postmark(spec), request, target))).toBe(status);
  });

  const read = async (spec: Partial<EmailTriggerSpec>, request: TriggerHttpRequest) =>
    readEmail(
      postmark({ token: SECRET, ...spec }),
      { ...request, query: { token: SECRET } },
      target
    );

  it('from Postmark brings the sender, the reply without what it quotes, and its id', async () => {
    const mail = {
      From: 'Bob <bob@example.com>',
      FromFull: { Email: 'bob@example.com' },
      Subject: 'Re: plan',
      TextBody: 'Yes\n> quoted',
      StrippedTextReply: 'Yes',
      MessageID: 'pm-1',
    };
    const event = eventOf(await read({}, post(JSON.stringify(mail))));
    expect(event).toMatchObject({
      source: 'email',
      actor: 'bob@example.com',
      text: 'Subject: Re: plan\n\nYes',
      dedupKey: 'pm-1',
      payload: mail,
    });
    expect(statusOf(await read({}, post('[]')))).toBe(400);
  });

  it.each([
    ['{a.example : pass}', 'pass'],
    ['softfail', 'fail'],
    ['neutral', 'none'],
  ])('from SendGrid tells what it reported of SPF: %s', async (SPF, detail) => {
    const mail = form({ from: 'c@example.com', subject: '', text: 'Hello', SPF });
    const event = eventOf(await read({ provider: 'sendgrid' }, mail));
    expect(event).toMatchObject({
      actor: 'c@example.com',
      text: 'Hello',
      verified: { method: 'secret', ok: true, detail },
    });
  });

  it('takes the names of attached files, not their contents', async () => {
    const data = new FormData();
    data.set('from', 'd@example.com');
    data.set('text', 'See attached');
    data.set('attachment1', new File(['secret contents'], 'report.pdf'));
    const encoded = new Response(data);
    const contentType = encoded.headers.get('content-type')!;
    const raw = new Uint8Array(await encoded.arrayBuffer());
    const event = eventOf(
      await read({ provider: 'sendgrid' }, post(raw, { 'content-type': contentType }))
    );
    expect(event.payload).toMatchObject({ attachment1: '[file report.pdf]' });
    expect(JSON.stringify(event)).not.toContain('secret contents');
  });

  it('is read by the parser of the trigger, whose failure is a bad request', async () => {
    const parsed = await read(
      { parse: async () => ({ from: 'e@example.com', text: 'parsed', messageId: 'm' }) },
      post('raw')
    );
    expect(eventOf(parsed)).toMatchObject({ text: 'parsed', dedupKey: 'm' });
    const broken = await read(
      {
        parse: async () => {
          throw new Error('no');
        },
      },
      post('raw')
    );
    expect(statusOf(broken)).toBe(400);
  });
});

describe('a Slack callback', () => {
  const now = Date.parse('2026-03-02T09:00:00Z');
  const spec: SlackTriggerSpec = { kind: 'slack', signingSecret: SECRET };
  const send = (
    payload: unknown,
    { age = 0, signature, events }: { age?: number; signature?: string; events?: string[] } = {}
  ) => {
    vi.useFakeTimers({ now, toFake: ['Date'] });
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const timestamp = String(now / 1000 - age);
    return readSlack(
      { ...spec, ...(events && { events }) },
      post(raw, {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': signature ?? `v0=${hmac('sha256', SECRET, `v0:${timestamp}:${raw}`)}`,
      }),
      target
    );
  };
  const message = (event: Record<string, unknown>) => ({
    type: 'event_callback',
    event_id: 'E1',
    event: { type: 'message', user: 'U1', text: 'hi', ...event },
  });

  it.each([
    [300, 'event'],
    [301, 401],
    [-300, 'event'],
    [-301, 401],
  ])('%d s old gives %s', (age, status) => {
    expect(statusOf(send(message({}), { age }))).toBe(status);
  });

  it('is refused unsigned, or with a signature of another version', () => {
    const raw = JSON.stringify(message({}));
    const hex = hmac('sha256', SECRET, `v0:${now / 1000}:${raw}`);
    expect(statusOf(send(raw, { signature: '' }))).toBe(401);
    expect(statusOf(send(raw, { signature: hex }))).toBe(401);
    expect(statusOf(send(raw, { signature: `v1=${hex}` }))).toBe(401);
    expect(statusOf(send(raw, { signature: `v0=${hex}` }))).toBe('event');
  });

  it('answers the URL check only when it is signed', () => {
    const check = { type: 'url_verification', challenge: 'c' };
    expect(statusOf(send(check, { signature: 'v0=00' }))).toBe(401);
    expect(send(check)).toMatchObject({ response: { status: 200, body: { challenge: 'c' } } });
  });

  it.each<[string, unknown, number]>([
    ['broken JSON', '{"type":', 400],
    ['a list', [], 400],
    ['another callback', { type: 'app_rate_limited' }, 200],
    ['a message of a bot', message({ subtype: 'bot_message' }), 200],
  ])('starts nothing from %s', (_label, payload, status) => {
    expect(statusOf(send(payload))).toBe(status);
  });

  it('brings who wrote what, for the events the trigger takes', () => {
    expect(eventOf(send(message({}), { events: ['message'] }))).toMatchObject({
      source: 'slack',
      name: 'message',
      actor: 'U1',
      text: 'hi',
      dedupKey: 'E1',
      verified: { method: 'slack', ok: true },
    });
    expect(statusOf(send(message({}), { events: ['app_mention'] }))).toBe(200);
  });
});

describe.each([
  ['whose variable is not set', UNSET],
  ['that is empty in code', ''],
])('a trigger with a secret %s', (_kind, unset) => {
  it.each<[string, () => SourceOutcome | Promise<SourceOutcome>]>([
    [
      'webhook',
      () =>
        readWebhook(
          { kind: 'webhook', secret: unset },
          post('{}', { 'x-signature': hmac('sha256', '', '{}') }),
          target
        ),
    ],
    [
      'GitHub',
      () =>
        readGitHub(
          { kind: 'github', secret: unset },
          post('{}', { 'x-hub-signature-256': `sha256=${hmac('sha256', '', '{}')}` }),
          target
        ),
    ],
    ['Slack', () => readSlack({ kind: 'slack', signingSecret: unset }, post('{}'), target)],
    [
      'Mailgun',
      () =>
        readEmail(
          { kind: 'email', provider: 'mailgun', signingKey: unset } as EmailTriggerSpec,
          form({}),
          target
        ),
    ],
  ])('answers 503: %s', async (_label, read) => {
    expect(statusOf(await read())).toBe(503);
  });
});
