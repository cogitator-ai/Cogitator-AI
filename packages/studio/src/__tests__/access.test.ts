import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStudio, type StudioHandle } from '../server/server.js';

const root = mkdtempSync(join(tmpdir(), 'cogitator-studio-access-'));
const studios: StudioHandle[] = [];
let projects = 0;

/** A project without a registry fails to load at once, and the server answers all the same. */
async function start(options: Partial<Parameters<typeof startStudio>[0]> = {}) {
  const projectDir = join(root, `project-${projects++}`);
  mkdirSync(projectDir);
  writeFileSync(join(projectDir, 'package.json'), '{"name":"fenced","type":"module"}');
  const studio = await startStudio({
    projectDir,
    port: 0,
    watch: false,
    price: () => null,
    ...options,
  });
  studio.ready().catch(() => undefined);
  studios.push(studio);
  return studio;
}

interface Sent {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

interface Answer {
  status?: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

/** `fetch` sets the host header and resolves dots in a path itself, so requests go out raw. */
function send(studio: StudioHandle, path: string, { method, headers, body }: Sent = {}) {
  return new Promise<Answer>((resolve, reject) => {
    const sent = request(
      { host: '127.0.0.1', port: studio.port, path, method, headers },
      (response) => {
        let text = '';
        response.setEncoding('utf-8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode, headers: response.headers, text })
        );
      }
    );
    sent.on('error', reject);
    sent.end(body);
  });
}

const json = { 'content-type': 'application/json' };

afterAll(async () => {
  await Promise.all(studios.map((studio) => studio.close()));
  rmSync(root, { recursive: true, force: true });
});

describe('a studio on this machine only', () => {
  let studio: StudioHandle;
  beforeAll(async () => {
    studio = await start();
  });

  it.each(['localhost:4321', '127.0.0.1', '[::1]:4321'])('answers the host %s', async (host) => {
    expect((await send(studio, '/api/state', { headers: { host } })).status).toBe(200);
  });

  it.each(['attacker.example', 'localhost.attacker.example:4321', '192.168.1.5:4321'])(
    'refuses the host %s, its pages included',
    async (host) => {
      expect((await send(studio, '/api/state', { headers: { host } })).status).toBe(403);
      expect((await send(studio, '/', { headers: { host } })).status).toBe(403);
    }
  );

  it.each(['https://attacker.example', 'http://localhost:1', 'null'])(
    'refuses a post from the origin %s',
    async (origin) => {
      const sent = { method: 'POST', headers: { ...json, origin }, body: '{}' };
      expect((await send(studio, '/api/chat', sent)).status).toBe(403);
    }
  );

  it('takes a post from its own page', async () => {
    const host = `localhost:${studio.port}`;
    const headers = { ...json, host, origin: `http://${host}` };
    const answer = await send(studio, '/api/chat', { method: 'POST', headers, body: '{}' });
    expect(answer.status).toBe(400);
    expect(answer.text).toContain('is required');
  });

  it.each<[string, Record<string, string>, string, number]>([
    ['plain text', { 'content-type': 'text/plain' }, '{"agent":"a"}', 415],
    ['of no type', {}, '{"agent":"a"}', 415],
    ['a list', json, '[]', 400],
    ['cut off', json, '{"agent":', 400],
    ['over a megabyte', json, `{"agent":"${'x'.repeat(1024 * 1024)}"}`, 413],
  ])('refuses a body that is %s', async (_what, headers, body, status) => {
    expect((await send(studio, '/api/chat', { method: 'POST', headers, body })).status).toBe(
      status
    );
  });

  it.each(['/..%2fprotocol.ts', '/%2e%2e%2fserver%2fserver.ts', '/runs/some-run'])(
    'answers %s with its page, never a file outside the UI',
    async (path) => {
      const answer = await send(studio, path);
      expect(answer.status).toBe(200);
      expect(answer.text).toMatch(/^<!doctype html>/i);
      expect(answer.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    }
  );
});

describe('a studio other machines reach', () => {
  const token = 'a-token-of-the-user';
  let studio: StudioHandle;
  beforeAll(async () => {
    studio = await start({ host: '0.0.0.0', token });
  });

  it.each<[string, string, Record<string, string>]>([
    ['no token', '', {}],
    ['a wrong token', '?token=a-token-of-the-usex', {}],
    ['the start of the token', '?token=a-token', {}],
    ['a wrong bearer token', '', { authorization: 'Bearer a-token-of-the-usex' }],
    ['a wrong cookie', '', { cookie: 'cogitator_studio=a-token-of-the-usex' }],
    ['the cookie under another name', '', { cookie: `my_cogitator_studio=${token}` }],
  ])('refuses a request with %s', async (_what, query, headers) => {
    for (const path of ['/', '/api/state', '/api/events']) {
      const answer = await send(studio, `${path}${query}`, { headers });
      expect(answer.status).toBe(401);
      expect(answer.headers['set-cookie']).toBeUndefined();
      expect(answer.text).not.toContain(token);
    }
  });

  it('lets the token in from the URL, then from the cookie it set, or as a bearer token', async () => {
    const opened = await send(studio, `/?token=${token}`);
    expect(opened.status).toBe(200);
    expect(opened.headers['set-cookie']).toEqual([
      `cogitator_studio=${token}; HttpOnly; SameSite=Strict; Path=/`,
    ]);
    const cookie = { cookie: `theme=dark; cogitator_studio=${token}` };
    const bearer = { authorization: `Bearer ${token}` };
    for (const headers of [cookie, bearer]) {
      const answer = await send(studio, '/api/state', { headers });
      expect(answer.status).toBe(200);
      expect(answer.text).not.toContain(token);
    }
  });

  it('takes a token with any characters, from the URL it prints on', async () => {
    const odd = 'q1+Zk/9= &;%#';
    const own = await start({ host: '0.0.0.0', token: odd });
    const opened = await send(own, own.url.slice(new URL(own.url).origin.length));
    expect(opened.status).toBe(200);

    const cookie = String(opened.headers['set-cookie']).split(';')[0];
    expect((await send(own, '/api/state', { headers: { cookie } })).status).toBe(200);
    const broken = { cookie: 'cogitator_studio=%' };
    expect((await send(own, '/api/state', { headers: broken })).status).toBe(401);
  });

  it('refuses a post of another site that comes with the cookie', async () => {
    const headers = {
      ...json,
      cookie: `cogitator_studio=${token}`,
      origin: 'https://attacker.example',
    };
    const answer = await send(studio, '/api/chat', { method: 'POST', headers, body: '{}' });
    expect(answer.status).toBe(403);
  });

  it('makes a new token when it is given none', async () => {
    const made = await Promise.all([start({ host: '0.0.0.0' }), start({ host: '0.0.0.0' })]);
    expect(made[0].token).toMatch(/^[\w-]{24}$/);
    expect(made[1].token).not.toBe(made[0].token);
    expect((await send(made[0], `/?token=${made[1].token}`)).status).toBe(401);
  });
});

describe('a busy port', () => {
  it('gives the studio the next free one, or fails when the port is strict', async () => {
    const first = await start();
    const second = await start({ port: first.port });
    expect(second.port).toBeGreaterThan(first.port);
    await expect(start({ port: first.port, strictPort: true })).rejects.toThrow('EADDRINUSE');
  });
});
