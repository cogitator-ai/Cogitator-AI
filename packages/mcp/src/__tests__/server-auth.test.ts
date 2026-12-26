import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { z } from 'zod';
import type { Tool, ToolContext } from '@cogitator-ai/types';
import { MCPServer } from '../server/mcp-server';
import { MCPClient } from '../client/mcp-client';
import type { MCPAuthFunction, MCPServerConfig } from '../types';

const tokens: Record<string, string> = { 'token-alice': 'alice', 'token-bob': 'bob' };
const orders: Record<string, string[]> = { alice: ['A-1'], bob: ['B-1', 'B-2'] };

const bearer: MCPAuthFunction = (request) => {
  const header = request.headers.authorization ?? '';
  const userId = tokens[header.replace(/^Bearer /, '')];
  return userId ? { userId, scopes: ['orders:read'] } : undefined;
};

const myOrders: Tool<Record<string, never>> = {
  name: 'my_orders',
  description: 'Orders of the calling user',
  parameters: z.object({}),
  execute: async (_args, context: ToolContext) => ({
    userId: context.userId,
    orders: orders[context.userId ?? ''] ?? [],
  }),
  toJSON: () => ({
    name: 'my_orders',
    description: 'Orders of the calling user',
    parameters: { type: 'object', properties: {} },
  }),
};

describe('MCPServer auth', () => {
  let server: MCPServer;
  let url: string;
  const clients: MCPClient[] = [];

  const connect = async (token?: string) => {
    const client = await MCPClient.connect({
      transport: 'http',
      url,
      ...(token && { headers: { Authorization: `Bearer ${token}` } }),
    });
    clients.push(client);
    return client;
  };

  beforeAll(async () => {
    server = new MCPServer({
      name: 'orders',
      version: '1.0.0',
      transport: 'http',
      host: '127.0.0.1',
      port: 0,
      auth: bearer,
    });
    server.registerTool(myOrders);
    server.registerResource({
      uri: 'orders://mine',
      name: 'mine',
      mimeType: 'application/json',
      read: async (_params, caller) => ({
        uri: 'orders://mine',
        text: JSON.stringify(orders[caller?.userId ?? ''] ?? []),
      }),
    });
    server.registerPrompt({
      name: 'greeting',
      get: (_args, caller) => ({
        messages: [{ role: 'user', content: `Hello, ${caller?.userId ?? 'stranger'}` }],
      }),
    });
    await server.start();
    url = `http://127.0.0.1:${server.getPort()}/mcp`;
  });

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close()));
    await server.stop();
  });

  it('answers 401 to requests without a known token', async () => {
    const anonymous = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const forged = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer token-mallory',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toBe('Bearer');
    expect(forged.status).toBe(401);
    await expect(connect('token-mallory')).rejects.toThrow();
  });

  it('runs tools as the user the token belongs to', async () => {
    const alice = await connect('token-alice');
    const bob = await connect('token-bob');

    const [aliceOrders, bobOrders] = await Promise.all([
      alice.callTool('my_orders', {}),
      bob.callTool('my_orders', {}),
    ]);

    expect(aliceOrders).toEqual({ userId: 'alice', orders: ['A-1'] });
    expect(bobOrders).toEqual({ userId: 'bob', orders: ['B-1', 'B-2'] });
  });

  it('hands the caller to resources and prompts', async () => {
    const bob = await connect('token-bob');

    const resource = await bob.readResource('orders://mine');
    const prompt = await bob.getPrompt('greeting');

    expect(JSON.parse(resource.text ?? '')).toEqual(['B-1', 'B-2']);
    expect(prompt[0].content).toEqual({ type: 'text', text: 'Hello, bob' });
  });

  it('answers 401 when the auth function throws', async () => {
    const strict = new MCPServer({
      name: 'strict',
      version: '1.0.0',
      transport: 'http',
      host: '127.0.0.1',
      port: 0,
      auth: () => {
        throw new Error('token store down');
      },
    });
    await strict.start();

    const response = await fetch(`http://127.0.0.1:${strict.getPort()}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

    expect(response.status).toBe(401);
    await strict.stop();
  });
});

describe('MCPServer sessions', () => {
  it('keeps a session per client and refuses it to another caller', async () => {
    const server = new MCPServer({
      name: 'sessions',
      version: '1.0.0',
      transport: 'http',
      host: '127.0.0.1',
      port: 0,
      sessions: true,
      auth: bearer,
    });
    server.registerTool(myOrders);
    await server.start();
    const url = `http://127.0.0.1:${server.getPort()}/mcp`;
    const post = (token: string, body: unknown, sessionId?: string) =>
      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
          ...(sessionId && { 'mcp-session-id': sessionId }),
        },
        body: JSON.stringify(body),
      });

    const init = await post('token-alice', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    });
    const sessionId = init.headers.get('mcp-session-id');
    const hijack = await post(
      'token-bob',
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      sessionId!
    );
    const unknown = await post(
      'token-alice',
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      'nope'
    );

    expect(init.status).toBe(200);
    expect(sessionId).toBeTruthy();
    expect(hijack.status).toBe(403);
    expect(unknown.status).toBe(404);

    const alice = await MCPClient.connect({
      transport: 'http',
      url,
      headers: { Authorization: 'Bearer token-alice' },
    });
    expect(await alice.callTool('my_orders', {})).toEqual({ userId: 'alice', orders: ['A-1'] });
    await alice.close();
    await server.stop();
  });
});

describe('MCPServer over HTTP', () => {
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  const servers: MCPServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.stop()));
  });

  async function serve(config: Partial<MCPServerConfig> = {}): Promise<string> {
    const server = new MCPServer({
      name: 'guarded',
      version: '1.0.0',
      transport: 'http',
      host: '127.0.0.1',
      port: 0,
      ...config,
    });
    server.registerTool(myOrders);
    await server.start();
    servers.push(server);
    return `http://127.0.0.1:${server.getPort()}/mcp`;
  }

  it('refuses a body over maxBodySize', async () => {
    const url = await serve({ maxBodySize: 200 });
    const post = (padding: number) =>
      fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...list, params: { _meta: { padding: 'x'.repeat(padding) } } }),
      });
    expect((await post(10)).status).toBe(200);
    expect((await post(300)).status).toBe(413);
  });

  it('serves no client of an older revision when told so', async () => {
    const url = await serve({ legacyClients: false });
    const connect = (protocol: 'legacy' | 'auto') =>
      MCPClient.connect({ transport: 'http', url, protocol });
    await expect(connect('legacy')).rejects.toThrow();
    const client = await connect('auto');
    expect(await client.callTool('my_orders', {})).toEqual({ orders: [] });
    await client.close();
  });

  it('ends a session its client deletes, and refuses other methods', async () => {
    const url = await serve({ sessions: true });
    const init = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    });
    await init.text();
    const session = {
      ...headers,
      'mcp-session-id': init.headers.get('mcp-session-id')!,
      'mcp-protocol-version': '2025-11-25',
    };
    const post = () => fetch(url, { method: 'POST', headers: session, body: JSON.stringify(list) });
    expect((await post()).status).toBe(200);
    expect((await fetch(url, { method: 'DELETE', headers: session })).status).toBe(200);
    expect((await post()).status).toBe(404);
    expect((await fetch(url, { method: 'PUT', headers: session, body: '{}' })).status).toBe(405);
  });
});
