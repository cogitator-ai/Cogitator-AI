import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDomainList } from '../os/domains';
import { ProxySession, type ProxyRules } from '../os/proxy';

const NAMES: Record<string, string[]> = {
  'sneaky.test': ['127.0.0.1'],
  'metadata.test': ['169.254.169.254'],
  'carried.test': ['64:ff9b::7f00:1'],
  'two-addresses.test': ['::1', '127.0.0.1'],
  'app.localhost': ['93.184.216.34'],
};

vi.mock('node:dns/promises', async (original) => {
  const actual = await original<typeof import('node:dns/promises')>();
  return {
    ...actual,
    lookup: async (host: string, options: object) => {
      if (host in NAMES) return NAMES[host].map((address) => ({ address, family: 0 }));
      if (host.endsWith('.test')) throw new Error(`getaddrinfo ENOTFOUND ${host}`);
      return actual.lookup(host, options as { all: true });
    },
  };
});

function rules(allowed: string[], denied: string[] = [], strict = false): ProxyRules {
  return {
    allowed: parseDomainList(allowed, 'allow').patterns,
    denied: parseDomainList(denied, 'deny').patterns,
    strict,
  };
}

/** A SOCKS5 greeting and request to `host`: a name, or an address as its bytes */
function socksRequest(host: string | number[], port: number, command = 0x01): Buffer {
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(port);
  const address =
    typeof host === 'string'
      ? [0x03, host.length, ...Buffer.from(host)]
      : [host.length === 4 ? 0x01 : 0x04, ...host];
  return Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, 0x05, command, 0x00, ...address]),
    portBytes,
  ]);
}

/** The code of the reply to a SOCKS5 request, after the reply to its greeting */
function socksCode(reply: string): number {
  const bytes = Buffer.from(reply, 'latin1');
  expect([...bytes.subarray(0, 3)]).toEqual([0x05, 0x00, 0x05]);
  return bytes[3];
}

/** Sends `request` to the proxy and reads until the connection closes or `until` matches */
function exchange(
  port: number,
  request: Buffer | string | readonly Buffer[],
  until?: RegExp
): Promise<string> {
  return new Promise((resolveExchange, reject) => {
    const socket = connect({ host: '127.0.0.1', port, noDelay: true });
    let text = '';
    socket.on('data', (chunk) => {
      text += chunk.toString('latin1');
      if (until?.test(text)) {
        socket.destroy();
        resolveExchange(text);
      }
    });
    socket.on('close', () => resolveExchange(text));
    socket.on('error', reject);
    if (typeof request === 'string' || Buffer.isBuffer(request)) {
      socket.write(request);
      return;
    }
    void (async () => {
      for (const piece of request) {
        socket.write(piece);
        await new Promise((sent) => setTimeout(sent, 2));
      }
    })();
  });
}

