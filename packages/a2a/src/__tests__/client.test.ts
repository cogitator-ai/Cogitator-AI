import { describe, it, expect, afterEach, vi } from 'vitest';
import type { ToolContext } from '@cogitator-ai/types';
import { RUN_TIMEOUT_EXTENSION } from '../extensions';
import { A2AClient } from '../client';
import type { A2AClientConfig, A2AStreamEvent, A2ATask, AgentCard, TaskState } from '../types';

const BASE = 'https://agent.example.com';

const card: AgentCard = {
  protocolVersion: '0.3.0',
  name: 'test-agent',
  url: '/a2a',
  preferredTransport: 'JSONRPC',
  version: '1.0.0',
  description: 'A test agent',
  capabilities: { streaming: true },
  skills: [],
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
};

interface Call {
  url: string;
  headers: Headers;
  body: { method: string; params: Record<string, unknown> } | undefined;
  signal: AbortSignal | null | undefined;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Answers every fetch of the client, and records it. */
function serve(answer: (call: Call) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      url,
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? (JSON.parse(init.body) as Call['body']) : undefined,
      signal: init.signal,
    };
    calls.push(call);
    return answer(call);
  });
  return calls;
}

const result = (value: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result: value });

/** A client that skips the card, whose every request gets this answer. */
function clientOf(answer: (call: Call) => Response | Promise<Response>, config?: A2AClientConfig) {
  const calls = serve(answer);
  return { client: new A2AClient(BASE, { rpcPath: '/a2a', ...config }), calls };
}

const message = (role: 'user' | 'agent', text: string) => ({
  kind: 'message' as const,
  messageId: text,
  role,
  parts: [{ kind: 'text' as const, text }],
});

function taskOf(state: TaskState, extra: Partial<A2ATask> = {}): A2ATask {
  return { kind: 'task', id: 'task_1', contextId: 'c', status: { state }, ...extra };
}

const hello = { role: 'user' as const, parts: [{ kind: 'text' as const, text: 'Hello' }] };

describe('the Agent Card the client reads', () => {
  it('comes once from agent-card.json, and again after a refresh', async () => {
    const calls = serve(() => Response.json(card));
    const client = new A2AClient(`${BASE}//`, { headers: { Authorization: 'Bearer t' } });

    expect(await client.agentCard()).toEqual(card);
    await client.agentCard();
    expect(calls.map((call) => call.url)).toEqual([`${BASE}/.well-known/agent-card.json`]);
    expect(calls[0].headers.get('authorization')).toBe('Bearer t');

    await client.refreshAgentCard();
    expect(calls).toHaveLength(2);
  });

  it('comes from the pre-v0.3 agent.json when there is no agent-card.json', async () => {
    serve(({ url }) =>
      url.endsWith('/agent.json') ? Response.json([card]) : new Response(null, { status: 404 })
    );

    expect((await new A2AClient(BASE).agentCard()).name).toBe('test-agent');
  });

  it('is not looked for elsewhere when the server fails or a path is configured', async () => {
    const failing = serve(() => new Response(null, { status: 503 }));
    await expect(new A2AClient(BASE).agentCard()).rejects.toThrow('HTTP 503');
    expect(failing).toHaveLength(1);

    const missing = serve(() => new Response(null, { status: 404 }));
    const client = new A2AClient(BASE, { agentCardPath: 'custom/card' });
    await expect(client.agentCard()).rejects.toThrow('HTTP 404');
    expect(missing.map((call) => call.url)).toEqual([`${BASE}/custom/card`]);
  });

  it('cannot be an empty list, nor one without an endpoint', async () => {
    serve(() => Response.json([]));
    await expect(new A2AClient(BASE).agentCard()).rejects.toThrow('empty array');

    serve(() => Response.json({ ...card, url: '' }));
    await expect(new A2AClient(BASE).endpoint()).rejects.toThrow('no url');
  });
});

