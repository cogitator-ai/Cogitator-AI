import { describe, it, expect, vi, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AddressInfo } from 'net';
import { request as httpRequest } from 'http';
import { createRequire } from 'module';
import type { WebSocket as WebSocketClient } from 'ws';
import { WorkflowBuilder } from '@cogitator-ai/workflows';
import { CogitatorError, ErrorCode, type RunOptions } from '@cogitator-ai/types';
import { conformancePausedResult, toAgentRunResponse } from '@cogitator-ai/server-shared';
import { cogitatorPlugin } from '../plugin.js';
import type { CogitatorPluginOptions, WebSocketResponse } from '../types.js';

const requireFromWebsocketPlugin = createRequire(
  createRequire(import.meta.url).resolve('@fastify/websocket')
);
const { WebSocket } = requireFromWebsocketPlugin('ws') as typeof import('ws');

type Cogitator = CogitatorPluginOptions['cogitator'];
type Agent = NonNullable<CogitatorPluginOptions['agents']>[string];
type RunImpl = (options: RunOptions) => Promise<unknown>;

function runResult(output = 'done') {
  return {
    output,
    threadId: 'thread-1',
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    toolCalls: [],
    trace: { traceId: 't', spans: [] },
  };
}

const agent = {
  name: 'bot',
  config: { instructions: 'secret system prompt', tools: [] },
} as unknown as Agent;

let app: FastifyInstance | undefined;
const sockets: WebSocketClient[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  app?.server.closeAllConnections();
  await app?.close();
  app = undefined;
});

