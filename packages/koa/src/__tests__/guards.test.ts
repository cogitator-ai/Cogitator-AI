import { describe, expect, it, vi } from 'vitest';
import Koa from 'koa';
import Router from '@koa/router';
import request from 'supertest';
import { ConformanceTriggers } from '@cogitator-ai/server-shared';
import { cogitatorApp } from '../app.js';
import type { CogitatorAppOptions, CogitatorState } from '../types.js';
import { serve } from './local-server';

const run = vi.fn(async () => ({
  output: 'done',
  threadId: 'thread-1',
  usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
  toolCalls: [],
  trace: { traceId: 'trace-1', spans: [] },
}));

const cogitator = { run } as unknown as CogitatorAppOptions['cogitator'];
const agents = {
  chat: { name: 'chat', config: {}, tools: [] },
} as unknown as CogitatorAppOptions['agents'];

const refuse = () => {
  throw new Error('no token');
};

/** The router as a `@koa/router` that skips the middleware of `router.use()` leaves it */
function withoutMiddleware(router: Router<CogitatorState>): Router<CogitatorState> {
  router.stack = router.stack.filter((layer) => layer.methods.length > 0);
  return router;
}

describe('guards of the routes', () => {
  it('refuses every route when the router skips its middleware', async () => {
    const router = withoutMiddleware(
      cogitatorApp({
        cogitator,
        agents,
        triggers: new ConformanceTriggers(),
        enableSwagger: true,
        anonymous: 'allow',
        auth: refuse,
      })
    );
    const server = await serve(new Koa().use(router.routes()));

    const routes = router.stack
      .filter((layer) => typeof layer.path === 'string' && layer.name === undefined)
      .filter((layer) => !layer.path.toString().startsWith('/triggers/'))
      .map((layer) => ({
        method: layer.methods.at(-1)!.toLowerCase() as 'get' | 'post' | 'patch' | 'delete',
        path: layer.path.toString().replace(/:\w+/g, 'chat'),
      }));
    expect(routes.length).toBeGreaterThan(20);

    const answers = await Promise.all(
      routes.map(async ({ method, path }) => {
        const response = await request(server)[method](path);
        return `${method} ${path} ${response.status}`;
      })
    );

    expect(answers).toEqual(routes.map(({ method, path }) => `${method} ${path} 401`));
    expect(run).not.toHaveBeenCalled();
  });

  it('turns an anonymous caller away and still serves a known one', async () => {
    const router = withoutMiddleware(
      cogitatorApp({
        cogitator,
        agents,
        anonymous: 'deny',
        auth: (ctx) => (ctx.get('x-user') ? { userId: ctx.get('x-user') } : undefined),
      })
    );
    const server = await serve(new Koa().use(router.routes()));

    expect((await request(server).get('/agents')).status).toBe(401);
    expect((await request(server).get('/health')).status).toBe(200);
    const answer = await request(server)
      .post('/agents/chat/run')
      .set('x-user', 'ann')
      .send({ input: 'hi' });
    expect(answer.status).toBe(200);
    expect(answer.body.output).toBe('done');
  });

  it.each([
    ['prefix()', () => new Koa().use(guarded().prefix('/api').routes())],
    ['a parent router', () => new Koa().use(mounted().routes())],
  ])('refuses a request in another case under %s', async (_name, build) => {
    const server = await serve(build());

    expect((await request(server).get('/api/inbox')).status).toBe(401);
    expect((await request(server).get('/API/inbox')).status).toBe(401);
    expect((await request(server).get('/API/agents')).status).toBe(401);
  });

  it('authenticates a request once', async () => {
    const auth = vi.fn(() => ({ userId: 'ann' }));
    const server = await serve(
      new Koa().use(cogitatorApp({ cogitator, agents, auth }).prefix('/api').routes())
    );

    await Promise.all([request(server).get('/api/agents'), request(server).get('/api/health')]);

    expect(auth).toHaveBeenCalledTimes(2);
  });

  it('keeps guarding the routes an application adds to the router', async () => {
    const router = cogitatorApp({ cogitator, agents, auth: refuse });
    router.get('/reports', (ctx) => {
      ctx.body = 'report';
    });
    const server = await serve(new Koa().use(router.routes()));

    expect((await request(server).get('/reports')).status).toBe(401);
  });
});

function guarded(): Router<CogitatorState> {
  return cogitatorApp({
    cogitator,
    agents,
    triggers: new ConformanceTriggers(),
    anonymous: 'allow',
    auth: refuse,
  });
}

function mounted(): Router {
  return new Router().use('/api', guarded().routes());
}
