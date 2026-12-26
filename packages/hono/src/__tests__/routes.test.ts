import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunOptions } from '@cogitator-ai/types';
import { cogitatorApp } from '../app.js';
import type { CogitatorAppOptions } from '../types.js';

type Cogitator = CogitatorAppOptions['cogitator'];
type Overrides = Partial<CogitatorAppOptions>;

type Agents = NonNullable<Overrides['agents']>;

const lookup = {
  name: 'lookup',
  toJSON: () => ({
    name: 'lookup',
    description: 'Looks things up',
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
  }),
};

function agentWith(config: object) {
  return { name: 'bot', config: { instructions: 'secret system prompt', ...config } };
}

const agents = { bot: agentWith({ tools: [] }) } as unknown as Agents;

function runtimeWith(memory?: object) {
  const run = vi.fn(async (_agent: unknown, _options: RunOptions) => ({
    output: 'done',
    threadId: 'thread-1',
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    toolCalls: [],
    trace: { traceId: 'trace-1', spans: [] },
  }));
  return { run, resume: vi.fn(), memory, getMemory: async () => memory };
}

async function start(runtime: object, overrides: Overrides = {}) {
  const app = cogitatorApp({
    cogitator: runtime as Cogitator,
    ...overrides,
  });
  return async (path: string, init?: RequestInit) => app.request(path, init);
}

function post(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('what the server lists', () => {
  it('is alive', async () => {
    const request = await start(runtimeWith());
    const res = await request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'ok',
      uptime: expect.any(Number),
      timestamp: expect.any(Number),
    });
  });

  it('lists agents with their description and tools, never their instructions', async () => {
    const request = await start(runtimeWith(), {
      agents: {
        plain: agentWith({}),
        helper: agentWith({ description: 'Helps', tools: [lookup] }),
      } as unknown as Agents,
    });
    expect(await (await request('/agents')).json()).toEqual({
      agents: [
        { name: 'plain', tools: [] },
        { name: 'helper', description: 'Helps', tools: ['lookup'] },
      ],
    });
  });

  it('lists a tool two agents share once, with its JSON Schema', async () => {
    const shared = agentWith({ tools: [lookup] });
    const request = await start(runtimeWith(), {
      agents: { plain: agentWith({}), first: shared, second: shared } as unknown as Agents,
    });
    expect(await (await request('/tools')).json()).toEqual({ tools: [lookup.toJSON()] });
  });

  it('lists workflows with their nodes', async () => {
    const nodes = new Map([
      ['first', {}],
      ['last', {}],
    ]);
    const request = await start(runtimeWith(), {
      workflows: {
        flow: { name: 'flow', entryPoint: 'first', nodes },
      } as unknown as Overrides['workflows'],
    });
    expect(await (await request('/workflows')).json()).toEqual({
      workflows: [{ name: 'flow', entryPoint: 'first', nodes: ['first', 'last'] }],
    });
  });

  it('shows the blackboard of a swarm that has one', async () => {
    const swarms = {
      board: { strategy: 'blackboard', blackboard: { enabled: true, sections: { plan: 'v1' } } },
      plain: { strategy: 'round-robin' },
    } as unknown as Overrides['swarms'];
    const request = await start(runtimeWith(), { swarms });

    expect(await (await request('/swarms/board/blackboard')).json()).toEqual({
      sections: { plan: 'v1' },
    });
    const without = await request('/swarms/plain/blackboard');
    expect(without.status).toBe(400);
    expect(await without.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  });
});

describe('names the server does not serve', () => {
  it.each([
    ['/agents/:name/run', { input: 'hi' }],
    ['/agents/:name/stream', { input: 'hi' }],
    ['/agents/:name/resume', { threadId: 't-1' }],
    ['/agents/:name/resume/stream', { threadId: 't-1' }],
    ['/workflows/:name/run', {}],
    ['/workflows/:name/stream', {}],
    ['/swarms/:name/run', { input: 'hi' }],
    ['/swarms/:name/stream', { input: 'hi' }],
    ['/swarms/:name/blackboard', undefined],
  ])('get 404 on %s, inherited object keys included', async (path, body) => {
    const runtime = runtimeWith();
    const request = await start(runtime, { agents });
    for (const name of ['nobody', 'constructor']) {
      const res = await request(path.replace(':name', name), body && post(body));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: { message: expect.stringContaining(name), code: 'NOT_FOUND' },
      });
    }
    expect(runtime.run).not.toHaveBeenCalled();
    expect(runtime.resume).not.toHaveBeenCalled();
  });
});

describe('request bodies', () => {
  it.each([
    '/agents/bot/run',
    '/agents/bot/stream',
    '/agents/bot/resume',
    '/agents/bot/resume/stream',
    '/agents/bot/agui',
    '/workflows/flow/run',
    '/workflows/flow/stream',
    '/workflows/flow/resume',
    '/workflows/flow/resume/stream',
    '/swarms/team/run',
    '/swarms/team/stream',
    '/threads/t1/messages',
  ])('are refused on %s when they are broken, no object, too large or not JSON', async (path) => {
    const addEntry = vi.fn();
    const runtime = runtimeWith({ addEntry });
    const request = await start(runtime, {
      agents,
      workflows: { flow: { name: 'flow', entryPoint: 'a', nodes: new Map() } } as never,
      swarms: { team: { name: 'team', strategy: 'round-robin', agents: [] } } as never,
    });
    const refused: Array<[RequestInit, number, string]> = [
      [post('{"input": '), 400, 'INVALID_INPUT'],
      [post([]), 400, 'INVALID_INPUT'],
      [post({ input: 'x'.repeat(1024 * 1024 + 1) }), 413, 'PAYLOAD_TOO_LARGE'],
      [post({ input: 'hi' }, { 'content-type': 'text/plain' }), 415, 'UNSUPPORTED_MEDIA_TYPE'],
    ];
    for (const [init, status, code] of refused) {
      const res = await request(path, init);
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ error: { code } });
    }
    expect(runtime.run).not.toHaveBeenCalled();
    expect(runtime.resume).not.toHaveBeenCalled();
    expect(addEntry).not.toHaveBeenCalled();
  });
});

