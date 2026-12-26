import { describe, expect, it, vi } from 'vitest';
import { InMemoryAdapter } from '@cogitator-ai/memory';
import Koa from 'koa';
import type { AddressInfo } from 'node:net';
import { cogitatorApp } from '../app.js';
import type { CogitatorAppOptions } from '../types.js';
import { serve } from './local-server.js';

type Cogitator = CogitatorAppOptions['cogitator'];
type Overrides = Partial<CogitatorAppOptions>;

async function start(runtime: object, overrides: Overrides = {}) {
  const app = new Koa();
  const router = cogitatorApp({
    cogitator: runtime as Cogitator,
    ...overrides,
  });
  app.use(router.routes());
  const { port } = (await serve(app)).address() as AddressInfo;
  return (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init);
}

async function serveMemory(memory: object) {
  const request = await start(
    { getMemory: async () => memory },
    { auth: (req) => ({ userId: req.get('x-user') || undefined }) }
  );
  return (user: string | undefined, method: string, path: string, body?: unknown) =>
    request(path, {
      method,
      headers: {
        ...(user !== undefined && { 'x-user': user }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
}

describe('threads and their owners', () => {
  it('gives a new thread to the caller who writes first, and nobody else reads, extends or deletes it', async () => {
    const as = await serveMemory(new InMemoryAdapter());
    const message = (content: string) => ({ role: 'user', content });

    expect((await as('ada', 'POST', '/threads/t1/messages', message('mine'))).status).toBe(201);

    for (const stranger of ['grace', undefined]) {
      for (const refused of [
        await as(stranger, 'GET', '/threads/t1'),
        await as(stranger, 'POST', '/threads/t1/messages', message('sneaky')),
        await as(stranger, 'DELETE', '/threads/t1'),
      ]) {
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ error: { code: 'THREAD_ACCESS_DENIED' } });
      }
    }

    expect(await (await as('ada', 'GET', '/threads/t1')).json()).toMatchObject({
      id: 't1',
      messages: [message('mine')],
    });
    expect((await as('ada', 'DELETE', '/threads/t1')).status).toBe(204);
  });

  it('reads nothing of a thread whose owner it cannot tell', async () => {
    const getEntries = vi.fn();
    const as = await serveMemory({
      getThread: async () => ({ success: false, error: 'db down' }),
      getEntries,
    });
    const res = await as('ada', 'GET', '/threads/t1');
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { code: 'MEMORY_READ_FAILED' } });
    expect(getEntries).not.toHaveBeenCalled();
  });
});
