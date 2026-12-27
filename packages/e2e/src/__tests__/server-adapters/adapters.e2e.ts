import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import Fastify from 'fastify';
import { Hono } from 'hono';
import { serve, type ServerType } from '@hono/node-server';
import Koa from 'koa';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { CogitatorServer } from '@cogitator-ai/express';
import { cogitatorPlugin } from '@cogitator-ai/fastify';
import { cogitatorApp as honoApp } from '@cogitator-ai/hono';
import { cogitatorApp as koaApp, setupWebSocket } from '@cogitator-ai/koa';
import { createChatHandler, createResumeHandler } from '@cogitator-ai/next';
import {
  parseSseFrames,
  parseStreamEventId,
  StreamEventSchema,
  type StreamEvent,
  type StreamFrame,
} from '@cogitator-ai/server-shared';
import { startFakeOllama, type FakeMessage, type FakeOllama } from '../../helpers/fake-ollama';

interface Hosted {
  cogitator: Cogitator;
  agents: Record<string, Agent>;
  resumableStreams?: boolean;
}

interface Running {
  /** The routes of the adapter, mounted at /cogitator */
  url: string;
  close: () => Promise<void>;
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function listen(server: Server): Promise<Running> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/cogitator`, close: () => closeServer(server) };
}

const adapters: Record<string, { sockets: boolean; start: (host: Hosted) => Promise<Running> }> = {
  Express: {
    sockets: true,
    start: async (host) => {
      const app = express();
      const { cogitator, agents, resumableStreams } = host;
      const cogitatorServer = new CogitatorServer({
        app,
        cogitator,
        agents,
        config: { basePath: '/cogitator', enableWebSocket: true, resumableStreams },
      });
      await cogitatorServer.init();
      const server = createServer(app);
      await cogitatorServer.attachWebSocket(server);
      return listen(server);
    },
  },
  Fastify: {
    sockets: true,
    start: async (host) => {
      const app = Fastify({ logger: false, forceCloseConnections: true });
      await app.register(cogitatorPlugin, { ...host, prefix: '/cogitator', enableWebSocket: true });
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      return { url: `${address}/cogitator`, close: async () => void (await app.close()) };
    },
  },
  Hono: {
    sockets: false,
    start: async (host) => {
      const root = new Hono();
      root.route('/cogitator', honoApp(host));
      const server = await new Promise<ServerType>((resolve) => {
        const started = serve({ fetch: root.fetch, port: 0, hostname: '127.0.0.1' }, () =>
          resolve(started)
        );
      });
      const { port } = server.address() as AddressInfo;
      return {
        url: `http://127.0.0.1:${port}/cogitator`,
        close: () => closeServer(server as Server),
      };
    },
  },
  Koa: {
    sockets: true,
    start: async (host) => {
      const app = new Koa();
      const router = koaApp(host);
      router.prefix('/cogitator');
      app.use(router.routes());
      const server = createServer(app.callback());
      await setupWebSocket(
        server,
        { runtime: host.cogitator, agents: host.agents, workflows: {}, swarms: {} },
        { path: '/cogitator/ws' }
      );
      return listen(server);
    },
  },
};

let fake: FakeOllama | undefined;
let cogitator: Cogitator | undefined;
let running: Running | undefined;

afterEach(async () => {
  await running?.close();
  await cogitator?.close();
  await fake?.close();
  running = cogitator = fake = undefined;
});

/** What a scripted clerk does: refund orders, wait at the counter, count bolts, or talk */
function clerk(messages: FakeMessage[]) {
  const last = messages.at(-1)!;
  if (last.role === 'tool') return { content: `The ${last.tool_name} said ${last.content}` };
  if (last.content.includes('Refund')) {
    return { toolCalls: [{ name: 'refund', arguments: { order: 'A-1', amount: 340 } }] };
  }
  if (last.content.includes('Wait')) return { toolCalls: [{ name: 'counter', arguments: {} }] };
  if (last.content.includes('bolts')) {
    return { toolCalls: [{ name: 'stock', arguments: { item: 'bolt' } }] };
  }
  return { content: 'Good day to you.' };
}

