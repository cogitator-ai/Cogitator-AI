import { afterEach, describe, expect, it, vi } from 'vitest';
import Koa from 'koa';
import type { AddressInfo } from 'node:net';
import { cogitatorApp } from '../app.js';
import type { CogitatorAppOptions } from '../types.js';
import { serve } from './local-server.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('an auth function that fails on its own', () => {
  it.each([
    ['keeps the status of an error with a server status', { status: 503 }, 503, 'INTERNAL_ERROR'],
    ['answers 401 to an error with a client status', { status: 403 }, 401, 'UNAUTHORIZED'],
  ])('%s, without its text', async (_name, fields, status, code) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = new Koa();
    app.use(
      cogitatorApp({
        cogitator: {} as CogitatorAppOptions['cogitator'],
        auth: () => {
          throw Object.assign(new Error('session store at 10.0.0.5'), fields);
        },
      }).routes()
    );
    const { port } = (await serve(app)).address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${port}/agents`);
    expect(res.status).toBe(status);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: { code } });
    expect(text).not.toContain('10.0.0.5');
    expect(logged).toHaveBeenCalledTimes(status === 503 ? 1 : 0);
  });
});
