import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { MCPClient, MCPServer, connectMCPServer } from '@cogitator-ai/mcp';
import { MockLLMBackend } from '@cogitator-ai/test-utils';
import type { Tool } from '@cogitator-ai/types';

const STDIO_FIXTURE = fileURLToPath(new URL('./fixtures/stdio-server.mjs', import.meta.url));

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A shop behind an MCP server on HTTP, and an agent whose tools are the ones of the shop */
async function shopAssistant(calls: Array<[name: string, args: Record<string, unknown>]>) {
  const handled: string[] = [];
  const server = new MCPServer({
    name: 'shop',
    version: '1.0.0',
    transport: 'http',
    host: '127.0.0.1',
    port: 0,
  });
  server.registerTools([
    tool({
      name: 'sales',
      description: 'The last sales of an item, newest first',
      parameters: z.object({ item: z.string() }),
      outputSchema: z.array(z.object({ day: z.number(), units: z.number() })),
      annotations: { readOnlyHint: true },
      execute: async ({ item }) => {
        handled.push(`sales of ${item}`);
        return [
          { day: 3, units: 71 },
          { day: 2, units: 64 },
        ];
      },
    }) as Tool,
    tool({
      name: 'reserve',
      description: 'Reserves units of an item',
      parameters: z.object({ item: z.string(), units: z.number().int().positive() }),
      execute: async ({ item, units }) => {
        handled.push(`reserve ${units} ${item}`);
        throw new Error(`Only 137 units of ${item} are left`);
      },
    }) as Tool,
    tool({
      name: 'discard',
      description: 'Discards the stock of an item',
      parameters: z.object({ item: z.string() }),
      annotations: { destructiveHint: true },
      execute: async ({ item }) => {
        handled.push(`discard ${item}`);
        return { discarded: item };
      },
    }) as Tool,
  ]);
  await server.start();
  cleanups.push(() => server.stop());
  const client = await MCPClient.connect({
    transport: 'http',
    url: `http://127.0.0.1:${server.getPort()}/mcp`,
  });
  cleanups.push(() => client.close());

  const backend = new MockLLMBackend().setResponses([
    ...calls.map(([name, args], i) => ({
      toolCalls: [{ id: `call-${i}`, name, arguments: args }],
      finishReason: 'tool_calls' as const,
    })),
    { content: 'Done.' },
  ]);
  const cogitator = new Cogitator({
    llm: { backends: { mock: backend }, retry: false },
    memory: { adapter: 'memory' },
  });
  cleanups.push(() => cogitator.close());
  const agent = new Agent({
    name: 'assistant',
    model: 'mock/scripted',
    instructions: 'Run the shop.',
    tools: await client.getTools(),
  });
  const toolMessages = () =>
    backend
      .getLastCall()!
      .messages.filter((message) => message.role === 'tool')
      .map((message) => JSON.parse(String(message.content)) as unknown);
  return { cogitator, agent, backend, handled, toolMessages };
}

describe('an agent whose tools live on an MCP server', () => {
  it('gives the model their schemas, their structured results and their errors', async () => {
    const shop = await shopAssistant([
      ['sales', { item: 'bolt' }],
      ['reserve', { item: 'bolt', units: 500 }],
    ]);

    const result = await shop.cogitator.run(shop.agent, { input: 'Reserve 500 bolts' });

    expect(result).toMatchObject({ status: 'completed', output: 'Done.' });
    const offered = shop.backend.getLastCall()!.tools!;
    expect(offered.map((offer) => offer.name)).toEqual(['sales', 'reserve', 'discard']);
    expect(offered[1].parameters).toMatchObject({
      properties: { item: { type: 'string' }, units: { type: 'integer' } },
      required: ['item', 'units'],
    });
    expect(shop.toolMessages()).toEqual([
      [
        { day: 3, units: 71 },
        { day: 2, units: 64 },
      ],
      { error: expect.stringContaining('Only 137 units of bolt are left') },
    ]);
    expect(shop.handled).toEqual(['sales of bolt', 'reserve 500 bolt']);
  });

  it('waits for an approval before one the server marks destructive, and runs it once', async () => {
    const shop = await shopAssistant([['discard', { item: 'bolt' }]]);

    const paused = await shop.cogitator.run(shop.agent, { input: 'Clear out', threadId: 'shop' });
    expect(paused.status).toBe('paused');
    expect(paused.pendingApprovals).toMatchObject([
      { toolName: 'discard', arguments: { item: 'bolt' } },
    ]);
    expect(shop.handled).toEqual([]);

    const done = await shop.cogitator.resume(shop.agent, 'shop', {
      defaultDecision: { approved: true },
    });
    expect(done).toMatchObject({ status: 'completed', output: 'Done.' });
    expect(shop.toolMessages()).toEqual([{ discarded: 'bolt' }]);
    expect(shop.handled).toEqual(['discard bolt']);
  });
});

describe('an MCP server on stdio', () => {
  it('answers its client while it logs, and ends with the client', async () => {
    const { client, tools, cleanup } = await connectMCPServer({
      transport: 'stdio',
      command: process.execPath,
      args: [STDIO_FIXTURE],
      timeout: 30_000,
    });
    try {
      expect(tools.map((entry) => entry.name).sort()).toEqual(['add', 'fail']);
      expect(await client.callTool('add', { a: 19, b: 23 })).toEqual({ sum: 42 });
      await expect(client.callTool('fail', { reason: 'nope' })).rejects.toThrow('nope');
    } finally {
      await cleanup();
    }
    expect(client.isConnected()).toBe(false);
  });
});
