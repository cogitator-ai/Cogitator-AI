import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent, Cogitator } from '@cogitator-ai/core';
import { BlueskyAccount, BlueskyChannel, BlueskyFeed, Gateway } from '@cogitator-ai/channels';
import { MockLLMBackend } from '@cogitator-ai/test-utils';

const DID = 'did:plc:cogibot';
const ANN = { did: 'did:plc:ann', handle: 'ann.test', displayName: 'Ann' };
const CID = 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const PNG = Buffer.from('png bytes');

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** An access or refresh token whose claims the client reads, as a PDS signs them */
const jwt = (scope: string, issued: number) =>
  `${encode({ alg: 'none' })}.${encode({ scope, sub: DID, jti: `${issued}`, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

interface Stored {
  uri: string;
  cid: string;
  value: Record<string, unknown>;
}

/** A PDS played by a local server: sessions that can be expired, blobs, records, notifications. */
class FakePds {
  readonly records: Stored[] = [];
  readonly blobs: { type?: string; bytes: string }[] = [];
  readonly signIns: string[] = [];
  notifications: Record<string, unknown>[] = [];
  url = '';
  private access = '';
  private refresh = '';
  private issued = 0;
  private server?: Server;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.answer(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Ends the access token, as two hours do, leaving the refresh token good */
  expireAccess(): void {
    this.access = 'expired';
  }

  private session(kind: string) {
    this.signIns.push(kind);
    this.access = jwt('com.atproto.access', ++this.issued);
    this.refresh = jwt('com.atproto.refresh', ++this.issued);
    return {
      did: DID,
      handle: 'cogi.test',
      active: true,
      accessJwt: this.access,
      refreshJwt: this.refresh,
    };
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const json = (status: number, value: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    const url = new URL(req.url ?? '/', this.url);
    const method = url.pathname.replace('/xrpc/', '');
    const bearer = req.headers.authorization?.replace('Bearer ', '');

    if (method === 'com.atproto.server.createSession') {
      const { identifier, password } = JSON.parse(body.toString()) as Record<string, string>;
      if (identifier !== 'cogi.test' || password !== 'e2e-app-password') {
        return void json(401, { error: 'AuthenticationRequired', message: 'Invalid password' });
      }
      return void json(200, this.session('password'));
    }
    if (method === 'com.atproto.server.refreshSession') {
      if (bearer !== this.refresh) return void json(400, { error: 'ExpiredToken', message: 'old' });
      return void json(200, this.session('refresh'));
    }
    if (bearer !== this.access) {
      return void json(400, { error: 'ExpiredToken', message: 'Token has expired' });
    }
    switch (method) {
      case 'com.atproto.repo.uploadBlob': {
        this.blobs.push({ type: req.headers['content-type'], bytes: body.toString() });
        return void json(200, {
          blob: {
            $type: 'blob',
            ref: { $link: CID },
            mimeType: req.headers['content-type'],
            size: body.length,
          },
        });
      }
      case 'com.atproto.repo.createRecord': {
        const input = JSON.parse(body.toString()) as {
          repo: string;
          collection: string;
          rkey?: string;
          record: Record<string, unknown>;
        };
        const rkey = input.rkey ?? `3krec${this.records.length}`;
        const uri = `at://${input.repo}/${input.collection}/${rkey}`;
        this.records.push({ uri, cid: CID, value: input.record });
        return void json(200, { uri, cid: CID });
      }
      case 'com.atproto.repo.getRecord': {
        const found = this.records.find((record) =>
          record.uri.endsWith(`/${url.searchParams.get('rkey')}`)
        );
        return void (found ? json(200, found) : json(400, { error: 'RecordNotFound' }));
      }
      case 'com.atproto.repo.deleteRecord': {
        const { rkey } = JSON.parse(body.toString()) as { rkey: string };
        const at = this.records.findIndex((record) => record.uri.endsWith(`/${rkey}`));
        if (at >= 0) this.records.splice(at, 1);
        return void json(200, {});
      }
      case 'app.bsky.notification.listNotifications':
        return void json(200, { notifications: this.notifications });
      case 'app.bsky.notification.updateSeen': {
        const { seenAt } = JSON.parse(body.toString()) as { seenAt: string };
        this.notifications = this.notifications.map((item) => ({
          ...item,
          isRead: String(item.indexedAt) <= seenAt,
        }));
        return void res.writeHead(200).end();
      }
      case 'app.bsky.feed.getPosts': {
        const uri = url.searchParams.get('uris')!;
        const seen = this.notifications.find((item) => item.uri === uri)!;
        return void json(200, {
          posts: [{ uri, cid: CID, author: ANN, record: seen.record, indexedAt: seen.indexedAt }],
        });
      }
      default:
        return void json(501, { error: 'MethodNotImplemented', message: method });
    }
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }
}

