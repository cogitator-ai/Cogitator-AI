import { describe, it, expect } from 'vitest';
import { A2AError } from '../errors';
import {
  decodePageToken,
  encodePageToken,
  paginatePushConfigs,
  paginateTasks,
} from '../list-tasks';
import { InMemoryTaskStore } from '../task-store';
import { A2AServer } from '../server';
import type { A2ATask, TaskState } from '../types';
import { expectResponse } from './helpers';
import { echoCogitator, mockAgent } from './v1-helpers';

function taskAt(id: string, time: string, state: TaskState = 'completed'): A2ATask {
  return { kind: 'task', id, contextId: 'ctx', status: { state, timestamp: time } };
}

const SAME = '2026-10-28T10:00:00.000Z';

describe('keyset cursor of ListTasks', () => {
  it('encodes the cursor as base64url of { v, t, id }', () => {
    const token = encodePageToken(taskAt('task_a', SAME));
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))).toEqual({
      v: 1,
      t: Date.parse(SAME),
      id: 'task_a',
    });
    expect(decodePageToken(token)).toEqual({ t: Date.parse(SAME), id: 'task_a' });
  });

  it('refuses a token it did not issue, naming pageToken', () => {
    for (const token of ['not base64!', Buffer.from('{"v":2}').toString('base64url'), 'eyJ']) {
      try {
        decodePageToken(token);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(A2AError);
        expect((error as A2AError).code).toBe(-32602);
        expect((error as A2AError).fieldViolations?.[0].field).toBe('pageToken');
      }
    }
  });

  it('pages newest first, ties broken by id, without repeats or gaps', () => {
    const tasks = [
      taskAt('task_c', SAME),
      taskAt('task_a', SAME),
      taskAt('task_new', '2026-10-28T11:00:00.000Z'),
      taskAt('task_b', SAME),
      taskAt('task_old', '2026-10-28T09:00:00.000Z'),
    ];
    const seen: string[] = [];
    let pageToken: string | undefined;
    do {
      const page = paginateTasks(tasks, { pageSize: 2, ...(pageToken && { pageToken }) });
      expect(page.totalSize).toBe(5);
      expect(page.pageSize).toBe(2);
      seen.push(...page.tasks.map((task) => task.id));
      pageToken = page.nextPageToken || undefined;
    } while (pageToken);
    expect(seen).toEqual(['task_new', 'task_c', 'task_b', 'task_a', 'task_old']);
  });

  it('resumes after the cursor even when tasks arrive between pages', () => {
    const tasks = [taskAt('task_1', SAME), taskAt('task_2', '2026-10-28T09:00:00.000Z')];
    const first = paginateTasks(tasks, { pageSize: 1 });
    const later = [...tasks, taskAt('task_0', '2026-10-28T12:00:00.000Z')];
    const second = paginateTasks(later, { pageSize: 1, pageToken: first.nextPageToken });
    expect(second.tasks.map((task) => task.id)).toEqual(['task_2']);
    expect(second.nextPageToken).toBe('');
  });

  it('filters by statusTimestampAfter, strictly after', () => {
    const tasks = [taskAt('task_1', SAME), taskAt('task_2', '2026-10-28T11:00:00.000Z')];
    expect(paginateTasks(tasks, { statusTimestampAfter: SAME }).tasks.map((t) => t.id)).toEqual([
      'task_2',
    ]);
  });

  it('keeps the insertion order of the stores for equal times, the cursor its total order', async () => {
    const tasks = [taskAt('task_a', SAME), taskAt('task_c', SAME), taskAt('task_b', SAME)];
    const store = new InMemoryTaskStore();
    for (const task of tasks) await store.create(task);
    expect((await store.list()).map((task) => task.id)).toEqual(['task_a', 'task_c', 'task_b']);
    expect(paginateTasks(await store.list(), {}).tasks.map((task) => task.id)).toEqual([
      'task_c',
      'task_b',
      'task_a',
    ]);
  });
});

describe('keyset cursor of push notification configs', () => {
  const configs = ['c', 'a', 'd', 'b'].map((id) => ({ id }));

  it('pages by id, and goes on after the last id of a page that is gone', () => {
    const first = paginatePushConfigs(configs, { pageSize: 2 });
    expect(first.configs).toEqual([{ id: 'a' }, { id: 'b' }]);

    const left = configs.filter(({ id }) => id !== 'b');
    expect(paginatePushConfigs(left, { pageSize: 2, pageToken: first.nextPageToken })).toEqual({
      configs: [{ id: 'c' }, { id: 'd' }],
      nextPageToken: '',
    });
    expect(paginatePushConfigs(configs, { pageSize: 4 }).nextPageToken).toBe('');
  });

  it('refuses a page token with anything after it', () => {
    const pageToken = `${Buffer.from(JSON.stringify({ v: 1, c: 'a' })).toString('base64url')}!`;

    expect(() => paginatePushConfigs(configs, { pageToken })).toThrow(/pageToken/);
  });
});

