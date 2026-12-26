import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { InMemoryTimerStore } from '@cogitator-ai/core';
import type { ChannelMessage, TimerEntry, TimerStore } from '@cogitator-ai/types';
import { HeartbeatScheduler } from '../heartbeat';
import type { HeartbeatConfig } from '../heartbeat';
import { SimpleTimerStore } from '../simple-timer-store';

const START = Date.parse('2026-03-02T08:30:00Z');
const MINUTE = 60_000;

type NewEntry = Parameters<TimerStore['schedule']>[0];

function task(overrides: Partial<NewEntry> = {}): NewEntry {
  return {
    workflowId: 'heartbeat',
    runId: 'scheduler',
    nodeId: 'task',
    firesAt: START,
    type: 'fixed',
    metadata: { description: 'Stretch', channel: 'telegram', userId: 'u1' },
    ...overrides,
  };
}

describe('HeartbeatScheduler', () => {
  let store: SimpleTimerStore;
  let scheduler: HeartbeatScheduler | undefined;
  const onFire = vi.fn<(msg: ChannelMessage) => Promise<void> | void>();

  beforeEach(() => {
    vi.useFakeTimers({ now: START });
    onFire.mockReset();
    store = new SimpleTimerStore();
  });

  afterEach(() => {
    scheduler?.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function start(config: Partial<HeartbeatConfig> = {}, on: TimerStore = store) {
    scheduler = new HeartbeatScheduler(on, { onFire, pollInterval: MINUTE, ...config });
    scheduler.start();
    return scheduler;
  }

  const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * MINUTE);
  const pending = () => store.getPending();
  const firedAt = () => {
    const times: number[] = [];
    onFire.mockImplementation(() => void times.push((Date.now() - START) / MINUTE));
    return times;
  };

  describe('the message of a task', () => {
    it('goes to the chat, topic and conversation the task was set in', async () => {
      const id = await store.schedule(
        task({
          metadata: {
            description: 'Send news',
            channel: 'telegram',
            channelId: '-100',
            topicId: '7',
            conversationId: 'thread:root',
            userId: 'u5',
          },
        })
      );
      start();
      await minutes(1);

      expect(onFire.mock.calls[0]?.[0]).toMatchObject({
        id: `heartbeat_${id}`,
        channelType: 'telegram',
        channelId: '-100',
        topicId: '7',
        conversationId: 'thread:root',
        userId: 'u5',
        text: expect.stringContaining('Send news'),
        raw: { scheduled: true, taskId: id },
      });
    });

    it('goes to the chat of the user when the task names no chat, else to system', async () => {
      await store.schedule(task({ metadata: { channel: 'telegram', userId: 'u1', topicId: '' } }));
      await store.schedule(task({ metadata: {} }));
      start();
      await minutes(1);

      const [toUser, toSystem] = onFire.mock.calls.map(([msg]) => msg);
      expect(toUser).toMatchObject({ channelType: 'telegram', channelId: 'u1', userId: 'u1' });
      expect(toUser).not.toHaveProperty('topicId');
      expect(toSystem).toMatchObject({
        channelType: 'system',
        channelId: 'system',
        userId: 'system',
      });
    });
  });

  describe('when tasks fire', () => {
    it('fires a one-shot task once it is due, and never again', async () => {
      const times = firedAt();
      await store.schedule(task({ firesAt: START + 3 * MINUTE }));
      start();
      await minutes(10);

      expect(times).toEqual([3]);
      expect(await pending()).toEqual([]);
    });

    it('fires a cron task at each occurrence in its time zone', async () => {
      await store.schedule(
        task({ type: 'cron', cron: '0 9 * * *', timezone: 'Europe/Berlin', firesAt: START })
      );
      start();
      await minutes(1);

      expect(onFire).toHaveBeenCalledTimes(1);
      expect(await pending()).toEqual([
        expect.objectContaining({
          firesAt: Date.parse('2026-03-03T08:00:00Z'),
          cron: '0 9 * * *',
          timezone: 'Europe/Berlin',
          metadata: { description: 'Stretch', channel: 'telegram', userId: 'u1' },
        }),
      ]);
    });

    it('takes the next cron time from getNextCronMs when it is given', async () => {
      await store.schedule(task({ type: 'cron', cron: '0 9 * * *' }));
      start({ getNextCronMs: () => START + 5 * MINUTE });
      await minutes(5);
      expect(onFire).toHaveBeenCalledTimes(2);
    });

    it('counts the next time of an interval from the end of the run, not its start', async () => {
      const started: number[] = [];
      onFire.mockImplementation(async () => {
        started.push((Date.now() - START) / MINUTE);
        await new Promise((resolve) => setTimeout(resolve, 5 * MINUTE));
      });
      await store.schedule(task({ type: 'recurring', interval: 3 * MINUTE }));
      start();
      await minutes(17);

      expect(started).toEqual([0, 8, 16]);
    });

    it('fires neither disabled nor cancelled tasks, and an enabled one again', async () => {
      const paused = await store.schedule(task({ firesAt: START + MINUTE }));
      const gone = await store.schedule(task({ firesAt: START + MINUTE }));
      const running = start();
      await running.disableJob(paused);
      await running.cancelJob(gone);
      expect((await running.listJobs()).map((job) => [job.id, job.enabled, job.cancelled])).toEqual(
        [
          [paused, false, false],
          [gone, undefined, true],
        ]
      );
      await minutes(3);
      expect(onFire).not.toHaveBeenCalled();

      await running.enableJob(paused);
      await minutes(1);
      expect(onFire.mock.calls.map(([msg]) => msg.id)).toEqual([`heartbeat_${paused}`]);
    });

    it('fires nothing after stop, also one that comes before the first poll', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.9);
      await store.schedule(task());
      start({ staggerMs: 10 * MINUTE }).stop();
      await minutes(30);
      expect(onFire).not.toHaveBeenCalled();
    });

    it('polls once per interval however often it is started', async () => {
      const polls = vi.spyOn(store, 'getOverdue');
      start().start();
      await minutes(3);
      expect(polls.mock.calls.length).toBeLessThanOrEqual(4);
    });
  });

  it('waits up to staggerMs before its first look, and never looks when stopped before', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    await store.schedule(task());
    start({ staggerMs: 4 * MINUTE }).stop();
    await minutes(10);
    expect(onFire).not.toHaveBeenCalled();

    start({ staggerMs: 4 * MINUTE });
    await minutes(1.9);
    expect(onFire).not.toHaveBeenCalled();
    await minutes(0.2);
    expect(onFire).toHaveBeenCalledTimes(1);
  });

  describe('failed runs', () => {
    it('fires a failed one-shot task again until maxRetries, and once more when enabled', async () => {
      onFire.mockRejectedValue(new Error('model down'));
      const id = await store.schedule(task());
      const running = start({ maxRetries: 3 });
      await minutes(10);

      expect(onFire).toHaveBeenCalledTimes(3);
      expect(await running.getJob(id)).toMatchObject({
        fired: false,
        consecutiveErrors: 3,
        lastRunStatus: 'skipped',
        lastError: 'model down',
      });

      onFire.mockResolvedValue(undefined);
      await running.enableJob(id);
      await minutes(5);
      expect(onFire).toHaveBeenCalledTimes(4);
      expect(await running.getJob(id)).toMatchObject({ fired: true, consecutiveErrors: 0 });
    });

    it('gives a task up after five failures in a row by default', async () => {
      onFire.mockRejectedValue(new Error('model down'));
      await store.schedule(task());
      start();
      await minutes(20);
      expect(onFire).toHaveBeenCalledTimes(5);
    });

    it('fires a failed bestEffort task no second time', async () => {
      onFire.mockRejectedValue(new Error('network down'));
      await store.schedule(task({ metadata: { bestEffort: true } }));
      start();
      await minutes(5);
      expect(onFire).toHaveBeenCalledTimes(1);
    });

    it('counts the failures of a repeating task over its occurrences, a success clears them', async () => {
      onFire.mockRejectedValueOnce(new Error('1')).mockRejectedValueOnce(new Error('2'));
      await store.schedule(task({ type: 'recurring', interval: 2 * MINUTE }));
      start();

      const errors: unknown[] = [];
      for (let i = 0; i < 3; i++) {
        await minutes(2);
        errors.push((await pending())[0]?.consecutiveErrors);
      }
      expect(errors).toEqual([2, 0, 0]);
    });

    it('reports each run with its status, error and duration', async () => {
      const onRunComplete = vi.fn();
      onFire.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 1500)));
      onFire.mockRejectedValueOnce(new Error('boom'));
      const first = await store.schedule(task());
      const second = await store.schedule(task());
      start({ onRunComplete });
      await vi.advanceTimersByTimeAsync(2000);

      expect(onRunComplete.mock.calls).toEqual([
        [expect.objectContaining({ id: first }), 'ok', undefined, 1500],
        [expect.objectContaining({ id: second }), 'error', 'boom', 0],
      ]);
    });

    it('goes on polling and firing the other tasks when the store fails', async () => {
      const onError = vi.fn();
      const bad = await store.schedule(task());
      const good = await store.schedule(task());
      vi.spyOn(store, 'getOverdue').mockRejectedValueOnce(new Error('disk'));
      const update = store.update.bind(store);
      vi.spyOn(store, 'update').mockImplementation(async (id, patch) => {
        if (id === bad) throw new Error('write failed');
        await update(id, patch);
      });
      start({ onError });
      await minutes(1);

      expect(onError.mock.calls.map(([error]) => (error as Error).message)).toEqual([
        'disk',
        'write failed',
      ]);
      expect((await store.get(good))?.fired).toBe(true);
    });
  });

  describe('a store several workers claim tasks from', () => {
    function claiming(renew: () => Promise<boolean>) {
      const release = vi.fn(async (_id: string) => {});
      return { store: Object.assign(store, { claimTtl: MINUTE, renew, release }), release };
    }

    it('does not fire a task another worker took over', async () => {
      const onClaimLost = vi.fn<(entry: TimerEntry) => void>();
      const id = await store.schedule(task());
      start({ onClaimLost }, claiming(async () => false).store);
      await vi.advanceTimersByTimeAsync(10);

      expect(onFire).not.toHaveBeenCalled();
      expect(onClaimLost.mock.calls[0]?.[0].id).toBe(id);
      expect((await store.get(id))?.fired).toBe(false);
    });

    it('gives back the tasks it did not get to before stop', async () => {
      const [, second, third] = [
        await store.schedule(task()),
        await store.schedule(task()),
        await store.schedule(task()),
      ];
      const { store: shared, release } = claiming(async () => true);
      onFire.mockImplementation(() => scheduler?.stop());
      start({}, shared);
      await vi.advanceTimersByTimeAsync(10);

      expect(onFire).toHaveBeenCalledTimes(1);
      expect(release.mock.calls).toEqual([[second], [third]]);
    });
  });

  it.each([
    ['SimpleTimerStore', () => new SimpleTimerStore()],
    ['InMemoryTimerStore', () => new InMemoryTimerStore()],
  ])('forgets finished tasks of a %s after retentionMs, not before', async (_name, create) => {
    const kept: TimerStore = create();
    const id = await kept.schedule(task());
    start({ retentionMs: 90 * MINUTE }, kept);
    await minutes(65);
    expect(await kept.get(id)).not.toBeNull();
    await minutes(60);
    expect(await kept.get(id)).toBeNull();
  });
});
