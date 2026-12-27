import { getEventListeners, once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHttpRequestTool } from '../tools/http';
import { createToolContext } from './helpers/tool-context';

type Args = Parameters<ReturnType<typeof createHttpRequestTool>['execute']>[0];

describe('http_request', () => {
  let server: Server;
  let origin: string;
  let received: {
    method?: string;
    url?: string;
    headers: IncomingMessage['headers'];
    body: string;
  }[];
  let respond: (res: ServerResponse) => void;

  beforeEach(async () => {
    received = [];
    respond = (res) => res.end('ok');
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, headers: req.headers, body });
        respond(res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    vi.useRealTimers();
    server.closeAllConnections();
    server.close();
  });

  const local = createHttpRequestTool({ allowPrivateNetwork: true });
  const request = (args: Partial<Args> = {}, signal?: AbortSignal) =>
    local.execute({ url: origin, ...args }, createToolContext(signal && { signal }));

  it('sends what it was asked to and returns the whole answer', async () => {
    respond = (res) => {
      res.writeHead(404, 'Gone Fishing', { 'content-type': 'text/plain', 'x-test': 'hello' });
      res.end('nothing here');
    };
    const url = `${origin}/items?id=1`;
    expect(
      await request({ url, method: 'PATCH', headers: { 'X-Custom': 'a' }, body: 'change' })
    ).toEqual({
      status: 404,
      statusText: 'Gone Fishing',
      headers: expect.objectContaining({ 'content-type': 'text/plain', 'x-test': 'hello' }),
      body: 'nothing here',
      truncated: false,
      url,
      method: 'PATCH',
    });
    expect(received).toMatchObject([
      { method: 'PATCH', url: '/items?id=1', headers: { 'x-custom': 'a' }, body: 'change' },
    ]);
  });

  it.each([
    ['POST', 'data'],
    ['PUT', 'data'],
    ['GET', ''],
    ['DELETE', ''],
  ] as const)('sends the body of a %s as %j', async (method, body) => {
    expect(await request({ method, body: 'data' })).toMatchObject({ status: 200, method });
    expect(received).toMatchObject([{ method, body }]);
  });

  it.each([
    ['compacts JSON', 'application/json; charset=utf-8', '{ "a": [1, 2] }\n', '{"a":[1,2]}'],
    ['keeps broken JSON', 'application/json', '<html>oops</html>', '<html>oops</html>'],
    ['keeps an empty body', 'application/json', '', ''],
    ['keeps other text', 'text/plain', '{ "a": 1 }', '{ "a": 1 }'],
  ])('%s', async (_what, type, sent, body) => {
    respond = (res) => res.setHeader('content-type', type).end(sent);
    expect(await request()).toMatchObject({ body });
  });

  it('cuts the body at 100,000 characters and says so', async () => {
    respond = (res) => res.end('x'.repeat(100_000));
    expect(await request()).toMatchObject({ body: 'x'.repeat(100_000), truncated: false });
    respond = (res) => res.end('x'.repeat(100_001));
    expect(await request()).toMatchObject({ body: 'x'.repeat(100_000), truncated: true });
  });

  it('compacts JSON and leaves its numbers and strings as they are', async () => {
    const answers = [
      ['{ "id": 9007199254740993,\n "rate": 1.10 }', '{"id":9007199254740993,"rate":1.10}'],
      ['[ "a  \\" b\\\\", "c  d" ]', '["a  \\" b\\\\","c  d"]'],
      ['{ not json }', '{ not json }'],
      ['', ''],
    ];
    for (const [json, body] of answers) {
      respond = (res) => res.writeHead(200, { 'content-type': 'application/json' }).end(json);
      expect(await request()).toMatchObject({ body });
    }
  });

  it('reads text in the charset the server names', async () => {
    respond = (res) =>
      res
        .writeHead(200, { 'content-type': 'text/plain; charset=windows-1251' })
        .end(Buffer.from([0xcf, 0xf0]));
    expect(await request()).toMatchObject({ body: 'Пр' });
  });

  it('unpacks no more than it needs of a body that grows a thousand times', async () => {
    const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024, 'a'));
    let closed: Promise<unknown> | undefined;
    respond = (res) => {
      closed = once(res, 'close');
      res.writeHead(200, { 'content-encoding': 'gzip' }).write(bomb);
    };
    expect(await request()).toMatchObject({ truncated: true, body: 'a'.repeat(100_000) });
    await closed;
  });

  it('lets no second header in through a value or a name', async () => {
    for (const [name, value] of [
      ['X-A', 'a\r\nX-Admin: true'],
      ['X-A: a\r\nX-Admin', 'true'],
    ]) {
      expect(await request({ headers: { [name]: value } })).toEqual({
        error: expect.stringMatching(/header/i),
        url: origin,
        method: 'GET',
      });
    }
    expect(received).toEqual([]);
  });

  it('reaches no private address by any spelling unless told to', async () => {
    const guarded = createHttpRequestTool();
    const { port } = new URL(origin);
    for (const host of [
      '127.0.0.1',
      '127.1',
      '2130706433',
      '0x7f.0.0.1',
      '0177.0.0.1',
      '0.0.0.0',
      '[::1]',
      '[::ffff:127.0.0.1]',
      'localhost',
      '169.254.169.254',
    ]) {
      const url = `http://${host}:${port}/`;
      expect(await guarded.execute({ url }, createToolContext())).toEqual({
        error: expect.stringContaining('Refused to reach'),
        url,
        method: 'GET',
      });
    }
    expect(received).toEqual([]);
  });

  it('follows a redirect without the credentials when it leaves the site', async () => {
    const other = createServer((req, res) => res.end(JSON.stringify(req.headers)));
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const location = `http://127.0.0.1:${(other.address() as AddressInfo).port}/`;
    respond = (res) => res.writeHead(302, { location }).end();
    try {
      const result = await request({
        headers: {
          Authorization: 'Bearer secret',
          'Proxy-Authorization': 'Basic secret',
          Cookie: 'session=1',
          Host: 'first.example',
          'X-Other': 'kept',
        },
      });
      const sent = JSON.parse((result as { body: string }).body) as Record<string, string>;
      expect(sent).toMatchObject({ 'x-other': 'kept', host: new URL(location).host });
      expect(sent).not.toHaveProperty('proxy-authorization');
      expect(sent).not.toHaveProperty('authorization');
      expect(sent).not.toHaveProperty('cookie');
    } finally {
      other.closeAllConnections();
      other.close();
    }
  });

  it('stops with the run while the body is still coming', async () => {
    const controller = new AbortController();
    respond = (res) => {
      res.write('first part');
      setImmediate(() => controller.abort());
    };
    expect(await request({}, controller.signal)).toEqual({
      error: 'Request aborted',
      url: origin,
      method: 'GET',
    });
  });

  it('leaves nothing on the signal of a run that goes on', async () => {
    const { signal } = new AbortController();
    expect(await request({}, signal)).toMatchObject({ status: 200 });
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });

  it.each([
    [undefined, 30_000],
    [1000, 1000],
  ])('gives up after its timeout (%s)', async (timeout, ms) => {
    vi.useFakeTimers();
    const silent = createHttpRequestTool({
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
        }),
    });
    const result = silent.execute({ url: 'https://a.test/', timeout }, createToolContext());
    await vi.advanceTimersByTimeAsync(ms);
    expect(await result).toMatchObject({ error: `Request timed out after ${ms}ms` });
  });

  it('says why every address of a host failed', async () => {
    server.close();
    const failed = await request({ url: origin.replace('127.0.0.1', 'localhost') });
    expect(failed).toMatchObject({ error: expect.stringContaining('ECONNREFUSED') });
  });

  it('says why a connection failed', async () => {
    const closed = origin;
    server.close();
    expect(await request({ url: closed })).toMatchObject({
      error: expect.stringContaining('ECONNREFUSED'),
    });
  });
});
