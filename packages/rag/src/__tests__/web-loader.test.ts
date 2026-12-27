import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { describe, it, expect, vi, beforeAll, afterAll, onTestFinished } from 'vitest';
import { WebLoader, isBlockedAddress, createGuardedLookup } from '../loaders/web-loader';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const routes = new Map<string, Handler>();
let server: http.Server;
let base: string;
const received: http.IncomingHttpHeaders[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    received.push(req.headers);
    const handler = routes.get(req.url ?? '/');
    if (!handler) {
      res.writeHead(404, 'Not Found').end();
      return;
    }
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  routes.set('/page', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<html><head><title>Web Page</title><style>.x{color:red}</style></head>' +
        '<body><nav>Menu</nav><article><h1>Heading</h1><p>First paragraph.</p><p>Second</p>' +
        '<script>window.secret = 1</script></article></body></html>'
    );
  });
  routes.set('/redirect', (_req, res) => {
    res.writeHead(302, { location: '/page' }).end();
  });
  const abroad = base.replace('127.0.0.1', 'localhost');
  routes.set('/abroad', (_req, res) => {
    res.writeHead(302, { location: `${abroad}/back` }).end();
  });
  routes.set('/back', (_req, res) => {
    res.writeHead(302, { location: `${base}/page` }).end();
  });
  routes.set('/meta-charset', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(Buffer.concat([Buffer.from('<meta charset="windows-1251">'), Buffer.from([0xef])]));
  });
  routes.set('/plain', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('  raw <b>text</b> body  ');
  });
  routes.set('/json', (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"a":1}');
  });
  routes.set('/image', (_req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(Buffer.from([0x89, 0x50]));
  });
  for (const [encoding, compress] of [
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ] as const) {
    routes.set(`/${encoding}`, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': encoding });
      res.end(compress('<html><body><p>Compressed body</p></body></html>'));
    });
  }
  routes.set('/not-gzip', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
    res.end('plain after all');
  });
  routes.set('/hop/0', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('arrived');
  });
  for (let left = 1; left <= 6; left++) {
    routes.set(`/hop/${left}`, (_req, res) => {
      res.writeHead(302, { location: `/hop/${left - 1}` }).end();
    });
  }
  routes.set('/to-file', (_req, res) => {
    res.writeHead(302, { location: 'file:///etc/passwd' }).end();
  });
  routes.set('/to-metadata', (_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }).end();
  });
  routes.set('/nowhere', (_req, res) => {
    res.writeHead(302).end();
  });
  routes.set('/drop', (req) => {
    req.socket.destroy();
  });
  routes.set('/cut', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' });
    res.write('only the start', () => res.destroy());
  });
  routes.set('/stall', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('only the start');
  });
  routes.set('/odd-charset', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=klingon' }).end('caf\u00e9');
  });
  routes.set('/latin1', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=iso-8859-1' });
    res.end(Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  });
  routes.set('/heavy', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      `<html><body><article><p>The story starts here</p></article><script>${'x'.repeat(100_000)}</script></body></html>`
    );
  });
  routes.set('/big', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('x'.repeat(10_000));
  });
  routes.set('/silent', () => {});
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('WebLoader (local server, allowPrivateNetwork)', () => {
  const loader = () => new WebLoader({ allowPrivateNetwork: true });

  it('extracts readable text without scripts/styles and keeps block boundaries', async () => {
    const [doc] = await loader().load(`${base}/page`);
    expect(doc!.sourceType).toBe('web');
    expect(doc!.source).toBe(`${base}/page`);
    expect(doc!.metadata).toMatchObject({
      title: 'Web Page',
      url: `${base}/page`,
      contentType: 'text/html',
    });
    expect(doc!.content).toBe('Menu\n\nHeading\n\nFirst paragraph.\n\nSecond');
    expect(doc!.content).not.toContain('secret');
    expect(doc!.content).not.toContain('color');
  });

  it('applies a custom selector', async () => {
    const [doc] = await new WebLoader({ allowPrivateNetwork: true, selector: 'article' }).load(
      `${base}/page`
    );
    expect(doc!.content).toBe('Heading\n\nFirst paragraph.\n\nSecond');
  });

  it('sends custom headers', async () => {
    received.length = 0;
    await new WebLoader({
      allowPrivateNetwork: true,
      headers: { Authorization: 'Bearer token123' },
    }).load(`${base}/page`);
    expect(received[0]!.authorization).toBe('Bearer token123');
  });

  it('follows redirects and records the final URL', async () => {
    const [doc] = await loader().load(`${base}/redirect`);
    expect(doc!.source).toBe(`${base}/redirect`);
    expect(doc!.metadata?.url).toBe(`${base}/page`);
  });

  it('leaves its secrets behind when a redirect goes to another site', async () => {
    const headers = {
      Authorization: 'Bearer wiki',
      cookie: 'session=1',
      'X-Api-Key': 'key',
      'User-Agent': 'my-bot',
    };
    const secrets = { authorization: 'Bearer wiki', cookie: 'session=1', 'x-api-key': 'key' };
    const sentTo = async (path: string) => {
      received.length = 0;
      await new WebLoader({ allowPrivateNetwork: true, headers }).load(`${base}${path}`);
      return received;
    };

    const [, sameSite] = await sentTo('/redirect');
    expect(sameSite).toMatchObject({ ...secrets, 'user-agent': 'my-bot' });

    const [first, otherSite, backHome] = await sentTo('/abroad');
    expect(first).toMatchObject(secrets);
    for (const later of [otherSite!, backHome!]) {
      expect(later['user-agent']).toBe('my-bot');
      expect(Object.keys(later)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^(authorization|cookie|x-api-key)$/)])
      );
    }
  });

  it('follows five redirects and stops at the sixth', async () => {
    const [doc] = await loader().load(`${base}/hop/5`);
    expect(doc!.content).toBe('arrived');
    await expect(loader().load(`${base}/hop/6`)).rejects.toThrow('too many redirects');
  });

  it.each([
    ['/to-file', 'unsupported protocol "file:"'],
    ['/nowhere', 'redirect 302 without Location header'],
  ])('refuses the redirect of %s', async (path, message) => {
    await expect(loader().load(`${base}${path}`)).rejects.toThrow(message);
  });

  it('throws with the status code on HTTP errors', async () => {
    await expect(loader().load(`${base}/missing`)).rejects.toThrow('404');
  });

  it('keeps text/plain and JSON responses as raw text', async () => {
    const [plain] = await loader().load(`${base}/plain`);
    expect(plain!.content).toBe('  raw <b>text</b> body  ');
    expect(plain!.metadata?.contentType).toBe('text/plain');

    const [json] = await loader().load(`${base}/json`);
    expect(json!.content).toBe('{"a":1}');
  });

  it('rejects unsupported binary content types', async () => {
    await expect(loader().load(`${base}/image`)).rejects.toThrow('unsupported content type');
  });

  it.each(['gzip', 'deflate', 'br'])('decompresses %s responses', async (encoding) => {
    const [doc] = await loader().load(`${base}/${encoding}`);
    expect(doc!.content).toBe('Compressed body');
  });

  it.each(['/cut', '/not-gzip'])('fails on a body it cannot read whole: %s', async (path) => {
    await expect(loader().load(`${base}${path}`)).rejects.toThrow('failed to read response');
  });

  it('names the page when the connection breaks before an answer', async () => {
    await expect(loader().load(`${base}/drop`)).rejects.toThrow(
      `WebLoader: request to ${base}/drop failed`
    );
  });

  it.each([
    [undefined, 'Text', 'text/html'],
    ['application/xhtml+xml', 'Text', 'application/xhtml+xml'],
    ['application/xml', 'Text', 'application/xml'],
    ['Application/Problem+JSON ; v=1', '<p>Text</p>', 'application/problem+json'],
  ])('reads content type %s', async (type, content, contentType) => {
    routes.set('/typed', (_req, res) => {
      res.writeHead(200, type ? { 'content-type': type } : {}).end('<p>Text</p>');
    });
    const [doc] = await loader().load(`${base}/typed`);
    expect(doc).toMatchObject({ content, metadata: { contentType } });
  });

  it('decodes the declared charset', async () => {
    const [doc] = await loader().load(`${base}/latin1`);
    expect(doc!.content).toBe('café');
    const [odd] = await loader().load(`${base}/odd-charset`);
    expect(odd!.content).toBe('café');
    const [meta] = await loader().load(`${base}/meta-charset`);
    expect(meta!.content).toBe('п');
  });

  it('loads the first bytes of a page over the limit when told to truncate', async () => {
    const [doc] = await new WebLoader({
      allowPrivateNetwork: true,
      maxResponseBytes: 2000,
      onTooLarge: 'truncate',
    }).load(`${base}/heavy`);
    expect(doc!.content).toContain('The story starts here');
    expect(doc!.metadata).toMatchObject({ truncated: true, contentType: 'text/html' });

    const [text] = await new WebLoader({
      allowPrivateNetwork: true,
      maxResponseBytes: 1000,
      onTooLarge: 'truncate',
    }).load(`${base}/big`);
    expect(text!.content).toHaveLength(1000);

    const [small] = await new WebLoader({
      allowPrivateNetwork: true,
      onTooLarge: 'truncate',
    }).load(`${base}/heavy`);
    expect(small!.metadata).not.toHaveProperty('truncated');
  });

  it('enforces the response size limit', async () => {
    await expect(
      new WebLoader({ allowPrivateNetwork: true, maxResponseBytes: 1000 }).load(`${base}/big`)
    ).rejects.toThrow('exceeds 1000 bytes limit');
    const [whole] = await new WebLoader({
      allowPrivateNetwork: true,
      maxResponseBytes: 10_000,
    }).load(`${base}/big`);
    expect(whole!.content).toHaveLength(10_000);
  });

  it('times out a server that stays silent, before or in the middle of its answer', async () => {
    const hurried = new WebLoader({ allowPrivateNetwork: true, timeoutMs: 100 });
    await expect(hurried.load(`${base}/silent`)).rejects.toThrow('timed out after 100ms');
    await expect(hurried.load(`${base}/stall`)).rejects.toThrow('failed to read response');
  });
});

