import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:net';
import type { ChannelMessage } from '@cogitator-ai/types';
import { ThreadsAccount } from '../channels/threads/account';
import { ThreadsChannel, verifyThreadsSignature } from '../channels/threads/channel';
import { ThreadsFeed } from '../channels/threads/feed';
import { statusOfRawRequest } from './raw-request';

const SECRET = 'app-secret';
const later = () => new Date(Date.now() + 60_000).toISOString();

interface Call {
  method: string;
  path: string;
  params: Record<string, string>;
}

function graph(
  data: {
    mentions?: unknown[];
    own?: unknown[];
    conversations?: Record<string, unknown[]>;
    mentionsForbidden?: boolean;
  } = {}
) {
  const calls: Call[] = [];
  let containers = 0;
  const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const params = Object.fromEntries(
      method === 'POST' ? new URLSearchParams(String(init?.body)) : url.searchParams
    );
    const path = url.pathname.replace('/v1.0/', '');
    calls.push({ method, path, params });
    const json = (body: unknown) => Response.json(body);
    if (path === 'me' && params.fields === 'id,username')
      return json({ id: '1', username: 'mybot' });
    const paged = (items: unknown[]) => {
      const start = Number(params.after ?? 0);
      const limit = Number(params.limit ?? 25);
      const page = items.slice(start, start + limit);
      const end = start + page.length;
      return json({
        data: page,
        paging: {
          cursors: { before: String(start), after: String(end) },
          ...(end < items.length && {
            next: `https://graph.threads.net/v1.0/${path}?after=${end}`,
          }),
        },
      });
    };
    if (path === 'me/mentions' && data.mentionsForbidden) {
      return Response.json(
        {
          error: {
            message: 'Application does not have permission for this action',
            type: 'OAuthException',
            code: 10,
            fbtrace_id: 'A1b2C3',
          },
        },
        { status: 403 }
      );
    }
    if (path === 'me/mentions') return paged(data.mentions ?? []);
    if (path === 'me/threads' && method === 'GET') return json({ data: data.own ?? [] });
    if (path.endsWith('/conversation'))
      return paged(data.conversations?.[path.split('/')[0]] ?? []);
    if (path === 'me/threads_publishing_limit')
      return json({
        data: [
          {
            quota_usage: 0,
            config: { quota_total: 250 },
            reply_quota_usage: 0,
            reply_config: { quota_total: 1000 },
          },
        ],
      });
    if (path === 'me/threads') return json({ id: `container-${++containers}` });
    if (path === 'me/threads_publish') return json({ id: `media-${containers}` });
    if (params.fields === 'status,error_message') return json({ status: 'FINISHED' });
    if (params.fields === 'permalink') return json({ permalink: `https://threads.net/${path}` });
    return json({ id: path });
  });
  return { calls, fetch: fetchImpl as unknown as typeof fetch };
}

const channels: ThreadsChannel[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const channel of channels.splice(0)) await channel.stop();
});

function created(api: ReturnType<typeof graph>, webhook?: { port?: number }) {
  const channel = new ThreadsChannel({
    accessToken: 'token',
    accessTokenExpiresAt: Date.now() + 50 * 24 * 60 * 60 * 1000,
    fetch: api.fetch,
    ...(webhook && { webhook: { appSecret: SECRET, verifyToken: 'verify-me', ...webhook } }),
  });
  channels.push(channel);
  const received: ChannelMessage[] = [];
  channel.onMessage(async (msg) => void received.push(msg));
  return { channel, received };
}

async function started(api: ReturnType<typeof graph>, webhook?: { port?: number }) {
  const made = created(api, webhook);
  await made.channel.start();
  return made;
}

function signed(payload: unknown) {
  const rawBody = JSON.stringify(payload);
  return {
    method: 'POST',
    query: {},
    headers: {
      'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(rawBody).digest('hex')}`,
    },
    rawBody,
  };
}

