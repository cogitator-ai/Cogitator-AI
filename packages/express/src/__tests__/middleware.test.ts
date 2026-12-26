import { afterEach, describe, expect, it, vi } from 'vitest';
import express, { type Request, type Response } from 'express';
import type { AddressInfo } from 'net';
import { createRateLimitMiddleware } from '../middleware/rate-limit.js';
import { CogitatorServer } from '../server.js';
import type { CogitatorServerConfig } from '../types.js';
import { serve } from './local-server.js';

type Config = NonNullable<CogitatorServerConfig['config']>;

async function start(config: Config) {
  const app = express();
  await new CogitatorServer({
    app,
    cogitator: { getMemory: async () => ({}) } as unknown as CogitatorServerConfig['cogitator'],
    config: { basePath: '/api', enableSwagger: false, ...config },
  }).init();
  const { port } = (await serve(app)).address() as AddressInfo;
  return (init?: RequestInit, path = '/agents') =>
    fetch(`http://127.0.0.1:${port}/api${path}`, init);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CORS', () => {
  const APP = 'https://app.example';

  it.each<[string, NonNullable<Config['cors']>, string | null, string | null]>([
    ['a wildcard, without credentials', { origin: '*' }, '*', null],
    ['a wildcard with credentials', { origin: '*', credentials: true }, APP, 'true'],
    ['its own origin', { origin: APP }, APP, 'true'],
    ['its own origin, credentials off', { origin: APP, credentials: false }, APP, null],
    ['a list with it', { origin: ['https://b.example', APP] }, APP, 'true'],
    ['a function that takes it', { origin: (origin) => origin === APP }, APP, 'true'],
    ['another origin', { origin: 'https://b.example' }, null, null],
    ['a list without it', { origin: ['https://b.example'] }, null, null],
    ['a function that refuses it', { origin: () => false }, null, null],
  ])('answers an origin under %s', async (_name, cors, allowOrigin, allowCredentials) => {
    const request = await start({ cors });
    const res = await request({ headers: { origin: APP } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(allowOrigin);
    expect(res.headers.get('access-control-allow-credentials')).toBe(allowCredentials);
    expect(res.headers.get('vary')).toBe(allowOrigin === '*' ? null : 'Origin');
  });

  it('answers a preflight before auth, granting methods and headers only to an allowed origin', async () => {
    const auth = vi.fn(() => {
      throw new Error('a preflight carries no credentials');
    });
    const request = await start({ cors: { origin: APP }, auth });
    const preflight = (origin: string) =>
      request({
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'POST' },
      });

    const allowed = await preflight(APP);
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-methods')).toContain('POST');
    expect(allowed.headers.get('access-control-allow-headers')).toContain('Authorization');

    const refused = await preflight('https://evil.example');
    expect(refused.status).toBe(204);
    for (const header of ['origin', 'credentials', 'methods', 'headers']) {
      expect(refused.headers.get(`access-control-allow-${header}`)).toBeNull();
    }
    expect(auth).not.toHaveBeenCalled();
  });

  it('lets a page read when to come back', async () => {
    const request = await start({ cors: { origin: APP } });
    const res = await request({ headers: { origin: APP } });
    expect(res.headers.get('access-control-expose-headers')).toContain('Retry-After');
  });
});

