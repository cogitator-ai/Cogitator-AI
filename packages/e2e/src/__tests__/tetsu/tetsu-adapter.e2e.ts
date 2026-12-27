import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseSseFrames, type StreamEvent } from '@cogitator-ai/server-shared';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const TOKEN = 'e2e-token';
const MODEL = 'scripted:latest';
const SERVER = fileURLToPath(new URL('../../../fixtures/tetsu/server.ts', import.meta.url));
const hasBun = spawnSync('bun', ['--version']).status === 0;

interface SocketFrame {
  type: string;
  id: string;
  payload?: { type: string; result?: { output: string } };
}

describe.skipIf(!hasBun)('Tetsu adapter on Bun', () => {
  let fake: FakeOllama;
  let server: ChildProcess;
  let base: string;

  beforeAll(async () => {
    fake = await startFakeOllama(
      (messages) => {
        const last = messages.at(-1)!;
        if (last.role === 'tool') return { content: `The tool said ${last.content}` };
        if (last.content.includes('12 times 34')) {
          return { toolCalls: [{ name: 'multiply', arguments: { a: 12, b: 34 } }] };
        }
        if (last.content.includes('never')) return new Promise(() => undefined);
        return { content: 'Good day to you.' };
      },
      [MODEL]
    );
    server = spawn('bun', [SERVER], {
      env: { ...process.env, TEST_MODEL: MODEL, OLLAMA_URL: fake.url },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const first = await new Promise<string>((resolve, reject) => {
      createInterface({ input: server.stdout! }).once('line', resolve);
      server.once('exit', (code) => reject(new Error(`Tetsu server exited with ${code}`)));
    });
    base = `http://127.0.0.1:${(JSON.parse(first) as { port: number }).port}/api`;
  });

  afterAll(async () => {
    if (server?.exitCode === null) {
      const exited = new Promise((resolve) => server.once('exit', resolve));
      server.kill('SIGTERM');
      await exited;
    }
    await fake?.close();
  });

  const request = (path: string, body?: unknown, token: string | null = TOKEN) =>
    fetch(`${base}${path}`, {
      ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
      headers: {
        'content-type': 'application/json',
        ...(token && { authorization: `Bearer ${token}` }),
      },
    });

  it('runs an agent on the threads of its caller only, and goes on with one', async () => {
    const run = (input: string, threadId: string, token?: string | null) =>
      request('/agents/chat/run', { input, threadId }, token);
    expect((await run('Hello', 'e2e-shop', null)).status).toBe(401);
    const foreign = await run('Hello', 'someone-else-1');
    expect(foreign.status).toBe(403);
    expect((await foreign.json()).error).toBe('THREAD_FORBIDDEN');
    expect(fake.requests).toEqual([]);

    const first = await run('Hello', 'e2e-shop');
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      output: 'Good day to you.',
      threadId: 'e2e-shop',
      usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 },
    });
    await run('Thanks', 'e2e-shop');
    const sent = fake.requests.at(-1)!.messages.map((message) => message.content);
    expect(sent).toEqual(expect.arrayContaining(['Hello', 'Good day to you.', 'Thanks']));
    const thread = await (await request('/threads/e2e-shop')).json();
    expect(thread.messages).toMatchObject([
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Good day to you.' },
      { role: 'user', content: 'Thanks' },
      { role: 'assistant', content: 'Good day to you.' },
    ]);
  });

  it('streams a tool call with its result, the text and the usage of both calls', async () => {
    const response = await request('/agents/calculator/stream', { input: 'What is 12 times 34?' });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const body = await response.text();
    expect(body.trimEnd().endsWith('data: [DONE]')).toBe(true);
    const events: StreamEvent[] = parseSseFrames(body).map((frame) => frame.event);

    const types = events.map((event) => event.type);
    expect(types.filter((type, i) => type !== types[i - 1])).toEqual([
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
      result: { result: 408 },
    });
    expect(events.at(-1)).toMatchObject({
      status: 'completed',
      usage: { inputTokens: 24, outputTokens: 14, totalTokens: 38 },
    });
  });

  it('runs two agents on one socket side by side and stops one of them by id', async () => {
    const socket = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${TOKEN}`);
    const frames: SocketFrame[] = [];
    socket.addEventListener('message', (event) => {
      frames.push(JSON.parse(String(event.data)) as SocketFrame);
    });
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('socket failed')), { once: true });
    });
    const run = (id: string, input: string) =>
      socket.send(
        JSON.stringify({ type: 'run', id, payload: { type: 'agent', name: 'chat', input } })
      );
    const last = (id: string) => frames.filter((frame) => frame.id === id).at(-1)?.payload;

    run('stopped', 'Answer this never');
    await vi.waitFor(
      () => expect(fake.requests.at(-1)!.messages.at(-1)!.content).toMatch(/never/),
      {
        timeout: 5000,
      }
    );
    run('kept', 'Hello');
    await vi.waitFor(() => expect(last('kept')?.type).toBe('complete'), { timeout: 5000 });
    expect(last('kept')?.result?.output).toBe('Good day to you.');
    expect(last('stopped')?.type).not.toBe('cancelled');
    socket.send(JSON.stringify({ type: 'stop', id: 'stopped' }));
    await vi.waitFor(() => expect(last('stopped')?.type).toBe('cancelled'), { timeout: 5000 });
    socket.close();
  });
});
