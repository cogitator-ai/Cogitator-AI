import { describe, expect, it, vi } from 'vitest';
import type { Agent, Cogitator } from '@cogitator-ai/core';
import type { RunOptions } from '@cogitator-ai/types';
import { createAgentHandler } from '../handlers/agent.js';
import type { AgentHandlerOptions } from '../types.js';

const agent = { id: 'agent_1' } as unknown as Agent;

function setup(options?: AgentHandlerOptions) {
  const run = vi.fn(async (_agent: Agent, _options: RunOptions) => ({
    output: 'Hello!',
    threadId: 'thread_1',
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    toolCalls: [],
    trace: { traceId: 't', spans: [] },
  }));
  return { run, handler: createAgentHandler({ run } as unknown as Cogitator, agent, options) };
}

function request(body: unknown, init: RequestInit = {}): Request {
  return new Request('http://localhost/api/agent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  });
}

describe('createAgentHandler', () => {
  it.each([
    ['the client', false],
    ['the signal beforeRun returned', true],
  ])('stops the run on %s', async (_name, byHook) => {
    const client = new AbortController();
    const hook = new AbortController();
    const { run, handler } = setup({ beforeRun: async () => ({ signal: hook.signal }) });
    await handler(request({ input: 'hi' }, { signal: client.signal }));

    const { signal } = run.mock.calls[0][1];
    expect(signal?.aborted).toBe(false);
    (byHook ? hook : client).abort();
    expect(signal?.aborted).toBe(true);
  });

  it('answers the result of the run to its caller and to afterRun', async () => {
    const afterRun = vi.fn();
    const { handler } = setup({ afterRun });
    const res = await handler(request({ input: 'hi' }));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      output: 'Hello!',
      threadId: 'thread_1',
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    });
    expect(afterRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ output: 'Hello!', threadId: 'thread_1' })
    );
  });

  it('runs what parseInput made of the request', async () => {
    const { run, handler } = setup({ parseInput: async () => ({ input: 'custom input' }) });
    await handler(request({ input: 'original' }));
    expect(run.mock.calls[0][1].input).toBe('custom input');
  });

  it.each([
    ['400 to a body that is not JSON', 'not json', undefined, 400, 'Invalid JSON body'],
    [
      '400 when parseInput refuses it',
      { input: 'hi' },
      { parseInput: () => Promise.reject(new Error('bad input')) },
      400,
      'bad input',
    ],
    [
      '401 when beforeRun throws no error',
      { input: 'hi' },
      { beforeRun: () => Promise.reject(null as unknown as Error) },
      401,
      'Unauthorized',
    ],
  ])('answers %s, without a run', async (_name, body, options, status, message) => {
    const { run, handler } = setup(options);
    const res = await handler(request(body));
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error: { message } });
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a body declared larger than 1 MiB with 413', async () => {
    const { run, handler } = setup();
    const res = await handler(
      request('{}', {
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(2 * 1024 * 1024) },
      })
    );
    expect(res.status).toBe(413);
    expect(run).not.toHaveBeenCalled();
  });
});
