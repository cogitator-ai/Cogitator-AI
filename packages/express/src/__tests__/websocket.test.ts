import { describe, it, expect, vi, afterEach, onTestFinished } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { WebSocket, type WebSocketServer } from 'ws';
import type { RunOptions } from '@cogitator-ai/types';
import { conformancePausedResult, toAgentRunResponse } from '@cogitator-ai/server-shared';
import { CogitatorServer } from '../server.js';
import type { CogitatorServerConfig, WebSocketResponse } from '../types.js';

type Cogitator = CogitatorServerConfig['cogitator'];
type Agent = NonNullable<CogitatorServerConfig['agents']>[string];

const agent = { name: 'bot', config: { instructions: 'x', tools: [] } } as unknown as Agent;

let httpServer: Server | undefined;
let wss: WebSocketServer | undefined;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => (wss ? wss.close(() => resolve()) : resolve()));
  await new Promise<void>((resolve) =>
    httpServer ? httpServer.close(() => resolve()) : resolve()
  );
  wss = undefined;
  httpServer = undefined;
});

async function start(
  run: (options: RunOptions) => Promise<unknown>,
  config: CogitatorServerConfig['config'] = {}
) {
  const runMock = vi.fn(async (_agent: Agent, options: RunOptions) => ({
    runId: 'run-1',
    agentId: 'bot',
    threadId: 'thread-1',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0, duration: 1 },
    toolCalls: [],
    messages: [],
    trace: { traceId: 'trace-1', spans: [] },
    ...((await run(options)) as object),
  }));
  const app = express();
  const server = new CogitatorServer({
    app,
    cogitator: { run: runMock } as unknown as Cogitator,
    agents: { bot: agent },
    config: { basePath: '/api', enableSwagger: false, enableWebSocket: true, ...config },
  });
  await server.init();
  httpServer = createServer(app);
  wss = await server.attachWebSocket(httpServer);
  await new Promise<void>((resolve) => httpServer!.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;
  return { runMock, url: `ws://127.0.0.1:${port}/api/ws` };
}

interface Client {
  socket: WebSocket;
  messages: WebSocketResponse[];
  send: (message: unknown) => void;
}

function connect(url: string, headers: Record<string, string> = {}): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    sockets.push(socket);
    const messages: WebSocketResponse[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString()) as WebSocketResponse));
    socket.on('open', () =>
      resolve({ socket, messages, send: (message) => socket.send(JSON.stringify(message)) })
    );
    socket.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    socket.on('error', reject);
  });
}

const runMessage = (id: string) => ({
  type: 'run',
  id,
  payload: { type: 'agent', name: 'bot', input: 'hello' },
});

