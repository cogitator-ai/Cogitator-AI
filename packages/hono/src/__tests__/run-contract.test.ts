import { describe, it, expect, vi, afterEach, beforeEach, onTestFinished } from 'vitest';
import { parseSseFrames } from '@cogitator-ai/server-shared';
import { WorkflowBuilder } from '@cogitator-ai/workflows';
import { cogitatorApp } from '../app.js';
import { createClientState, handleWebSocketMessage } from '../websocket/handler.js';
import type { CogitatorAppOptions, CogitatorContext } from '../types.js';

interface SwarmHooks {
  onAgentStart: (agent: string) => void;
  onAgentComplete: (agent: string, result: { output: string }) => void;
  onAgentError: (agent: string, error: Error) => void;
  onMessage: (message: object) => void;
  onEvent: (event: { type: string; data: unknown }) => void;
}

const swarms = vi.hoisted(() => ({
  instances: [] as Array<{ close: () => Promise<void>; abort: () => void }>,
  fail: false,
  hold: false,
  act: undefined as ((hooks: SwarmHooks) => void) | undefined,
}));

vi.mock('@cogitator-ai/swarms', () => ({
  Swarm: class {
    id = 'swarm_1';
    name = 'team';
    strategyType = 'round-robin';
    run = vi.fn(async (options: SwarmHooks) => {
      swarms.act?.(options);
      if (swarms.hold) {
        await new Promise((_, reject) => {
          this.abort.mockImplementation(() => reject(new Error('aborted')));
        });
      }
      if (swarms.fail) throw new Error('swarm failed');
      return {
        output: 'swarm-out',
        agentResults: new Map([
          ['writer', { output: 'draft', usage: { totalTokens: 3 }, messages: ['secret prompt'] }],
        ]),
      };
    });
    abort = vi.fn();
    close = vi.fn(async () => undefined);
    getResourceUsage = () => ({
      totalTokens: 0,
      totalCost: 0,
      elapsedTime: 0,
      agentUsage: new Map(),
    });
    constructor() {
      swarms.instances.push(this);
    }
  },
}));

function runResult(usage: Record<string, number> = {}) {
  return {
    output: 'done',
    threadId: 'thread-1',
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, cost: 0, duration: 1, ...usage },
    toolCalls: [],
    trace: { traceId: 'trace-1', spans: [] },
  };
}

function buildApp(
  run = vi.fn().mockResolvedValue(runResult()),
  options: Partial<CogitatorAppOptions> = {}
) {
  const app = cogitatorApp({
    cogitator: { run } as unknown as CogitatorAppOptions['cogitator'],
    agents: { bot: { config: { instructions: 'x', tools: [] } } as never },
    swarms: { team: { strategy: 'round-robin' } as never },
    ...options,
  });
  return { app, run };
}

function post(body: unknown): RequestInit {
  return {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  };
}