describe('ProxySession', () => {
  let upstream: HttpServer;
  let upstreamPort: number;
  let echo: Server;
  let echoPort: number;
  let sessions: ProxySession[];

  beforeEach(async () => {
    sessions = [];
    upstream = createHttpServer((req, res) => {
      res.setHeader('connection', 'close');
      res.setHeader('content-type', 'text/plain');
      res.end(`upstream saw ${req.method} ${req.url} host=${req.headers.host}`);
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    upstreamPort = (upstream.address() as { port: number }).port;
    echo = createServer((socket: Socket) => socket.pipe(socket));
    await new Promise<void>((done) => echo.listen(0, '127.0.0.1', done));
    echoPort = (echo.address() as { port: number }).port;
  });

  afterEach(async () => {
    await Promise.all(sessions.map((session) => session.close()));
    await new Promise<void>((done) => upstream.close(() => done()));
    await new Promise<void>((done) => echo.close(() => done()));
  });

  async function start(options: Partial<Parameters<typeof ProxySession.start>[0]> = {}) {
    const session = await ProxySession.start({
      command: 'curl x',
      rules: rules([`127.0.0.1:${upstreamPort}`, `127.0.0.1:${echoPort}`]),
      listen: { tcp: true },
      ...options,
    });
    sessions.push(session);
    return session;
  }

  it('forwards a plain HTTP request in absolute form, without what was meant for the proxy', async () => {
    let received = '';
    const origin = createServer((socket) => {
      socket.on('data', (chunk) => {
        received += chunk.toString('latin1');
        if (received.endsWith('body')) socket.end('HTTP/1.1 204 No Content\r\n\r\n');
      });
    });
    await new Promise<void>((done) => origin.listen(0, '127.0.0.1', done));
    const { port } = origin.address() as { port: number };
    try {
      const session = await start({ rules: rules([`127.0.0.1:${port}`]) });
      const reply = await exchange(
        session.port!,
        [
          `POST http://127.0.0.1:${port}/path?q=1 HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Proxy-Authorization: Basic c2VjcmV0',
          'Proxy-Connection: keep-alive',
          'Connection: keep-alive',
          'Keep-Alive: timeout=5',
          'X-Kept: a: b',
          'Content-Length: 4',
          '',
          'body',
        ].join('\r\n')
      );
      expect(reply).toMatch(/^HTTP\/1\.1 204/);
      expect(received.split('\r\n')).toEqual([
        'POST /path?q=1 HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'X-Kept: a: b',
        'Content-Length: 4',
        'Connection: close',
        '',
        'body',
      ]);
      expect(session.violations).toEqual([]);
    } finally {
      await new Promise<void>((done) => origin.close(() => done()));
    }
  });

  it.each([
    ['no HTTP version', 'GET http://127.0.0.1/\r\n\r\n'],
    ['a CONNECT without a port', 'CONNECT example.com HTTP/1.1\r\n\r\n'],
    ['a target that is no URL', 'GET /path HTTP/1.1\r\nHost: example.com\r\n\r\n'],
    ['another scheme than http', 'GET https://example.com/ HTTP/1.1\r\n\r\n'],
    ['a head without an end', `GET http://127.0.0.1/ HTTP/1.1\r\nX: ${'x'.repeat(70_000)}`],
  ])('answers 400 to a request with %s', async (_case, request) => {
    const session = await start({ rules: rules(['*']) });
    expect(await exchange(session.port!, request)).toMatch(/^HTTP\/1\.1 400 Bad Request/);
    expect(session.violations).toEqual([]);
  });

  it('refuses a port and a host that cannot be one, also when every host is allowed', async () => {
    const session = await start({ rules: rules(['*']) });
    for (const target of ['example.com:0', 'example.com:65536', 'user@example.com:80']) {
      expect(await exchange(session.port!, `CONNECT ${target} HTTP/1.1\r\n\r\n`), target).toMatch(
        /^HTTP\/1\.1 403/
      );
    }
    expect(socksCode(await exchange(session.port!, socksRequest('a/../b', 80)))).toBe(0x02);
    expect(new Set(session.violations.map((violation) => violation.reason))).toEqual(
      new Set(['not a host and port'])
    );
  });

  it('answers 502, without a violation, when an allowed host cannot be reached', async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, '127.0.0.1', done));
    const { port } = closed.address() as { port: number };
    await new Promise<void>((done) => closed.close(() => done()));
    const session = await start({ rules: rules([`127.0.0.1:${port}`, 'unknown.test']) });
    for (const request of [
      `CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`,
      `GET http://127.0.0.1:${port}/ HTTP/1.1\r\n\r\n`,
      'CONNECT unknown.test:443 HTTP/1.1\r\n\r\n',
      'GET http://unknown.test/ HTTP/1.1\r\n\r\n',
    ]) {
      expect(await exchange(session.port!, request), request).toMatch(/^HTTP\/1\.1 502/);
    }
    expect(socksCode(await exchange(session.port!, socksRequest([127, 0, 0, 1], port)))).toBe(0x05);
    expect(socksCode(await exchange(session.port!, socksRequest('unknown.test', 443)))).toBe(0x04);
    expect(session.violations).toEqual([]);
  });

  it('tunnels a CONNECT to an allowed host', async () => {
    const session = await start();
    const reply = await exchange(
      session.port!,
      `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\nping`,
      /ping$/
    );
    expect(reply).toBe('HTTP/1.1 200 Connection Established\r\n\r\nping');
  });

  it('refuses a host no list allows, with a 403 and a violation', async () => {
    const session = await start();
    const reply = await exchange(session.port!, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n');
    expect(reply).toMatch(/^HTTP\/1\.1 403 Forbidden/);
    expect(reply).toContain('X-Proxy-Error: blocked-by-cogitator-sandbox');
    expect(session.violations).toEqual([
      {
        kind: 'network',
        operation: 'network-outbound',
        target: 'example.com:443',
        reason: 'not on the allow list, and nothing decides other hosts',
      },
    ]);
  });

  it('dials nothing for a decision that comes after the session closed', async () => {
    let connections = 0;
    echo.on('connection', () => connections++);
    let asked!: () => void;
    const askedOnce = new Promise<void>((done) => (asked = done));
    let answer!: (allowed: boolean) => void;
    const session = await start({
      rules: rules([]),
      decide: () => {
        asked();
        return new Promise<boolean>((done) => (answer = done));
      },
    });
    const reply = exchange(session.port!, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\n`);
    await askedOnce;
    await session.close();
    answer(true);
    await reply;
    await new Promise((done) => setTimeout(done, 100));
    expect(connections).toBe(0);
  });

  it('lets a deny win over an allow', async () => {
    const session = await start({
      rules: rules([`127.0.0.1:${upstreamPort}`], [`127.0.0.1:${upstreamPort}`]),
    });
    const reply = await exchange(
      session.port!,
      `GET http://127.0.0.1:${upstreamPort}/ HTTP/1.1\r\nHost: x\r\n\r\n`
    );
    expect(reply).toMatch(/^HTTP\/1\.1 403/);
    expect(session.violations[0].reason).toContain('deniedDomains');
  });

  it('applies a denied address to every way of writing it and to names that lead to it', async () => {
    const session = await start({ rules: rules(['*'], ['127.0.0.1']) });
    for (const host of ['[::ffff:7f00:1]', '[2002:7f00:1::]', 'sneaky.test', 'carried.test']) {
      expect(
        await exchange(session.port!, `CONNECT ${host}:${echoPort} HTTP/1.1\r\n\r\n`),
        host
      ).toMatch(/^HTTP\/1\.1 403/);
    }
    expect(session.violations.map((violation) => violation.reason)).toEqual([
      'denied by the deniedDomains entry 127.0.0.1',
      'denied by the deniedDomains entry 127.0.0.1',
      'resolved to a deny-listed address',
      'resolved to a deny-listed address',
    ]);
  });

  it('takes `*` for names only: an address is let through when it is listed itself', async () => {
    const session = await start({ rules: rules(['*', '*:80']) });
    for (const target of ['169.254.169.254:80', `127.0.0.1:${echoPort}`, '[2001:db8::1]:443']) {
      expect(await exchange(session.port!, `CONNECT ${target} HTTP/1.1\r\n\r\n`), target).toMatch(
        /^HTTP\/1\.1 403/
      );
    }
    expect(socksCode(await exchange(session.port!, socksRequest([127, 0, 0, 1], echoPort)))).toBe(
      0x02
    );
    expect(new Set(session.violations.map((violation) => violation.reason))).toEqual(
      new Set([
        'not on the allow list, and nothing decides other hosts: * stands for names, list the address itself',
      ])
    );

    const listed = await start({ rules: rules(['*', `127.0.0.1:${echoPort}`]) });
    expect(
      await exchange(listed.port!, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\nok`, /ok$/)
    ).toContain('200');
  });

  it('asks the decider about an address `*` does not cover, but not under a command list', async () => {
    const decide = vi.fn(async () => true);
    const asked = await start({ rules: rules(['*']), decide });
    const request = `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\nok`;
    expect(await exchange(asked.port!, request, /ok$/)).toContain('200');
    expect(decide).toHaveBeenCalledTimes(1);

    const command = await start({
      rules: rules([]),
      decide,
      commandAllowed: parseDomainList(['*'], 'allow').patterns,
    });
    expect(await exchange(command.port!, request)).toMatch(/403/);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it('denies addresses too with `*` on the deny list', async () => {
    const session = await start({ rules: rules([`127.0.0.1:${echoPort}`], ['*']) });
    expect(await exchange(session.port!, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\n`)).toMatch(
      /403/
    );
    expect(session.violations[0].reason).toBe('denied by the deniedDomains entry *');
  });

  it('refuses a host whose decision fails', async () => {
    const session = await start({
      rules: rules([]),
      decide: async () => {
        throw new Error('no answer');
      },
    });
    expect(await exchange(session.port!, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\n`)).toMatch(
      /^HTTP\/1\.1 403/
    );
    expect(session.violations[0].reason).toContain('the permission check refused it');
  });

  it('keeps one violation per host, port and reason, and at most two hundred', async () => {
    const session = await start({ rules: rules([]) });
    const refuse = (port: number) =>
      exchange(session.port!, `CONNECT example.com:${port} HTTP/1.1\r\n\r\n`);
    await refuse(1);
    await refuse(1);
    expect(session.violations).toHaveLength(1);
    for (let port = 2; port < 210; port += 26) {
      await Promise.all(Array.from({ length: 26 }, (_, i) => refuse(port + i)));
    }
    expect(session.violations).toHaveLength(200);
  });

  it('asks the decider about other hosts once per host and port, and follows it', async () => {
    const decide = vi.fn(async ({ port }: { port: number }) => port === echoPort);
    const session = await start({ rules: rules([]), decide });
    const allowed = await exchange(
      session.port!,
      `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\nhi`,
      /hi$/
    );
    expect(allowed).toContain('200 Connection Established');
    await exchange(session.port!, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\nhi`, /hi$/);
    const refused = await exchange(
      session.port!,
      `CONNECT 127.0.0.1:${upstreamPort} HTTP/1.1\r\n\r\n`
    );
    expect(refused).toMatch(/403/);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(decide).toHaveBeenCalledWith({ host: '127.0.0.1', port: echoPort, command: 'curl x' });
  });

  it('refuses without asking under a strict allowlist or a command list', async () => {
    const decide = vi.fn(async () => true);
    const strict = await start({ rules: rules([], [], true), decide });
    expect(await exchange(strict.port!, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')).toMatch(/403/);
    const listed = await start({
      rules: rules([]),
      decide,
      commandAllowed: parseDomainList([`127.0.0.1:${echoPort}`], 'allow').patterns,
    });
    expect(
      await exchange(listed.port!, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\nok`, /ok$/)
    ).toContain('200');
    expect(await exchange(listed.port!, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')).toMatch(/403/);
    expect(listed.violations[0].reason).toBe(
      'not on the allow list or the hosts the command listed'
    );
    expect(decide).not.toHaveBeenCalled();
  });

  it('refuses an allowed name that resolves only to this machine, but not localhost', async () => {
    const session = await start({
      rules: rules(['sneaky.test', 'metadata.test', 'carried.test', 'localhost', '*.localhost']),
    });
    expect(await exchange(session.port!, 'CONNECT sneaky.test:443 HTTP/1.1\r\n\r\n')).toMatch(
      /403/
    );
    expect(await exchange(session.port!, 'CONNECT metadata.test:80 HTTP/1.1\r\n\r\n')).toMatch(
      /403/
    );
    for (const host of ['carried.test', 'app.localhost']) {
      expect(await exchange(session.port!, `CONNECT ${host}:${echoPort} HTTP/1.1\r\n\r\n`)).toMatch(
        /403/
      );
    }
    expect(session.violations.map((violation) => violation.reason)).toEqual([
      'resolved to a loopback address',
      'resolved to a link-local address',
      'resolved to a loopback address',
      'resolved to a non-loopback address',
    ]);
    const local = await exchange(
      session.port!,
      `CONNECT localhost:${echoPort} HTTP/1.1\r\n\r\nyo`,
      /yo$/
    );
    expect(local).toContain('200');
  });

  it('lets a name resolve to a local address that is allowed by itself', async () => {
    const session = await start({ rules: rules(['sneaky.test', `127.0.0.1:${echoPort}`]) });
    expect(
      await exchange(session.port!, `CONNECT sneaky.test:${echoPort} HTTP/1.1\r\n\r\nok`, /ok$/)
    ).toContain('200');
    const otherPort = await start({ rules: rules(['sneaky.test', `127.0.0.1:${echoPort}`]) });
    expect(
      await exchange(otherPort.port!, `CONNECT sneaky.test:${upstreamPort} HTTP/1.1\r\n\r\n`)
    ).toMatch(/403/);
  });

  it('dials the next address of a name when the first does not answer', async () => {
    const session = await start({
      rules: rules(['two-addresses.test', `[::1]:${echoPort}`, `127.0.0.1:${echoPort}`]),
    });
    const request = `CONNECT two-addresses.test:${echoPort} HTTP/1.1\r\n\r\nok`;
    expect(await exchange(session.port!, request, /ok$/)).toContain('200');
  });

  it('carries SOCKS5 CONNECT by name and address and refuses what the lists refuse', async () => {
    const session = await start();
    for (const host of [
      '127.0.0.1',
      [127, 0, 0, 1],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127, 0, 0, 1],
    ]) {
      const request = Buffer.concat([socksRequest(host, echoPort), Buffer.from('data')]);
      expect(socksCode(await exchange(session.port!, request, /data$/))).toBe(0x00);
    }
    expect(session.violations).toEqual([]);
    expect(socksCode(await exchange(session.port!, socksRequest('example.com', 443)))).toBe(0x02);
    const address = [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
    expect(socksCode(await exchange(session.port!, socksRequest(address, 443)))).toBe(0x02);
    expect(session.violations.map((violation) => violation.target)).toEqual([
      'example.com:443',
      '[2001:db8::1]:443',
    ]);
  });

  it('reads requests that arrive byte by byte', async () => {
    const session = await start();
    const bytes = (request: Buffer) => [...request].map((byte) => Buffer.from([byte]));
    const socks = Buffer.concat([socksRequest([127, 0, 0, 1], echoPort), Buffer.from('data')]);
    expect(socksCode(await exchange(session.port!, bytes(socks), /data$/))).toBe(0x00);
    const http = Buffer.from(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\nping`);
    expect(await exchange(session.port!, bytes(http), /ping$/)).toContain('200');
  });

  it('refuses SOCKS UDP and BIND as violations', async () => {
    const session = await start();
    for (const command of [0x02, 0x03]) {
      const request = socksRequest([127, 0, 0, 1], echoPort, command);
      expect(socksCode(await exchange(session.port!, request))).toBe(0x07);
    }
    expect(session.violations[0].reason).toContain('only SOCKS CONNECT');
  });

  it('refuses a SOCKS client it cannot speak to', async () => {
    const session = await start();
    const send = async (bytes: number[]) => [
      ...Buffer.from(await exchange(session.port!, Buffer.from(bytes)), 'latin1'),
    ];
    expect(await send([0x05, 0x01, 0x02])).toEqual([0x05, 0xff]);
    expect((await send([0x05, 0x01, 0x00, 0x05, 0x01, 0x00, 0x09])).slice(0, 4)).toEqual([
      0x05, 0x00, 0x05, 0x08,
    ]);
    expect(await send([0x05, 0x01, 0x00, 0x04, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0, 80])).toEqual([
      0x05, 0x00,
    ]);
  });

  it('listens on a unix socket and closes every connection with the session', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'proxy-sock-'));
    const session = await ProxySession.start({
      command: 'x',
      rules: rules([`127.0.0.1:${echoPort}`]),
      listen: { path: join(dir, 'p.sock') },
    });
    expect(session.socketPath).toBe(join(dir, 'p.sock'));
    const socket = connect({ path: join(dir, 'p.sock') });
    await new Promise<void>((done) => socket.once('connect', () => done()));
    const closed = new Promise<void>((done) => socket.once('close', () => done()));
    socket.resume();
    socket.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\n`);
    await new Promise((done) => setTimeout(done, 50));
    await session.close();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
});
