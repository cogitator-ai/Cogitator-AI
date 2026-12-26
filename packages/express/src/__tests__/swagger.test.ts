import { describe, expect, it } from 'vitest';
import express, { type Router } from 'express';
import type { AddressInfo } from 'net';
import { CogitatorServer } from '../server.js';
import type { CogitatorServerConfig } from '../types.js';
import { serve } from './local-server.js';

type Config = NonNullable<CogitatorServerConfig['config']>;
type Overrides = Partial<CogitatorServerConfig> &
  Pick<Config, 'auth' | 'swagger' | 'enableSwagger' | 'resumableStreams'>;

async function mounted(overrides: Overrides, basePath: string) {
  const { auth, swagger, enableSwagger, resumableStreams, ...options } = overrides;
  const app = express();
  await new CogitatorServer({
    app,
    cogitator: {} as CogitatorServerConfig['cogitator'],
    ...options,
    config: { basePath, auth, swagger, enableSwagger, resumableStreams },
  }).init();
  return app;
}

async function start(_runtime: object, overrides: Overrides = {}, mount = '') {
  const { port } = (await serve(await mounted(overrides, mount || '/'))).address() as AddressInfo;
  return (path: string) => fetch(`http://127.0.0.1:${port}${path}`);
}

async function routesOf(overrides: Overrides): Promise<string[]> {
  const walk = ({ stack }: Pick<Router, 'stack'>): string[] =>
    stack.flatMap(({ route, handle }) => {
      if (route) {
        const { methods } = route as unknown as { methods: Record<string, boolean> };
        return Object.keys(methods).map((method) => `${method.toUpperCase()} ${route.path}`);
      }
      return 'stack' in handle ? walk(handle as unknown as Router) : [];
    });
  return walk((await mounted(overrides, '/api')).router as unknown as Router);
}

interface Spec {
  openapi: string;
  servers: Array<{ url: string }>;
  paths: Record<string, object>;
  security?: unknown[];
  components: { securitySchemes?: unknown };
}

async function specOf(options: Overrides, mount = ''): Promise<Spec> {
  const request = await start({}, { enableSwagger: true, ...options }, mount);
  return (await request(`${mount}/openapi.json`)).json() as Promise<Spec>;
}

const everything: Overrides = {
  agents: { bot: { name: 'bot', config: { instructions: 'x', tools: [] } } } as never,
  workflows: { flow: { name: 'flow', entryPoint: 'a', nodes: new Map() } } as never,
  swarms: { team: { name: 'team', strategy: 'round-robin', agents: [] } } as never,
  resumableStreams: true,
  triggers: { triggers: {}, inbox: {} } as never,
};

/** The routes of a spec, with the names in its paths as the parameters of the server */
function documented(spec: Spec): string[] {
  return Object.entries(spec.paths).flatMap(([path, item]) =>
    Object.keys(item).map(
      (method) =>
        `${method.toUpperCase()} ${path
          .replace(/^\/(agents|workflows|swarms)\/(bot|flow|team)\//, '/$1/:name/')
          .replace(/\{(\w+)\}/g, ':$1')}`
    )
  );
}

/** The document itself and its page */
const UNDOCUMENTED = new Set(['GET /openapi.json', 'GET /docs']);

describe('the OpenAPI document and its page', () => {
  it('are served only when enabled', async () => {
    const enabled = await start({}, { enableSwagger: true });
    expect((await (await enabled('/openapi.json')).json()) as Spec).toMatchObject({
      openapi: expect.stringMatching(/^3\.0\./),
    });
    expect((await enabled('/docs')).headers.get('content-type')).toMatch(/html/);

    const disabled = await start({});
    expect((await disabled('/openapi.json')).status).toBe(404);
    expect((await disabled('/docs')).status).toBe(404);
  });

  it('point servers at the path the app is mounted under, unless the config names them', async () => {
    expect((await specOf({}, '/api/ai')).servers).toEqual([{ url: '/api/ai' }]);
    const servers = [{ url: 'https://api.example.com/ai' }];
    expect((await specOf({ swagger: { servers } }, '/api/ai')).servers).toEqual(servers);
  });

  it('declare bearer auth only when the server checks credentials', async () => {
    const open = await specOf({});
    expect(open.security).toBeUndefined();
    expect(open.components.securitySchemes).toBeUndefined();

    const guarded = await specOf({ auth: () => ({ userId: 'ada' }) });
    expect(guarded.components.securitySchemes).toEqual({
      bearerAuth: { type: 'http', scheme: 'bearer' },
    });
    expect(guarded.security).toEqual([{ bearerAuth: [] }, {}]);
  });

  it('describe every route of the server and no other', async () => {
    const registered = await routesOf(everything);
    const spec = await specOf(everything);
    expect(registered.length).toBeGreaterThan(20);
    expect(documented(spec).sort()).toEqual(
      [...new Set(registered)].filter((route) => !UNDOCUMENTED.has(route)).sort()
    );
  });
});