describe('WebSocket', () => {
  it('requires enableWebSocket and init before attaching', async () => {
    const app = express();
    const disabled = new CogitatorServer({ app, cogitator: {} as Cogitator });
    await disabled.init();
    await expect(disabled.attachWebSocket(createServer())).rejects.toThrow('enableWebSocket');

    const notInitialized = new CogitatorServer({
      app: express(),
      cogitator: {} as Cogitator,
      config: { enableWebSocket: true },
    });
    await expect(notInitialized.attachWebSocket(createServer())).rejects.toThrow('init()');
  });

  it('streams agent events and completes the run', async () => {
    const { url } = await start(async (options) => {
      options.onToken?.('Hi');
      return { output: 'Hi' };
    });
    const client = await connect(url);
    client.send(runMessage('r1'));

    await vi.waitFor(() =>
      expect(client.messages.map((m) => (m.payload as { type: string }).type)).toEqual([
        'token',
        'complete',
      ])
    );
    expect(client.messages.every((m) => m.id === 'r1')).toBe(true);
  });

  it('streams reasoning deltas as reasoning events', async () => {
    const { url } = await start(async (options) => {
      options.onReasoning?.('thinking');
      options.onToken?.('Hi');
      return { output: 'Hi', reasoning: 'thinking' };
    });
    const client = await connect(url);
    client.send(runMessage('r1'));

    await vi.waitFor(() =>
      expect(client.messages.map((m) => (m.payload as { type: string }).type)).toEqual([
        'reasoning',
        'token',
        'complete',
      ])
    );
    expect(client.messages[0]).toMatchObject({
      type: 'event',
      id: 'r1',
      payload: { type: 'reasoning', delta: 'thinking' },
    });
  });

  it('stop aborts the running agent', async () => {
    let signal: AbortSignal | undefined;
    const { url } = await start(
      (options) =>
        new Promise((_resolve, reject) => {
          signal = options.signal;
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    const client = await connect(url);
    client.send(runMessage('r1'));
    await vi.waitFor(() => expect(signal).toBeDefined());

    client.send({ type: 'stop' });

    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    await vi.waitFor(() =>
      expect(client.messages.at(-1)).toMatchObject({ id: 'r1', payload: { type: 'cancelled' } })
    );
  });

  it('starts no run when the client stops or leaves while the run hooks are pending', async () => {
    let release: () => void = () => {};
    const pending = new Promise<void>((resolve) => (release = resolve));
    const { runMock, url } = await start(async () => ({ output: 'done' }), {
      websocket: { deps: () => pending.then(() => ({ tenant: 'acme' })) },
    });

    const stopping = await connect(url);
    stopping.send(runMessage('stopped'));
    stopping.send({ type: 'stop' });
    stopping.send({ type: 'ping' });
    await vi.waitFor(() => expect(stopping.messages).toMatchObject([{ type: 'pong' }]));
    const leaving = await connect(url);
    leaving.send(runMessage('left'));
    leaving.socket.close();
    await vi.waitFor(() => expect(wss!.clients.size).toBe(1));
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(runMock).not.toHaveBeenCalled();
  });

  it('applies the auth function to the upgrade request', async () => {
    const { url, runMock } = await start(async () => ({ output: 'ok' }), {
      auth: (req) => {
        if (req.headers.authorization !== 'Bearer good') throw new Error('nope');
        return { userId: 'u-1' };
      },
    });

    await expect(connect(url)).rejects.toThrow('HTTP 401');

    const client = await connect(url, { authorization: 'Bearer good' });
    client.send(runMessage('r1'));
    await vi.waitFor(() => expect(runMock).toHaveBeenCalled());
    expect(runMock.mock.calls[0][1].userId).toBe('u-1');
  });

  it('refuses an upgrade without a user id under anonymous deny', async () => {
    const { url, runMock } = await start(async () => ({ output: 'ok' }), {
      anonymous: 'deny',
      auth: (req) =>
        req.headers['x-user'] ? { userId: String(req.headers['x-user']) } : undefined,
    });

    await expect(connect(url)).rejects.toThrow('HTTP 401');

    const client = await connect(url, { 'x-user': 'alice' });
    client.send(runMessage('r1'));
    await vi.waitFor(() => expect(runMock).toHaveBeenCalled());
    expect(runMock.mock.calls[0][1].userId).toBe('alice');
  });

  it('refuses every upgrade under anonymous deny without an auth function', async () => {
    const { url } = await start(async () => ({ output: 'ok' }), { anonymous: 'deny' });
    await expect(connect(url)).rejects.toThrow('HTTP 401');
  });

  it('publishes run events to subscribers of the agent channel', async () => {
    const { url } = await start(async (options) => {
      options.onToken?.('Hi');
      return { output: 'Hi' };
    });
    const observer = await connect(url);
    observer.send({ type: 'subscribe', id: 's1', channel: 'agent:bot' });
    await vi.waitFor(() => expect(observer.messages[0]).toMatchObject({ type: 'subscribed' }));

    const runner = await connect(url);
    runner.send(runMessage('r1'));

    await vi.waitFor(() =>
      expect(observer.messages.slice(1).map((m) => (m.payload as { type: string }).type)).toEqual([
        'token',
        'complete',
      ])
    );
    expect(observer.messages[1]).toMatchObject({ channel: 'agent:bot', id: 'r1' });

    observer.send({ type: 'unsubscribe', channel: 'agent:bot' });
    await vi.waitFor(() =>
      expect(observer.messages.at(-1)).toMatchObject({ type: 'unsubscribed' })
    );
    const before = observer.messages.length;
    runner.send(runMessage('r2'));
    await vi.waitFor(() => expect(runner.messages.filter((m) => m.id === 'r2')).toHaveLength(2));
    expect(observer.messages).toHaveLength(before);
  });

  it("keeps another user's run events away from a subscriber", async () => {
    const { url } = await start(
      async (options) => {
        options.onToken?.(`secret of ${options.userId}`);
        return { output: 'done' };
      },
      { auth: (req) => ({ userId: String(req.headers['x-user']) }) }
    );
    const alice = await connect(url, { 'x-user': 'alice' });
    const aliceTab = await connect(url, { 'x-user': 'alice' });
    for (const client of [alice, aliceTab]) {
      client.send({ type: 'subscribe', channel: 'agent:bot' });
      await vi.waitFor(() => expect(client.messages[0]).toMatchObject({ type: 'subscribed' }));
    }

    const bob = await connect(url, { 'x-user': 'bob' });
    bob.send(runMessage('bob-run'));
    await vi.waitFor(() => expect(bob.messages).toHaveLength(2));

    alice.send(runMessage('alice-run'));
    await vi.waitFor(() =>
      expect(aliceTab.messages.slice(1).map((m) => m.id)).toEqual(['alice-run', 'alice-run'])
    );
    expect(JSON.stringify(aliceTab.messages)).not.toContain('secret of bob');
    expect(alice.messages.some((m) => m.id === 'bob-run')).toBe(false);
  });

  it('shows a subscriber the run events only on the threads authorizeThread lets it on', async () => {
    const authorizeThread = vi.fn(
      (
        auth: { userId?: string; metadata?: Record<string, unknown> } | undefined,
        threadId: string
      ) => auth?.metadata !== undefined || threadId === 'shared'
    );
    const { url } = await start(
      async (options) => {
        options.onRunStart?.({
          runId: 'run-1',
          agentId: 'bot',
          input: 'hello',
          threadId: options.threadId ?? 'thread_fresh',
        });
        options.onToken?.(`secret on ${options.threadId ?? 'thread_fresh'}`);
        return { output: 'done', threadId: options.threadId ?? 'thread_fresh' };
      },
      {
        auth: (req) => (req.headers['x-admin'] ? { metadata: { admin: true } } : undefined),
        authorizeThread,
      }
    );
    const refused = await connect(url);
    const allowed = await connect(url, { 'x-admin': '1' });
    for (const client of [refused, allowed]) {
      client.send({ type: 'subscribe', channel: 'agent:bot' });
      await vi.waitFor(() => expect(client.messages[0]).toMatchObject({ type: 'subscribed' }));
    }

    const runner = await connect(url, { 'x-admin': '1' });
    runner.send({
      type: 'run',
      id: 'private-run',
      payload: { type: 'agent', name: 'bot', input: 'hello', threadId: 'private' },
    });
    await vi.waitFor(() => expect(runner.messages).toHaveLength(2));
    runner.send(runMessage('fresh-run'));
    await vi.waitFor(() => expect(runner.messages).toHaveLength(4));

    await vi.waitFor(() =>
      expect(
        allowed.messages.slice(1).map((m) => [m.id, (m.payload as { type: string }).type])
      ).toEqual([
        ['private-run', 'token'],
        ['private-run', 'complete'],
        ['fresh-run', 'token'],
        ['fresh-run', 'complete'],
      ])
    );
    expect(refused.messages).toHaveLength(1);
    expect(authorizeThread).toHaveBeenCalledWith(undefined, 'private');
    expect(authorizeThread).toHaveBeenCalledWith(undefined, 'thread_fresh');
    expect(authorizeThread).toHaveBeenCalledWith({ metadata: { admin: true } }, 'private');

    runner.send({
      type: 'run',
      id: 'shared-run',
      payload: { type: 'agent', name: 'bot', input: 'hello', threadId: 'shared' },
    });
    await vi.waitFor(() =>
      expect(refused.messages.slice(1).map((m) => m.id)).toEqual(['shared-run', 'shared-run'])
    );
  });

  it('shows a subscriber nothing when authorizeThread throws for it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { url } = await start(
      async (options) => {
        options.onToken?.('secret');
        return { output: 'done' };
      },
      {
        auth: (req) => (req.headers['x-runner'] ? { metadata: { runner: true } } : undefined),
        authorizeThread: (auth) => {
          if (!auth) throw new Error('policy store down');
          return true;
        },
      }
    );
    const observer = await connect(url);
    observer.send({ type: 'subscribe', channel: 'agent:bot' });
    await vi.waitFor(() => expect(observer.messages[0]).toMatchObject({ type: 'subscribed' }));

    const runner = await connect(url, { 'x-runner': '1' });
    runner.send({
      type: 'run',
      id: 'r1',
      payload: { type: 'agent', name: 'bot', input: 'hello', threadId: 'thread-1' },
    });
    await vi.waitFor(() => expect(runner.messages).toHaveLength(2));
    await vi.waitFor(() => expect(error).toHaveBeenCalled());

    expect(observer.messages).toHaveLength(1);
    error.mockRestore();
  });

  it.each([
    ['non-JSON text', 'not json'],
    ['null', 'null'],
    ['unknown type', JSON.stringify({ type: 'explode' })],
    ['an id that is no string', JSON.stringify({ type: 'ping', id: 7 })],
    ['a channel that is no string', JSON.stringify({ type: 'subscribe', channel: ['a'] })],
  ])('answers %s with an error', async (_name, raw) => {
    const { url } = await start(async () => ({ output: 'ok' }));
    const client = await connect(url);
    client.socket.send(raw);
    await vi.waitFor(() =>
      expect(client.messages[0]).toEqual({ type: 'error', error: 'Invalid message' })
    );
  });

  it.each<[string, object, string]>([
    ['a run without a payload', { type: 'run' }, 'Invalid run payload'],
    [
      'a run of an unknown type',
      { type: 'run', payload: { type: 'tool', name: 'bot', input: 'hi' } },
      'Invalid run payload',
    ],
    [
      'a run without a name',
      { type: 'run', payload: { type: 'agent', input: 'hi' } },
      'Invalid run payload',
    ],
    [
      'a run whose input is no string',
      { type: 'run', payload: { type: 'agent', name: 'bot', input: 7 } },
      'Invalid run payload',
    ],
    [
      'a run of a workflow',
      { type: 'run', payload: { type: 'workflow', name: 'flow', input: 'hi' } },
      "Run type 'workflow' is not supported over WebSocket",
    ],
    [
      'a run of an agent it does not serve',
      { type: 'run', payload: { type: 'agent', name: 'constructor', input: 'hi' } },
      "Agent 'constructor' not found",
    ],
    ['a resume without a payload', { type: 'resume' }, 'Invalid resume payload'],
    [
      'a resume without a name',
      { type: 'resume', payload: { threadId: 't-1' } },
      'Invalid resume payload',
    ],
    ['a subscription to nothing', { type: 'subscribe' }, 'Invalid channel'],
    [
      'a subscription to an endless name',
      { type: 'subscribe', channel: 'x'.repeat(257) },
      'Invalid channel',
    ],
  ])('refuses %s', async (_name, message, error) => {
    const { url, runMock } = await start(async () => ({ output: 'ok' }));
    const client = await connect(url);
    client.send({ id: 'm1', ...message });
    await vi.waitFor(() => expect(client.messages).toEqual([{ type: 'error', id: 'm1', error }]));
    expect(runMock).not.toHaveBeenCalled();
  });

  it('holds a client to 64 subscriptions, and frees one it gives up', async () => {
    const { url } = await start(async () => ({ output: 'ok' }));
    const client = await connect(url);
    for (let i = 0; i < 65; i++) client.send({ type: 'subscribe', channel: `c${i}` });
    client.send({ type: 'subscribe', channel: 'c0' });
    client.send({ type: 'unsubscribe', channel: 'c0' });
    client.send({ type: 'subscribe', channel: 'c64' });

    await vi.waitFor(() => expect(client.messages).toHaveLength(68));
    expect(client.messages.slice(64)).toEqual([
      { type: 'error', error: 'Subscription limit reached (max 64)' },
      { type: 'subscribed', channel: 'c0' },
      { type: 'unsubscribed', channel: 'c0' },
      { type: 'subscribed', channel: 'c64' },
    ]);
  });

  it('streams tool calls with their results, and hides why a run fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { url } = await start(async (options) => {
      options.onToolCall?.({ id: 'c1', name: 'lookup', arguments: { q: 'x' } });
      options.onToolResult?.({ callId: 'c1', name: 'lookup', result: { found: true } });
      throw new Error('connect ECONNREFUSED 10.0.0.5:5432');
    });
    const client = await connect(url);
    client.send(runMessage('r1'));

    await vi.waitFor(() => expect(client.messages).toHaveLength(3));
    expect(client.messages).toMatchObject([
      { type: 'event', id: 'r1', payload: { type: 'tool-call', id: 'c1', name: 'lookup' } },
      { type: 'event', id: 'r1', payload: { type: 'tool-result', result: { found: true } } },
      { type: 'error', id: 'r1', error: 'Internal server error' },
    ]);
  });

  it('stops the run of a client that leaves', async () => {
    let signal: AbortSignal | undefined;
    const { url } = await start(
      (options) =>
        new Promise((_resolve, reject) => {
          signal = options.signal;
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    const client = await connect(url);
    client.send(runMessage('r1'));
    await vi.waitFor(() => expect(signal?.aborted).toBe(false));
    client.socket.close();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });

  it('drops a client that answers no ping', async () => {
    const { url } = await start(async () => ({ output: 'ok' }), {
      websocket: { pingInterval: 10 },
    });
    const socket = new WebSocket(url, { autoPong: false });
    sockets.push(socket);
    const code = await new Promise((resolve) => socket.on('close', resolve));
    expect(code).toBe(1006);
  });

  it('sends its clients away when it closes, and cuts off one that does not leave', async () => {
    const { url } = await start(async () => ({ output: 'ok' }));
    const polite = await connect(url);
    const stuck = await connect(url);
    const left = new Promise((resolve) => polite.socket.on('close', resolve));
    stuck.socket.pause();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    const closed = new Promise<void>((resolve) => wss!.close(() => resolve()));
    wss = undefined;
    expect(await left).toBe(1001);
    await vi.advanceTimersByTimeAsync(1000);
    await closed;
  });

  it('completes a run with the client-facing answer, never the prompt, history or trace', async () => {
    const result = conformancePausedResult('thread-1');
    const { url } = await start(async () => result);
    const client = await connect(url);
    client.send(runMessage('r1'));

    await vi.waitFor(() => expect(client.messages).toHaveLength(1));
    const [complete] = client.messages;
    expect(complete.payload).toEqual({ type: 'complete', result: toAgentRunResponse(result) });
    const text = JSON.stringify(complete);
    expect(text).not.toContain('SECRET OPERATOR INSTRUCTIONS');
    expect(text).not.toContain('postgres://');
    expect(text).not.toContain('checkpoint');
  });

  it('refuses a run whose context the server does not accept', async () => {
    const { url, runMock } = await start(async () => ({ output: 'ok' }));
    const client = await connect(url);
    client.send({
      type: 'run',
      id: 'r1',
      payload: { type: 'agent', name: 'bot', input: 'hi', context: { policy: 'x' } },
    });

    await vi.waitFor(() =>
      expect(client.messages).toEqual([{ type: 'error', id: 'r1', error: 'Invalid run payload' }])
    );
    expect(runMock).not.toHaveBeenCalled();
  });
});
