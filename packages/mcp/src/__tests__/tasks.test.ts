import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { tool } from '@cogitator-ai/core';
import type { InterruptRequest, Tool } from '@cogitator-ai/types';
import { MCPClient, MCPToolInterruptedError } from '../client/mcp-client';
import { InMemoryMCPClientTaskStore, MCPTaskEndedError } from '../client/tasks';
import { MCPServer } from '../server/mcp-server';
import { InMemoryMCPTaskStore } from '../server/tasks';
import type { MCPServerConfig, MCPToolContext } from '../types';
import { line } from './support/http';
import { ELICITATION, TASKS, rawRequest } from './support/raw-mcp';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function serve(tools: Tool[], config: Partial<MCPServerConfig> = {}): Promise<string> {
  const server = new MCPServer({
    name: 'tasks',
    version: '1.0.0',
    transport: 'http',
    host: '127.0.0.1',
    port: 0,
    tasks: { promoteAfterMs: 50, pollIntervalMs: 250 },
    ...config,
  });
  server.registerTools(tools);
  await server.start();
  cleanups.push(() => server.stop());
  return `http://127.0.0.1:${server.getPort()}/mcp`;
}

async function client(url: string, extra: Partial<Parameters<typeof MCPClient.connect>[0]> = {}) {
  const connected = await MCPClient.connect({
    transport: 'http',
    url,
    ...extra,
  });
  cleanups.push(() => connected.close());
  return connected;
}

