import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CogitatorError, ErrorCode } from '@cogitator-ai/types';
import { TaskManager, type TaskEvent } from '../task-manager';
import type { A2ATask, AgentRunResult } from '../types';
import { messageText } from '../protocol';
import { userMessage } from './helpers';
import { runResult } from './v1-helpers';

describe('TaskManager', () => {
  let manager: TaskManager;
  let events: TaskEvent[];

  beforeEach(() => {
    manager = new TaskManager();
    events = [];
    manager.on('event', (event: TaskEvent) => events.push(event));
  });

  const states = () =>
    events.map((e) => (e.kind === 'status-update' ? [e.status.state, e.final] : e.kind));

  async function run(result: () => Promise<AgentRunResult>, text = 'Go'): Promise<A2ATask> {
    const message = userMessage(text);
    return manager.executeTask(await manager.createTask(message), { run: result }, {}, message);
  }

  it('creates a submitted task that holds the message under the ids of the task', async () => {
    const message = userMessage('Hello');
    const task = await manager.createTask(message);

    expect(task).toMatchObject({
      kind: 'task',
      id: expect.stringMatching(/^task_/),
      contextId: expect.stringMatching(/^ctx_/),
      status: { state: 'submitted' },
      history: [{ ...message, taskId: task.id, contextId: task.contextId }],
    });
    expect((await manager.createTask(message, 'my_ctx')).contextId).toBe('my_ctx');
    expect(await manager.getTask(task.id)).toEqual(task);
  });

  it('runs the agent on the message in the thread of the context', async () => {
    const cogitator = { run: vi.fn(async () => runResult('Done')) };
    const message = userMessage('Do something');
    const task = await manager.createTask(message);

    await manager.executeTask(task, cogitator, { name: 'test' }, message, {
      userId: 'ada',
      timeout: 500,
    });

    expect(cogitator.run).toHaveBeenCalledWith(
      { name: 'test' },
      {
        input: 'Do something',
        threadId: task.contextId,
        userId: 'ada',
        timeout: 500,
        stream: false,
        onToken: undefined,
        signal: expect.any(AbortSignal),
      }
    );
  });

  it('completes the task with the reply and the structured output', async () => {
    const done = await run(async () => runResult('Here is data', { structured: { total: 42 } }));
    const parts = [
      { kind: 'text', text: 'Here is data' },
      { kind: 'data', data: { total: 42 } },
    ];

    expect(done.status).toMatchObject({ state: 'completed', message: { role: 'agent', parts } });
    expect(done.history?.at(-1)).toEqual(done.status.message);
    expect(done.artifacts?.map((artifact) => artifact.parts)).toEqual(parts.map((part) => [part]));
    expect(states()).toEqual([
      ['submitted', false],
      ['working', false],
      'artifact-update',
      'artifact-update',
      ['completed', true],
    ]);
  });

  it.each([[[1, 2]], ['text'], [null]])(
    'leaves out structured output a data part cannot hold: %j',
    async (structured) => {
      const done = await run(async () => runResult('Here', { structured }));

      expect(done.status.message?.parts).toEqual([{ kind: 'text', text: 'Here' }]);
      expect(done.artifacts).toHaveLength(1);
    }
  );

  it('fails the task with the message of a CogitatorError', async () => {
    const failed = await run(async () => {
      throw new CogitatorError({ message: 'LLM failure', code: ErrorCode.LLM_UNAVAILABLE });
    });

    expect(failed.status.state).toBe('failed');
    expect(messageText(failed.status.message)).toBe('LLM failure');
  });

  it('fails the task without the text of an internal error, logging it instead', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const internal = new Error('connect ECONNREFUSED 10.0.0.5:6379');

    const failed = await run(async () => {
      throw internal;
    });

    expect(failed.status.state).toBe('failed');
    expect(messageText(failed.status.message)).toBe('Internal error');
    expect(consoleError).toHaveBeenCalledWith('[a2a] %s:', `Task ${failed.id} failed`, internal);
    consoleError.mockRestore();
  });

  it('cancels a running task: its run is aborted and its answer is not taken', async () => {
    let signal: AbortSignal | undefined;
    const message = userMessage('Long');
    const task = await manager.createTask(message);
    const running = manager.executeTask(
      task,
      {
        run: (_agent, options) =>
          new Promise((_resolve, reject) => {
            signal = options.signal;
            signal?.addEventListener('abort', () => reject(new Error('stopped')));
          }),
      },
      {},
      message
    );
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(manager.isExecuting(task.id)).toBe(true);

    const canceled = await manager.cancelTask(task.id);

    expect(canceled.status.state).toBe('canceled');
    expect(signal?.aborted).toBe(true);
    expect(await running).toMatchObject({ id: task.id, status: { state: 'canceled' } });
    expect((await manager.getTask(task.id)).status.state).toBe('canceled');
    expect(manager.isExecuting(task.id)).toBe(false);
    expect(states().filter(([, final]) => final === true)).toEqual([['canceled', true]]);
  });

  it('cancels only a known task that has not ended', async () => {
    const waiting = await manager.createTask(userMessage('Not started'));
    expect((await manager.cancelTask(waiting.id)).status.state).toBe('canceled');
    await expect(manager.cancelTask(waiting.id)).rejects.toMatchObject({ code: -32002 });

    const done = await run(async () => runResult('Done'));
    await expect(manager.cancelTask(done.id)).rejects.toMatchObject({ code: -32002 });
    expect((await manager.getTask(done.id)).status.state).toBe('completed');

    await expect(manager.cancelTask('nope')).rejects.toMatchObject({ code: -32001 });
    await expect(manager.getTask('nope')).rejects.toMatchObject({ code: -32001 });
  });
});
