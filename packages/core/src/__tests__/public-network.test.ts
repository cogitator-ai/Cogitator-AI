import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHttpRequestTool } from '../tools/http';
import { createTranscribeAudioTool } from '../tools/audio-transcribe';
import { createWebScrapeTool } from '../tools/web-scrape';
import { RobotsPolicy } from '../web/robots';
import {
  assertPublicHost,
  assertPublicUrl,
  DEFAULT_USER_AGENT,
  createGuardedLookup,
  createPublicFetch,
  fetchPublic,
  isPrivateAddress,
  PrivateNetworkError,
  type Resolver,
} from '../utils/public-network';

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

async function listen(handler: Handler): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

/** Resolves every name to the loopback test server, as a public name pointed inward would. */
const toLoopback: Resolver = (_hostname, callback) => {
  callback(null, [{ address: '127.0.0.1', family: 4 }]);
};

/** Treats the test server's loopback address as public and everything else private as private. */
const loopbackIsPublic = (address: string) => address !== '127.0.0.1' && isPrivateAddress(address);

const ctx = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '[::1]',
    'fe80::1',
    'fc00::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:0:0:0:0:7f00:1',
    '0:0:0:0:0:FFFF:A9FE:A9FE',
    '::1%lo0',
    '192.0.2.10',
    '203.0.113.7',
    '2001:db8::1',
    '2002:7f00:1::',
    '2001:0:4136:e378:8000:63bf:80ff:fffe',
    '::ffff:0:7f00:1',
    '64:ff9b:1::7f00:1',
    'fec0::1',
    '192.88.99.1',
    '100::1',
    '3fff::1',
    '5f00::1',
  ])('counts %s as private', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700::1111', '2001:4860:4860::8888', 'example.com'])(
    'counts %s as public',
    (address) => {
      expect(isPrivateAddress(address)).toBe(false);
    }
  );
});

describe('assertPublicUrl', () => {
  it.each([
    'http://localhost:3000/admin',
    'http://api.localhost/',
    'http://LOCALHOST./',
    'http://[::1]/',
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://10.0.0.5:8080/',
    'http://printer.local/',
    'http://db.internal:5432/',
  ])('refuses %s', (url) => {
    expect(() => assertPublicUrl(url)).toThrow(PrivateNetworkError);
  });

  it('refuses anything but http and https', () => {
    expect(() => assertPublicUrl('file:///etc/passwd')).toThrow(TypeError);
    expect(() => assertPublicUrl('gopher://example.com/')).toThrow(TypeError);
  });

  it('refuses what is not a URL', () => {
    expect(() => assertPublicUrl('not a url')).toThrow('Invalid URL: not a url');
  });

  it('lets a public URL through', () => {
    expect(assertPublicUrl('https://example.com/page?q=1').href).toBe(
      'https://example.com/page?q=1'
    );
  });
});