describe('blank input', () => {
  it('is refused over the WebSocket too', async () => {
    const run = vi.fn();
    const sent: string[] = [];
    const ctx: CogitatorContext = {
      runtime: { run } as unknown as CogitatorContext['runtime'],
      agents: { bot: { config: { instructions: 'x', tools: [] } } as never },
      workflows: {},
      swarms: {},
    };
    await handleWebSocketMessage(
      { send: (data: string) => sent.push(data), readyState: 1 },
      JSON.stringify({
        type: 'run',
        id: 'r1',
        payload: { type: 'agent', name: 'bot', input: '  ' },
      }),
      ctx,
      createClientState()
    );
    expect(sent.map((message) => JSON.parse(message).error)).toEqual([
      'Invalid run payload: Field "input" must not be blank',
    ]);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('SSE heartbeat', () => {
  function slowRun(ms: number) {
    return vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(runResult()), ms)));
  }

  function afterHeartbeats(intervalMs: number, beats: number): Promise<void> {
    const realSetInterval = globalThis.setInterval;
    let ticks = 0;
    return new Promise((resolve) => {
      const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation((callback, ms, ...args) =>
        ms === intervalMs
          ? realSetInterval(() => {
              callback(...args);
              if (++ticks === beats) resolve();
            }, ms)
          : realSetInterval(callback, ms, ...args)
      );
      onTestFinished(() => spy.mockRestore());
    });
  }

  it('writes comments while a run is silent, so idle timeouts do not cut the stream', async () => {
    const heartbeats = afterHeartbeats(20, 3);
    const run = vi.fn(async () => {
      await heartbeats;
      return runResult();
    });
    const { app } = buildApp(run, { sseHeartbeatMs: 20 });
    const res = await app.request('/agents/bot/stream', post({ input: 'hi' }));
    const text = await res.text();
    expect(text.match(/^: keep-alive$/gm)?.length).toBeGreaterThanOrEqual(3);
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('writes none when turned off', async () => {
    const { app } = buildApp(slowRun(60), { sseHeartbeatMs: 0 });
    const res = await app.request('/agents/bot/stream', post({ input: 'hi' }));
    expect(await res.text()).not.toContain(': keep-alive');
  });

  it('refuses an invalid interval when the app is built', () => {
    expect(() => buildApp(undefined, { sseHeartbeatMs: -1 })).toThrow(RangeError);
  });
});

describe('Bun idle timeout', () => {
  function bunServer() {
    return { timeout: vi.fn(), requestIP: vi.fn(), upgrade: vi.fn() };
  }

  it.each(['/agents/bot/run', '/swarms/team/run'])(
    'is lifted for the JSON run on %s',
    async (path) => {
      const server = bunServer();
      const { app } = buildApp();
      const res = await app.request(path, post({ input: 'hi' }), server);
      expect(res.status).toBe(200);
      expect(server.timeout).toHaveBeenCalledWith(expect.any(Request), 0);
    }
  );

  it('is found under env.server as well', async () => {
    const server = bunServer();
    const { app } = buildApp();
    await app.request('/agents/bot/run', post({ input: 'hi' }), { server });
    expect(server.timeout).toHaveBeenCalledWith(expect.any(Request), 0);
  });

  it('is left alone for a refused request', async () => {
    const server = bunServer();
    const { app } = buildApp();
    await app.request('/agents/bot/run', post({ input: ' ' }), server);
    expect(server.timeout).not.toHaveBeenCalled();
  });

  it('does nothing outside Bun', async () => {
    const { app } = buildApp();
    const res = await app.request('/agents/bot/run', post({ input: 'hi' }), {
      incoming: {},
      outgoing: {},
    });
    expect(res.status).toBe(200);
  });
});

describe('swarm resources', () => {
  beforeEach(() => {
    swarms.instances.length = 0;
    swarms.fail = false;
  });

  it.each(['/swarms/team/run', '/swarms/team/stream'])(
    'closes the swarm a request built once %s is done',
    async (path) => {
      const { app } = buildApp();
      await (await app.request(path, post({ input: 'go' }))).text();
      expect(swarms.instances).toHaveLength(1);
      expect(swarms.instances[0].close).toHaveBeenCalledOnce();
    }
  );

  it('closes the swarm of a run that fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    swarms.fail = true;
    const { app } = buildApp();
    const res = await app.request('/swarms/team/run', post({ input: 'go' }));
    expect(res.status).toBe(500);
    expect(swarms.instances[0].close).toHaveBeenCalledOnce();
  });
});

function send(
  app: ReturnType<typeof buildApp>['app'],
  path: string,
  body: unknown,
  signal?: AbortSignal
) {
  return app.request(path, { ...post(body), ...(signal && { signal }) });
}

describe('swarm requests', () => {
  beforeEach(() => {
    swarms.instances.length = 0;
  });

  afterEach(() => {
    swarms.act = undefined;
    swarms.fail = false;
    vi.restoreAllMocks();
  });

  it.each(['/swarms/team/run', '/swarms/team/stream'])(
    'are refused on %s for a thread authorizeThread keeps the caller from',
    async (path) => {
      const { app } = buildApp(undefined, {
        authorizeThread: (_auth, threadId) => threadId !== 'private',
      });
      const res = await send(app, path, { input: 'go', threadId: 'private' });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'THREAD_FORBIDDEN' } });
      expect(swarms.instances).toHaveLength(0);
    }
  );

  it('are answered with the output of the swarm and of each agent, nothing else of them', async () => {
    const run = await send(buildApp().app, '/swarms/team/run', { input: 'go' });
    expect(run.status).toBe(200);
    const answer = await run.json();
    expect(answer).toMatchObject({ swarmId: 'swarm_1', swarmName: 'team', output: 'swarm-out' });
    expect(answer.agentResults).toEqual({
      writer: { output: 'draft', usage: { totalTokens: 3 } },
    });

    const stream = await send(buildApp().app, '/swarms/team/stream', { input: 'go' });
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const body = await stream.text();
    expect(parseSseFrames(body).map((frame) => frame.event)).toMatchObject([
      { type: 'start' },
      { type: 'swarm', event: 'swarm_completed', data: { output: 'swarm-out' } },
      { type: 'finish' },
    ]);
    expect(body.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it('stream what the agents do, and never why one or the swarm failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    swarms.fail = true;
    swarms.act = (hooks) => {
      hooks.onAgentStart('writer');
      hooks.onMessage({ from: 'writer', content: 'draft' });
      hooks.onEvent({ type: 'round:end', data: { round: 1 } });
      hooks.onAgentComplete('writer', { output: 'text' });
      hooks.onAgentError('critic', new Error('connect ECONNREFUSED 10.0.0.5:5432'));
    };
    const res = await send(buildApp().app, '/swarms/team/stream', { input: 'go' });
    const events = parseSseFrames(await res.text()).map((frame) => frame.event as object);

    const swarm = (event: string, data: object) => ({
      type: 'swarm',
      event,
      data: expect.objectContaining(data),
    });
    expect(events).toEqual([
      expect.objectContaining({ type: 'start' }),
      swarm('agent_start', { agentName: 'writer' }),
      swarm('message', { from: 'writer', content: 'draft' }),
      swarm('round:end', { round: 1 }),
      swarm('agent_complete', { agentName: 'writer', output: 'text' }),
      swarm('agent_error', { agentName: 'critic', error: 'Internal server error' }),
      { type: 'error', message: 'Internal server error', code: 'INTERNAL_ERROR' },
    ]);
  });
});

describe('clients that leave', () => {
  beforeEach(() => {
    swarms.instances.length = 0;
    swarms.hold = true;
  });

  afterEach(() => {
    swarms.hold = false;
  });

  it.each([
    '/swarms/team/run',
    '/swarms/team/stream',
    '/workflows/flow/run',
    '/workflows/flow/stream',
  ])('stop the work of %s', async (path) => {
    let signal: AbortSignal | undefined;
    const flow = new WorkflowBuilder('flow')
      .initialState({})
      .addNode('wait', async (ctx) => {
        const held = (ctx as typeof ctx & { signal: AbortSignal }).signal;
        signal = held;
        await new Promise((resolve) => held.addEventListener('abort', resolve));
        return {};
      })
      .build();
    const { app } = buildApp(undefined, { workflows: { flow } as never });
    const client = new AbortController();
    const body = path.startsWith('/swarms') ? { input: 'go' } : {};
    const answer = Promise.resolve(send(app, path, body, client.signal)).catch(() => undefined);

    await vi.waitFor(() => expect(swarms.instances.length > 0 || signal !== undefined).toBe(true));
    const stopped = () =>
      signal?.aborted ?? vi.mocked(swarms.instances[0].abort).mock.calls.length > 0;
    expect(stopped()).toBe(false);
    client.abort();
    await vi.waitFor(() => expect(stopped()).toBe(true));
    await answer;
  });
});
