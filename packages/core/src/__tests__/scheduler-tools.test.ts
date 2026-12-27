import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createSchedulerTools, type SchedulerToolsConfig } from '../tools/scheduler-tools';
import { InMemoryTimerStore } from '../triggers/timer-stores';
import { createToolContext } from './helpers/tool-context';

const NOW = Date.parse('2026-05-01T10:00:00Z');

describe('scheduler tools', () => {
  let store: InMemoryTimerStore;

  beforeEach(() => {
    store = new InMemoryTimerStore();
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function tools(config: Partial<SchedulerToolsConfig> = {}) {
    const [schedule, list, cancel] = createSchedulerTools({ store, ...config });
    return { schedule, list, cancel };
  }

  it('keep a task that runs once after a delay, as an entry for the heartbeat', async () => {
    const { schedule, list } = tools();
    const result = await schedule.execute(
      { description: 'Call mom', delay: '20m' },
      createToolContext()
    );

    expect(result).toEqual({
      scheduled: true,
      id: expect.any(String),
      firesAt: '2026-05-01T10:20:00.000Z',
    });
    const entry = await store.get(result.id);
    expect(entry).toMatchObject({
      workflowId: 'heartbeat',
      runId: 'scheduler',
      nodeId: 'task',
      type: 'fixed',
      firesAt: NOW + 20 * 60_000,
      metadata: { description: 'Call mom', source: 'agent' },
    });
    expect(entry).not.toHaveProperty('trigger');
    expect(entry).not.toHaveProperty('timezone');
    expect(entry?.metadata).not.toHaveProperty('bestEffort');
    expect(await list.execute({}, createToolContext())).toEqual({
      tasks: [{ id: result.id, description: 'Call mom', nextFire: '2026-05-01T10:20:00.000Z' }],
    });
  });

  it('tell the time asked for when the store has already let go of the task', async () => {
    store.get = async () => null;
    expect(
      await tools().schedule.execute({ description: 'Now', delay: '1s' }, createToolContext())
    ).toMatchObject({ scheduled: true, firesAt: '2026-05-01T10:00:01.000Z' });
  });

  it('keep a task for a time and one that recurs', async () => {
    const { schedule, list } = tools({ timezone: 'UTC' });
    const context = createToolContext();
    await schedule.execute({ description: 'Meeting', at: '2030-01-15T10:00:00Z' }, context);
    await schedule.execute({ description: 'News', cron: '0 12 * * *', bestEffort: true }, context);

    const { tasks } = await list.execute({}, context);
    expect(tasks).toHaveLength(2);
    expect(tasks).toContainEqual({
      id: expect.any(String),
      description: 'Meeting',
      nextFire: '2030-01-15T10:00:00.000Z',
    });
    expect(tasks).toContainEqual({
      id: expect.any(String),
      description: 'News',
      nextFire: '2026-05-01T12:00:00.000Z',
      cron: '0 12 * * *',
      timezone: 'UTC',
    });
    expect(await store.getPending()).toContainEqual(
      expect.objectContaining({
        type: 'cron',
        metadata: expect.objectContaining({ description: 'News', bestEffort: true }),
      })
    );
  });

  it.each([
    ['no time', {}, 'Provide exactly one of: delay, cron, or at'],
    ['two times', { delay: '5m', cron: '* * * * *' }, 'Provide exactly one of: delay, cron, or at'],
    ['a broken cron expression', { cron: 'not-a-cron' }, 'Invalid cron expression'],
    ['a broken date', { at: 'not-a-date' }, 'Invalid ISO datetime: not-a-date'],
  ])('refuse %s', async (_what, when, message) => {
    await expect(
      tools().schedule.execute({ description: 'Bad', ...when }, createToolContext())
    ).rejects.toThrow(message);
    expect(await store.getPending()).toEqual([]);
  });

  describe('where a task fires', () => {
    const chat = {
      channelType: 'telegram',
      channelId: '-100',
      topicId: '7',
      conversationId: 'thread:root',
      threadId: 't1',
      userId: 'ana',
    };
    const metadataOf = async (id: string) => (await store.get(id))?.metadata;

    it('is the place of the run, unless it is given a channel', async () => {
      const { schedule } = tools({ defaultChannel: 'slack', defaultUserId: 'nobody' });
      const context = createToolContext(chat);
      const here = await schedule.execute({ description: 'x', delay: '1m' }, context);
      expect(await metadataOf(here.id)).toEqual({
        description: 'x',
        source: 'agent',
        channel: 'telegram',
        channelId: '-100',
        topicId: '7',
        conversationId: 'thread:root',
        userId: 'ana',
      });
      const there = await schedule.execute(
        { description: 'x', delay: '1m', channel: 'discord' },
        context
      );
      expect(await metadataOf(there.id)).toMatchObject({ channel: 'discord', channelId: '-100' });
    });

    it('is the default place for a run outside a channel', async () => {
      const { schedule } = tools({ defaultChannel: 'slack', defaultUserId: 'nobody' });
      const { id } = await schedule.execute({ description: 'x', delay: '1m' }, createToolContext());
      const metadata = await metadataOf(id);
      expect(metadata).toMatchObject({ channel: 'slack', userId: 'nobody' });
      expect(metadata).not.toHaveProperty('topicId');
      expect(metadata).not.toHaveProperty('conversationId');
    });

    it('is never with a user the model names, only with the one of the run', async () => {
      const { schedule } = tools();
      const own = { description: 'x', delay: '1m', userId: 'ana' };
      const { id } = await schedule.execute(own, createToolContext(chat));
      expect(await metadataOf(id)).toMatchObject({ userId: 'ana' });

      for (const userId of ['bo', undefined]) {
        await expect(schedule.execute(own, createToolContext({ ...chat, userId }))).rejects.toThrow(
          'user of this conversation'
        );
      }
      expect(await store.getPending()).toHaveLength(1);
    });

    it('is the agent and the thread for the tools of an agent', async () => {
      const { schedule } = tools({ agent: 'assistant' });
      const args = { description: 'x', delay: '1m' };
      const inThread = await schedule.execute(args, createToolContext(chat));
      expect(await store.get(inThread.id)).toMatchObject({
        trigger: { agent: 'assistant' },
        metadata: { threadId: 't1' },
      });
      const outside = await schedule.execute(args, createToolContext());
      expect(await metadataOf(outside.id)).not.toHaveProperty('threadId');
    });
  });

  it('let 20 tasks wait, those of another agent aside', async () => {
    const context = createToolContext();
    const task = { description: 'x', delay: '1m' };
    await tools({ agent: 'other' }).schedule.execute(task, context);
    const { schedule } = tools({ agent: 'assistant' });
    for (let at = 0; at < 20; at++) await schedule.execute(task, context);

    await expect(schedule.execute(task, context)).rejects.toThrow('20 tasks waiting already');
    expect(await store.getPending()).toHaveLength(21);
  });

  it('show and cancel only the tasks of the user, and those kept for nobody', async () => {
    const ann = createToolContext({ userId: 'ann' });
    const bo = createToolContext({ userId: 'bo' });
    const { schedule, list, cancel } = tools();
    const { id } = await schedule.execute({ description: 'Call the clinic', delay: '1h' }, ann);
    const shared = await schedule.execute({ description: 'x', delay: '1h' }, createToolContext());
    const listed = async (context: typeof ann, kit = list) =>
      (await kit.execute({}, context)).tasks.map((task) => task.id).sort();

    expect(await listed(ann)).toEqual([id, shared.id].sort());
    expect(await listed(bo)).toEqual([shared.id]);
    expect(await listed(createToolContext(), tools({ defaultUserId: 'ann' }).list)).toEqual(
      [id, shared.id].sort()
    );
    for (const unknown of [id, 'nope']) {
      await expect(cancel.execute({ id: unknown }, bo)).rejects.toThrow(
        'not one of the scheduled tasks'
      );
    }
    expect(await cancel.execute({ id }, ann)).toEqual({ cancelled: true, id });
    expect(await listed(ann)).toEqual([shared.id]);
  });

  it('show and cancel only the tasks of their agent', async () => {
    const context = createToolContext();
    const task = { description: 'x', delay: '1m' };
    const kits = [tools({ agent: 'assistant' }), tools({ agent: 'other' }), tools()];
    const ids: string[] = [];
    for (const { schedule } of kits) ids.push((await schedule.execute(task, context)).id);

    for (const [at, { list, cancel }] of kits.entries()) {
      const { tasks } = await list.execute({}, context);
      expect(tasks.map((listed) => listed.id)).toEqual([ids[at]]);
      const others = ids.filter((id) => id !== ids[at]);
      for (const id of others) {
        await expect(cancel.execute({ id }, context)).rejects.toThrow(
          'not one of the scheduled tasks'
        );
      }
    }

    const [{ list, cancel }] = kits as [ReturnType<typeof tools>];
    expect(await cancel.execute({ id: ids[0]! }, context)).toEqual({
      cancelled: true,
      id: ids[0],
    });
    expect(await list.execute({}, context)).toEqual({ tasks: [] });
    expect(await store.getPending()).toHaveLength(2);
  });
});