describe('createGuardedLookup', () => {
  const lookupWith = (
    addresses: { address: string; family: number }[],
    options: { all?: boolean; family?: number } = {},
    failure: NodeJS.ErrnoException | null = null
  ) =>
    new Promise<{ error: Error | null; address: unknown }>((resolve) => {
      createGuardedLookup((_hostname, callback) => callback(failure, addresses))(
        'example.com',
        options,
        (error, address) => resolve({ error, address })
      );
    });
  const v4 = { address: '93.184.215.14', family: 4 };
  const v6 = { address: '2606:4700::1111', family: 6 };

  it('refuses a name with any private address among its public ones', async () => {
    const { error } = await lookupWith([
      { address: '93.184.215.14', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ]);
    expect(error).toBeInstanceOf(PrivateNetworkError);
    expect(error?.message).toContain('10.0.0.1');
  });

  it('answers with the first address of a public name', async () => {
    const { error, address } = await lookupWith([v4]);
    expect(error).toBeNull();
    expect(address).toBe('93.184.215.14');
  });

  it('answers with every address when asked, of one family when asked', async () => {
    expect((await lookupWith([v4, v6], { all: true })).address).toEqual([v4, v6]);
    expect((await lookupWith([v4, v6], { family: 6 })).address).toBe(v6.address);
  });

  it('fails for a name with no address of the family, and as its resolver does', async () => {
    expect((await lookupWith([v4], { family: 6 })).error).toMatchObject({ code: 'ENOTFOUND' });
    const failure = Object.assign(new Error('no DNS'), { code: 'ESERVFAIL' });
    expect((await lookupWith([v4], {}, failure)).error).toBe(failure);
  });
});

describe('assertPublicHost', () => {
  it('refuses a name that resolves to a private address before any request is made', async () => {
    await expect(assertPublicHost('http://public.test/', { resolver: toLoopback })).rejects.toThrow(
      PrivateNetworkError
    );
    await expect(assertPublicHost('http://10.0.0.1/')).rejects.toThrow(PrivateNetworkError);
  });

  it('lets a name with only public addresses through', async () => {
    const resolver: Resolver = (_hostname, callback) =>
      callback(null, [{ address: '93.184.215.14', family: 4 }]);
    expect((await assertPublicHost('https://example.com/a', { resolver })).href).toBe(
      'https://example.com/a'
    );
  });

  it('asks no resolver about an address', async () => {
    const resolver = vi.fn<Resolver>();
    await assertPublicHost('https://[2606:4700::1111]/', { resolver });
    expect(resolver).not.toHaveBeenCalled();
  });
});

describe('createPublicFetch', () => {
  let main: { server: http.Server; port: number };
  let other: { server: http.Server; port: number };
  const seen: {
    path: string;
    method: string;
    authorization?: string;
    cookie?: string;
    body: string;
  }[] = [];

  beforeAll(async () => {
    other = await listen((req, res) => {
      seen.push({
        path: `other${req.url}`,
        method: req.method ?? '',
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
        body: '',
      });
      res.end('other');
    });
    main = await listen((req, res, body) => {
      seen.push({
        path: req.url ?? '',
        method: req.method ?? '',
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
        body,
      });
      switch (req.url) {
        case '/echo':
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ method: req.method, body, header: req.headers['x-test'] }));
          return;
        case '/headers':
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({ userAgent: req.headers['user-agent'], accept: req.headers.accept })
          );
          return;
        case '/gzip':
          res.setHeader('content-encoding', 'gzip');
          res.end(gzipSync('unzipped'));
          return;
        case '/deflate':
          res.setHeader('content-encoding', 'deflate');
          res.end(deflateSync('unzipped'));
          return;
        case '/br':
          res.setHeader('content-encoding', 'br');
          res.end(brotliCompressSync('unzipped'));
          return;
        case '/moved-301':
        case '/moved-302':
        case '/moved-303':
        case '/moved-307':
        case '/moved-308':
          res.writeHead(Number(req.url.slice(-3)), { location: '/echo' }).end();
          return;
        case '/hop-1':
        case '/hop-2':
          res.writeHead(302, { location: req.url === '/hop-1' ? '/hop-2' : '/echo' }).end();
          return;
        case '/stalls':
          res.write('first');
          return;
        case '/to-metadata':
          res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }).end();
          return;
        case '/to-localhost':
          res.writeHead(302, { location: `http://localhost:${main.port}/echo` }).end();
          return;
        case '/to-other':
          res.writeHead(307, { location: `http://public.test:${other.port}/landing` }).end();
          return;
        case '/empty':
          res.writeHead(204).end();
          return;
        case '/silent':
          return;
        default:
          res.end('ok');
      }
    });
  });

  afterAll(() => {
    for (const { server } of [main, other]) {
      server.closeAllConnections();
      server.close();
    }
  });

  it('refuses a private address written in the URL', async () => {
    await expect(fetchPublic(`http://127.0.0.1:${main.port}/echo`)).rejects.toThrow(
      PrivateNetworkError
    );
  });

  it('refuses a public-looking name that resolves to a private address when it connects', async () => {
    const guarded = createPublicFetch({ resolver: toLoopback });
    await expect(guarded(`http://public.test:${main.port}/echo`)).rejects.toThrow(
      /resolves to the private address 127\.0\.0\.1/
    );
  });

  it('refuses a redirect into the private network instead of following it', async () => {
    const guarded = createPublicFetch({ resolver: toLoopback, isBlocked: loopbackIsPublic });
    await expect(guarded(`http://public.test:${main.port}/to-metadata`)).rejects.toThrow(
      PrivateNetworkError
    );
    await expect(guarded(`http://public.test:${main.port}/to-localhost`)).rejects.toThrow(
      PrivateNetworkError
    );
  });

  it('sends the method, headers and body and reads the answer', async () => {
    const guarded = createPublicFetch({ resolver: toLoopback, isBlocked: loopbackIsPublic });
    const response = await guarded(`http://public.test:${main.port}/echo`, {
      method: 'POST',
      headers: { 'x-test': 'yes' },
      body: 'hello',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ method: 'POST', body: 'hello', header: 'yes' });
  });

  it('sends a User-Agent and Accept unless the caller sets its own', async () => {
    const open = createPublicFetch({ allowPrivateNetwork: true });
    expect(await (await open(`http://127.0.0.1:${main.port}/headers`)).json()).toEqual({
      userAgent: DEFAULT_USER_AGENT,
      accept: '*/*',
    });
    const custom = await open(`http://127.0.0.1:${main.port}/headers`, {
      headers: { 'User-Agent': 'MyAgent/2.0', Accept: 'application/json' },
    });
    expect(await custom.json()).toEqual({ userAgent: 'MyAgent/2.0', accept: 'application/json' });
  });

  it.each(['gzip', 'deflate', 'br'])('decompresses %s', async (encoding) => {
    const open = createPublicFetch({ allowPrivateNetwork: true });
    expect(await (await open(`http://127.0.0.1:${main.port}/${encoding}`)).text()).toBe('unzipped');
  });

  it.each([
    [303, 'POST', { method: 'GET', body: '' }],
    [301, 'POST', { method: 'GET', body: '' }],
    [302, 'POST', { method: 'GET', body: '' }],
    [302, 'PUT', { method: 'PUT', body: 'form' }],
    [307, 'POST', { method: 'POST', body: 'form' }],
    [308, 'POST', { method: 'POST', body: 'form' }],
  ])('follows a %i of a %s', async (status, method, expected) => {
    const open = createPublicFetch({ allowPrivateNetwork: true });
    const response = await open(`http://127.0.0.1:${main.port}/moved-${status}`, {
      method,
      body: 'form',
    });
    expect(await response.json()).toEqual(expected);
  });

  it('keeps a HEAD a HEAD through a redirect', async () => {
    const open = createPublicFetch({ allowPrivateNetwork: true });
    seen.length = 0;
    await open(`http://127.0.0.1:${main.port}/moved-303`, { method: 'HEAD' });
    expect(seen.map((entry) => entry.method)).toEqual(['HEAD', 'HEAD']);
  });

  it('follows only as many redirects as it may, and none when told to fail on one', async () => {
    const url = `http://127.0.0.1:${main.port}/hop-1`;
    const open = (maxRedirects: number) =>
      createPublicFetch({ allowPrivateNetwork: true, maxRedirects })(url);
    expect((await open(2)).status).toBe(200);
    await expect(open(1)).rejects.toThrow('Too many redirects (max 1)');
    await expect(
      createPublicFetch({ allowPrivateNetwork: true })(url, { redirect: 'error' })
    ).rejects.toThrow('Redirected to /hop-2');
  });

  it.each<[string, () => RequestInit['body']]>([
    ['URLSearchParams', () => new URLSearchParams({ text: 'a b' })],
    ['an ArrayBuffer', () => new TextEncoder().encode('text=a+b').buffer],
    ['a part of a buffer', () => new TextEncoder().encode('--text=a+b--').subarray(2, 10)],
    ['a Blob', () => new Blob(['text=a+b'])],
  ])('sends %s as the body', async (_kind, body) => {
    const open = createPublicFetch({ allowPrivateNetwork: true });
    const response = await open(`http://127.0.0.1:${main.port}/echo`, {
      method: 'POST',
      body: body(),
    });
    expect(await response.json()).toMatchObject({ body: 'text=a+b' });
  });

  it('refuses a body it cannot send instead of sending nothing', async () => {
    const open = createPublicFetch({ allowPrivateNetwork: true });
    await expect(
      open(`http://127.0.0.1:${main.port}/echo`, { method: 'POST', body: new FormData() })
    ).rejects.toThrow(TypeError);
  });

  it('hands back a redirect as it is with redirect: manual', async () => {
    const open = createPublicFetch({ allowPrivateNetwork: true });
    const response = await open(`http://127.0.0.1:${main.port}/to-metadata`, {
      redirect: 'manual',
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('http://169.254.169.254/latest/meta-data/');
  });

  it('drops the credentials when a redirect leaves the origin', async () => {
    const guarded = createPublicFetch({ resolver: toLoopback, isBlocked: loopbackIsPublic });
    seen.length = 0;
    const response = await guarded(`http://public.test:${main.port}/to-other`, {
      headers: { authorization: 'Bearer secret', cookie: 'id=1' },
    });
    expect(await response.text()).toBe('other');
    expect(seen.map((entry) => [entry.path, entry.authorization, entry.cookie])).toEqual([
      ['/to-other', 'Bearer secret', 'id=1'],
      ['other/landing', undefined, undefined],
    ]);
  });

  it('keeps the credentials when a redirect stays on the origin', async () => {
    const open = createPublicFetch({ allowPrivateNetwork: true });
    seen.length = 0;
    await open(`http://127.0.0.1:${main.port}/moved-302`, {
      headers: { authorization: 'Bearer secret' },
    });
    expect(seen.at(-1)).toMatchObject({ path: '/echo', authorization: 'Bearer secret' });
  });

  it('answers HEAD and 204 without a body', async () => {
    const open = createPublicFetch({ allowPrivateNetwork: true });
    expect((await open(`http://127.0.0.1:${main.port}/empty`)).status).toBe(204);
    const head = await open(`http://127.0.0.1:${main.port}/echo`, { method: 'HEAD' });
    expect(head.body).toBeNull();
  });

  it('stops a request, and a body half read, when its signal aborts', async () => {
    const open = createPublicFetch({ allowPrivateNetwork: true });
    await expect(
      open(`http://127.0.0.1:${main.port}/silent`, { signal: AbortSignal.timeout(50) })
    ).rejects.toMatchObject({ name: expect.stringMatching(/AbortError|TimeoutError/) as unknown });

    const controller = new AbortController();
    const response = await open(`http://127.0.0.1:${main.port}/stalls`, {
      signal: controller.signal,
    });
    const reading = response.text();
    controller.abort(new Error('changed my mind'));
    await expect(reading).rejects.toThrow('changed my mind');
  });
});