describe('rate limit', () => {
  it('refuses requests past the limit with Retry-After until the window ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    const request = await start({ rateLimit: { windowMs: 60_000, max: 2 } });

    const first = await request();
    expect(first.status).toBe(200);
    expect(first.headers.get('x-ratelimit-limit')).toBe('2');
    expect(first.headers.get('x-ratelimit-remaining')).toBe('1');
    expect((await request()).status).toBe(200);

    vi.setSystemTime(1_000_000 + 59_000);
    const refused = await request();
    expect(refused.status).toBe(429);
    expect(refused.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(refused.headers.get('retry-after')).toBe('1');
    expect(await refused.json()).toMatchObject({ error: { code: 'RATE_LIMIT_EXCEEDED' } });

    vi.setSystemTime(1_000_000 + 60_000);
    expect((await request()).status).toBe(200);
  });

  it.each([
    ['ignores X-Forwarded-For by default', false, '1.1.1.1', '2.2.2.2', 429],
    [
      'takes the nearest hop of a trusted proxy, not what the client put before it',
      true,
      '1.1.1.1, 203.0.113.9',
      '2.2.2.2, 203.0.113.9',
      429,
    ],
    ['tells clients behind a trusted proxy apart', true, '203.0.113.9', '203.0.113.10', 200],
  ])('%s', async (_name, trustProxy, first, second, status) => {
    const request = await start({ rateLimit: { windowMs: 60_000, max: 1, trustProxy } });
    const from = (forwarded: string) => request({ headers: { 'x-forwarded-for': forwarded } });
    expect((await from(first)).status).toBe(200);
    expect((await from(second)).status).toBe(status);
  });

  it('counts by the key of the application and lets through what it skips', async () => {
    const request = await start({
      rateLimit: {
        windowMs: 60_000,
        max: 1,
        keyGenerator: (req) => String(req.headers['x-key']),
        skip: (req) => req.path === '/health',
      },
    });
    const as = (key: string, path?: string) => request({ headers: { 'x-key': key } }, path);
    expect((await as('a')).status).toBe(200);
    expect((await as('a')).status).toBe(429);
    expect((await as('b')).status).toBe(200);
    expect((await as('a', '/health')).status).toBe(200);
  });

  it('lets no request through with a max of 0', async () => {
    const request = await start({ rateLimit: { windowMs: 60_000, max: 0 } });
    expect((await request()).status).toBe(429);
  });

  it('shares one bucket for requests without any address instead of disabling limiting', () => {
    const limiter = createRateLimitMiddleware({ windowMs: 60_000, max: 1 });
    const status = vi.fn(() => ({ json: vi.fn() }));
    const res = { setHeader: vi.fn(), status } as unknown as Response;
    const next = vi.fn();
    for (let i = 0; i < 2; i++) limiter({ headers: {}, socket: {} } as Request, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledWith(429);
  });

  it.each([
    [{ windowMs: 0, max: 1 }],
    [{ windowMs: Number.NaN, max: 1 }],
    [{ windowMs: 1000, max: -1 }],
  ])('refuses the configuration %o', (config) => {
    expect(() => createRateLimitMiddleware(config)).toThrow('RateLimitConfig');
  });
});

describe('errors outside the routes', () => {
  it.each<[object, number, object]>([
    [{ status: 403 }, 403, { message: 'Tenant is suspended', code: 'FORBIDDEN' }],
    [{ statusCode: 418 }, 418, { message: 'Tenant is suspended', code: 'BAD_REQUEST' }],
    [{ status: 399 }, 500, { message: 'Internal server error', code: 'INTERNAL_ERROR' }],
    [{ status: 500 }, 500, { message: 'Internal server error', code: 'INTERNAL_ERROR' }],
    [{ status: '403' }, 500, { message: 'Internal server error', code: 'INTERNAL_ERROR' }],
  ])('with %o are answered with %i', async (fields, status, error) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const request = await start({
      rateLimit: {
        windowMs: 60_000,
        max: 1,
        keyGenerator: () => {
          throw Object.assign(new Error('Tenant is suspended'), fields);
        },
      },
    });
    const res = await request();
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error });
  });

  it('are answered without their text', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const request = await start({
      authorizeThread: () => {
        throw new Error('acl service at 10.0.0.5 is down');
      },
    });
    const res = await request({}, '/threads/t1');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: { message: 'Internal server error', code: 'INTERNAL_ERROR' },
    });
    expect(logged).toHaveBeenCalled();
  });
});
