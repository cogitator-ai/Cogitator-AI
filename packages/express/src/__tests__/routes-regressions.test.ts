import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { request as httpRequest } from 'http';
import { WorkflowBuilder } from '@cogitator-ai/workflows';
import { CogitatorError, ErrorCode, type RunOptions } from '@cogitator-ai/types';
import { CogitatorServer } from '../server.js';
import type { CogitatorServerConfig } from '../types.js';

type Cogitator = CogitatorServerConfig['cogitator'];
type Agent = NonNullable<CogitatorServerConfig['agents']>[string];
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

let server: Server | undefined;

async function start(
  impl: RunImpl,
  overrides: Partial<CogitatorServerConfig> = {},
  memory: unknown = null
) {
  const run = vi.fn((_agent: Agent, options: RunOptions) => impl(options));
  const app = express();
  const srv = new CogitatorServer({
    app,
    cogitator: {
      run,
      memory,
      getMemory: async () => memory,
    } as unknown as Cogitator,
    agents: { bot: agent },
    ...overrides,
    config: { basePath: '/api', enableSwagger: false, ...overrides.config },
  });
  await srv.init();
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return { run, base: `http://127.0.0.1:${port}/api` };
}

afterEach(async () => {
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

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

describe('agent streaming', () => {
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

  it('maps CogitatorError codes in the stream and closes the text block', async () => {
    const { base } = await start(async (options) => {
      options.onToken?.('partial');
      throw new CogitatorError({ message: 'slow down', code: ErrorCode.LLM_RATE_LIMITED });
    });
    const events = parseEvents(
      await (await post(`${base}/agents/bot/stream`, { input: 'q' })).text()
    );
    expect(events.map((e) => e.type)).toEqual([
      'start',
      'text-start',
      'text-delta',
      'text-end',
      'error',
    ]);
    expect(events.at(-1)).toMatchObject({ message: 'slow down', code: ErrorCode.LLM_RATE_LIMITED });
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

    const url = new URL(`${base}/agents/bot/stream`);
    const req = httpRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    req.on('response', (res) => {
      res.once('data', () => req.destroy());
    });
    req.on('error', () => {});
    req.end(JSON.stringify({ input: 'hi' }));

    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });
});

describe('agent run', () => {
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

  it('answers a stream the deps hook refuses as JSON with Retry-After, before streaming', async () => {
    const { base, run } = await start(async () => runResult(), {
      config: {
        deps: () => {
          throw new CogitatorError({
            message: 'tenant over quota',
            code: ErrorCode.LLM_RATE_LIMITED,
            retryAfter: 1000,
          });
        },
      },
    });
    const res = await post(`${base}/agents/bot/stream`, { input: 'q' });
    expect(res.status).toBe(429);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('retry-after')).toBe('1');
    expect(await res.json()).toEqual({
      error: { message: 'tenant over quota', code: ErrorCode.LLM_RATE_LIMITED },
    });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('workflow routes', () => {
  const failing = new WorkflowBuilder('failing')
    .addNode('boom', async () => {
      throw new Error('node exploded');
    })
    .build();
  const ok = new WorkflowBuilder<{ value: number }>('ok')
    .initialState({ value: 1 })
    .addNode('inc', async (ctx) => ({ state: { value: ctx.state.value + 1 } }))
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
    ok,
    refused,
    throttled,
  } as unknown as CogitatorServerConfig['workflows'];

  it('answers 500 INTERNAL_ERROR when the workflow fails, without the text of internal errors', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { base } = await start(async () => runResult(), { workflows });
    const res = await post(`${base}/workflows/failing/run`, {});
    expect(res.status).toBe(500);
    expect((await res.json()).error).toEqual({
      message: 'Internal server error',
      code: 'INTERNAL_ERROR',
    });
    expect(error).toHaveBeenCalled();
    error.mockRestore();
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

  it('streams an error event instead of workflow_completed when the workflow fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { base } = await start(async () => runResult(), { workflows });
    const events = parseEvents(await (await post(`${base}/workflows/failing/stream`, {})).text());
    const types = events.map((e) =>
      e.type === 'workflow' ? `workflow:${String(e.event)}` : e.type
    );
    expect(types).toContain('workflow:node_error');
    expect(types).not.toContain('workflow:workflow_completed');
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });
    error.mockRestore();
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

  it('runs a workflow and serializes node results', async () => {
    const { base } = await start(async () => runResult(), { workflows });
    const res = await post(`${base}/workflows/ok/run`, { input: { value: 5 } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.state).toEqual({ value: 6 });
    expect(Object.keys(body.nodeResults)).toEqual(['inc']);
  });
});
