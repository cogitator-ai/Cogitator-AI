import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import { A2AServer } from '../server';
import { A2AClient } from '../client';
import { a2aExpress } from '../adapters/express';
import { a2aHono } from '../adapters/hono';
import type { CogitatorLike } from '../types';
import { userMessage } from './helpers';
import { echoCogitator, listen, mockAgent, runResult } from './v1-helpers';

type Config = ConstructorParameters<typeof A2AServer>[0];

function newServer(config: Partial<Config> = {}): A2AServer {
  return new A2AServer({
    agents: { helper: mockAgent('helper') },
    cogitator: echoCogitator(),
    ...config,
  });
}

function post(server: A2AServer, body: object, headers: Record<string, string> = {}) {
  return a2aHono(server).request('/a2a', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
  });
}

describe('JSON-RPC over HTTP', () => {
  it('writes heartbeats while a streamed run is silent', async () => {
    let finish!: () => void;
    const silence = new Promise<void>((resolve) => (finish = resolve));
    const response = await post(
      newServer({
        cogitator: {
          run: async () => {
            await silence;
            return runResult('late');
          },
        },
        sseHeartbeatMs: 5,
      }),
      { id: 1, method: 'message/stream', params: { message: userMessage('hi') } }
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const heartbeats = () => text.match(/^: keep-alive$/gm)?.length ?? 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (heartbeats() >= 3) finish();
    }

    expect(heartbeats()).toBeGreaterThanOrEqual(3);
    expect(text).not.toContain('[DONE]');
    expect(text.trimEnd().split('\n').at(-1)).toContain('"final":true');
  });

  it('answers a notification with 204', async () => {
    expect((await post(newServer(), { method: 'tasks/list', params: {} })).status).toBe(204);
  });

  it('reads the credentials of a Hono request from its Authorization header', async () => {
    const server = newServer({
      auth: { type: 'bearer', validate: async (token) => token === 'secret' },
    });
    const body = { id: 1, method: 'message/send', params: { message: userMessage('hi') } };

    const refused = await post(server, body);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ error: { code: -32000 } });

    const answered = await post(server, body, { Authorization: 'Bearer secret' });
    expect(await answered.json()).toMatchObject({ result: { status: { state: 'completed' } } });
  });

  it('keeps message/send as JSON even when SSE is accepted', async () => {
    const response = await post(
      newServer(),
      { id: 1, method: 'message/send', params: { message: userMessage('hi') } },
      { Accept: 'application/json, text/event-stream' }
    );

    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject({ result: { status: { state: 'completed' } } });
  });

  it('refuses another content type with 415, reading no body', async () => {
    const response = await post(
      newServer(),
      { id: 1, method: 'tasks/list', params: {} },
      { 'Content-Type': 'text/plain' }
    );

    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({ id: null, error: { code: -32600 } });
  });

  it('authenticates streams and aborts the run when the client disconnects', async () => {
    let signal: AbortSignal | undefined;
    const cogitator: CogitatorLike = {
      run: (_agent, options) =>
        new Promise((_resolve, reject) => {
          signal = options.signal;
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    };
    const app = express();
    app.use(
      a2aExpress(
        newServer({
          cogitator,
          auth: { type: 'bearer', validate: async (token) => token === 'secret' },
        })
      )
    );
    const { url, close } = await listen(app);
    const message = { role: 'user' as const, parts: [{ kind: 'text' as const, text: 'slow' }] };
    try {
      await expect(new A2AClient(url).sendMessageStream(message).next()).rejects.toThrow(
        'Unauthorized'
      );
      expect(signal).toBeUndefined();

      const client = new A2AClient(url, { headers: { Authorization: 'Bearer secret' } });
      const controller = new AbortController();
      const stream = client.sendMessageStream(message, undefined, { signal: controller.signal });
      expect((await stream.next()).value?.kind).toBe('task');
      await vi.waitFor(() => expect(signal).toBeDefined());

      controller.abort();
      await stream.return(undefined);

      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    } finally {
      await close();
    }
  });
});
