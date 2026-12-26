import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProtocolError } from '@modelcontextprotocol/client';
import { McpServer as LegacyMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { InterruptRequest } from '@cogitator-ai/types';
import { z } from 'zod';
import { MCPClient } from '../client/mcp-client';
import type { MCPClientConfig } from '../types';
import { askingServer } from './support/asking-server';
import { serveLegacy, serveModern } from './support/http';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function connect(url: string, config: Partial<MCPClientConfig> = {}): Promise<MCPClient> {
  const client = await MCPClient.connect({ transport: 'http', url, ...config });
  cleanups.push(() => client.close());
  return client;
}

async function modern(legacy: 'stateless' | 'reject' = 'stateless') {
  const server = await serveModern(askingServer, { legacy });
  cleanups.push(server.close);
  return server;
}

async function legacy() {
  const server = await serveLegacy(() => {
    const built = new LegacyMcpServer({ name: 'ping', version: '1.0.0' });
    built.registerTool(
      'ping',
      { description: 'Answers pong', inputSchema: { word: z.string() } },
      async ({ word }) => ({ content: [{ type: 'text', text: `pong ${word}` }] })
    );
    return built;
  });
  cleanups.push(server.close);
  return server;
}

describe('protocol version negotiation', () => {
  it('speaks 2026-07-28 to a server that answers server/discover', async () => {
    const client = await connect((await modern()).url);
    expect(client.era).toBe('modern');
    expect(client.protocolVersion).toBe('2026-07-28');
    expect(client.discover()).toMatchObject({
      era: 'modern',
      protocolVersion: '2026-07-28',
      supportedVersions: expect.arrayContaining(['2026-07-28']),
      serverInfo: { name: 'modern', version: '2.0.0' },
    });
    expect(await client.callTool('echo', { text: 'hi' })).toBe('hi');
  });

  it('falls back to 2025-11-25 for a server that only knows initialize', async () => {
    const client = await connect((await legacy()).url);
    expect(client.era).toBe('legacy');
    expect(client.protocolVersion).toBe('2025-11-25');
    expect(client.discover().supportedVersions).toBeUndefined();
    expect(await client.callTool('ping', { word: 'x' })).toBe('pong x');
  });

  it('speaks 2025-11-25 when asked to, even to a modern server', async () => {
    const client = await connect((await modern()).url, { protocol: 'legacy' });
    expect(client.era).toBe('legacy');
    expect(await client.callTool('echo', { text: 'old' })).toBe('old');
  });

  it('fails a pinned revision the server does not speak', async () => {
    const { url } = await legacy();
    await expect(connect(url, { protocol: { pin: '2026-07-28' } })).rejects.toThrow();
  });

  it('cannot reach a modern-only server as a legacy client', async () => {
    const { url } = await modern('reject');
    await expect(connect(url, { protocol: 'legacy' })).rejects.toThrow();
  });

  it('keeps the revision across a reconnect without asking the server again', async () => {
    const { url, methods } = await modern();
    const client = await connect(url);
    const asked = () => methods.filter((method) => method === 'server/discover').length;
    expect(asked()).toBe(1);
    await client.reconnect();
    expect(client.era).toBe('modern');
    expect(await client.callTool('echo', { text: 'again' })).toBe('again');
    expect(asked()).toBe(1);
  });

  it('starts a stdio server in its directory without the secrets of this process, and ends it', async () => {
    vi.stubEnv('MCP_TEST_SECRET', 'from the parent');
    cleanups.push(async () => void vi.unstubAllEnvs());
    const cwd = realpathSync(tmpdir());
    const client = await MCPClient.connect({
      transport: 'stdio',
      command: process.execPath,
      args: [join(__dirname, 'fixtures', 'modern-server.mjs')],
      cwd,
    });
    cleanups.push(() => client.close());
    expect(client.era).toBe('modern');
    const where = (await client.callTool('where', { env: 'MCP_TEST_SECRET' })) as { pid: number };
    expect(where).toEqual({ pid: expect.any(Number), cwd });

    await client.close();
    await vi.waitFor(() => expect(() => process.kill(where.pid, 0)).toThrow(), { timeout: 5000 });
  }, 30_000);
});

describe('input requests of a modern server', () => {
  it('answers them with the elicitation handler and echoes the request state', async () => {
    const { url } = await modern();
    const elicitation = vi.fn(async () => ({
      action: 'accept' as const,
      content: { name: 'Ann' },
    }));
    const client = await connect(url, { elicitation });
    expect(await client.callTool('greet', {})).toBe('hello Ann (state opaque-state-1)');
    expect(elicitation).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'form', message: 'Your name?' }),
      { server: 'modern', tool: 'greet' }
    );
  });

  it("asks them through the call's run when it has one", async () => {
    const { url } = await modern();
    const interrupt = vi.fn(async (_request: InterruptRequest<unknown>) => ({ name: 'Bo' }));
    const client = await connect(url);
    const value = await client.callTool(
      'greet',
      {},
      {
        interrupt: interrupt as <T>(request: InterruptRequest<T>) => Promise<T>,
      }
    );
    expect(value).toBe('hello Bo (state opaque-state-1)');
    expect(interrupt).toHaveBeenCalledWith({
      reason: 'mcp_elicitation',
      message: 'Your name?',
      responseSchema: expect.objectContaining({ type: 'object' }),
      details: { server: 'modern', tool: 'greet', mode: 'form' },
    });
  });

  it('opens a URL through the run and accepts once the person is done', async () => {
    const { url } = await modern();
    const interrupt = vi.fn(async () => ({ done: true }));
    const client = await connect(url);
    const value = await client.callTool(
      'sign_in',
      {},
      {
        interrupt: interrupt as <T>(request: InterruptRequest<T>) => Promise<T>,
      }
    );
    expect(value).toBe('signed in: accept');
    expect(interrupt).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'mcp_elicitation_url',
        details: expect.objectContaining({ url: 'https://example.com/sign-in' }),
      })
    );
  });

  it('tells the server it cannot answer when nobody can, so the server refuses', async () => {
    const { url } = await modern();
    const client = await connect(url);
    const error = await client.callTool('greet', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProtocolError);
    expect((error as ProtocolError).code).toBe(-32021);

    const off = await connect(url, { elicitation: false });
    await expect(
      off.callTool('greet', {}, { interrupt: async <T>() => ({}) as T })
    ).rejects.toBeInstanceOf(ProtocolError);
  });

  it('stops a server that keeps asking after maxInputRounds', async () => {
    const { url } = await modern();
    const client = await connect(url, {
      maxInputRounds: 2,
      elicitation: async () => ({ action: 'accept', content: {} }),
    });
    await expect(client.callTool('nag', {})).rejects.toThrow(/kept asking for input: 2 rounds/);
  });

  it('answers those of a prompt with the elicitation handler, and stops a prompt that never ends', async () => {
    const { url } = await modern();
    const elicitation = vi.fn(async () => ({
      action: 'accept' as const,
      content: { name: 'Ann' },
    }));
    const client = await connect(url, { maxInputRounds: 2, elicitation });
    const [message] = await client.getPrompt('brief');
    expect(message?.content.text).toBe('Brief Ann (prompt-state)');
    expect(elicitation).toHaveBeenCalledTimes(1);
    await expect(client.getPrompt('endless')).rejects.toThrow(/kept asking for input.*2 rounds/);
    expect(elicitation).toHaveBeenCalledTimes(3);
  });
});