describe('WebLoader SSRF protection (default)', () => {
  it.each([
    'http://127.0.0.1/',
    'http://localhost/',
    'http://foo.localhost/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://0x7f000001/',
    'http://2130706433/',
    'http://10.1.2.3/',
    'http://169.254.169.254/latest/meta-data',
    'http://100.64.0.1/',
    'http://[fd00::1]/',
    'http://metadata.google.internal/',
  ])('blocks %s', async (url) => {
    await expect(new WebLoader().load(url)).rejects.toThrow(/blocked/);
  });

  it('blocks the local test server unless allowPrivateNetwork is set', async () => {
    await expect(new WebLoader().load(`${base}/page`)).rejects.toThrow(/blocked/);
  });

  /** Has the local server answer for every host, and returns the requests that were made */
  function publicHost() {
    const requests: { url: string; options: http.RequestOptions }[] = [];
    const get = http.get.bind(http) as (
      url: URL,
      options: http.RequestOptions
    ) => http.ClientRequest;
    const spy = vi.spyOn(http, 'get').mockImplementation(((
      url: URL,
      options: http.RequestOptions
    ) => {
      requests.push({ url: url.href, options });
      return get(new URL(url.pathname, base), options);
    }) as typeof http.get);
    onTestFinished(() => spy.mockRestore());
    return requests;
  }

  it('blocks a public page that redirects to a private address, without asking it', async () => {
    const requests = publicHost();
    await expect(new WebLoader().load('http://wiki.example/to-metadata')).rejects.toThrow(
      'access to private IP "169.254.169.254" is blocked'
    );
    expect(requests.map(({ url }) => url)).toEqual(['http://wiki.example/to-metadata']);
  });

  it('checks the address a public hostname resolves to unless private hosts are allowed', async () => {
    const requests = publicHost();
    await new WebLoader().load('http://wiki.example/plain');
    await new WebLoader({ allowPrivateNetwork: true }).load('http://wiki.example/plain');

    const [guarded, open] = requests.map(({ options }) => options.lookup);
    const error = await new Promise((resolve) => guarded!('localhost', {}, resolve));
    expect(String(error)).toContain('"localhost" resolves to private IP');
    expect(open).toBeUndefined();
  });

  it('rejects non-http protocols', async () => {
    await expect(new WebLoader().load('file:///etc/passwd')).rejects.toThrow(
      'unsupported protocol'
    );
    await expect(new WebLoader().load('not a url')).rejects.toThrow('invalid URL');
  });
});