describe('the network tools', () => {
  let site: { server: http.Server; port: number };
  const hits: string[] = [];

  beforeAll(async () => {
    site = await listen((req, res) => {
      hits.push(req.url ?? '');
      if (req.url === '/audio.mp3') {
        res.setHeader('content-type', 'audio/mpeg');
        res.end('fake audio');
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.end('<html><head><title>Admin</title></head><body><p>Internal</p></body></html>');
    });
  });

  afterAll(() => {
    site.server.close();
  });

  it('web_scrape refuses a private host unless allowed', async () => {
    const url = `http://127.0.0.1:${site.port}/`;
    const refused = await createWebScrapeTool().execute({ url }, ctx);
    expect(refused).toMatchObject({
      error: expect.stringContaining('Refused to reach') as unknown,
    });

    const allowed = await createWebScrapeTool({ allowPrivateNetwork: true }).execute({ url }, ctx);
    expect(allowed).toMatchObject({
      title: 'Admin',
      content: expect.stringContaining('Internal') as unknown,
    });
  });

  it('web_scrape checks a private host before its robots.txt is read', async () => {
    const robots = { allows: vi.fn(() => Promise.resolve(true)) };
    for (const url of [`http://127.0.0.1:${site.port}/`, `http://localhost:${site.port}/`]) {
      const refused = await createWebScrapeTool({ robots }).execute({ url }, ctx);
      expect(refused).toMatchObject({
        error: expect.stringContaining('Refused to reach') as unknown,
      });
    }
    expect(robots.allows).not.toHaveBeenCalled();
  });

  it('a robots policy reading through fetchPublic stays off private hosts', async () => {
    hits.length = 0;
    const policy = new RobotsPolicy({ userAgent: 'TestBot/1.0', fetch: fetchPublic });
    expect(await policy.allows(`http://127.0.0.1:${site.port}/page`)).toBe(false);
    expect(hits).toEqual([]);
  });

  it('http_request refuses a private host unless allowed', async () => {
    const url = `http://127.0.0.1:${site.port}/`;
    const refused = await createHttpRequestTool().execute({ url }, ctx);
    expect(refused).toMatchObject({
      error: expect.stringContaining('Refused to reach') as unknown,
    });

    const allowed = await createHttpRequestTool({ allowPrivateNetwork: true }).execute(
      { url },
      ctx
    );
    expect(allowed).toMatchObject({ status: 200 });
  });

  it('the transcription tool refuses an audio URL on a private host', async () => {
    const tool = createTranscribeAudioTool({ apiKey: 'test-key' });
    await expect(
      tool.execute({ audio: `http://127.0.0.1:${site.port}/audio.mp3` }, ctx)
    ).rejects.toThrow(PrivateNetworkError);
  });
});
