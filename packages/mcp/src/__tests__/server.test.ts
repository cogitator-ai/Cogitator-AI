import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { tool } from '@cogitator-ai/core';
import { MCPClient } from '../client/mcp-client';
import { MCPServer, serveMCPTools } from '../server/mcp-server';
import type { MCPServerConfig } from '../types';

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const HTTP: MCPServerConfig = {
  name: 'test',
  version: '1.0.0',
  transport: 'http',
  host: '127.0.0.1',
  port: 0,
};

const greet = tool({
  name: 'greet',
  description: 'Greets',
  parameters: z.object({ who: z.string() }),
  execute: async ({ who }) => `hello ${who}`,
});
const spare = tool({
  name: 'spare',
  description: 'Not offered in the end',
  parameters: z.object({}),
  execute: async () => 'spare',
});
const resource = (uri: string) => ({ uri, name: uri, read: async () => ({ uri, text: uri }) });
const prompt = (name: string) => ({
  name,
  get: async () => ({ messages: [{ role: 'user' as const, content: name }] }),
});

describe('MCPServer', () => {
  it('offers what stays registered when it starts', async () => {
    const server = new MCPServer(HTTP);
    server.registerTools([greet, spare]);
    server.registerResources([resource('memo://a'), resource('memo://b')]);
    server.registerPrompts([prompt('summarize'), prompt('translate')]);
    expect(server.unregisterTool('spare')).toBe(true);
    expect(server.unregisterTool('spare')).toBe(false);
    expect(server.unregisterResource('memo://b')).toBe(true);
    expect(server.unregisterResource('memo://b')).toBe(false);
    expect(server.unregisterPrompt('translate')).toBe(true);
    expect(server.unregisterPrompt('translate')).toBe(false);
    await server.start();
    cleanups.push(() => server.stop());

    const client = await MCPClient.connect({
      transport: 'http',
      url: `http://127.0.0.1:${server.getPort()}/mcp`,
    });
    cleanups.push(() => client.close());
    expect((await client.listToolDefinitions()).map(({ name }) => name)).toEqual(['greet']);
    expect((await client.listResources()).map(({ uri }) => uri)).toEqual(['memo://a']);
    expect((await client.listPrompts()).map(({ name }) => name)).toEqual(['summarize']);
  });

  it('refuses changes and a second start while it runs, and takes them once it stopped', async () => {
    const server = await serveMCPTools([greet], HTTP);
    cleanups.push(() => server.stop());
    const changes: Array<[string, () => unknown]> = [
      ['register tools', () => server.registerTool(spare)],
      ['unregister tools', () => server.unregisterTool('greet')],
      ['register resources', () => server.registerResource(resource('memo://a'))],
      ['unregister resources', () => server.unregisterResource('memo://a')],
      ['register prompts', () => server.registerPrompt(prompt('summarize'))],
      ['unregister prompts', () => server.unregisterPrompt('summarize')],
    ];
    for (const [what, change] of changes) {
      expect(change).toThrow(`Cannot ${what} after server has started`);
    }
    await expect(server.start()).rejects.toThrow('Server already started');

    await server.stop();
    await server.stop();
    server.registerTool(spare);
    await server.start();
    expect(server.isRunning()).toBe(true);
    expect(server.getRegisteredTools()).toEqual(['greet', 'spare']);
  });

  it('writes nothing but JSON-RPC to stdout on stdio, its log going to stderr', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
    vi.spyOn(process, 'stdout', 'get').mockReturnValue(output as unknown as typeof process.stdout);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const answers: Array<Record<string, unknown>> = [];
    createInterface({ input: output }).on('line', (line) => {
      answers.push(JSON.parse(line) as Record<string, unknown>);
    });

    const server = await serveMCPTools([greet], {
      name: 'test',
      version: '1.0.0',
      transport: 'stdio',
      logging: true,
    });
    cleanups.push(() => server.stop());
    const send = async (id: number, method: string, params: Record<string, unknown>) => {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      await vi.waitFor(() => expect(answers.at(-1)?.id).toBe(id));
      return answers.at(-1)?.result;
    };
    expect(
      await send(1, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'raw', version: '1.0.0' },
      })
    ).toMatchObject({ protocolVersion: '2025-11-25', serverInfo: { name: 'test' } });
    expect(await send(2, 'tools/call', { name: 'greet', arguments: { who: 'Ann' } })).toMatchObject(
      { content: [{ type: 'text', text: 'hello Ann' }] }
    );
    expect(answers).toHaveLength(2);
    expect(stderr).toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
  });
});