describe('callers', () => {
  it('get 401 without the reason when auth throws', async () => {
    const runtime = runtimeWith();
    const request = await start(runtime, {
      agents,
      auth: () => {
        throw new Error('session store at 10.0.0.5 is down');
      },
    });
    const res = await request('/agents/bot/run', post({ input: 'hi' }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } });
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it.each(['/agents/bot/run', '/agents/bot/stream'])(
    'run on %s as the user auth names, whatever the body says',
    async (path) => {
      const runtime = runtimeWith();
      const request = await start(runtime, {
        agents,
        auth: (req) => ({ userId: String(req.req.header('x-user')) }),
      });
      const res = await request(path, post({ input: 'hi', userId: 'admin' }, { 'x-user': 'ada' }));
      await res.text();
      expect(runtime.run).toHaveBeenCalledOnce();
      expect(runtime.run.mock.calls[0]![1].userId).toBe('ada');
    }
  );

  it.each([
    ['run', { input: 'hi' }],
    ['resume', { threadId: 't-1' }],
  ])('get 500 without the reason when their %s fails', async (route, body) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing = () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5:5432'));
    const runtime = { ...runtimeWith(), run: failing, resume: failing };
    const request = await start(runtime, { agents });
    const res = await request(`/agents/bot/${route}`, post(body));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: { message: 'Internal server error', code: 'INTERNAL_ERROR' },
    });
  });

  it.each([
    ['run', { input: 'hi' }],
    ['resume', { threadId: 't-1' }],
  ])('stop their JSON %s when they leave', async (route, body) => {
    let started!: (signal: AbortSignal) => void;
    const running = new Promise<AbortSignal>((resolve) => (started = resolve));
    const held = (options: Pick<RunOptions, 'signal'>) =>
      new Promise((_, reject) => {
        options.signal!.addEventListener('abort', () => reject(new Error('aborted')));
        started(options.signal!);
      });
    const runtime = {
      ...runtimeWith(),
      run: (_agent: unknown, options: RunOptions) => held(options),
      resume: (_agent: unknown, _threadId: string, options: RunOptions) => held(options),
    };
    const request = await start(runtime, { agents });
    const client = new AbortController();
    const answer = request(`/agents/bot/${route}`, {
      ...post(body),
      signal: client.signal,
    }).catch(() => undefined);

    const signal = await running;
    expect(signal.aborted).toBe(false);
    client.abort();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    await answer;
  });
});

describe('thread routes', () => {
  const requests: Array<[string, RequestInit | undefined]> = [
    ['/threads/t1', undefined],
    ['/threads/t1/messages', post({ role: 'user', content: 'hi' })],
    ['/threads/t1', { method: 'DELETE' }],
  ];

  it('answer 503 without a memory', async () => {
    const request = await start(runtimeWith());
    for (const [path, init] of requests) {
      const res = await request(path, init);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: { code: 'UNAVAILABLE' } });
    }
  });

  it.each([
    ['reports a failure', async () => ({ success: false, error: 'ECONNREFUSED 10.0.0.5:5432' })],
    ['throws', () => Promise.reject(new Error('ECONNREFUSED 10.0.0.5:5432'))],
  ])('hide why the memory %s', async (_name, failing) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const request = await start(
      runtimeWith({
        getThread: async () => ({ success: true, data: null }),
        createThread: async () => ({ success: true, data: {} }),
        getEntries: failing,
        addEntry: failing,
        clearThread: failing,
      })
    );
    for (const [path, init] of requests) {
      const res = await request(path, init);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: { message: 'Internal server error', code: 'INTERNAL_ERROR' },
      });
    }
  });

  it('keep the metadata of a message', async () => {
    const addEntry = vi.fn(async () => ({ success: true, data: {} }));
    const request = await start(
      runtimeWith({
        getThread: async () => ({ success: true, data: null }),
        createThread: async () => ({ success: true, data: {} }),
        addEntry,
      })
    );
    const message = { role: 'user', content: 'hi', metadata: { source: 'import' } };
    expect((await request('/threads/t1/messages', post(message))).status).toBe(201);
    expect(addEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 't1',
        message: { role: 'user', content: 'hi' },
        metadata: { source: 'import' },
      })
    );
  });
});

describe('readiness', () => {
  it('follows the memory and never says why it is down, while the server stays alive', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let healthy = true;
    const request = await start(
      runtimeWith({
        healthCheck: async () =>
          healthy ? { success: true } : { success: false, error: 'redis://user:secret@10.0.0.5' },
      })
    );

    const ready = await request('/ready');
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: 'ok', checks: { memory: 'ok' } });

    healthy = false;
    const down = await request('/ready');
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ status: 'error', checks: { memory: 'error' } });
    expect((await request('/health')).status).toBe(200);
    expect(logged).toHaveBeenCalled();
  });
});