async function host(options: Pick<Hosted, 'resumableStreams'> = {}) {
  const refunds: { order: string; amount: number }[] = [];
  const counter = { waiting: false, aborted: false, open: (): void => undefined };
  const tools = [
    tool({
      name: 'stock',
      description: 'Counts an item',
      parameters: z.object({ item: z.string() }),
      execute: async ({ item }) => `12 ${item}s`,
    }),
    tool({
      name: 'refund',
      description: 'Refunds an order',
      parameters: z.object({ order: z.string(), amount: z.number() }),
      requiresApproval: true,
      execute: async (args) => {
        refunds.push(args);
        return `refunded ${args.amount}`;
      },
    }),
    tool({
      name: 'counter',
      description: 'Waits for the counter to open',
      parameters: z.object({}),
      execute: (_args, { signal }) =>
        new Promise<string>((resolve, reject) => {
          counter.waiting = true;
          counter.open = () => resolve('open');
          signal.addEventListener('abort', () => {
            counter.aborted = true;
            reject(new Error('left'));
          });
        }),
    }),
  ];
  fake = await startFakeOllama(clerk);
  cogitator = new Cogitator({
    llm: { providers: { ollama: { baseUrl: fake.url } } },
    memory: { adapter: 'memory' },
  });
  const agent = new Agent({
    name: 'clerk',
    model: 'ollama/qwen3.5:4b',
    instructions: 'Serve the customer.',
    tools,
  });
  return {
    hosted: { cogitator, agents: { clerk: agent }, ...options } satisfies Hosted,
    fake,
    refunds,
    counter,
  };
}

function post(url: string, body: unknown, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...init,
  });
}

async function eventsOf(response: Response): Promise<StreamEvent[]> {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const body = await response.text();
  expect(body.trimEnd().endsWith('data: [DONE]')).toBe(true);
  return parseSseFrames(body).map((frame) => StreamEventSchema.parse(frame.event));
}

const textOf = (events: StreamEvent[]) =>
  events.map((event) => (event.type === 'text-delta' ? event.delta : '')).join('');

/** The types of `events`, a row of the same type once */
const outline = (events: StreamEvent[]) =>
  events.map((event) => event.type).filter((type, i, all) => type !== all[i - 1]);

/** Reads the stream up to the first frame `last` accepts, then drops the connection */
async function readThenLeave(
  url: string,
  input: string,
  last: (frame: StreamFrame) => boolean
): Promise<StreamFrame[]> {
  const client = new AbortController();
  const response = await post(url, { input }, { signal: client.signal });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`The stream ended early: ${text}`);
    text += decoder.decode(value, { stream: true });
    const frames = parseSseFrames(text.slice(0, text.lastIndexOf('\n\n') + 2));
    if (frames.some(last)) {
      client.abort();
      await reader.cancel().catch(() => undefined);
      return frames;
    }
  }
}