describe('the Agent Card of the agent named by agentName', () => {
  const cards = [card, { ...card, name: 'writer', url: '/writer' }];

  it('is picked from the list of a pre-v0.3 server', async () => {
    const calls = serve(() => Response.json(cards));

    expect(await new A2AClient(BASE, { agentName: 'writer' }).endpoint()).toMatchObject({
      url: `${BASE}/writer`,
    });
    expect(calls).toHaveLength(1);
  });

  it('is asked for under the endpoint of the default card, and must exist', async () => {
    const calls = serve(({ url }) =>
      url === `${BASE}/a2a/my%20writer/.well-known/agent-card.json`
        ? Response.json({ ...card, name: 'my writer' })
        : url === `${BASE}/.well-known/agent-card.json`
          ? Response.json(card)
          : new Response(null, { status: url.includes('broken') ? 500 : 404 })
    );

    expect((await new A2AClient(BASE, { agentName: 'my writer' }).agentCard()).name).toBe(
      'my writer'
    );
    expect(calls).toHaveLength(2);
    await expect(new A2AClient(BASE, { agentName: 'ghost' }).agentCard()).rejects.toMatchObject({
      code: -32602,
      message: 'Agent not found: ghost',
    });
    await expect(new A2AClient(BASE, { agentName: 'broken' }).agentCard()).rejects.toThrow(
      'HTTP 500'
    );
  });

  it('is the tenant of a 1.0 client that skips the card', async () => {
    const calls = serve(() => result({ task: {} }));
    const client = new A2AClient(BASE, {
      rpcPath: 'rpc',
      protocolVersion: '1.0',
      agentName: 'writer',
      extensions: ['https://ext.example/v1'],
    });
    await client.sendMessage(hello, { timeout: 500 }).catch(() => {});
    await client.sendMessage(hello).catch(() => {});

    expect(calls[0].body?.params.tenant).toBe('writer');
    expect(calls.map(({ headers }) => headers.get('a2a-extensions'))).toEqual([
      `https://ext.example/v1, ${RUN_TIMEOUT_EXTENSION}`,
      'https://ext.example/v1',
    ]);

    expect(await client.endpoint()).toEqual({
      protocolVersion: '1.0',
      transport: 'JSONRPC',
      url: `${BASE}/rpc`,
      tenant: 'writer',
    });
  });
});

