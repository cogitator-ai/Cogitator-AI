import { describe, expect, it } from 'vitest';
import { ErrorCode, type MultitaskStrategy } from '@cogitator-ai/types';
import {
  ThreadRuns,
  currentToolRuns,
  insideToolOf,
  type RunOnThread,
  type ThreadAdmission,
} from '../cogitator/thread-runs';

const asking = (over: Partial<RunOnThread> = {}): RunOnThread => ({
  strategy: undefined,
  signal: undefined,
  ancestorRunIds: [],
  userId: undefined,
  shared: false,
  ...over,
});

/** Seats runs on thread `t` by name, noting in `seated` who got a seat, in order */
function thread() {
  const runs = new ThreadRuns();
  const seated: string[] = [];
  const admit = async (
    name: string,
    strategy?: MultitaskStrategy,
    over: Partial<RunOnThread> = {}
  ): Promise<ThreadAdmission> => {
    const admission = await runs.admit('t', asking({ strategy, ...over }));
    if (!admission) throw new Error(`${name} was not seated`);
    admission.seat.runId = name;
    seated.push(name);
    return admission;
  };
  return { runs, seated, admit };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('the seats of a thread', () => {
  it('go to queued runs one by one, in the order they asked', async () => {
    const { runs, seated, admit } = thread();
    const first = await admit('first');
    const second = admit('second', 'enqueue');
    const third = admit('third', 'enqueue');

    await settle();
    expect(seated).toEqual(['first']);
    expect(runs.active('t')).toEqual({ count: 3, runIds: ['first'] });

    first.release();
    const { release } = await second;
    await settle();
    expect(seated).toEqual(['first', 'second']);

    release();
    (await third).release();
    expect(seated).toEqual(['first', 'second', 'third']);
    expect(runs.active('t')).toEqual({ count: 0, runIds: [] });
  });

  it('pass over a queued run that gave up', async () => {
    const { runs, seated, admit } = thread();
    const first = await admit('first');
    const controller = new AbortController();
    const second = admit('second', 'enqueue', { signal: controller.signal });
    const third = admit('third', 'enqueue');

    controller.abort('gave up');
    await expect(second).rejects.toThrow('gave up');
    expect(runs.active('t').count).toBe(2);
    await settle();
    expect(seated).toEqual(['first']);

    first.release();
    await third;
    expect(seated).toEqual(['first', 'third']);
  });

  it('are taken from every run of the thread by an interrupt, queued ones too', async () => {
    const { seated, admit } = thread();
    const first = await admit('first');
    const second = admit('second', 'enqueue');
    const refused = expect(second).rejects.toMatchObject({ code: ErrorCode.RUN_INTERRUPTED });
    const newest = admit('newest', 'interrupt');

    await refused;
    await settle();
    expect(first.seat.signal.reason).toMatchObject({ code: ErrorCode.RUN_INTERRUPTED });
    expect(seated).toEqual(['first']);

    first.release();
    await newest;
    expect(seated).toEqual(['first', 'newest']);
  });

  it('name where the oldest interrupted run began to a rollback alone', async () => {
    const { admit } = thread();
    const first = await admit('first');
    first.seat.branchPoint = () => 'e1';
    const second = await admit('second');
    second.seat.branchPoint = () => 'e2';
    const rollback = admit('third', 'rollback');
    first.release();
    second.release();
    const third = await rollback;
    expect(third.rollbackTo).toBe('e1');

    third.seat.branchPoint = () => null;
    const interrupt = admit('fourth', 'interrupt');
    third.release();
    expect(await interrupt).not.toHaveProperty('rollbackTo');
  });

  it('are refused to another user with a strategy, unless the thread is shared', async () => {
    const { admit } = thread();
    const first = await admit('alice', undefined, { userId: 'alice' });

    await expect(admit('bob', 'enqueue', { userId: 'bob' })).rejects.toMatchObject({
      code: ErrorCode.THREAD_ACCESS_DENIED,
    });
    const shared = admit('bob', 'enqueue', { userId: 'bob', shared: true });
    first.release();
    await expect(shared).resolves.toBeDefined();
  });

  it('are not needed by a run a tool of a seated run starts', async () => {
    const { runs, admit } = thread();
    await admit('outer');

    const nested = insideToolOf('outer', () =>
      insideToolOf('middle', () =>
        runs.admit('t', asking({ strategy: 'reject', ancestorRunIds: currentToolRuns() }))
      )
    );

    expect(await nested).toBeUndefined();
    expect(runs.active('t').count).toBe(1);
    expect(currentToolRuns()).toEqual([]);
  });

  it('are emptied by interrupt(), which waits until every run is done', async () => {
    const { runs, admit } = thread();
    const first = await admit('first');
    const second = await admit('second');
    let emptied: string[] | undefined;
    const reason = new Error('rewound');
    const emptying = runs.interrupt('t', reason).then((ids) => {
      emptied = ids;
    });

    expect([first.seat.signal.reason, second.seat.signal.reason]).toEqual([reason, reason]);
    first.release();
    await settle();
    expect(emptied).toBeUndefined();
    second.release();
    await emptying;
    expect(emptied).toEqual(['first', 'second']);
    expect(await runs.interrupt('nobody', reason)).toEqual([]);
  });
});

describe('a held thread', () => {
  it('makes new runs wait and refuses the ones that never wait', async () => {
    const { runs, seated, admit } = thread();
    const release = await runs.lock('t');
    const waiting = admit('waiting');
    await expect(admit('hasty', 'reject')).rejects.toMatchObject({ code: ErrorCode.THREAD_BUSY });
    expect(await runs.admit('other', asking({ strategy: 'reject' }))).toBeDefined();

    await settle();
    expect(seated).toEqual([]);
    release();
    await waiting;
    expect(seated).toEqual(['waiting']);
  });

  it('goes to one holder at a time, whatever a former one still calls', async () => {
    const { runs, seated, admit } = thread();
    const releaseFirst = await runs.lock('t');
    const second = runs.lock('t');
    releaseFirst();
    const releaseSecond = await second;
    releaseFirst();

    const waiting = admit('waiting');
    await settle();
    expect(seated).toEqual([]);
    releaseSecond();
    await waiting;
  });

  it('lets go of a run and a holder that stop waiting', async () => {
    const { runs, admit } = thread();
    const release = await runs.lock('t');
    const controller = new AbortController();
    const run = admit('run', undefined, { signal: controller.signal });
    const holder = runs.lock('t', controller.signal);
    controller.abort(new Error('enough'));

    await expect(run).rejects.toThrow('enough');
    await expect(holder).rejects.toThrow('enough');
    await expect(runs.lock('t', controller.signal)).rejects.toThrow('enough');
    expect(runs.active('t').count).toBe(0);
    release();
    await expect(admit('later')).resolves.toBeDefined();
  });
});