async function start(
  impl: RunImpl,
  overrides: Partial<CogitatorPluginOptions> = {},
  memory: unknown = null,
  setup?: (instance: FastifyInstance) => void
) {
  const run = vi.fn(async (_agent: Agent, options: RunOptions) => ({
    ...runResult(),
    ...((await impl(options)) as object),
  }));
  app = Fastify({ logger: false });
  setup?.(app);
  await app.register(cogitatorPlugin, {
    cogitator: {
      run,
      memory,
      getMemory: async () => memory,
    } as unknown as Cogitator,
    agents: { bot: agent },
    prefix: '/api',
    ...overrides,
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  return { run, base: `http://127.0.0.1:${port}/api`, ws: `ws://127.0.0.1:${port}/api/ws` };
}

interface Event {
  type: string;
  [key: string]: unknown;
}

function parseEvents(raw: string): Event[] {
  return raw
    .split('\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)) as Event);
}

function post(url: string, body: unknown) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe('plugin validation and errors', () => {
  it('answers with the status a CogitatorError carries over the one of its code', async () => {
    const { base } = await start(async () => {
      throw new CogitatorError({
        message: 'input too long',
        code: ErrorCode.VALIDATION_ERROR,
        statusCode: 422,
      });
    });
    const res = await post(`${base}/agents/bot/run`, { input: 'q' });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: { message: 'input too long', code: ErrorCode.VALIDATION_ERROR },
    });
  });

  it.each<[object, number, object]>([
    [{}, 500, { message: 'Internal server error', code: 'INTERNAL_ERROR' }],
    [{ statusCode: 503 }, 500, { message: 'Internal server error', code: 'INTERNAL_ERROR' }],
    [{ statusCode: 403 }, 403, { message: 'acl of 10.0.0.5 says no', code: 'FORBIDDEN' }],
  ])(
    'answers an error of a hook with %o with %i, and logs what it hides',
    async (fields, status, error) => {
      const logged: string[] = [];
      app = Fastify({ logger: { level: 'error', stream: { write: (line) => logged.push(line) } } });
      const run = vi.fn();
      await app.register(cogitatorPlugin, {
        cogitator: { run } as unknown as Cogitator,
        agents: { bot: agent },
        authorizeThread: () => {
          throw Object.assign(new Error('acl of 10.0.0.5 says no'), fields);
        },
      });
      const res = await app.inject({
        method: 'POST',
        url: '/cogitator/agents/bot/run',
        payload: { input: 'q', threadId: 't1' },
      });
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({ error });
      expect(logged.join('').includes('acl of 10.0.0.5 says no')).toBe(status === 500);
      expect(run).not.toHaveBeenCalled();
    }
  );

  it('answers an unknown route under the prefix with the shared envelope', async () => {
    const { base } = await start(async () => runResult());
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { message: 'Not found', code: 'NOT_FOUND' } });
  });

  it('answers rate-limited requests with 429 instead of 500', async () => {
    const { base } = await start(async () => runResult(), {
      rateLimit: { max: 1, timeWindow: 60_000 },
    });
    expect((await fetch(`${base}/health`)).status).toBe(200);
    const limited = await fetch(`${base}/health`);
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});

describe('plugin agent streaming', () => {
  it('delivers tokens produced after the request body was consumed', async () => {
    const { base } = await start(async (options) => {
      await tick();
      options.onToken?.('Hello');
      await tick();
      options.onToken?.(' world');
      return runResult('Hello world');
    });

    const raw = await (await post(`${base}/agents/bot/stream`, { input: 'hi' })).text();
    const events = parseEvents(raw);
    expect(events.filter((e) => e.type === 'text-delta').map((e) => e.delta)).toEqual([
      'Hello',
      ' world',
    ]);
    expect(events.at(-1)?.type).toBe('finish');
    expect(raw.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('keeps headers set by hooks on the SSE response', async () => {
    const { base } = await start(
      async () => runResult('x'),
      {},
      null,
      (instance) => {
        instance.addHook('onRequest', async (_request, reply) => {
          reply.header('access-control-allow-origin', 'https://app.example');
        });
      }
    );
    const res = await post(`${base}/agents/bot/stream`, { input: 'q' });
    await res.text();
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(res.headers.get('content-type')).toBe('text/event-stream');
  });

  it('aborts the run when the client disconnects', async () => {
    let signal: AbortSignal | undefined;
    const { base } = await start(
      (options) =>
        new Promise((_resolve, reject) => {
          signal = options.signal;
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          options.onToken?.('tick');
        })
    );

    const req = httpRequest(new URL(`${base}/agents/bot/stream`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    req.on('response', (res) => res.once('data', () => req.destroy()));
    req.on('error', () => {});
    req.end(JSON.stringify({ input: 'hi' }));

    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });
});

describe('plugin workflow routes', () => {
  const failing = new WorkflowBuilder('failing')
    .addNode('boom', async () => {
      throw new Error('node exploded');
    })
    .build();
  const refused = new WorkflowBuilder('refused')
    .addNode('check', async () => {
      throw new CogitatorError({ message: 'quota reached', code: ErrorCode.VALIDATION_ERROR });
    })
    .build();
  const throttled = new WorkflowBuilder('throttled')
    .addNode('call', async () => {
      throw new CogitatorError({
        message: 'Rate limited by provider',
        code: ErrorCode.LLM_RATE_LIMITED,
        retryAfter: 30_000,
      });
    })
    .build();
  const workflows = {
    failing,
    refused,
    throttled,
  } as unknown as CogitatorPluginOptions['workflows'];

  it('answers 500 INTERNAL_ERROR without the text of internal errors', async () => {
    const { base } = await start(async () => runResult(), { workflows });
    const res = await post(`${base}/workflows/failing/run`, {});
    expect(res.status).toBe(500);
    expect((await res.json()).error).toEqual({
      message: 'Internal server error',
      code: 'INTERNAL_ERROR',
    });
  });

  it('answers a workflow failed on a rate limit with 429 and Retry-After', async () => {
    const { base } = await start(async () => runResult(), { workflows });
    const res = await post(`${base}/workflows/throttled/run`, {});
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('30');
    expect((await res.json()).error).toEqual({
      message: 'Rate limited by provider',
      code: 'LLM_RATE_LIMITED',
    });
  });

  it('streams an error instead of workflow_completed on failure', async () => {
    const { base } = await start(async () => runResult(), { workflows });
    const events = parseEvents(await (await post(`${base}/workflows/failing/stream`, {})).text());
    expect(events.some((e) => e.type === 'workflow' && e.event === 'workflow_completed')).toBe(
      false
    );
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });
  });

  it('streams the described code of the error a workflow fails with', async () => {
    const { base } = await start(async () => runResult(), { workflows });
    const events = parseEvents(await (await post(`${base}/workflows/throttled/stream`, {})).text());
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'LLM_RATE_LIMITED',
      message: 'Rate limited by provider',
    });
  });
});

interface Client {
  messages: WebSocketResponse[];
  send: (message: unknown) => void;
  sendText: (text: string) => void;
  leave: () => void;
  /** The code the socket closed with */
  closed: Promise<number>;
}

function connect(url: string, headers: Record<string, string> = {}): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    sockets.push(socket);
    const messages: WebSocketResponse[] = [];
    const closed = new Promise<number>((done) => socket.on('close', done));
    socket.on('message', (data) => messages.push(JSON.parse(data.toString()) as WebSocketResponse));
    socket.on('open', () =>
      resolve({
        messages,
        send: (message) => socket.send(JSON.stringify(message)),
        sendText: (text) => socket.send(text),
        leave: () => socket.close(),
        closed,
      })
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

describe('plugin WebSocket', () => {
  it('stop aborts the running agent', async () => {
    let signal: AbortSignal | undefined;
    const { ws } = await start(
      (options) =>
        new Promise((_resolve, reject) => {
          signal = options.signal;
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      { enableWebSocket: true }
    );
    const client = await connect(ws);
    client.send(runMessage('r1'));
    await vi.waitFor(() => expect(signal).toBeDefined());

    client.send({ type: 'stop' });

    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    await vi.waitFor(() =>
      expect(client.messages.at(-1)).toMatchObject({ id: 'r1', payload: { type: 'cancelled' } })
    );
  });

  it('completes a run with the client-facing answer, never the prompt, history or trace', async () => {
    const result = conformancePausedResult('thread-1');
    const { ws } = await start(async () => result, { enableWebSocket: true });
    const client = await connect(ws);
    client.send(runMessage('r1'));

    await vi.waitFor(() => expect(client.messages).toHaveLength(1));
    const [complete] = client.messages;
    expect(complete.payload).toEqual({ type: 'complete', result: toAgentRunResponse(result) });
    const text = JSON.stringify(complete);
    expect(text).not.toContain('SECRET OPERATOR INSTRUCTIONS');
    expect(text).not.toContain('postgres://');
    expect(text).not.toContain('checkpoint');
  });

  it('refuses a socket run whose context the server does not accept', async () => {
    const { ws, run } = await start(async () => ({ output: 'ok' }), { enableWebSocket: true });
    const client = await connect(ws);
    client.send({
      type: 'run',
      id: 'r1',
      payload: { type: 'agent', name: 'bot', input: 'hi', context: { policy: 'x' } },
    });

    await vi.waitFor(() => expect(client.messages).toHaveLength(1));
    expect(client.messages[0]).toMatchObject({ type: 'error', id: 'r1' });
    expect(run).not.toHaveBeenCalled();
  });

  it('streams reasoning deltas as reasoning events', async () => {
    const { ws } = await start(
      async (options) => {
        options.onReasoning?.('thinking');
        options.onToken?.('Hi');
        return { output: 'Hi', reasoning: 'thinking' };
      },
      { enableWebSocket: true }
    );
    const client = await connect(ws);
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

  it('applies auth to the upgrade and forwards the user id', async () => {
    const { ws, run } = await start(async () => ({ output: 'ok' }), {
      enableWebSocket: true,
      auth: (request) => {
        if (request.headers.authorization !== 'Bearer good') throw new Error('nope');
        return { userId: 'u-1' };
      },
    });

    await expect(connect(ws)).rejects.toThrow('HTTP 401');

    const client = await connect(ws, { authorization: 'Bearer good' });
    client.send(runMessage('r1'));
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    expect(run.mock.calls[0][1].userId).toBe('u-1');
  });

  it('refuses an upgrade without a user id under anonymous deny', async () => {
    const { ws, run } = await start(async () => ({ output: 'ok' }), {
      enableWebSocket: true,
      anonymous: 'deny',
      auth: (request) =>
        typeof request.headers['x-user'] === 'string'
          ? { userId: request.headers['x-user'] }
          : undefined,
    });

    await expect(connect(ws)).rejects.toThrow('HTTP 401');

    const client = await connect(ws, { 'x-user': 'alice' });
    client.send(runMessage('r1'));
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    expect(run.mock.calls[0][1].userId).toBe('alice');
  });

  it('publishes run events to agent channel subscribers', async () => {
    const { ws } = await start(
      async (options) => {
        options.onToken?.('Hi');
        return { output: 'Hi' };
      },
      { enableWebSocket: true }
    );
    const observer = await connect(ws);
    observer.send({ type: 'subscribe', channel: 'agent:bot' });
    await vi.waitFor(() => expect(observer.messages[0]).toMatchObject({ type: 'subscribed' }));

    const runner = await connect(ws);
    runner.send(runMessage('r1'));

    await vi.waitFor(() =>
      expect(observer.messages.slice(1).map((m) => (m.payload as { type: string }).type)).toEqual([
        'token',
        'complete',
      ])
    );
    expect(observer.messages[1]).toMatchObject({ channel: 'agent:bot', id: 'r1' });
  });

  it("keeps another user's run events away from a subscriber", async () => {
    const { ws } = await start(
      async (options) => {
        options.onToken?.(`secret of ${options.userId}`);
        return { output: 'done' };
      },
      { enableWebSocket: true, auth: (request) => ({ userId: String(request.headers['x-user']) }) }
    );
    const alice = await connect(ws, { 'x-user': 'alice' });
    const aliceTab = await connect(ws, { 'x-user': 'alice' });
    for (const client of [alice, aliceTab]) {
      client.send({ type: 'subscribe', channel: 'agent:bot' });
      await vi.waitFor(() => expect(client.messages[0]).toMatchObject({ type: 'subscribed' }));
    }

    const bob = await connect(ws, { 'x-user': 'bob' });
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
      (auth: { metadata?: Record<string, unknown> } | undefined, threadId: string) =>
        auth?.metadata !== undefined || threadId === 'shared'
    );
    const { ws } = await start(
      async (options) => {
        const threadId = options.threadId ?? 'thread_fresh';
        options.onRunStart?.({ runId: 'run-1', agentId: 'bot', input: 'hello', threadId });
        options.onToken?.(`secret on ${threadId}`);
        return { output: 'done', threadId };
      },
      {
        enableWebSocket: true,
        auth: (request) => (request.headers['x-admin'] ? { metadata: { admin: true } } : undefined),
        authorizeThread,
      }
    );
    const refused = await connect(ws);
    const allowed = await connect(ws, { 'x-admin': '1' });
    for (const client of [refused, allowed]) {
      client.send({ type: 'subscribe', channel: 'agent:bot' });
      await vi.waitFor(() => expect(client.messages[0]).toMatchObject({ type: 'subscribed' }));
    }

    const runner = await connect(ws, { 'x-admin': '1' });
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
    const authorizeThread = vi.fn((auth: unknown) => {
      if (!auth) throw new Error('policy store down');
      return true;
    });
    const { ws } = await start(
      async (options) => {
        options.onToken?.('secret');
        return { output: 'done' };
      },
      {
        enableWebSocket: true,
        auth: (request) =>
          request.headers['x-runner'] ? { metadata: { runner: true } } : undefined,
        authorizeThread,
      }
    );
    const observer = await connect(ws);
    observer.send({ type: 'subscribe', channel: 'agent:bot' });
    await vi.waitFor(() => expect(observer.messages[0]).toMatchObject({ type: 'subscribed' }));

    const runner = await connect(ws, { 'x-runner': '1' });
    runner.send({
      type: 'run',
      id: 'r1',
      payload: { type: 'agent', name: 'bot', input: 'hello', threadId: 'thread-1' },
    });
    await vi.waitFor(() => expect(runner.messages).toHaveLength(2));
    await vi.waitFor(() => expect(authorizeThread).toHaveBeenCalledWith(undefined, 'thread-1'));
    await tick();

    expect(observer.messages).toHaveLength(1);
  });

  it('serves no socket unless it is enabled', async () => {
    const { ws } = await start(async () => runResult());
    await expect(connect(ws)).rejects.toThrow('HTTP 404');
  });

  it.each<[string, unknown, string]>([
    ['text that is no JSON', '{', 'Invalid message'],
    ['a message that is no object', null, 'Invalid message'],
    ['an unknown type', { type: 'explode' }, 'Invalid message'],
    ['an id that is no string', { type: 'ping', id: 7 }, 'Invalid message'],
    ['a channel that is no string', { type: 'subscribe', channel: ['a'] }, 'Invalid message'],
    ['a run without a payload', { type: 'run' }, 'Invalid run payload'],
    [
      'a run of an unknown type',
      { type: 'run', payload: { type: 'tool', name: 'bot', input: 'hi' } },
      'Invalid run payload',
    ],
    [
      'a run without a name',
      { type: 'run', payload: { type: 'agent', name: '', input: 'hi' } },
      'Invalid run payload',
    ],
    [
      'a run whose input is no string',
      { type: 'run', payload: { type: 'agent', name: 'bot', input: 5 } },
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
      { type: 'resume', payload: { name: '', threadId: 't-1' } },
      'Invalid resume payload',
    ],
    ['a subscription to nothing', { type: 'subscribe' }, 'Invalid channel'],
    [
      'a subscription to an endless name',
      { type: 'subscribe', channel: 'x'.repeat(257) },
      'Invalid channel',
    ],
  ])('refuses %s', async (_name, message, error) => {
    const { ws, run } = await start(async () => ({ output: 'ok' }), { enableWebSocket: true });
    const client = await connect(ws);
    if (typeof message === 'string') client.sendText(message);
    else client.send(message);
    await vi.waitFor(() => expect(client.messages).toEqual([{ type: 'error', error }]));
    expect(run).not.toHaveBeenCalled();
  });

  it('holds a client to 64 subscriptions, and frees one it gives up', async () => {
    const { ws } = await start(async () => ({ output: 'ok' }), { enableWebSocket: true });
    const client = await connect(ws);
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

  it('stops sending the events of a channel a client gave up', async () => {
    const { ws } = await start(async () => ({ output: 'ok' }), { enableWebSocket: true });
    const [observer, runner] = [await connect(ws), await connect(ws)];
    observer.send({ type: 'subscribe', channel: 'agent:bot' });
    observer.send({ type: 'unsubscribe', channel: 'agent:bot' });
    await vi.waitFor(() => expect(observer.messages).toHaveLength(2));
    runner.send(runMessage('r1'));
    await vi.waitFor(() => expect(runner.messages).toHaveLength(1));
    observer.send({ type: 'ping', id: 'after' });
    await vi.waitFor(() => expect(observer.messages.at(-1)).toEqual({ type: 'pong', id: 'after' }));
    expect(observer.messages).toHaveLength(3);
  });

  it.each([
    ['1 MiB by default', {}, 1024 * 1024],
    ['maxPayloadSize', { websocket: { maxPayloadSize: 100 } }, 100],
  ])('closes the socket of a client that sends more than %s', async (_name, options, limit) => {
    const { ws } = await start(async () => ({ output: 'ok' }), {
      enableWebSocket: true,
      ...options,
    });
    const client = await connect(ws);
    const ping = (bytes: number) => {
      const empty = JSON.stringify({ type: 'ping', id: '' }).length;
      client.send({ type: 'ping', id: 'x'.repeat(bytes - empty) });
    };
    ping(limit);
    await vi.waitFor(() => expect(client.messages).toMatchObject([{ type: 'pong' }]));
    ping(limit + 1);
    expect(await client.closed).toBe(1009);
  });

  it('streams tool calls with their results, and hides why a run fails', async () => {
    const { ws } = await start(
      async (options) => {
        options.onToolCall?.({ id: 'c1', name: 'lookup', arguments: { q: 'x' } });
        options.onToolResult?.({ callId: 'c1', name: 'lookup', result: { found: true } });
        throw new Error('connect ECONNREFUSED 10.0.0.5:5432');
      },
      { enableWebSocket: true }
    );
    const client = await connect(ws);
    client.send(runMessage('r1'));

    await vi.waitFor(() => expect(client.messages).toHaveLength(3));
    expect(client.messages).toMatchObject([
      { type: 'event', id: 'r1', payload: { type: 'tool-call', id: 'c1', name: 'lookup' } },
      { type: 'event', id: 'r1', payload: { type: 'tool-result', result: { found: true } } },
      { type: 'error', id: 'r1', error: 'Internal server error' },
    ]);
  });

  it('refuses a second run or resume beside the first, which a client that leaves stops', async () => {
    let signal: AbortSignal | undefined;
    const { ws, run } = await start(
      (options) =>
        new Promise((_resolve, reject) => {
          signal = options.signal;
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      { enableWebSocket: true }
    );
    const client = await connect(ws);
    client.send(runMessage('r1'));
    client.send(runMessage('r2'));
    client.send({ type: 'resume', id: 'r3', payload: { name: 'bot', threadId: 't-1' } });

    const error = 'A run is already in progress';
    await vi.waitFor(() =>
      expect(client.messages).toEqual([
        { type: 'error', id: 'r2', error },
        { type: 'error', id: 'r3', error },
      ])
    );
    await vi.waitFor(() => expect(signal?.aborted).toBe(false));
    expect(run).toHaveBeenCalledOnce();
    client.leave();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });
});