describe('requests over A2A 0.3', () => {
  it('fail with the reason of a signal that is aborted already', async () => {
    const { client } = clientOf(({ signal }) => {
      signal?.throwIfAborted();
      return result(taskOf('completed'));
    });
    const signal = AbortSignal.abort(new Error('gone already'));

    await expect(client.sendMessage(hello, undefined, { signal })).rejects.toThrow('gone already');
  });

  it('go to the endpoint the card names as a full message', async () => {
    const task = taskOf('completed');
    const calls = serve(({ body }) => (body ? result(task) : Response.json(card)));
    const client = new A2AClient(BASE);

    expect(await client.sendMessage(hello)).toEqual(task);
    await client.sendMessage({ ...hello, messageId: 'my-id' });

    expect(calls[1]).toMatchObject({
      url: `${BASE}/a2a`,
      body: {
        method: 'message/send',
        params: { message: { ...hello, kind: 'message', messageId: expect.any(String) } },
      },
    });
    expect(calls[2].body?.params).toMatchObject({ message: { messageId: 'my-id' } });
  });

  it('go to rpcPath without reading the card', async () => {
    const { client, calls } = clientOf(() => result(taskOf('canceled')));

    expect((await client.cancelTask('task_1')).status.state).toBe('canceled');

    expect(calls).toMatchObject([
      { url: `${BASE}/a2a`, body: { method: 'tasks/cancel', params: { id: 'task_1' } } },
    ]);
  });

  it.each([200, 401])('throw the JSON-RPC error of an HTTP %s answer', async (status) => {
    const error = { code: -32001, message: 'Task not found', data: { taskId: 'x' } };
    const { client } = clientOf(() => Response.json({ jsonrpc: '2.0', id: 1, error }, { status }));

    await expect(client.getTask('x')).rejects.toMatchObject({
      name: 'A2AError',
      jsonRpcError: error,
    });
  });

  it.each(['<html>', '', '"oops"', '{"error":"oops"}', '{"detail":"oops"}'])(
    'report an HTTP error whose body %j is no A2A error by its status',
    async (body) => {
      const { client } = clientOf(
        () => new Response(body, { status: 502, statusText: 'Bad Gateway' })
      );
      const failure = { code: -32603, message: 'Internal error: HTTP 502: Bad Gateway' };

      await expect(client.getTask('x')).rejects.toMatchObject(failure);
      await expect(client.sendMessageStream(hello).next()).rejects.toMatchObject(failure);
    }
  );

  it('read the google.rpc.Status of a REST error, and a code without a message', async () => {
    const { client } = clientOf(() =>
      Response.json({ error: { code: 404, status: 'NOT_FOUND', message: 'gone' } }, { status: 404 })
    );
    await expect(client.getTask('x')).rejects.toMatchObject({ code: -32001, message: 'gone' });

    const { client: terse } = clientOf(() =>
      Response.json({ error: { code: -32050 } }, { status: 418 })
    );
    await expect(terse.getTask('x')).rejects.toMatchObject({ code: -32050, message: 'HTTP 418' });
  });

  it('send the run timeout and the configured extensions', async () => {
    const { client, calls } = clientOf(() => result(taskOf('completed')), {
      extensions: ['https://ext.example/v1'],
    });

    await client.sendMessage(hello, { timeout: 500 });
    await client.getTask('x', 3);
    await client.getTask('x');

    expect(calls[0].body?.params.configuration).toEqual({ timeout: 500 });
    expect(calls[0].headers.get('x-a2a-extensions')).toBe('https://ext.example/v1');
    expect(calls[1].body?.params).toEqual({ id: 'x', historyLength: 3 });
    expect(calls[2].body?.params).toEqual({ id: 'x' });
  });
});