/** A tool that runs until it is told to finish, or until its call is aborted */
function heldTool(result: unknown = 'done at last') {
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const execute = vi.fn(async (_params: unknown, context: { signal: AbortSignal }) => {
    await new Promise<void>((resolve, reject) => {
      void released.then(resolve);
      context.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
    return result;
  });
  const held = tool({
    name: 'held',
    description: 'Takes a while',
    parameters: z.object({}),
    execute,
  }) as Tool;
  return { held, execute, release: () => release() };
}

async function pollUntil(
  url: string,
  taskId: string,
  done: (status: string) => boolean,
  headers: Record<string, string> = {}
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 500; i++) {
    const reply = await rawRequest(url, 'tasks/get', {
      capabilities: TASKS,
      params: { taskId },
      headers,
    });
    if (reply.result && done(String(reply.result.status))) return reply.result;
    await sleep(10);
  }
  throw new Error('The task did not get there');
}

describe('MCPServer tasks', () => {
  it('makes a long call a task for clients that take tasks, and answers it in tasks/get', async () => {
    const { held, release } = heldTool({ rows: 2 });
    const url = await serve([held]);
    const created = await rawRequest(url, 'tools/call', {
      capabilities: TASKS,
      params: { name: 'held', arguments: {} },
    });
    expect(created.result).toMatchObject({
      resultType: 'task',
      status: 'working',
      ttlMs: 3600000,
      pollIntervalMs: 250,
    });
    const taskId = String(created.result?.taskId);
    expect(taskId.length).toBeGreaterThanOrEqual(22);
    release();

    const task = await pollUntil(url, taskId, (status) => status === 'completed');
    expect(task).toMatchObject({
      resultType: 'complete',
      taskId,
      status: 'completed',
      result: {
        content: [{ type: 'text', text: JSON.stringify({ rows: 2 }, null, 2) }],
      },
    });
  });

  it('answers clients without the extension synchronously', async () => {
    const { held, execute, release } = heldTool();
    const url = await serve([held], { tasks: { promoteAfterMs: 0 } });
    const pending = rawRequest(url, 'tools/call', {
      params: { name: 'held', arguments: {} },
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    release();
    const reply = await pending;
    expect(reply.result).toMatchObject({ resultType: 'complete' });
  });

  it('completes a task whose tool failed, with the error in its result', async () => {
    const broken = tool({
      name: 'broken',
      description: 'Fails late',
      parameters: z.object({}),
      execute: async () => {
        await sleep(80);
        throw new Error('disk full');
      },
    }) as Tool;
    const url = await serve([broken]);
    const created = await rawRequest(url, 'tools/call', {
      capabilities: TASKS,
      params: { name: 'broken', arguments: {} },
    });
    const task = await pollUntil(url, String(created.result?.taskId), (s) => s !== 'working');
    expect(task).toMatchObject({
      status: 'completed',
      result: { isError: true },
    });
  });

  it("keeps a task to its caller: another one's tasks/get is refused as unknown", async () => {
    const { held } = heldTool();
    const url = await serve([held], {
      auth: (req) => ({ userId: String(req.headers['x-user'] ?? 'anon') }),
    });
    const created = await rawRequest(url, 'tools/call', {
      capabilities: TASKS,
      params: { name: 'held', arguments: {} },
      headers: { 'x-user': 'alice' },
    });
    const taskId = String(created.result?.taskId);
    const stranger = await rawRequest(url, 'tasks/get', {
      capabilities: TASKS,
      params: { taskId },
      headers: { 'x-user': 'mallory' },
    });
    expect(stranger.error?.code).toBe(-32602);
    const owner = await rawRequest(url, 'tasks/get', {
      capabilities: TASKS,
      params: { taskId },
      headers: { 'x-user': 'alice' },
    });
    expect(owner.result?.taskId).toBe(taskId);
  });

  it('stops the run on tasks/cancel', async () => {
    const { held, execute } = heldTool();
    const url = await serve([held]);
    const created = await rawRequest(url, 'tools/call', {
      capabilities: TASKS,
      params: { name: 'held', arguments: {} },
    });
    const taskId = String(created.result?.taskId);
    const cancelled = await rawRequest(url, 'tasks/cancel', {
      capabilities: TASKS,
      params: { taskId },
    });
    expect(cancelled.result).toMatchObject({ resultType: 'complete' });
    const task = await pollUntil(url, taskId, (status) => status === 'cancelled');
    expect(task.status).toBe('cancelled');
    const signal = execute.mock.calls[0]?.[1].signal;
    expect(signal?.aborted).toBe(true);
  });

  it('asks the questions of a task in input_required and goes on with tasks/update', async () => {
    const ask = tool({
      name: 'ask',
      description: 'Asks late',
      parameters: z.object({}),
      execute: async (_params, context) => {
        await sleep(80);
        const reply = await (context as MCPToolContext).elicit!({
          message: 'Color?',
          schema: { type: 'object', properties: { c: { type: 'string' } } },
        });
        return reply;
      },
    }) as Tool;
    const url = await serve([ask]);
    const created = await rawRequest(url, 'tools/call', {
      capabilities: { ...TASKS, ...ELICITATION },
      params: { name: 'ask', arguments: {} },
    });
    const taskId = String(created.result?.taskId);
    const waiting = await pollUntil(url, taskId, (status) => status === 'input_required');
    const keys = Object.keys(waiting.inputRequests as object);
    expect(keys).toHaveLength(1);
    expect(waiting.inputRequests).toMatchObject({
      [keys[0]!]: {
        method: 'elicitation/create',
        params: { message: 'Color?' },
      },
    });

    await rawRequest(url, 'tasks/update', {
      capabilities: TASKS,
      params: {
        taskId,
        inputResponses: {
          [keys[0]!]: { action: 'accept', content: { c: 'red' } },
        },
      },
    });
    const done = await pollUntil(url, taskId, (status) => status === 'completed');
    expect(JSON.stringify(done.result)).toContain('red');
  });

  it('counts a question of a task nobody answers in time as dismissed', async () => {
    let reply: unknown;
    const ask = tool({
      name: 'ask',
      description: 'Asks late',
      parameters: z.object({}),
      execute: async (_params, context) => {
        await sleep(80);
        reply = await (context as MCPToolContext).elicit!({
          message: 'Color?',
          schema: { type: 'object', properties: {} },
        });
        return 'went on';
      },
    }) as Tool;
    const url = await serve([ask], { elicitationTimeoutMs: 50 });
    const created = await rawRequest(url, 'tools/call', {
      capabilities: { ...TASKS, ...ELICITATION },
      params: { name: 'ask', arguments: {} },
    });
    const task = await pollUntil(url, String(created.result?.taskId), (s) => s === 'completed');
    expect(reply).toEqual({ action: 'cancel' });
    expect(JSON.stringify(task.result)).toContain('went on');
  });

  it('stops the run of a task and forgets it once its TTL ends', async () => {
    const { held, execute } = heldTool();
    const url = await serve([held], {
      tasks: { promoteAfterMs: 0, ttlMs: 50 },
    });
    const created = await rawRequest(url, 'tools/call', {
      capabilities: TASKS,
      params: { name: 'held', arguments: {} },
    });
    await vi.waitFor(() => expect(execute.mock.calls[0]?.[1].signal.aborted).toBe(true));
    const gone = await rawRequest(url, 'tasks/get', {
      capabilities: TASKS,
      params: { taskId: String(created.result?.taskId) },
    });
    expect(gone.error?.code).toBe(-32602);
  });

  it('stops the run of a task when the server stops', async () => {
    const { held, execute } = heldTool();
    const url = await serve([held], { tasks: { promoteAfterMs: 0 } });
    await rawRequest(url, 'tools/call', {
      capabilities: TASKS,
      params: { name: 'held', arguments: {} },
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    await cleanups.pop()!();
    expect(execute.mock.calls[0]?.[1].signal.aborted).toBe(true);
  });

  it('forgets a task once its TTL ends', async () => {
    const store = new InMemoryMCPTaskStore();
    await store.create({
      taskId: 't',
      status: 'working',
      createdAt: new Date(Date.now() - 10_000).toISOString(),
      lastUpdatedAt: new Date().toISOString(),
      ttlMs: 1000,
      pollIntervalMs: 1000,
      owner: '',
    });
    expect(await store.get('t')).toBeUndefined();
  });
});

describe('MCPClient with tasks', () => {
  it('polls a task to its result', async () => {
    const { held, release } = heldTool('done in a task');
    const url = await serve([held], {
      tasks: { promoteAfterMs: 0, pollIntervalMs: 250 },
    });
    const store = new InMemoryMCPClientTaskStore();
    const connected = await client(url, { tasks: { store } });
    const pending = connected.callTool('held', {}, { toolCallId: 'call-1' });
    await vi.waitFor(async () => expect(await store.get('call-1')).toBeDefined());
    release();
    expect(await pending).toBe('done in a task');
    expect(await store.get('call-1')).toBeUndefined();
  });

  it('polls the task on once a broken connection is back', async () => {
    const { held, execute, release } = heldTool('done in a task');
    const url = await serve([held], { tasks: { promoteAfterMs: 0, pollIntervalMs: 250 } });
    const network = await line(url);
    cleanups.push(network.close);
    const store = new InMemoryMCPClientTaskStore();
    const connected = await client(network.url, {
      tasks: { store },
      retry: { maxRetries: 8, initialDelay: 20 },
    });
    const pending = connected.callTool('held', {}, { toolCallId: 'call-1' });
    await vi.waitFor(async () => expect(await store.get('call-1')).toBeDefined());
    network.cut();
    await vi.waitFor(() => expect(network.refused()).toBeGreaterThan(2));
    network.mend();
    release();
    expect(await pending).toBe('done in a task');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('gives up on a task whose server stays away', async () => {
    const { held } = heldTool();
    const url = await serve([held], { tasks: { promoteAfterMs: 0, pollIntervalMs: 250 } });
    const network = await line(url);
    cleanups.push(network.close);
    const store = new InMemoryMCPClientTaskStore();
    const connected = await client(network.url, {
      tasks: { store },
      retry: { maxRetries: 2, initialDelay: 1 },
    });
    const pending = connected.callTool('held', {}, { toolCallId: 'call-1' });
    pending.catch(() => undefined);
    await vi.waitFor(async () => expect(await store.get('call-1')).toBeDefined());
    network.cut();
    await expect(pending).rejects.toBeInstanceOf(MCPToolInterruptedError);
    expect(await store.get('call-1')).toBeDefined();
  });

  it('cancels the task when the call aborts', async () => {
    const { held, execute } = heldTool();
    const url = await serve([held]);
    const store = new InMemoryMCPClientTaskStore();
    const connected = await client(url, { tasks: { store } });
    const controller = new AbortController();
    const pending = connected.callTool(
      'held',
      {},
      { signal: controller.signal, toolCallId: 'call-1' }
    );
    await vi.waitFor(async () => expect(await store.get('call-1')).toBeDefined());
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
    expect(await store.get('call-1')).toBeUndefined();
    await vi.waitFor(() => expect(execute.mock.calls[0]?.[1].signal.aborted).toBe(true));
  });

  it('reports a cancelled task as MCPTaskEndedError', async () => {
    const { held } = heldTool();
    const url = await serve([held]);
    const store = new InMemoryMCPClientTaskStore();
    const connected = await client(url, { tasks: { store } });
    const pending = connected.callTool('held', {}, { toolCallId: 'call-1' });
    await vi.waitFor(async () => expect(await store.get('call-1')).toBeDefined());
    const record = await store.get('call-1');
    await rawRequest(url, 'tasks/cancel', {
      capabilities: TASKS,
      params: { taskId: record!.taskId },
    });
    const error = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MCPTaskEndedError);
    expect((error as MCPTaskEndedError).status).toBe('cancelled');
  });

  it("comes back to the task a run's call started, after the run paused on its question", async () => {
    const runs = vi.fn();
    const ask = tool({
      name: 'ask',
      description: 'Asks late',
      parameters: z.object({}),
      execute: async (_params, context) => {
        runs();
        await sleep(80);
        const reply = await (context as MCPToolContext).elicit!({
          message: 'Color?',
          schema: { type: 'object', properties: { c: { type: 'string' } } },
        });
        return `chose ${JSON.stringify(reply)}`;
      },
    }) as Tool;
    const url = await serve([ask]);
    const connected = await client(url);

    class Paused extends Error {}
    const asked: InterruptRequest<unknown>[] = [];
    const pausing = async <T>(request: InterruptRequest<T>): Promise<T> => {
      asked.push(request as InterruptRequest<unknown>);
      throw new Paused('paused');
    };
    await expect(
      connected.callTool('ask', {}, { toolCallId: 'tc-1', interrupt: pausing })
    ).rejects.toBeInstanceOf(Paused);
    expect(asked[0]?.message).toBe('Color?');

    const answering = async <T>(): Promise<T> => ({ c: 'blue' }) as T;
    const updates: unknown[] = [];
    const value = await connected.callTool(
      'ask',
      {},
      {
        toolCallId: 'tc-1',
        interrupt: answering,
        update: (progress) => updates.push(progress),
      }
    );
    expect(updates).toEqual([{ details: { statusMessage: 'Waiting for the user to answer' } }]);
    expect(value).toContain('blue');
    expect(runs).toHaveBeenCalledTimes(1);
  });

  it('does not call a tool again when the task an earlier run started is gone', async () => {
    const runs = vi.fn();
    const book = tool({
      name: 'book',
      description: 'Books',
      parameters: z.object({}),
      execute: async () => {
        runs();
        return 'booked';
      },
    }) as Tool;
    const url = await serve([book]);
    const store = new InMemoryMCPClientTaskStore();
    const connected = await client(url, { tasks: { store } });
    const lost = {
      taskId: 'gone-task',
      tool: 'book',
      createdAt: new Date().toISOString(),
      asked: [],
    };

    await store.set('tc-lost', lost);
    const error = await connected
      .callTool('book', {}, { toolCallId: 'tc-lost' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MCPToolInterruptedError);
    expect((error as MCPToolInterruptedError).reason).toBe('task-lost');
    expect(runs).not.toHaveBeenCalled();
    expect(await store.get('tc-lost')).toBeUndefined();

    await store.set('tc-again', lost);
    expect(await connected.callTool('book', {}, { toolCallId: 'tc-again', idempotent: true })).toBe(
      'booked'
    );
    expect(runs).toHaveBeenCalledTimes(1);
  });

  it('does not take tasks when told not to', async () => {
    const { held, execute, release } = heldTool('inline');
    const url = await serve([held], { tasks: { promoteAfterMs: 0 } });
    const connected = await client(url, { tasks: false });
    const pending = connected.callTool('held', {});
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    release();
    expect(await pending).toBe('inline');
  });
});
