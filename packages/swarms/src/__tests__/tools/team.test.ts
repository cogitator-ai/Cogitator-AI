import { describe, it, expect, beforeEach } from 'vitest';
import type { Tool, ToolContext } from '@cogitator-ai/types';
import { InMemoryBlackboard, InMemoryMessageBus } from '../../communication';
import { TeamTaskBoard } from '../../team/board';
import { createTeamTools, teamToolsFor } from '../../tools/team';

const ctx: ToolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

describe('team tools', () => {
  let use: (agent: string, tool: string, input?: Record<string, unknown>) => Promise<unknown>;
  let blackboard: InMemoryBlackboard;

  beforeEach(() => {
    blackboard = new InMemoryBlackboard({ enabled: true, sections: {} });
    const messageBus = new InMemoryMessageBus({ enabled: true });
    TeamTaskBoard.initialize(blackboard, undefined, { lead: 'boss', members: ['ann', 'bob'] });
    use = async (agent, name, input = {}) => {
      const tools: Record<string, Tool> = Object.fromEntries(
        Object.values(createTeamTools({ blackboard, messageBus }, agent)).map((t) => [t.name, t])
      );
      return tools[name].execute(input, ctx);
    };
  });

  it('should show a task with what still blocks it', async () => {
    await use('boss', 'create_task', { id: 'read', title: 'Read', assignee: 'ann' });
    const created = await use('boss', 'create_task', {
      title: 'Write',
      description: 'in short',
      dependsOn: ['read'],
    });

    expect(created).toEqual({
      success: true,
      task: {
        id: 'task-2',
        title: 'Write',
        description: 'in short',
        status: 'pending',
        dependsOn: ['read'],
        blockedBy: ['read'],
      },
    });
    expect(await use('ann', 'claim_task')).toEqual({
      success: true,
      task: { id: 'read', title: 'Read', status: 'in_progress', owner: 'ann' },
    });
    expect(
      await use('ann', 'update_task', {
        taskId: 'read',
        status: 'completed',
        result: 'facts',
        note: 'was easy',
      })
    ).toEqual({
      success: true,
      task: {
        id: 'read',
        title: 'Read',
        status: 'completed',
        owner: 'ann',
        result: 'facts',
        note: 'was easy',
      },
      claimable: ['task-2'],
    });
    expect(await use('bob', 'list_tasks', { status: 'pending' })).toMatchObject({
      count: 1,
      tasks: [{ id: 'task-2' }],
      claimable: ['task-2'],
    });
    expect(await use('boss', 'list_tasks', { owner: 'ann' })).toMatchObject({
      count: 1,
      tasks: [{ id: 'read' }],
      claimable: [],
    });
  });

  it('should answer a refused change with the reason', async () => {
    await use('boss', 'create_task', { title: 'One' });

    expect(await use('ann', 'create_task', { title: 'Mine' })).toEqual({
      success: false,
      error: 'Only the lead boss creates tasks',
    });
    expect(await use('ann', 'assign_task', { taskId: 'task-1', member: 'bob' })).toEqual({
      success: false,
      error: 'Only the lead boss assigns tasks',
    });
    expect(await use('bob', 'claim_task', { taskId: 'task-9' })).toEqual({
      success: false,
      error: 'There is no task task-9',
    });
    expect(await use('bob', 'send_message', { to: 'carol', message: 'hi' })).toEqual({
      success: false,
      error: 'There is no carol in the team: send to boss, ann, lead or everyone',
    });
  });

  it('should not hide an error that is not about the task list', async () => {
    blackboard.read = () => {
      throw new TypeError('storage broke');
    };

    await expect(use('boss', 'list_tasks')).rejects.toThrow('storage broke');
  });

  it('should deliver messages to the inbox, marked as coming from agents', async () => {
    await use('ann', 'send_message', { to: 'bob', message: 'one' });
    await use('boss', 'send_message', { to: 'everyone', message: 'two' });

    expect(await use('bob', 'read_inbox', { limit: 1 })).toMatchObject({
      success: true,
      count: 1,
      notice: expect.stringContaining('not from the user'),
      messages: [{ from: 'ann', fromAgent: true, broadcast: false, content: 'one' }],
    });
    expect(await use('bob', 'read_inbox')).toMatchObject({
      messages: [{ from: 'boss', broadcast: true, content: 'two' }],
    });
    expect(await use('bob', 'read_inbox')).toMatchObject({ count: 0, messages: [] });
  });

  it('should let only the lead plan and only members claim', () => {
    const tools = createTeamTools(
      { blackboard, messageBus: new InMemoryMessageBus({ enabled: true }) },
      'x'
    );
    const shared = ['list_tasks', 'update_task', 'send_message', 'read_inbox'];

    expect(teamToolsFor(tools, 'lead').map((t) => t.name)).toEqual([
      'create_task',
      'assign_task',
      ...shared,
    ]);
    expect(teamToolsFor(tools, 'member').map((t) => t.name)).toEqual(['claim_task', ...shared]);
  });
});