describe('ListTasks of the server', () => {
  function server() {
    return new A2AServer({ agents: { helper: mockAgent('helper') }, cogitator: echoCogitator() });
  }

  async function call(target: A2AServer, params: unknown) {
    return expectResponse(
      await target.handleJsonRpc(
        { jsonrpc: '2.0', id: 1, method: 'ListTasks', params },
        undefined,
        { protocolVersion: '1.0' }
      )
    );
  }

  it('refuses a page size outside 1 to 100, naming pageSize', async () => {
    for (const pageSize of [0, 101, -1]) {
      const response = await call(server(), { pageSize });
      expect(response.error?.code).toBe(-32602);
      expect(response.error?.data).toContainEqual({
        '@type': 'type.googleapis.com/google.rpc.BadRequest',
        fieldViolations: [{ field: 'pageSize', description: 'must be between 1 and 100' }],
      });
    }
  });

  it('refuses an invalid state and an invalid timestamp', async () => {
    expect((await call(server(), { status: 'TASK_STATE_RUNNING' })).error?.code).toBe(-32602);
    expect((await call(server(), { statusTimestampAfter: 'yesterday' })).error?.code).toBe(-32602);
  });

  it('filters by state and context, and applies historyLength', async () => {
    const target = server();
    const send = async (text: string, contextId?: string) =>
      expectResponse(
        await target.handleJsonRpc(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'SendMessage',
            params: {
              message: {
                messageId: text,
                role: 'ROLE_USER',
                parts: [{ text }],
                ...(contextId && { contextId }),
              },
            },
          },
          undefined,
          { protocolVersion: '1.0' }
        )
      );
    await send('one', 'ctx-one');
    await send('please ask');
    const waiting = (await call(target, { status: 'TASK_STATE_INPUT_REQUIRED' })).result as {
      tasks: { status: { state: string } }[];
    };
    expect(waiting.tasks.map((task) => task.status.state)).toEqual(['TASK_STATE_INPUT_REQUIRED']);
    const inContext = (await call(target, { contextId: 'ctx-one', historyLength: 0 })).result as {
      tasks: Record<string, unknown>[];
      totalSize: number;
    };
    expect(inContext.totalSize).toBe(1);
    expect(inContext.tasks[0]).not.toHaveProperty('history');
    expect(inContext.tasks[0]).not.toHaveProperty('artifacts');
  });
});

describe('tasks/list of A2A 0.3', () => {
  async function call(tasks: A2ATask[], params: unknown) {
    const taskStore = new InMemoryTaskStore();
    for (const task of tasks) await taskStore.create(task);
    const target = new A2AServer({
      agents: { helper: mockAgent('helper') },
      cogitator: echoCogitator(),
      taskStore,
    });
    return expectResponse(
      await target.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tasks/list', params })
    );
  }

  it('filters the tasks, newest first, then takes limit of them after offset', async () => {
    const tasks = [
      taskAt('old', '2026-01-01T00:00:00.000Z'),
      taskAt('new', '2026-01-04T00:00:00.000Z'),
      taskAt('mid', '2026-01-03T00:00:00.000Z', 'failed'),
      { ...taskAt('elsewhere', '2026-01-02T00:00:00.000Z'), contextId: 'other' },
    ];
    const list = async (params: unknown) =>
      ((await call(tasks, params)).result as { tasks: A2ATask[] }).tasks.map((task) => task.id);

    expect(await list({})).toEqual(['new', 'mid', 'elsewhere', 'old']);
    expect(await list({ offset: 1, limit: 2 })).toEqual(['mid', 'elsewhere']);
    expect(await list({ contextId: 'ctx' })).toEqual(['new', 'mid', 'old']);
    expect(await list({ state: 'failed' })).toEqual(['mid']);
  });

  it('answers at most 1000 tasks', async () => {
    const tasks = Array.from({ length: 1001 }, (_, i) => taskAt(`task_${i}`, SAME));
    const { result } = await call(tasks, { limit: 5000 });

    expect((result as { tasks: A2ATask[] }).tasks).toHaveLength(1000);
  });

  it.each([{ limit: -5 }, { offset: 1.5 }, { state: 'done' }])('refuses %j', async (params) => {
    expect((await call([], params)).error?.code).toBe(-32602);
  });
});
