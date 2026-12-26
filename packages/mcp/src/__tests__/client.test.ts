import type { IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/server';
import { tool } from '@cogitator-ai/core';
import type { ToolContext } from '@cogitator-ai/types';
import { MCPClient, MCPToolInterruptedError, connectMCPServer } from '../client/mcp-client';
import { MCPServer } from '../server/mcp-server';
import type { MCPClientConfig } from '../types';
import { listen, serveModern } from './support/http';

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function connect(url: string, config: Partial<MCPClientConfig> = {}): Promise<MCPClient> {
  const client = await MCPClient.connect({ transport: 'http', url, ...config });
  cleanups.push(() => client.close());
  return client;
}

/** A server with one tool, dropping the connection of the first `drops` calls */
async function flakyServer(drops: number) {
  const calls: string[] = [];
  const server = await serveModern(
    () => {
      const built = new McpServer({ name: 'flaky', version: '1.0.0' });
      built.registerTool(
        'order',
        { description: 'Orders', inputSchema: z.object({}) },
        async () => ({ content: [{ type: 'text', text: 'ordered' }] })
      );
      return built;
    },
    {
      before: (req: IncomingMessage) => {
        if (req.headers['mcp-method'] !== 'tools/call') return;
        calls.push('call');
        if (calls.length <= drops) req.destroy();
      },
    }
  );
  cleanups.push(server.close);
  return { url: server.url, calls };
}

describe('MCPClient.connect', () => {
  it.each<[MCPClientConfig, string]>([
    [{ transport: 'stdio' }, 'Command is required'],
    [{ transport: 'http' }, 'URL is required'],
    [{ transport: 'legacy-sse' }, 'URL is required'],
    [{ transport: 'carrier-pigeon' as 'stdio' }, 'Unknown transport type'],
  ])('refuses %j', async (config, message) => {
    await expect(MCPClient.connect(config)).rejects.toThrow(message);
  });

  it('gives up on a server that never answers, and closes its connection', async () => {
    const open = new Set<unknown>();
    const mute = await listen(({ socket }) => {
      open.add(socket);
      socket.once('close', () => open.delete(socket));
    });
    cleanups.push(mute.close);
    await expect(connect(mute.url, { timeout: 200, protocol: 'legacy' })).rejects.toThrow(
      'Connection timeout'
    );
    await vi.waitFor(() => expect(open.size).toBe(0));
  });

  it('reads a server without tools, resources or prompts as one with none', async () => {
    const server = await serveModern(() => new McpServer({ name: 'bare', version: '1.0.0' }));
    cleanups.push(server.close);
    const client = await connect(server.url, { transport: 'sse' });
    expect(client.getCapabilities()).toEqual({ tools: false, resources: false, prompts: false });
    expect(await client.getTools()).toEqual([]);
    expect(await client.listResources()).toEqual([]);
    expect(await client.listPrompts()).toEqual([]);
    expect(server.methods).toEqual(['server/discover']);
  });

  it('connectMCPServer hands over the tools and a cleanup that ends the connection', async () => {
    const { url } = await flakyServer(0);
    const { client, tools, cleanup } = await connectMCPServer({ transport: 'http', url });
    const context = { agentId: 'a', runId: 'r', signal: new AbortController().signal };
    expect(tools.map(({ name, mcp }) => [name, mcp])).toEqual([
      ['order', { server: 'flaky', tool: 'order' }],
    ]);
    expect(await tools[0]!.execute({}, context)).toBe('ordered');
    await cleanup();
    expect(client.isConnected()).toBe(false);
    await expect(tools[0]!.execute({}, context)).rejects.toThrow('closed');
  });
});

describe('MCPClient.callTool over a connection that drops', () => {
  const retry = { maxRetries: 2, initialDelay: 1 };

  it('sends an idempotent call again, up to maxRetries', async () => {
    const once = await flakyServer(1);
    const client = await connect(once.url, { retry });
    expect(await client.callTool('order', {}, { idempotent: true })).toBe('ordered');
    expect(once.calls).toHaveLength(2);

    const always = await flakyServer(Infinity);
    const hopeless = await connect(always.url, { retry });
    await expect(hopeless.callTool('order', {}, { idempotent: true })).rejects.toThrow();
    expect(always.calls).toHaveLength(3);
  });
});

describe.each(['auto', 'legacy'] as const)('a call that ends early, protocol %s', (protocol) => {
  async function heldServer() {
    const signals: AbortSignal[] = [];
    const server = new MCPServer({
      name: 'held',
      version: '1.0.0',
      transport: 'http',
      host: '127.0.0.1',
      port: 0,
      sessions: true,
    });
    server.registerTool(
      tool({
        name: 'held',
        description: 'Runs until it is stopped',
        parameters: z.object({}),
        execute: (_params, { signal }: ToolContext) => {
          signals.push(signal);
          return new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(new Error('stopped')))
          );
        },
      })
    );
    await server.start();
    cleanups.push(() => server.stop());
    const client = await connect(`http://127.0.0.1:${server.getPort()}/mcp`, { protocol });
    return { client, signals };
  }

  it('stops the tool on the server when the caller aborts', async () => {
    const { client, signals } = await heldServer();
    const controller = new AbortController();
    const call = client.callTool('held', {}, { signal: controller.signal });
    call.catch(() => undefined);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]!.aborted).toBe(false);
    controller.abort(new Error('enough'));
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(signals[0]!.aborted).toBe(true));
  });

  it('stops it once the timeout of the call passed, saying the tool may have run', async () => {
    const { client, signals } = await heldServer();
    const error = await client.callTool('held', {}, { timeout: 200 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MCPToolInterruptedError);
    expect((error as MCPToolInterruptedError).reason).toBe('timeout');
    expect((error as Error).message).toContain('timed out after 200ms');
    await vi.waitFor(() => expect(signals.at(-1)?.aborted).toBe(true));
  });
});