describe('isBlockedAddress', () => {
  it.each([
    ['127.0.0.1', true],
    ['127.255.0.9', true],
    ['0.0.0.0', true],
    ['10.0.0.1', true],
    ['172.16.0.1', true],
    ['172.31.255.255', true],
    ['172.32.0.1', false],
    ['192.168.1.1', true],
    ['100.64.0.1', true],
    ['169.254.169.254', true],
    ['224.0.0.1', true],
    ['8.8.8.8', false],
    ['93.184.216.34', false],
    ['::1', true],
    ['::', true],
    ['fe80::1', true],
    ['fd12:3456::1', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:7f00:1', true],
    ['64:ff9b::a00:1', true],
    ['2002:7f00:1::', true],
    ['2001:0:4136:e378:8000:63bf:80ff:fffe', true],
    ['::ffff:0:7f00:1', true],
    ['64:ff9b:1::7f00:1', true],
    ['fec0::1', true],
    ['192.88.99.1', true],
    ['100::1', true],
    ['3fff::1', true],
    ['5f00::1', true],
    ['2001:4860:4860::8888', false],
    ['::ffff:8.8.8.8', false],
    ['2606:4700:4700::1111', false],
    ['[::1]', true],
    ['example.com', false],
  ])('%s -> %s', (address, expected) => {
    expect(isBlockedAddress(address)).toBe(expected);
  });
});

describe('createGuardedLookup', () => {
  function run(
    addresses: Array<{ address: string; family: number }>,
    options: { all?: boolean; family?: number } = {}
  ) {
    const lookup = createGuardedLookup((_host, cb) => cb(null, addresses));
    return new Promise<{ err: Error | null; address: unknown; family?: number }>((resolve) => {
      lookup('host.test', options, (err, address, family) => resolve({ err, address, family }));
    });
  }

  it('rejects hostnames resolving to any private address (DNS rebinding safe)', async () => {
    const { err } = await run([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ]);
    expect(err?.message).toContain('resolves to private IP 10.0.0.5');
  });

  it('returns public addresses in single and all modes', async () => {
    const single = await run([{ address: '93.184.216.34', family: 4 }]);
    expect(single).toEqual({ err: null, address: '93.184.216.34', family: 4 });

    const all = await run(
      [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1::1', family: 6 },
      ],
      { all: true }
    );
    expect(all.err).toBeNull();
    expect(all.address).toHaveLength(2);
  });

  it('honours the requested address family', async () => {
    const v6 = await run(
      [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1::1', family: 6 },
      ],
      { family: 6 }
    );
    expect(v6.address).toBe('2606:2800:220:1::1');

    const none = await run([{ address: '93.184.216.34', family: 4 }], { family: 6 });
    expect(none.err).toMatchObject({ code: 'ENOTFOUND' });
  });

  it('propagates resolver errors', async () => {
    const lookup = createGuardedLookup((_host, cb) =>
      cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }), [])
    );
    const err = await new Promise<Error | null>((resolve) =>
      lookup('nope.test', {}, (e) => resolve(e))
    );
    expect(err?.message).toBe('ENOTFOUND');
  });
});
