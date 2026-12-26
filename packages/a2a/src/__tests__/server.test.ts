import { describe, it, expect, vi } from 'vitest';
import { A2AServer } from '../server';
import type { TaskManager } from '../task-manager';
import { InMemoryTaskStore } from '../task-store';
import type { A2ATask, AgentRunResult, CogitatorLike, TaskStore } from '../types';
import { collect, collectEvents, expectResponse, userMessage } from './helpers';
import { echoCogitator, mockAgent, runResult } from './v1-helpers';

type Config = ConstructorParameters<typeof A2AServer>[0];

function newServer(config: Partial<Config> = {}): A2AServer {
  return new A2AServer({
    agents: { helper: mockAgent('helper') },
    cogitator: echoCogitator(),
    ...config,
  });
}

function rpc(method: string, params: unknown, id: string | number = 1) {
  return { jsonrpc: '2.0' as const, method, params, id };
}

function send(text: string, configuration?: Record<string, unknown>) {
  return rpc('message/send', {
    message: userMessage(text),
    ...(configuration && { configuration }),
  });
}

function stream(text: string, extra: Parameters<typeof userMessage>[1] = {}) {
  return rpc('message/stream', { message: userMessage(text, extra) });
}

/** A Cogitator whose run waits until it is released or aborted. */
function waitingCogitator() {
  const signals: AbortSignal[] = [];
  let release!: (result: AgentRunResult) => void;
  const cogitator: CogitatorLike = {
    run: (_agent, { signal }) =>
      new Promise((resolve, reject) => {
        signals.push(signal!);
        release = resolve;
        signal!.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  };
  return { cogitator, signals, release: (output: string) => release(runResult(output)) };
}

describe('A2AServer agents', () => {
  it('needs at least one', () => {
    expect(() => newServer({ agents: {} })).toThrow('at least one agent');
  });

  it('serves the card of the first agent by default and refuses an unknown name', () => {
    const server = newServer({
      agents: { helper: mockAgent('helper'), writer: mockAgent('writer') },
    });

    expect(server.getAgentCard().name).toBe('helper');
    expect(server.getAgentCard('writer').name).toBe('writer');
    expect(server.getAgentCards().map((card) => card.name)).toEqual(['helper', 'writer']);
    expect(() => server.getAgentCard('ghost')).toThrow('Agent not found: ghost');
    expect(() => server.getAgentCard('toString')).toThrow('Agent not found: toString');
  });
});

describe('requests the server refuses', () => {
  it.each<[string, unknown, { code: number; id: unknown; message?: string }]>([
    ['a string', 'not an object', { code: -32600, id: null }],
    ['null', null, { code: -32600, id: null }],
    ['a malformed request', { jsonrpc: '1.0', method: 5, id: 'r1' }, { code: -32600, id: 'r1' }],
    ['a batch', [send('a'), send('b')], { code: -32600, id: null, message: 'Batch' }],
    ['an unknown method', rpc('unknown/method', {}, 'r2'), { code: -32601, id: 'r2' }],
    [
      'a message without role',
      rpc('message/send', { message: { messageId: 'm' } }),
      { code: -32602, id: 1, message: 'message.role' },
    ],
    ['no message', rpc('message/send', {}), { code: -32602, id: 1, message: 'message' }],
    ['a negative historyLength', send('q', { historyLength: -1 }), { code: -32602, id: 1 }],
    [
      'an unknown agent',
      rpc('message/send', { message: userMessage('q'), agentName: 'ghost' }),
      { code: -32602, id: 1, message: 'Agent not found: ghost' },
    ],
    ['an unknown task', rpc('tasks/get', { id: 'nope' }), { code: -32001, id: 1 }],
    ['cancel of an unknown task', rpc('tasks/cancel', { id: 'nope' }), { code: -32001, id: 1 }],
  ])('%s, as a request and as a stream', async (_name, body, { code, id, message = '' }) => {
    const server = newServer();

    const response = expectResponse(await server.handleJsonRpc(body));
    const streamed = await collect(server.handleJsonRpcStream(body));

    expect(response).toMatchObject({ jsonrpc: '2.0', id, error: { code } });
    expect(response.error?.message).toContain(message);
    expect(streamed).toEqual([response]);
  });

  it.each(['message/stream', 'tasks/resubscribe'])(
    'a %s that is not asked for as a stream',
    async (method) => {
      const response = expectResponse(await newServer().handleJsonRpc(rpc(method, {})));
      expect(response.error?.code).toBe(-32004);
    }
  );

  it('never answers a notification, whatever becomes of it', async () => {
    const notification = { jsonrpc: '2.0', method: 'tasks/list', params: {} };
    const secured = newServer({ auth: { type: 'bearer', validate: async () => false } });

    expect(await newServer().handleJsonRpc(notification)).toBeNull();
    expect(await newServer().handleJsonRpc({ ...notification, method: 'x' })).toBeNull();
    expect(await secured.handleJsonRpc(notification)).toBeNull();
    expect(await collect(newServer().handleJsonRpcStream(notification))).toEqual([]);
  });
});

describe('message/stream', () => {
  it('sends the task, its artifacts, then the final status, under the request id', async () => {
    const server = newServer({
      cogitator: { run: async () => runResult('answer', { structured: { ok: true } }) },
    });

    const responses = await collect(server.handleJsonRpcStream({ ...stream('hi'), id: 'req-1' }));
    const events = await collectEvents(server.handleJsonRpcStream(stream('hi')));

    expect(responses.every((r) => r.jsonrpc === '2.0' && r.id === 'req-1')).toBe(true);
    expect(
      events.map((e) => (e.kind === 'status-update' ? [e.status.state, e.final] : e.kind))
    ).toEqual([
      'task',
      ['working', false],
      'artifact-update',
      'artifact-update',
      ['completed', true],
    ]);
  });

  it('ends on input-required without a spurious failure', async () => {
    const events = await collectEvents(newServer().handleJsonRpcStream(stream('please ask')));

    expect(events.at(-1)).toMatchObject({ final: true, status: { state: 'input-required' } });
    expect(events.filter((e) => e.kind === 'status-update')).toHaveLength(2);
  });

  it('answers a method that does not stream with its single response', async () => {
    const responses = await collect(newServer().handleJsonRpcStream(send('Not streaming')));

    expect(responses).toHaveLength(1);
    expect(responses[0].result).toMatchObject({ kind: 'task', status: { state: 'completed' } });
  });

  it('reports a task that cannot be continued and leaks no listeners', async () => {
    const server = newServer();
    const manager = Reflect.get(server, 'taskManager') as TaskManager;
    const baseline = manager.listenerCount('event');

    const responses = await collect(
      server.handleJsonRpcStream(stream('more', { taskId: 'task_missing' }))
    );

    expect(responses).toMatchObject([{ error: { code: -32001 } }]);
    expect(manager.listenerCount('event')).toBe(baseline);
  });

  it('fails instead of hanging when the task store breaks', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const inner = new InMemoryTaskStore();
    const taskStore: TaskStore = {
      create: (task) => inner.create(task),
      get: (id) => inner.get(id),
      list: (filter) => inner.list(filter),
      delete: (id) => inner.delete(id),
      update: async () => {
        throw new Error('store unavailable');
      },
    };

    const responses = await collect(newServer({ taskStore }).handleJsonRpcStream(stream('hi')));

    expect(responses.at(-1)?.error).toEqual({ code: -32603, message: 'Internal error' });
    consoleError.mockRestore();
  });

  it('aborts the run and cancels the task when the client goes away', async () => {
    const { cogitator, signals } = waitingCogitator();
    const server = newServer({ cogitator });
    const controller = new AbortController();
    const responses = server.handleJsonRpcStream(stream('slow'), undefined, controller.signal);
    const { id } = (await responses.next()).value!.result as A2ATask;
    await vi.waitFor(() => expect(signals).toHaveLength(1));

    controller.abort();
    const rest = await collect(responses);

    expect(signals[0].aborted).toBe(true);
    expect(JSON.stringify(rest)).not.toContain('completed');
    const task = expectResponse(await server.handleJsonRpc(rpc('tasks/get', { id }))).result;
    expect(task).toMatchObject({ status: { state: 'canceled' } });
  });

  it('starts no task for a client that is gone already', async () => {
    const taskStore = new InMemoryTaskStore();
    const server = newServer({ taskStore });

    const responses = await collect(
      server.handleJsonRpcStream(stream('hi'), undefined, AbortSignal.abort())
    );

    expect(responses).toEqual([]);
    expect(await taskStore.list()).toEqual([]);
  });

  it('leaves a running task alone when a second message to it is refused', async () => {
    const { cogitator, signals, release } = waitingCogitator();
    const run = vi
      .fn(cogitator.run)
      .mockResolvedValueOnce(runResult('Which one?', { requiresInput: true }));
    const server = newServer({ cogitator: { run } });
    const { id: taskId } = expectResponse(await server.handleJsonRpc(send('a'))).result as A2ATask;

    const running = server.handleJsonRpcStream(stream('b', { taskId }));
    await running.next();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const refused = await collect(server.handleJsonRpcStream(stream('c', { taskId })));

    expect(refused[0].error?.code).toBe(-32600);
    expect(signals[0].aborted).toBe(false);
    release('second');
    expect((await collect(running)).at(-1)?.result).toMatchObject({
      status: { state: 'completed' },
    });
  });
});

describe('tasks/resubscribe', () => {
  it('follows a running task, and a subscriber that leaves does not stop it', async () => {
    const { cogitator, signals, release } = waitingCogitator();
    const server = newServer({ cogitator });
    const { id } = expectResponse(await server.handleJsonRpc(send('slow', { blocking: false })))
      .result as A2ATask;
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const leaving = new AbortController();
    const left = server.handleJsonRpcStream(
      rpc('tasks/resubscribe', { id }),
      undefined,
      leaving.signal
    );
    await left.next();
    const pending = left.next();
    leaving.abort();
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(signals[0].aborted).toBe(false);

    const followed = server.handleJsonRpcStream(rpc('tasks/resubscribe', { id }));
    expect((await followed.next()).value?.result).toMatchObject({
      kind: 'task',
      status: { state: 'working' },
    });
    release('done');
    expect(
      (await collectEvents(followed)).map((e) => (e.kind === 'status-update' ? e.final : e.kind))
    ).toEqual(['artifact-update', true]);
  });
});

describe('message/send configuration', () => {
  it('returns immediately for blocking: false and finishes in the background', async () => {
    const { cogitator, signals, release } = waitingCogitator();
    const server = newServer({ cogitator });

    const task = expectResponse(await server.handleJsonRpc(send('go', { blocking: false })))
      .result as A2ATask;
    expect(task.status.state).toBe('submitted');

    await vi.waitFor(() => expect(signals).toHaveLength(1));
    release('later');
    await vi.waitFor(async () => {
      const current = await server.handleJsonRpc(rpc('tasks/get', { id: task.id }));
      expect(current?.result).toMatchObject({ status: { state: 'completed' } });
    });
  });

  it('applies historyLength and acceptedOutputModes to the answer, not to the task', async () => {
    const server = newServer({
      cogitator: { run: async () => runResult('text', { structured: { a: 1 } }) },
    });

    const task = expectResponse(
      await server.handleJsonRpc(
        send('q', { historyLength: 1, acceptedOutputModes: ['application/json'] })
      )
    ).result as A2ATask;
    const none = expectResponse(
      await server.handleJsonRpc(rpc('tasks/get', { id: task.id, historyLength: 0 }))
    ).result as A2ATask;

    expect(task.history?.map((message) => message.role)).toEqual(['agent']);
    expect(task.artifacts?.map((a) => a.parts[0].kind)).toEqual(['data']);
    expect(none.history).toEqual([]);
    expect(none.artifacts?.map((a) => a.parts[0].kind)).toEqual(['text', 'data']);
  });

  it('refuses a private webhook without creating a task', async () => {
    const taskStore = new InMemoryTaskStore();

    const response = expectResponse(
      await newServer({ taskStore }).handleJsonRpc(
        send('q', { pushNotificationConfig: { url: 'http://127.0.0.2/hook' } })
      )
    );

    expect(response.error).toMatchObject({
      code: -32602,
      message: expect.stringContaining('private/internal'),
    });
    expect(await taskStore.list()).toEqual([]);
  });
});

describe('authentication', () => {
  const bearer = newServer({
    auth: { type: 'bearer', validate: async (token) => token === 'secret' },
  });

  it.each([
    ['Bearer secret', 'secret'],
    [' bearer   secret ', 'secret'],
    ['Basic abc', undefined],
    ['Bearer', undefined],
    [undefined, undefined],
  ])('reads the bearer token of the Authorization header %j', (value, token) => {
    expect(bearer.getAuthToken((name) => (name === 'authorization' ? value : undefined))).toBe(
      token
    );
  });

  it('reads an API key from x-api-key or the configured header', () => {
    const headers: Record<string, string> = {
      'x-api-key': ' k1 ',
      'x-agent-key': 'k2',
      empty: ' ',
    };
    const read = (headerName?: string) =>
      newServer({
        auth: { type: 'apiKey', ...(headerName && { headerName }), validate: async () => true },
      }).getAuthToken((name) => headers[name]);

    expect(read()).toBe('k1');
    expect(read('x-agent-key')).toBe('k2');
    expect(read('empty')).toBeUndefined();
    expect(newServer().getAuthToken((name) => headers[name])).toBeUndefined();
  });

  it('challenges a client only where the scheme has a challenge', () => {
    expect(bearer.authChallenge).toBe('Bearer realm="a2a"');
    expect(
      newServer({ auth: { type: 'apiKey', validate: async () => true } }).authChallenge
    ).toBeUndefined();
  });

  it('refuses missing and invalid credentials, on requests and on streams', async () => {
    const run = vi.fn<CogitatorLike['run']>().mockResolvedValue(runResult('x'));
    const server = newServer({
      cogitator: { run },
      auth: { type: 'bearer', validate: async (token) => token === 'secret' },
    });

    for (const [token, message] of [
      [undefined, 'Unauthorized: Authentication required'],
      ['', 'Unauthorized: Authentication required'],
      ['wrong', 'Unauthorized: Invalid credentials'],
    ]) {
      const refused = { jsonrpc: '2.0', id: 1, error: { code: -32000, message } };
      expect(await server.handleJsonRpc(send('hi'), token)).toEqual(refused);
      expect(await collect(server.handleJsonRpcStream(stream('hi'), token))).toEqual([refused]);
    }
    expect(run).not.toHaveBeenCalled();
    expect((await server.handleJsonRpc(send('hi'), 'secret'))?.error).toBeUndefined();
  });
});