describe.each(Object.entries(adapters))('A Cogitator served by %s', (_name, adapter) => {
  it('runs an agent with its tool, counts every call and goes on with the thread', async () => {
    const { hosted, fake } = await host();
    running = await adapter.start(hosted);
    const url = `${running.url}/agents/clerk/run`;

    const first = await post(url, { input: 'How many bolts?', threadId: 'shop' });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      output: 'The stock said "12 bolts"',
      threadId: 'shop',
      status: 'completed',
      usage: { inputTokens: 24, outputTokens: 14, totalTokens: 38 },
    });

    const second = await post(url, { input: 'Thanks', threadId: 'shop' });
    expect((await second.json()).output).toBe('Good day to you.');
    const sent = fake.requests.at(-1)!.messages.map((message) => message.content);
    expect(sent).toContain('How many bolts?');
    expect(sent).toContain('The stock said "12 bolts"');

    const thread = await (await fetch(`${running.url}/threads/shop`)).json();
    expect(thread.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'Good day to you.',
    });
  });

  it('streams a run in order: the tool call, its result, the text and the usage', async () => {
    const { hosted } = await host();
    running = await adapter.start(hosted);

    const events = await eventsOf(
      await post(`${running.url}/agents/clerk/stream`, {
        input: 'How many bolts?',
        threadId: 'shop',
      })
    );

    expect(outline(events)).toEqual([
      'start',
      'tool-call-start',
      'tool-call-delta',
      'tool-call-end',
      'tool-result',
      'text-start',
      'text-delta',
      'text-end',
      'finish',
    ]);
    expect(events.find((event) => event.type === 'tool-result')).toMatchObject({
      result: '12 bolts',
    });
    expect(textOf(events)).toBe('The stock said "12 bolts"');
    expect(events.at(-1)).toMatchObject({
      threadId: 'shop',
      status: 'completed',
      usage: { inputTokens: 24, outputTokens: 14, totalTokens: 38 },
    });
  });

  it('pauses a stream for an approval, and streams the rest once it is given', async () => {
    const { hosted, refunds } = await host();
    running = await adapter.start(hosted);
    const agent = `${running.url}/agents/clerk`;

    const paused = await eventsOf(
      await post(`${agent}/stream`, { input: 'Refund order A-1', threadId: 'refund' })
    );
    expect(paused.find((event) => event.type === 'approval-required')).toMatchObject({
      threadId: 'refund',
      approvals: [{ toolName: 'refund', arguments: { order: 'A-1', amount: 340 } }],
    });
    expect(paused.at(-1)).toMatchObject({ type: 'finish', status: 'paused' });
    expect(refunds).toEqual([]);

    const decision = { threadId: 'refund', defaultDecision: { approved: true } };
    const resumed = await eventsOf(await post(`${agent}/resume/stream`, decision));
    expect(textOf(resumed)).toBe('The refund said "refunded 340"');
    expect(resumed.at(-1)).toMatchObject({ type: 'finish', status: 'completed' });

    const again = await (await post(`${agent}/resume/stream`, decision)).text();
    expect(parseSseFrames(again).at(-1)?.event).toMatchObject({
      type: 'error',
      code: 'RUN_NOT_PAUSED',
    });
    expect(refunds).toEqual([{ order: 'A-1', amount: 340 }]);
  });

  it('stops the run, and the tool in it, when the client leaves', async () => {
    const { hosted, counter, fake } = await host();
    running = await adapter.start(hosted);

    await readThenLeave(
      `${running.url}/agents/clerk/stream`,
      'Wait',
      (frame) => frame.event.type === 'tool-call-end'
    );

    await vi.waitFor(() => expect(counter.aborted).toBe(true), { timeout: 5000 });
    expect(fake.requests).toHaveLength(1);
  });

  it('keeps a resumable run going without its client, who gets the rest of it later', async () => {
    const { hosted, counter } = await host({ resumableStreams: true });
    running = await adapter.start(hosted);
    const url = `${running.url}/agents/clerk/stream`;

    const before = await readThenLeave(
      url,
      'Wait',
      (frame) => frame.event.type === 'tool-call-end'
    );
    await vi.waitFor(() => expect(counter.waiting).toBe(true), { timeout: 5000 });
    counter.open();
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'last-event-id': before.at(-1)!.id! },
    });
    expect(response.status).toBe(200);
    const after = parseSseFrames(await response.text());

    const ids = [...before, ...after].map((frame) => parseStreamEventId(frame.id ?? ''));
    expect(ids.map((id) => id?.seq)).toEqual(ids.map((_, i) => i + 1));
    expect(new Set(ids.map((id) => id?.streamId)).size).toBe(1);
    expect(textOf(after.map((frame) => frame.event))).toBe('The counter said "open"');
    expect(after.at(-1)?.event).toMatchObject({ type: 'finish', status: 'completed' });
    expect(counter.aborted).toBe(false);
  });

  it.runIf(adapter.sockets)('runs an agent over a WebSocket and stops one by its id', async () => {
    const { hosted, counter } = await host();
    running = await adapter.start(hosted);
    const socket = new WebSocket(`${running.url.replace('http', 'ws')}/ws`);
    const received: { type: string; id: string; payload: Record<string, unknown> }[] = [];
    socket.on('message', (raw) => received.push(JSON.parse(raw.toString())));
    await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
    const run = (id: string, input: string) =>
      socket.send(
        JSON.stringify({ type: 'run', id, payload: { type: 'agent', name: 'clerk', input } })
      );
    const ended = (id: string, type: string) =>
      vi.waitFor(
        () => {
          const last = received.filter((message) => message.id === id).at(-1);
          expect(last?.payload.type).toBe(type);
          return last!.payload;
        },
        { timeout: 5000 }
      );

    run('count', 'How many bolts?');
    expect(await ended('count', 'complete')).toMatchObject({
      result: { output: 'The stock said "12 bolts"' },
    });
    expect(received.map((message) => message.payload.type)).toEqual(
      expect.arrayContaining(['tool-call', 'tool-result', 'token'])
    );

    run('wait', 'Wait');
    await vi.waitFor(() => expect(counter.waiting).toBe(true), { timeout: 5000 });
    socket.send(JSON.stringify({ type: 'stop', id: 'wait' }));
    await ended('wait', 'cancelled');
    expect(counter.aborted).toBe(true);
    socket.close();
  });
});

describe('A Cogitator behind the route handlers of Next.js', () => {
  const request = (body: unknown) =>
    new Request('http://localhost/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('streams a chat up to an approval, and the rest of it once it is given', async () => {
    const { hosted, refunds } = await host();
    const { cogitator, agents } = hosted;
    const chat = createChatHandler(cogitator, agents.clerk);
    const resume = createResumeHandler(cogitator, agents.clerk, { stream: true });

    const paused = await eventsOf(
      await chat(
        request({ messages: [{ role: 'user', content: 'Refund order A-1' }], threadId: 'refund' })
      )
    );
    expect(paused.at(-1)).toMatchObject({ type: 'finish', status: 'paused', threadId: 'refund' });
    expect(refunds).toEqual([]);

    const resumed = await eventsOf(
      await resume(request({ threadId: 'refund', defaultDecision: { approved: true } }))
    );
    expect(textOf(resumed)).toBe('The refund said "refunded 340"');
    expect(refunds).toEqual([{ order: 'A-1', amount: 340 }]);
  });
});
