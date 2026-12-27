import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import { z } from 'zod';
import { Agent, Cogitator, tool, type Tool } from '@cogitator-ai/core';
import { CogitatorServer } from '@cogitator-ai/express';
import { MCPClient, MCPServer } from '@cogitator-ai/mcp';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const MODEL = 'qwen2.5:0.5b';

describe('Core: one agent, many users', () => {
  let fake: FakeOllama;
  let cogitator: Cogitator;

  const agentWith = (tools: Tool[] = []) =>
    new Agent({
      name: 'assistant',
      model: `ollama/${MODEL}`,
      instructions: 'Help the user.',
      tools,
    });

  beforeEach(async () => {
    fake = await startFakeOllama(
      (messages) => {
        const answer = messages.filter((message) => message.role === 'tool').at(-1);
        if (answer) return { content: `The tool said ${answer.content}` };
        return messages.at(-1)!.content.includes('balance')
          ? { toolCalls: [{ name: 'get_my_balance', arguments: {} }] }
          : { content: 'Noted.' };
      },
      [MODEL]
    );
    cogitator = new Cogitator({
      llm: { providers: { ollama: { baseUrl: fake.url } } },
      memory: { adapter: 'memory' },
    });
  });

  afterEach(async () => {
    await cogitator.close();
    await fake.close();
  });

  it('gives the thread routes of a server to the user who owns the thread only', async () => {
    const app = express();
    const server = new CogitatorServer({
      app,
      cogitator,
      agents: { assistant: agentWith() },
      config: {
        basePath: '/cogitator',
        enableSwagger: false,
        auth: (req) => {
          const user = req.get('x-user');
          return user ? { userId: user } : undefined;
        },
      },
    });
    await server.init();
    const http: Server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}/cogitator`;
    const as = (user: string, method = 'GET', body?: unknown): RequestInit => ({
      method,
      headers: { 'content-type': 'application/json', 'x-user': user },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });

    try {
      const run = await fetch(
        `${base}/agents/assistant/run`,
        as('alice', 'POST', { input: 'My locker code is ZETA-4471.' })
      );
      expect(run.status).toBe(200);
      const { threadId } = (await run.json()) as { threadId: string };
      const thread = `${base}/threads/${threadId}`;

      for (const attempt of [
        await fetch(thread, as('bob')),
        await fetch(thread, as('bob', 'DELETE')),
        await fetch(
          `${base}/agents/assistant/run`,
          as('bob', 'POST', { input: 'What is the code?', threadId })
        ),
      ]) {
        expect(attempt.status).toBe(403);
        expect(await attempt.text()).not.toContain('4471');
      }
      expect(fake.requests).toHaveLength(1);

      const own = await fetch(thread, as('alice'));
      expect(own.status).toBe(200);
      expect(await own.text()).toContain('ZETA-4471');
      await fetch(
        `${base}/agents/assistant/run`,
        as('alice', 'POST', { input: 'What is my code?', threadId })
      );
      expect(
        fake.requests[1]!.messages.slice(1).map(({ role, content }) => [role, content])
      ).toEqual([
        ['user', 'My locker code is ZETA-4471.'],
        ['assistant', 'Noted.'],
        ['user', 'What is my code?'],
      ]);
    } finally {
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  });

  it('calls MCP tools with the credentials of the user it acts for', async () => {
    const balances: Record<string, number> = { alice: 120, bob: 75 };
    const mcp = new MCPServer({
      name: 'bank',
      version: '1.0.0',
      transport: 'http',
      host: '127.0.0.1',
      port: 0,
      auth: (request) => {
        const user = /^Bearer tok-(\w+)$/.exec(request.headers.authorization ?? '')?.[1];
        return user ? { userId: user } : undefined;
      },
    });
    mcp.registerTool(
      tool({
        name: 'get_my_balance',
        description: "Get the calling user's account balance in euros",
        parameters: z.object({}),
        execute: async (_args, context) => ({ balance: balances[context.userId ?? ''] ?? 0 }),
      })
    );
    await mcp.start();
    const url = `http://127.0.0.1:${mcp.getPort()}/mcp`;
    const clients: MCPClient[] = [];

    try {
      for (const user of ['alice', 'bob']) {
        const client = await MCPClient.connect({
          transport: 'http',
          url,
          headers: { Authorization: `Bearer tok-${user}` },
        });
        clients.push(client);
        const result = await cogitator.run(agentWith(await client.getTools()), {
          input: 'What is my balance?',
          userId: user,
        });
        expect(result.output).toContain(String(balances[user]));
      }
      await expect(MCPClient.connect({ transport: 'http', url })).rejects.toThrow();
    } finally {
      for (const client of clients) await client.close();
      await mcp.stop();
    }
  });
});