describe('streams', () => {
  const status = (state: TaskState): A2AStreamEvent => ({
    kind: 'status-update',
    taskId: 't1',
    contextId: 'c1',
    status: { state },
    final: state === 'completed' || state === 'failed',
  });
  const chunk: A2AStreamEvent = {
    kind: 'artifact-update',
    taskId: 't1',
    contextId: 'c1',
    artifact: { artifactId: 'a1', parts: [{ kind: 'text', text: 'x' }] },
    lastChunk: false,
  };
  const data = (event: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, result: event });

  function sse() {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c), cancel });
    return {
      response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
      write: (text: string) => controller.enqueue(encoder.encode(text)),
      end: () => controller.close(),
      fail: (error: unknown) => controller.error(error),
      cancel,
    };
  }

  async function read(client: A2AClient): Promise<A2AStreamEvent[]> {
    const events: A2AStreamEvent[] = [];
    for await (const event of client.sendMessageStream(hello)) events.push(event);
    return events;
  }

  it('yield the events of the responses and stop at the final status update', async () => {
    const stream = sse();
    const { client } = clientOf(() => stream.response);
    stream.write(': heartbeat\n\n');
    for (const event of [status('working'), chunk, status('completed'), status('failed')]) {
      stream.write(`data: ${data(event)}\n\n`);
    }

    expect(await read(client)).toEqual([status('working'), chunk, status('completed')]);
    expect(stream.cancel).toHaveBeenCalled();
  });

  it('read frames split anywhere, with any line ending and data over several lines', async () => {
    const stream = sse();
    const { client } = clientOf(() => stream.response);
    const events = read(client);
    const [head, tail] = [data(chunk).slice(0, 1), data(chunk).slice(1)];
    for (const part of [
      `data: ${data(status('working'))}\r`,
      '\n\r',
      `\nevent: message\rdata:${head}\r`,
      `data: ${tail}\r\r`,
      `data: ${data(status('completed'))}\n\n`,
    ]) {
      stream.write(part);
      await new Promise((resolve) => setImmediate(resolve));
    }

    expect(await events).toEqual([status('working'), chunk, status('completed')]);
  });

  it('read a character whose bytes arrive in two chunks', async () => {
    const event = {
      ...chunk,
      artifact: { artifactId: 'a1', parts: [{ kind: 'text', text: '\u00e9' }] },
    };
    const bytes = new TextEncoder().encode(`data: ${data(event)}\n\n`);
    const middle = bytes.indexOf(0xc3) + 1;
    const { client } = clientOf(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes.slice(0, middle));
              controller.enqueue(bytes.slice(middle));
              controller.close();
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }
        )
    );

    expect(await read(client)).toEqual([event]);
  });

  it('skip a frame that is not JSON, and throw the error of one that carries it', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const stream = sse();
    const { client } = clientOf(() => stream.response);
    stream.write(`data: {broken\n\ndata: [DONE]\n\ndata: ${data(chunk)}\n\n`);
    stream.write('data: {"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"boom"}}\n\n');

    const events = client.sendMessageStream(hello);
    expect((await events.next()).value).toEqual(chunk);
    await expect(events.next()).rejects.toMatchObject({ code: -32603, message: 'boom' });
    stderr.mockRestore();
  });

  it('yield the single answer of a server that does not stream', async () => {
    const reply = message('agent', 'direct');
    const { client } = clientOf(() => result(reply));

    expect(await read(client)).toEqual([reply]);
  });

  it('time out by the wait between events, not by the length of the stream', async () => {
    vi.useFakeTimers();
    const stream = sse();
    const { client, calls } = clientOf(() => stream.response, { timeout: 200 });
    const events = client.sendMessageStream(hello);

    for (let i = 0; i < 4; i++) {
      const next = events.next();
      await vi.advanceTimersByTimeAsync(150);
      stream.write(`data: ${data(chunk)}\n\n`);
      expect((await next).value).toEqual(chunk);
    }

    const idle = expect(events.next()).rejects.toThrow('Stream idle for more than 200ms');
    calls[0].signal!.addEventListener('abort', () => stream.fail(calls[0].signal!.reason));
    await vi.advanceTimersByTimeAsync(199);
    expect(calls[0].signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await idle;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('asTool', () => {
  const context = (signal = new AbortController().signal): ToolContext => ({
    agentId: 'a',
    runId: 'r',
    signal,
  });

  async function run(answer: unknown) {
    const { client } = clientOf(() => result(answer));
    return client.asTool().execute({ task: 'x' }, context());
  }

  it('asks the remote agent and counts as an external side effect', async () => {
    const { client, calls } = clientOf(() => result(taskOf('completed')));
    const tool = client.asTool();

    expect(tool).toMatchObject({
      name: 'a2a_remote_agent',
      description: 'Remote A2A agent',
      sideEffects: ['external'],
      timeout: 30000,
    });
    expect(tool.toJSON()).toMatchObject({
      name: 'a2a_remote_agent',
      description: 'Remote A2A agent',
      parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
    });
    await tool.execute({ task: 'Book a flight' }, context());
    expect(calls[0].body?.params).toMatchObject({
      message: { role: 'user', parts: [{ kind: 'text', text: 'Book a flight' }] },
    });
  });

  it.each<[string, Partial<A2ATask>, string]>([
    [
      'the status message',
      {
        status: { state: 'completed', message: message('agent', 'final') },
        history: [message('agent', 'earlier')],
      },
      'final',
    ],
    [
      'the last agent message',
      { history: [message('agent', 'old'), message('agent', 'new'), message('user', 'mine')] },
      'new',
    ],
    ['the only message', { history: [message('agent', 'only')] }, 'only'],
    [
      'the text of the artifacts',
      {
        history: [message('user', 'mine')],
        artifacts: [
          { artifactId: 'a', parts: [{ kind: 'text', text: 'one' }] },
          { artifactId: 'b', parts: [{ kind: 'data', data: {} }] },
          { artifactId: 'c', parts: [{ kind: 'text', text: 'two' }] },
        ],
      },
      'one\ntwo',
    ],
    ['nothing', {}, ''],
  ])('answers with %s', async (_source, extra, output) => {
    expect(await run(taskOf('completed', extra))).toEqual({
      output,
      success: true,
      state: 'completed',
    });
  });

  it('answers with the text of a direct reply', async () => {
    expect(await run(message('agent', 'direct'))).toEqual({ output: 'direct', success: true });
  });

  it('reports the question of a task that waits, with the id to answer it by', async () => {
    const waiting = { history: [message('user', 'Book'), message('agent', 'Which date?')] };

    expect(await run(taskOf('input-required', waiting))).toEqual({
      output: 'Which date?',
      success: false,
      error: 'Remote agent requires more input to continue this task',
      taskId: 'task_1',
      state: 'input-required',
    });
    expect((await run(taskOf('auth-required'))).error).toBe(
      'Remote agent requires authentication to continue this task'
    );
  });

  it('reports the calls a remote task waits on for approval', async () => {
    const approval = {
      toolCallId: 'c1',
      toolName: 'refund',
      arguments: { order: 'A-1' },
      description: 'R',
    };
    const asked = message('agent', 'Let me refund that.');
    const outcome = await run(
      taskOf('input-required', {
        history: [
          {
            ...asked,
            parts: [
              ...asked.parts,
              { kind: 'data', data: { kind: 'tool-approval-request', approvals: [approval] } },
            ],
          },
        ],
      })
    );

    expect(outcome).toMatchObject({
      success: false,
      taskId: 'task_1',
      error: 'Remote agent waits for approval of refund before it continues this task',
      pendingApprovals: [approval],
    });
  });

  it('reports a task that failed and a request that did', async () => {
    const reason = { status: { state: 'failed' as const, message: message('agent', 'No seats') } };
    expect(await run(taskOf('failed', reason))).toMatchObject({
      success: false,
      error: 'No seats',
      state: 'failed',
    });
    expect((await run(taskOf('rejected'))).error).toBe('Remote task ended in state: rejected');

    const { client } = clientOf(() => new Response(null, { status: 500, statusText: 'Down' }));
    expect(await client.asTool().execute({ task: 'x' }, context())).toEqual({
      output: '',
      success: false,
      error: 'Internal error: HTTP 500: Down',
    });
  });

  it('cancels the request when the run is aborted', async () => {
    const { client, calls } = clientOf(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason as Error));
        })
    );
    const controller = new AbortController();

    const pending = client.asTool().execute({ task: 'x' }, context(controller.signal));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    controller.abort(new Error('run stopped'));

    expect(await pending).toEqual({ output: '', success: false, error: 'run stopped' });
  });

  it.each([
    ['test-agent', 'test-agent'],
    ['Research Agent v2.1', 'Research_Agent_v2_1'],
    ['3D Printer', '_3D_Printer'],
    [`Agent ${'x'.repeat(80)}`, expect.stringMatching(/^Agent_x{49}_[0-9a-f]{8}$/)],
  ])('names the tool of the card %j so that providers accept it', (name, toolName) => {
    const tool = new A2AClient(BASE).asToolFromCard({ ...card, name });

    expect(tool.name).toEqual(toolName);
    expect(tool.description).toBe('A test agent');
  });

  it('keeps an explicit name and description over those of the card', () => {
    const options = { name: 'researcher', description: 'Finds things', timeout: 5 };

    expect(new A2AClient(BASE).asToolFromCard(card, options)).toMatchObject(options);
  });
});
