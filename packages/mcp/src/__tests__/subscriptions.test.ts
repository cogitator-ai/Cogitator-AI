import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/server';
import { McpServer as LegacyMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { MCPClient } from '../client/mcp-client';
import { serveLegacy, serveModern } from './support/http';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function connect(url: string): Promise<MCPClient> {
  const client = await MCPClient.connect({ transport: 'http', url });
  cleanups.push(() => client.close());
  return client;
}

async function modernServer() {
  const server = await serveModern(() => {
    const built = new McpServer(
      { name: 'changing', version: '1.0.0' },
      { capabilities: { tools: { listChanged: true }, resources: { subscribe: true } } }
    );
    built.registerTool('first', { description: 'First', inputSchema: z.object({}) }, async () => ({
      content: [{ type: 'text', text: 'first' }],
    }));
    built.registerResource('notes', 'notes://today', {}, async (uri) => ({
      contents: [{ uri: uri.href, text: 'notes' }],
    }));
    return built;
  });
  cleanups.push(server.close);
  return server;
}

async function legacyServer() {
  const calls = { subscribe: [] as string[], unsubscribe: [] as string[] };
  const served = await serveLegacy(() => {
    const built = new LegacyMcpServer(
      { name: 'legacy', version: '1.0.0' },
      { capabilities: { resources: { subscribe: true } } }
    );
    built.registerTool('first', { description: 'First' }, async () => ({ content: [] }));
    built.registerResource('notes', 'notes://today', {}, async (uri) => ({
      contents: [{ uri: uri.href, text: 'notes' }],
    }));
    built.server.setRequestHandler(SubscribeRequestSchema, async (request) => {
      calls.subscribe.push(request.params.uri);
      return {};
    });
    built.server.setRequestHandler(UnsubscribeRequestSchema, async (request) => {
      calls.unsubscribe.push(request.params.uri);
      return {};
    });
    return built;
  });
  cleanups.push(served.close);
  return { ...served, calls };
}

describe('MCPClient.subscribe', () => {
  it('opens a subscriptions/listen stream on protocol 2026-07-28', async () => {
    const { url, handler } = await modernServer();
    const client = await connect(url);
    expect(client.era).toBe('modern');

    const onToolsChanged = vi.fn();
    const onResourceUpdated = vi.fn();
    const subscription = await client.subscribe(
      {
        toolsListChanged: true,
        promptsListChanged: true,
        resourceSubscriptions: ['notes://today'],
      },
      { onToolsChanged, onResourceUpdated }
    );
    expect(subscription.filter).toMatchObject({
      toolsListChanged: true,
      resourceSubscriptions: ['notes://today'],
    });

    handler.notify.resourceUpdated('notes://other');
    handler.notify.resourceUpdated('notes://today');
    handler.notify.toolsChanged();
    await vi.waitFor(() => expect(onToolsChanged).toHaveBeenCalledTimes(1));
    expect(onResourceUpdated.mock.calls).toEqual([['notes://today']]);

    await subscription.close();
    expect(await subscription.closed).toBe('local');
    const later = vi.fn();
    await client.subscribe({ toolsListChanged: true }, { onToolsChanged: later });
    handler.notify.toolsChanged();
    await vi.waitFor(() => expect(later).toHaveBeenCalledTimes(1));
    expect(onToolsChanged).toHaveBeenCalledTimes(1);
  });

  it('hears what a server of 2025-11-25 sends on its own, each listener what it asked for', async () => {
    const { url, servers, calls, streaming } = await legacyServer();
    const client = await connect(url);
    expect(client.era).toBe('legacy');
    expect((await client.listToolDefinitions()).map((tool) => tool.name)).toEqual(['first']);

    const heard: string[] = [];
    const tools = await client.subscribe(
      { toolsListChanged: true, promptsListChanged: true },
      {
        onToolsChanged: () => heard.push('tools'),
        onResourcesChanged: () => heard.push('not asked for'),
        onResourceUpdated: (uri) => heard.push(`not asked for ${uri}`),
      }
    );
    expect(tools.filter).toEqual({ toolsListChanged: true });
    await client.subscribe(
      { resourcesListChanged: true, resourceSubscriptions: ['notes://today'] },
      {
        onResourcesChanged: () => heard.push('resources'),
        onResourceUpdated: (uri) => heard.push(uri),
      }
    );
    expect(calls.subscribe).toEqual(['notes://today']);

    await streaming(1);
    const server = servers.at(-1)!;
    server.registerTool('second', { description: 'Second' }, async () => ({ content: [] }));
    server.sendResourceListChanged();
    await server.server.sendResourceUpdated({ uri: 'notes://other' });
    await server.server.sendResourceUpdated({ uri: 'notes://today' });
    await vi.waitFor(() => expect(heard).toEqual(['tools', 'resources', 'notes://today']));
    expect((await client.listToolDefinitions()).map((tool) => tool.name)).toEqual([
      'first',
      'second',
    ]);
  });

  it('asks a 2025-11-25 server without resources for none', async () => {
    const { url, close } = await serveLegacy(() => {
      const built = new LegacyMcpServer({ name: 'tools-only', version: '1.0.0' });
      built.registerTool('first', { description: 'First' }, async () => ({ content: [] }));
      return built;
    });
    cleanups.push(close);
    const client = await connect(url);
    const subscription = await client.subscribe(
      { toolsListChanged: true, resourceSubscriptions: ['notes://today'] },
      {}
    );
    expect(subscription.filter).toEqual({ toolsListChanged: true });
  });

  it('keeps a resource of a 2025-11-25 server subscribed until its last listener closes', async () => {
    const { url, calls } = await legacyServer();
    const client = await connect(url);

    const first = await client.subscribe({ resourceSubscriptions: ['notes://today'] }, {});
    const second = await client.subscribe(
      { resourceSubscriptions: ['notes://today', 'notes://today'] },
      {}
    );
    expect(calls.subscribe).toEqual(['notes://today']);

    await first.close();
    await first.close();
    expect(calls.unsubscribe).toEqual([]);
    await second.close();
    expect(await second.closed).toBe('local');
    expect(calls.unsubscribe).toEqual(['notes://today']);
  });

  it('ends the subscriptions of a lost connection as remote, so they can be made anew', async () => {
    const { url, servers, calls, streaming } = await legacyServer();
    const client = await connect(url);
    await streaming(1);
    const lost = await client.subscribe({ resourceSubscriptions: ['notes://today'] }, {});
    await client.reconnect();
    expect(await lost.closed).toBe('remote');

    const onResourceUpdated = vi.fn();
    await client.subscribe({ resourceSubscriptions: ['notes://today'] }, { onResourceUpdated });
    expect(calls.subscribe).toEqual(['notes://today', 'notes://today']);
    await streaming(2);
    await servers.at(-1)!.server.sendResourceUpdated({ uri: 'notes://today' });
    await vi.waitFor(() => expect(onResourceUpdated).toHaveBeenCalledTimes(1));
  });
});
