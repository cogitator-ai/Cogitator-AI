import { describe, it, expect, beforeEach } from 'vitest';
import type { HierarchicalConfig, ToolContext } from '@cogitator-ai/types';
import { createDelegationTools } from '../../tools/delegation';
import { HIERARCHY_SECTION, type HierarchyPolicy } from '../../shared/hierarchy';
import { MockCoordinator } from '../strategies/__mocks__/mock-coordinator';
import { createMockSwarmAgent } from '../strategies/__mocks__/mock-helpers';

const ctx: ToolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

interface TaskRecord {
  id: string;
  status: string;
}

describe('delegation tools', () => {
  let coordinator: MockCoordinator;

  beforeEach(() => {
    coordinator = new MockCoordinator();
    coordinator.addAgent(createMockSwarmAgent('boss', { role: 'supervisor' }));
    coordinator.addAgent(createMockSwarmAgent('coder', { role: 'worker', expertise: ['ts'] }));
    coordinator.addAgent(createMockSwarmAgent('tester', { role: 'worker' }));
    coordinator.setAgentResponse('coder', 'code written');
    coordinator.setAgentResponse('tester', 'tests written');
  });

  const tools = (name = 'boss') => createDelegationTools(coordinator, coordinator.blackboard, name);

  function setPolicy(config: HierarchicalConfig = {}) {
    const policy: HierarchyPolicy = {
      supervisor: 'boss',
      maxDelegationDepth: 3,
      workerCommunication: false,
      routeThrough: 'supervisor',
      visibility: 'full',
      depths: { boss: 0 },
      ...config,
    };
    coordinator.blackboard.write(HIERARCHY_SECTION, policy, 'system');
  }

  const delegate = (worker: string, task: string, from = 'boss') =>
    tools(from).delegateTask.execute({ worker, task }, ctx);

  const tasks = () => coordinator.blackboard.read<TaskRecord[]>('tasks');

  describe('delegate_task', () => {
    it('runs the worker on the task and returns its output and usage', async () => {
      const result = await tools().delegateTask.execute(
        { worker: 'coder', task: 'write code', context: { repo: 'x' }, priority: 'high' },
        ctx
      );

      const [task] = tasks();
      expect(result).toEqual({
        success: true,
        taskId: task.id,
        worker: 'coder',
        output: 'code written',
        usage: { tokens: 150, cost: 0.001, duration: 100 },
      });
      expect(coordinator.getCalls()).toMatchObject([
        {
          agent: 'coder',
          input: 'write code',
          context: {
            repo: 'x',
            delegationContext: { delegatedBy: 'boss', taskId: task.id, priority: 'high' },
          },
        },
      ]);
      expect(task).toMatchObject({
        worker: 'coder',
        task: 'write code',
        status: 'completed',
        delegatedBy: 'boss',
      });
      expect(coordinator.blackboard.read('workerResults')).toEqual({ [task.id]: 'code written' });
    });

    it('names the available workers when the worker is unknown', async () => {
      expect(await delegate('designer', 'draw')).toEqual({
        success: false,
        error: "Worker agent 'designer' not found",
        availableWorkers: ['coder', 'tester'],
      });
    });

    it('tells the supervisor why a worker failed and marks its task', async () => {
      coordinator.setAgentResponse('coder', () => {
        throw new Error('compiler exploded');
      });

      expect(await delegate('coder', 'write code')).toMatchObject({
        success: false,
        worker: 'coder',
        error: 'compiler exploded',
      });
      expect(tasks()).toMatchObject([{ status: 'failed' }]);
    });

    it('runs a worker in the background without waiting for it', async () => {
      let finish: (output: string) => void = () => {};
      coordinator.setAgentResponse('coder', () => new Promise<string>((r) => (finish = r)));
      coordinator.setAgentResponse('tester', async () => {
        throw new Error('no');
      });
      const start = (worker: string) =>
        tools().delegateTask.execute({ worker, task: 'long', waitForCompletion: false }, ctx);

      const first = await start('coder');
      const second = await start('tester');
      expect(first).toMatchObject({ success: true, async: true, worker: 'coder' });
      expect(second).toMatchObject({ success: true, async: true });
      expect(tasks()[0].status).toBe('delegated');

      finish('late code');
      await new Promise((resolve) => setImmediate(resolve));

      expect(tasks().map((t) => t.status)).toEqual(['completed', 'failed']);
      expect(coordinator.blackboard.read('workerResults')).toEqual({
        [first.taskId!]: 'late code',
      });
    });

    it('refuses self-delegation and delegation to the supervisor', async () => {
      setPolicy();

      expect(await delegate('boss', 'loop')).toEqual({
        success: false,
        error: 'You cannot delegate a task to yourself',
      });
      expect(await delegate('boss', 'up', 'coder')).toEqual({
        success: false,
        error: 'Tasks cannot be delegated to the supervisor',
      });
      expect(coordinator.getCalls()).toEqual([]);
    });

    it('stops a chain of delegations at maxDelegationDepth', async () => {
      setPolicy({ maxDelegationDepth: 2 });
      let deepest: unknown;
      coordinator.addAgent(createMockSwarmAgent('helper', { role: 'worker' }));
      coordinator.setAgentResponse('coder', async () => {
        await delegate('tester', 'test it', 'coder');
        return 'code';
      });
      coordinator.setAgentResponse('tester', async () => {
        deepest = await delegate('helper', 'help', 'tester');
        return 'tests';
      });

      await delegate('coder', 'code');

      expect(deepest).toEqual({ success: false, error: 'Maximum delegation depth (2) reached' });
      expect(coordinator.getCalls().map((c) => c.agent)).toEqual(['coder', 'tester']);
      expect(coordinator.blackboard.read<HierarchyPolicy>(HIERARCHY_SECTION).depths).toEqual({
        boss: 0,
        coder: 1,
        tester: 2,
      });
    });

    it.each([
      ['full', 'x'.repeat(600)],
      ['summary', `${'x'.repeat(500)}…`],
      ['none', undefined],
    ] as const)(
      'shows the supervisor worker output with %s visibility',
      async (visibility, seen) => {
        setPolicy({ visibility });
        coordinator.setAgentResponse('coder', 'x'.repeat(600));

        const delegated = await delegate('coder', 'code');
        const revised = await tools().requestRevision.execute(
          { worker: 'coder', feedback: 'again' },
          ctx
        );

        expect(delegated.output).toBe(seen);
        expect(revised.revisedOutput).toBe(seen);
      }
    );
  });

  describe('check_progress', () => {
    it('counts the tasks of the worker by status and shows the last one', async () => {
      await delegate('coder', 'first');
      coordinator.setAgentResponse('coder', () => {
        throw new Error('no');
      });
      await delegate('coder', 'second');
      coordinator.setAgentResponse('coder', 'x'.repeat(600));
      await delegate('coder', 't'.repeat(300));
      await delegate('tester', 'other');

      const progress = await tools().checkProgress.execute({ worker: 'coder' }, ctx);

      expect(progress).toMatchObject({
        found: true,
        worker: 'coder',
        state: 'completed',
        tokenCount: 300,
        tasks: { total: 3, completed: 2, pending: 0, failed: 1, revised: 0 },
        lastTask: { task: 't'.repeat(200), status: 'completed', result: 'x'.repeat(500) },
      });
    });

    it('knows an idle worker and says when there is no such worker', async () => {
      expect(await tools().checkProgress.execute({ worker: 'tester' }, ctx)).toMatchObject({
        found: true,
        state: 'idle',
        tasks: { total: 0 },
        lastTask: null,
      });
      expect(await tools().checkProgress.execute({ worker: 'nobody' }, ctx)).toEqual({
        found: false,
        error: "Worker agent 'nobody' not found",
      });
    });
  });

  describe('request_revision', () => {
    const revise = (args: { worker: string; taskId?: string }) =>
      tools().requestRevision.execute({ feedback: 'add tests', ...args }, ctx);

    it('sends the worker its last task, output and the feedback, and keeps the new output', async () => {
      await delegate('coder', 'old task');
      const { taskId } = await delegate('coder', 'write code');
      coordinator.setAgentResponse('coder', 'better code');

      const result = await revise({ worker: 'coder' });

      expect(result).toEqual({
        success: true,
        taskId,
        worker: 'coder',
        revisedOutput: 'better code',
      });
      const call = coordinator.getLastCallFor('coder');
      for (const part of ['write code', 'code written', 'add tests']) {
        expect(call?.input).toContain(part);
      }
      expect(call?.context?.delegationContext).toEqual({
        delegatedBy: 'boss',
        taskId,
        isRevision: true,
        originalTask: 'write code',
      });
      expect(tasks().map((t) => t.status)).toEqual(['completed', 'revised']);
      expect(coordinator.blackboard.read('workerResults')).toMatchObject({
        [taskId!]: 'better code',
      });
    });

    it('revises the named task', async () => {
      const { taskId } = await delegate('coder', 'old task');
      await delegate('coder', 'new task');

      expect(await revise({ worker: 'coder', taskId })).toMatchObject({ success: true, taskId });
      expect(coordinator.getLastCallFor('coder')?.input).toContain('old task');
    });

    it('marks the task failed when the revision fails', async () => {
      await delegate('coder', 'write code');
      coordinator.setAgentResponse('coder', () => {
        throw new Error('gave up');
      });

      expect(await revise({ worker: 'coder' })).toMatchObject({ success: false, error: 'gave up' });
      expect(tasks()).toMatchObject([{ status: 'failed' }]);
    });

    it.each([
      [{ worker: 'nobody' }, "Worker agent 'nobody' not found"],
      [{ worker: 'boss' }, 'You cannot request a revision from yourself'],
      [{ worker: 'tester' }, 'No previous task found for this worker'],
      [{ worker: 'coder', taskId: 'task_x' }, "Task 'task_x' not found"],
    ])('refuses %o', async (args, error) => {
      await delegate('coder', 'write code');

      expect(await revise(args)).toEqual({ success: false, error });
      expect(coordinator.getCalls()).toHaveLength(1);
    });
  });

  it('list_workers names the workers, with their expertise on request', async () => {
    await delegate('coder', 'write code');

    expect(await tools().listWorkers.execute({}, ctx)).toEqual({
      count: 2,
      workers: [
        { name: 'coder', state: 'completed', tokenCount: 150 },
        { name: 'tester', state: 'idle', tokenCount: 0 },
      ],
    });
    const { workers } = await tools().listWorkers.execute({ includeMetadata: true }, ctx);
    expect(workers).toMatchObject([
      { name: 'coder', expertise: ['ts'], priority: 0 },
      { name: 'tester', expertise: [], priority: 0 },
    ]);
  });
});