describe('Bluesky on the AT Protocol client and wire', () => {
  const pds = new FakePds();
  let account: BlueskyAccount;
  const closers: (() => Promise<unknown>)[] = [];

  beforeAll(async () => {
    await pds.start();
    account = new BlueskyAccount({
      identifier: 'cogi.test',
      appPassword: 'e2e-app-password',
      service: pds.url,
    });
  });

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    pds.records.length = 0;
    pds.blobs.length = 0;
    pds.notifications = [];
  });

  afterAll(async () => {
    await pds.stop();
  });

  it('publishes a card with its uploaded preview, facets by byte, and deletes the post', async () => {
    const feed = new BlueskyFeed({ account });

    const post = await feed.publish({
      text: 'Café news #release https://cogitator.app',
      link: {
        url: 'https://cogitator.app',
        title: 'Cogitator',
        description: 'A runtime',
        image: { type: 'image', mimeType: 'image/png', buffer: PNG },
      },
      tags: ['e2e'],
      langs: ['en'],
    });

    expect(pds.signIns).toEqual(['password']);
    expect(pds.blobs).toEqual([{ type: 'image/png', bytes: 'png bytes' }]);
    expect(post.id).toBe(pds.records[0]!.uri);
    expect(pds.records[0]!.value).toMatchObject({
      $type: 'app.bsky.feed.post',
      text: 'Café news #release https://cogitator.app',
      langs: ['en'],
      tags: ['e2e'],
      facets: expect.arrayContaining([
        expect.objectContaining({
          index: { byteStart: 11, byteEnd: 19 },
          features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'release' }],
        }),
        expect.objectContaining({
          index: { byteStart: 20, byteEnd: 41 },
          features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://cogitator.app' }],
        }),
      ]),
      embed: {
        $type: 'app.bsky.embed.external',
        external: {
          uri: 'https://cogitator.app',
          title: 'Cogitator',
          description: 'A runtime',
          thumb: { $type: 'blob', ref: { $link: CID }, mimeType: 'image/png', size: PNG.length },
        },
      },
    });

    await feed.delete(post.id);
    expect(pds.records).toEqual([]);
  });

  it('refreshes an expired session on the way and publishes the post once', async () => {
    const feed = new BlueskyFeed({ account });
    await feed.connect();
    pds.signIns.length = 0;
    pds.expireAccess();

    await feed.publish({ text: 'Still here' });

    expect(pds.signIns).toEqual(['refresh']);
    expect(pds.records.map((record) => record.value.text)).toEqual(['Still here']);
  });

  it('answers a mention in its thread through a Gateway, a long answer as a chain of posts', async () => {
    const answer = Array.from(
      { length: 9 },
      (_, i) => `Sentence ${i} of a long answer to Ann.`
    ).join(' ');
    const backend = new MockLLMBackend();
    backend.setResponse({ content: answer });
    const cogitator = new Cogitator({ llm: { backends: { mock: backend }, retry: false } });
    closers.push(() => cogitator.close());
    const mention = `at://${ANN.did}/app.bsky.feed.post/3kmention`;
    pds.notifications = [
      {
        uri: mention,
        cid: CID,
        author: ANN,
        reason: 'mention',
        record: {
          $type: 'app.bsky.feed.post',
          text: '@cogi.test when is the release?',
          createdAt: '2026-01-05T09:00:00.000Z',
        },
        isRead: false,
        indexedAt: '2026-01-05T09:00:00.000Z',
      },
    ];
    const gateway = new Gateway({
      agent: new Agent({ name: 'bluesky-e2e', model: 'mock/scripted', instructions: 'Help.' }),
      cogitator,
      channels: [new BlueskyChannel({ account, directMessages: false, pollInterval: 30 })],
    });
    closers.unshift(() => gateway.stop());
    await gateway.start();

    await vi.waitFor(() => expect(pds.records).toHaveLength(2), 5_000);
    await vi.waitFor(() => expect(pds.notifications[0]!.isRead).toBe(true), 5_000);
    await gateway.stop();

    const root = { uri: mention, cid: CID };
    const [first, second] = pds.records;
    expect(`${String(first!.value.text)} ${String(second!.value.text)}`).toBe(answer);
    expect(first!.value.reply).toEqual({ root, parent: root });
    expect(second!.value.reply).toEqual({ root, parent: { uri: first!.uri, cid: CID } });
    const calls = backend.getCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.messages.at(-1)!.content).toContain('when is the release?');
    expect(calls[0]!.messages.at(-1)!.content).not.toContain('@cogi.test');
  });
});