const reply = (
  id: string,
  text: string,
  username = 'reader',
  extra: Record<string, unknown> = {}
) => ({
  id,
  username,
  text,
  media_type: 'TEXT_POST',
  timestamp: later(),
  replied_to: { id: 'root-post' },
  root_post: { id: 'root-post', owner_id: '1', username: 'mybot' },
  ...extra,
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('ThreadsChannel webhooks', () => {
  it('answers the verification Meta sends for the callback URL', async () => {
    const { channel } = await started(graph(), {});
    expect(
      await channel.handleWebhook({
        method: 'GET',
        query: {
          'hub.mode': 'subscribe',
          'hub.verify_token': 'verify-me',
          'hub.challenge': '12345',
        },
        headers: {},
      })
    ).toEqual({ status: 200, body: '12345' });
    expect(
      (
        await channel.handleWebhook({
          method: 'GET',
          query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': '1' },
          headers: {},
        })
      ).status
    ).toBe(403);
  });

  it('delivers signed replies and mentions, in either payload shape, once each', async () => {
    const { channel, received } = await started(graph(), {});
    const threadsShape = {
      app_id: '1',
      topic: 'moderate',
      values: { value: reply('r1', '@mybot is this true?'), field: 'replies' },
    };
    expect(await channel.handleWebhook(signed(threadsShape))).toEqual({ status: 200, body: 'OK' });
    const metaShape = {
      entry: [
        {
          changes: [
            {
              field: 'mentions',
              value: reply('m1', 'hey @mybot', 'fan', { replied_to: undefined }),
            },
          ],
        },
      ],
    };
    await channel.handleWebhook(signed(metaShape));
    await channel.handleWebhook(signed(threadsShape));
    await settle();
    expect(received.map((m) => [m.id, m.text, m.userId])).toEqual([
      ['r1', 'is this true?', 'reader'],
      ['m1', 'hey @mybot', 'fan'],
    ]);
    expect(received[0]).toMatchObject({
      channelType: 'threads',
      channelId: 'post:r1',
      groupId: 'thread:root-post',
      conversationId: 'thread:root-post',
      replyTo: 'root-post',
    });
  });

  it('refuses deliveries that are not signed with the app secret, and skips its own posts', async () => {
    const { channel, received } = await started(graph(), {});
    const forged = {
      ...signed({ values: { value: reply('x', 'forged') } }),
      headers: { 'x-hub-signature-256': 'sha256=00' },
    };
    expect((await channel.handleWebhook(forged)).status).toBe(401);
    await channel.handleWebhook(signed({ values: { value: reply('own', 'mine', 'mybot') } }));
    await settle();
    expect(received).toEqual([]);
    expect(verifyThreadsSignature('body', undefined, SECRET)).toBe(false);
  });

  it('skips its own replies when a delivery comes before start(), loading its username once', async () => {
    const api = graph();
    const { channel, received } = created(api, {});
    await channel.handleWebhook(signed({ values: { value: reply('own', 'mine', 'mybot') } }));
    await channel.handleWebhook(signed({ values: { value: reply('r1', 'a question') } }));
    await settle();
    expect(received.map((m) => m.id)).toEqual(['r1']);
    expect(
      api.calls.filter((c) => c.path === 'me' && c.params.fields === 'id,username')
    ).toHaveLength(1);
  });

  it('runs its own webhook server when given a port', async () => {
    const port = await freePort();
    const { received } = await started(graph(), { port });
    const base = `http://127.0.0.1:${port}/threads/webhook`;
    const verify = await fetch(
      `${base}?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=abc`
    );
    expect(await verify.text()).toBe('abc');
    const delivery = signed({ values: { value: reply('w1', 'over HTTP') } });
    const posted = await fetch(base, {
      method: 'POST',
      headers: delivery.headers,
      body: delivery.rawBody,
    });
    expect(posted.status).toBe(200);
    await settle();
    expect(received.map((m) => m.text)).toEqual(['over HTTP']);
    expect((await fetch(`http://127.0.0.1:${port}/elsewhere`)).status).toBe(404);
  });

  it('answers a request line that is no address, and goes on', async () => {
    const port = await freePort();
    await started(graph(), { port });
    expect(await statusOfRawRequest(port, 'POST //% HTTP/1.1')).toContain('400');
    expect((await fetch(`http://127.0.0.1:${port}/elsewhere`)).status).toBe(404);
  });

  it('drops a delivery over 1 MB, and answers the next', async () => {
    const port = await freePort();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { received } = await started(graph(), { port });
    const post = ({ headers, rawBody }: ReturnType<typeof signed>) =>
      fetch(`http://127.0.0.1:${port}/threads/webhook`, { method: 'POST', headers, body: rawBody });
    const huge = signed({ values: { value: reply('big', 'x'.repeat(1024 * 1024)) } });
    await expect(post(huge)).rejects.toThrow();
    expect((await post(signed({ values: { value: reply('w1', 'next') } }))).status).toBe(200);
    await settle();
    expect(received.map((m) => m.text)).toEqual(['next']);
  });

  it('fails to start on a port that is taken, and frees its port when it stops', async () => {
    const port = await freePort();
    const { channel } = await started(graph(), { port });
    await expect(created(graph(), { port }).channel.start()).rejects.toThrow('EADDRINUSE');
    await channel.stop();
    await started(graph(), { port });
  });

  it.each([
    ['is not JSON', 'not json', 400],
    ['holds no posts', 'null', 200],
    ['holds something else', '{"entry":[null,{"changes":[7]}],"values":["x",{"value":{}}]}', 200],
  ])('hands nothing over for a signed delivery that %s', async (_name, rawBody, status) => {
    const { channel, received } = await started(graph(), {});
    const signature = createHmac('sha256', SECRET).update(rawBody).digest('hex');
    const response = await channel.handleWebhook({
      method: 'POST',
      query: {},
      headers: { 'x-hub-signature-256': `sha256=${signature}` },
      rawBody,
    });
    expect(response.status).toBe(status);
    await settle();
    expect(received).toEqual([]);
  });

  it('goes on to the next post when one could not be handled', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { channel } = await started(graph(), {});
    const handled = vi.fn().mockRejectedValueOnce(new Error('LLM down')).mockResolvedValue(null);
    channel.onMessage(handled);
    await channel.handleWebhook(
      signed({ values: [{ value: reply('r1', 'one') }, { value: reply('r2', 'two') }] })
    );
    await settle();
    expect(handled).toHaveBeenCalledTimes(2);
  });
});

describe('ThreadsChannel without webhooks', () => {
  it('polls mentions and replies under its latest posts, newer than its start', async () => {
    const old = new Date(Date.now() - 60_000).toISOString();
    const api = graph({
      mentions: [
        reply('m1', 'mention me'),
        reply('m-old', 'too old', 'reader', { timestamp: old }),
      ],
      own: [{ id: 'root-post' }],
      conversations: {
        'root-post': [reply('c1', 'a reply'), reply('c-own', 'my own reply', 'mybot')],
      },
    });
    const { channel, received } = await started(api);
    await channel.poll();
    await channel.poll();
    expect(received.map((m) => m.id).sort()).toEqual(['c1', 'm1']);
    expect(api.calls.find((c) => c.path === 'me/mentions')?.params.fields).toContain('replied_to');
  });

  it('pages back through a burst of mentions and replies between two polls', async () => {
    const at = later();
    const mention = (n: number) => ({
      id: `m${n}`,
      text: `@mybot question ${n}`,
      username: 'fan',
      timestamp: at,
    });
    const reply = (n: number) => ({
      id: `r${n}`,
      text: `reply ${n}`,
      username: 'reader',
      timestamp: at,
      replied_to: { id: 'post-1' },
      root_post: { id: 'post-1' },
    });
    const api = graph({
      mentions: Array.from({ length: 60 }, (_, n) => mention(n)),
      own: [{ id: 'post-1', timestamp: at }],
      conversations: { 'post-1': Array.from({ length: 120 }, (_, n) => reply(n)) },
    });
    const { channel, received } = await started(api);
    await channel.poll();
    expect(received.filter((m) => m.id.startsWith('m'))).toHaveLength(60);
    expect(received.filter((m) => m.id.startsWith('r'))).toHaveLength(120);
    expect(api.calls.filter((c) => c.path === 'me/mentions')).toHaveLength(3);
    expect(api.calls.find((c) => c.path === 'post-1/conversation')?.params.reverse).toBe('true');
  });

  it('reads on from where a poll stopped when a burst is longer than one poll reads', async () => {
    const at = later();
    const api = graph({
      mentions: Array.from({ length: 300 }, (_, n) => ({
        id: `m${n}`,
        text: `@mybot question ${n}`,
        username: 'fan',
        timestamp: at,
      })),
      own: [],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { channel, received } = await started(api);
    await channel.poll();
    expect(received).toHaveLength(250);
    await channel.poll();
    expect(new Set(received.map((m) => m.id)).size).toBe(300);
    warn.mockRestore();
  });

  it('still answers replies when the app may not read mentions, saying so once', async () => {
    const api = graph({
      mentionsForbidden: true,
      own: [{ id: 'root-post' }],
      conversations: { 'root-post': [reply('c1', 'a reply')] },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { channel, received } = await started(api);
    await channel.poll();
    await channel.poll();
    expect(received.map((m) => m.id)).toEqual(['c1']);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain('threads_manage_mentions');
    expect(api.calls.filter((c) => c.path === 'me/mentions')).toHaveLength(1);
    warn.mockRestore();
  });

  it('reads the webhook signature header in any letter case', async () => {
    const { channel, received } = await started(graph(), {});
    const delivery = signed({ values: { value: reply('h1', 'hi @mybot'), field: 'mentions' } });
    const response = await channel.handleWebhook({
      ...delivery,
      headers: { 'X-Hub-Signature-256': delivery.headers['x-hub-signature-256'] },
    });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(received.map((m) => m.id)).toEqual(['h1']));
  });

  it('keeps renewing a shared token while a feed still holds the account', async () => {
    vi.useFakeTimers();
    try {
      const api = graph();
      const account = new ThreadsAccount({
        accessToken: 'token',
        accessTokenExpiresAt: Date.now() + 30 * 24 * 3600_000,
        fetch: api.fetch,
      });
      const feed = new ThreadsFeed({ account });
      const channel = new ThreadsChannel({ account, pollInterval: 60_000 });
      await feed.connect();
      await channel.start();
      await channel.stop();
      expect(vi.getTimerCount()).toBe(1);
      await feed.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes replies to its posts and mentions from a conversation, not what people answer each other', async () => {
    const api = graph({
      own: [{ id: 'root-post' }],
      conversations: {
        'root-post': [
          reply('to-bot', 'is this true?'),
          reply('bot-answer', 'yes, it is', 'mybot', { replied_to: { id: 'to-bot' } }),
          reply('to-bot-answer', 'thanks!', 'reader', { replied_to: { id: 'bot-answer' } }),
          reply('between-people', 'I disagree', 'other', { replied_to: { id: 'to-bot' } }),
          reply('mention', '@mybot what do you think?', 'other', {
            replied_to: { id: 'between-people' },
          }),
          reply('other-mention', '@mybot.fan agreed', 'third', {
            replied_to: { id: 'between-people' },
          }),
        ],
      },
    });
    const { channel, received } = await started(api);
    await channel.poll();
    expect(received.map((m) => m.id).sort()).toEqual(['mention', 'to-bot', 'to-bot-answer']);
    expect(received.find((m) => m.id === 'mention')?.text).toBe('what do you think?');
  });

  it('answers under a post as a chain of replies within 500, and posts to its feed', async () => {
    const api = graph();
    const { channel } = await started(api);
    const answer = Array.from({ length: 30 }, (_, i) => `Point ${i} of the answer.`).join(' ');
    const first = await channel.sendText('post:17890', answer);
    const containers = api.calls.filter((c) => c.path === 'me/threads' && c.method === 'POST');
    expect(containers.length).toBeGreaterThan(1);
    expect(containers[0].params.reply_to_id).toBe('17890');
    expect(containers[1].params.reply_to_id).toBe('media-1');
    for (const container of containers)
      expect(container.params.text.length).toBeLessThanOrEqual(500);
    expect(first).toBe('media-1');
    await channel.sendText('feed', 'A new post');
    expect(
      api.calls.filter((c) => c.path === 'me/threads' && c.method === 'POST').at(-1)?.params
        .reply_to_id
    ).toBeUndefined();
    await expect(channel.sendText('feed', '')).rejects.toThrow('Nothing to send');
    await expect(channel.editText()).rejects.toThrow('cannot be edited');
    await expect(channel.sendText('dm:1', 'x')).rejects.toThrow('Unknown channel id');
  });
});
