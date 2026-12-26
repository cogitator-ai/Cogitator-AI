import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TaskManager, type AdvanceTaskState, type TaskEvent } from '../task-manager';
import type { A2AMessage, A2ATask, CogitatorLike } from '../types';
import { A2AServer } from '../server';
import { expectResponse, userMessage } from './helpers';
import { mockAgent, runResult } from './v1-helpers';

type RunOptions = Parameters<CogitatorLike['run']>[1];

/** A Cogitator that gives these answers in turn, a question first when it ends with `?`. */
function answering(...outputs: string[]) {
  const calls: RunOptions[] = [];
  const cogitator: CogitatorLike = {
    run: async (_agent, options) => {
      calls.push(options);
      const output = outputs[calls.length - 1] ?? 'ok';
      return runResult(output, { requiresInput: output.endsWith('?') });
    },
  };
  return { cogitator, calls };
}

describe('continuing a task', () => {
  let manager: TaskManager;

  beforeEach(() => {
    manager = new TaskManager();
  });

  async function taskIn(state: AdvanceTaskState): Promise<A2ATask> {
    const task = await manager.createTask(userMessage('Hello'));
    return manager.advanceTask(task.id, { state, message: 'What is your name?' });
  }

  it.each(['input-required', 'auth-required'] as const)(
    'takes the answer to a task in %s into its history and sets it working',
    async (state) => {
      const task = await taskIn(state);
      const events: TaskEvent[] = [];
      manager.on('event', (event: TaskEvent) => events.push(event));
      const answer = userMessage('Ada');

      const continued = await manager.continueTask(task.id, answer);

      expect(continued.status).toMatchObject({ state: 'working' });
      expect(continued.status.message).toBeUndefined();
      expect(continued.history).toEqual([
        ...task.history!,
        { ...answer, taskId: task.id, contextId: task.contextId },
      ]);
      expect(events).toEqual([
        {
          kind: 'status-update',
          taskId: task.id,
          contextId: task.contextId,
          status: continued.status,
          final: false,
        },
      ]);
    }
  );

  it.each(['working', 'completed', 'failed', 'rejected'] as const)(
    'refuses a message to a task that is %s',
    async (state) => {
      const task = await taskIn(state);

      await expect(manager.continueTask(task.id, userMessage('More'))).rejects.toMatchObject({
        code: -32600,
        jsonRpcError: { data: { taskId: task.id, state } },
      });
      expect(await manager.getTask(task.id)).toEqual(task);
    }
  );

  it('refuses a message to a task that was only submitted, and to an unknown one', async () => {
    const task = await manager.createTask(userMessage('Hello'));

    await expect(manager.continueTask(task.id, userMessage('More'))).rejects.toMatchObject({
      code: -32600,
    });
    await expect(manager.continueTask('nope', userMessage('Hi'))).rejects.toMatchObject({
      code: -32001,
    });
  });

  it('takes one of two answers sent at once', async () => {
    const task = await taskIn('input-required');

    const results = await Promise.allSettled([
      manager.continueTask(task.id, userMessage('a')),
      manager.continueTask(task.id, userMessage('b')),
    ]);

    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect((await manager.getTask(task.id)).history).toHaveLength(3);
  });
});

describe('what the agent reads', () => {
  it('is every part of the message', async () => {
    const { cogitator, calls } = answering();
    const manager = new TaskManager();
    const message: A2AMessage = {
      kind: 'message',
      messageId: 'm1',
      role: 'user',
      parts: [
        { kind: 'text', text: 'Summarize' },
        { kind: 'text', text: '' },
        { kind: 'data', data: { total: 3 } },
        {
          kind: 'file',
          file: { uri: 'https://x.test/a.pdf', mimeType: 'application/pdf', name: 'a.pdf' },
        },
        { kind: 'file', file: { bytes: 'aGVsbG8=' } },
      ],
    };

    await manager.executeTask(await manager.createTask(message), cogitator, {}, message);

    expect(calls[0].input).toBe(
      [
        'Summarize',
        '```json\n{\n  "total": 3\n}\n```',
        '[file a.pdf (application/pdf): https://x.test/a.pdf]',
        '[file (application/octet-stream): 6 bytes inline]',
      ].join('\n')
    );
  });
});

describe('conversations with A2AServer', () => {
  function connect(cogitator: CogitatorLike) {
    const server = new A2AServer({ agents: { helper: mockAgent('helper') }, cogitator });
    return async (message: A2AMessage) =>
      expectResponse(
        await server.handleJsonRpc({
          jsonrpc: '2.0',
          method: 'message/send',
          params: { message },
          id: 1,
        })
      );
  }

  it('replays the earlier turns of a task and collects the artifacts of every turn', async () => {
    const { cogitator, calls } = answering('Paris. Which detail next?', 'About 2 million.');
    const send = connect(cogitator);

    const first = (await send(userMessage('Capital of France?'))).result as A2ATask;
    expect(first.status.state).toBe('input-required');
    const second = (await send(userMessage('Its population', { taskId: first.id })))
      .result as A2ATask;

    expect(second).toMatchObject({
      id: first.id,
      contextId: first.contextId,
      status: { state: 'completed' },
    });
    expect(second.history?.map((message) => message.role)).toEqual([
      'user',
      'agent',
      'user',
      'agent',
    ]);
    expect(second.artifacts?.map((artifact) => artifact.parts[0])).toEqual([
      { kind: 'text', text: 'Paris. Which detail next?' },
      { kind: 'text', text: 'About 2 million.' },
    ]);
    expect(calls.map(({ input, threadId, loadHistory }) => [input, threadId, loadHistory])).toEqual(
      [
        ['Capital of France?', first.contextId, undefined],
        [
          'Conversation so far:\n\nUser: Capital of France?\n\n' +
            'Agent: Paris. Which detail next?\n\nUser: Its population',
          first.contextId,
          false,
        ],
      ]
    );
  });

  it('refuses a contextId that is not the one of the task', async () => {
    const { cogitator, calls } = answering('Which one?');
    const send = connect(cogitator);
    const first = (await send(userMessage('Hello'))).result as A2ATask;

    const response = await send(userMessage('Ada', { taskId: first.id, contextId: 'other' }));

    expect(response.error?.code).toBe(-32602);
    expect(calls).toHaveLength(1);
  });

  it('carries a conversation on in a new task, the earlier tasks in the order they were made', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    try {
      const { cogitator, calls } = answering('What is your name?', 'Noted', 'Ada from Riga');
      const send = connect(cogitator);
      const contextId = 'my_context';

      const first = (await send(userMessage('Hello', { contextId }))).result as A2ATask;
      vi.setSystemTime(1000);
      await send(userMessage('I live in Riga', { contextId }));
      vi.setSystemTime(2000);
      await send(userMessage('Ada', { taskId: first.id }));
      vi.setSystemTime(3000);
      const last = (await send(userMessage('Who am I', { contextId }))).result as A2ATask;

      expect(last).toMatchObject({ contextId, status: { state: 'completed' } });
      expect(last.id).not.toBe(first.id);
      expect(calls[3]).toMatchObject({ threadId: contextId, loadHistory: false });
      expect(calls[3].input.split('\n\n').filter((line) => line.startsWith('User:'))).toEqual([
        'User: Hello',
        'User: Ada',
        'User: I live in Riga',
        'User: Who am I',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
