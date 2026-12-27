import { afterEach, describe, expect, it, vi } from 'vitest';
import { CogitatorError, ErrorCode } from '@cogitator-ai/types';
import type {
  RoutineDefinition,
  RoutineWorkflow,
  RoutineWorkflowOutcome,
  RunNotification,
  TriggerManagerEvent,
  TriggersConfig,
} from '@cogitator-ai/types';
import { Agent } from '../agent';
import type { PluginRoutineEntry } from '../plugins/contributions';
import { experimental_InMemoryInboxStore } from '../triggers/inbox';
import { experimental_TriggerManager, type TriggerRuntime } from '../triggers/manager';
import { experimental_InMemoryRoutineStore } from '../triggers/routine-stores';
import { InMemoryTimerStore } from '../triggers/timer-stores';
import { fakeRuntime, request, routine, worker, type Settle } from './helpers/triggers';

const NOW = Date.parse('2026-03-02T09:30:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const managers: experimental_TriggerManager[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const manager of managers.splice(0)) await manager.stop();
});

/** A manager over runs the test settles, with what it told its listener */
function setup(
  config: Partial<TriggersConfig> = {},
  runtime: Partial<TriggerRuntime> = {}
): ReturnType<typeof fakeRuntime> & {
  manager: experimental_TriggerManager;
  events: TriggerManagerEvent[];
  errors: () => string[];
} {
  const fake = fakeRuntime(runtime);
  const events: TriggerManagerEvent[] = [];
  const manager = new experimental_TriggerManager(
    { agents: { worker: worker() }, onEvent: (event) => events.push(event), ...config },
    fake.runtime
  );
  managers.push(manager);
  const errors = () => events.flatMap((event) => (event.type === 'error' ? [event.error] : []));
  return { ...fake, manager, events, errors };
}

const api = (extra: Partial<RoutineDefinition> = {}) =>
  routine({ triggers: [{ kind: 'api', token: 't' }], ...extra });

const freeze = () =>
  vi.useFakeTimers({
    now: NOW,
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });

describe('firings while a run goes on', () => {
  const texts = (started: ReturnType<typeof fakeRuntime>['started']) =>
    started.map((run) => /text:\n(\w+)/.exec(String(run.options.input))?.[1]);

  it('are skipped by default, and start again once it ended', async () => {
    const { manager, started } = setup({ routines: [api()] });
    expect((await manager.fire('digest.api')).status).toBe('started');
    const skipped = await manager.fire('digest.api');
    expect(skipped).toMatchObject({ status: 'skipped', reason: expect.stringContaining('1 run') });
    expect(started).toHaveLength(1);
    started[0].settle.ok('done');
    await manager.idle();
    expect((await manager.fire('digest.api')).status).toBe('started');
    started[1].settle.ok('done');
    await manager.idle();
    expect((await manager.history()).map((run) => run.status).sort()).toEqual([
      'completed',
      'completed',
      'skipped',
    ]);
  });

  it('wait their turn in a queue, which takes no more than maxQueued', async () => {
    const { manager, started } = setup({ routines: [api({ overlap: 'queue' })], maxQueued: 2 });
    const statuses: string[] = [];
    for (const text of ['one', 'two', 'three', 'four']) {
      statuses.push((await manager.fire('digest.api', { text })).status);
    }
    expect(statuses).toEqual(['started', 'queued', 'queued', 'skipped']);
    expect(await manager.get('digest')).toMatchObject({ active: 1, queued: 2 });
    for (let index = 0; index < 3; index++) {
      await vi.waitFor(() => expect(started).toHaveLength(index + 1));
      started[index].settle.ok('done');
    }
    await manager.idle();
    expect(texts(started)).toEqual(['one', 'two', 'three']);
    expect((await manager.history()).filter((run) => run.status === 'completed')).toHaveLength(3);
  });

  it('that waited and cannot start are kept as failed, and those behind them go on', async () => {
    const seen: string[] = [];
    const flow: RoutineWorkflow = {
      name: 'flow',
      run: ({ event }) => {
        seen.push(event.text ?? '');
        if (event.text === 'two' && seen.length === 2) throw new Error('cannot start');
        return new Promise((resolve) =>
          setImmediate(() => resolve({ status: 'completed', output: 'ok' }))
        );
      },
    };
    const { manager, errors } = setup({
      workflows: { flow },
      routines: [api({ overlap: 'queue', target: { workflow: 'flow' } })],
    });
    const send = (text: string) =>
      manager.handle(
        'digest.api',
        'fire',
        request({ text }, { authorization: 'Bearer t', 'idempotency-key': text })
      );
    for (const text of ['one', 'two', 'three']) await send(text);
    await vi.waitFor(() => expect(seen).toEqual(['one', 'two', 'three']));
    await manager.idle();
    expect((await manager.history()).map((run) => run.status).sort()).toEqual([
      'completed',
      'completed',
      'failed',
    ]);
    expect((await manager.history()).find((run) => run.status === 'failed')?.reason).toBe(
      'cannot start'
    );
    expect(errors()).toEqual(['cannot start']);
    expect(await manager.get('digest')).toMatchObject({ active: 0, queued: 0 });
    await send('two');
    await manager.idle();
    expect(seen).toEqual(['one', 'two', 'three', 'two']);
  });

  it('run side by side without a limit, or up to maxConcurrent', async () => {
    const free = setup({ routines: [api({ overlap: 'parallel' })] });
    const limited = setup({ routines: [api({ overlap: 'parallel', maxConcurrent: 2 })] });
    const fire = async ({ manager }: typeof free) => {
      const statuses: string[] = [];
      for (let index = 0; index < 3; index++) {
        statuses.push((await manager.fire('digest.api')).status);
      }
      return statuses;
    };
    expect(await fire(free)).toEqual(['started', 'started', 'started']);
    expect(await fire(limited)).toEqual(['started', 'started', 'skipped']);
    for (const run of [...free.started, ...limited.started]) run.settle.ok('done');
  });

  it('replace the oldest run, past maxConcurrent', async () => {
    freeze();
    const { manager, started } = setup({
      routines: [api({ overlap: 'replace', maxConcurrent: 2 })],
    });
    for (let index = 0; index < 3; index++) {
      vi.setSystemTime(NOW + index);
      await manager.fire('digest.api');
    }
    expect(started.map((run) => run.aborted())).toEqual([true, false, false]);
    started[1].settle.ok('done');
    started[2].settle.ok('done');
    await manager.idle();
    expect((await manager.history()).map((run) => run.status)).toEqual([
      'completed',
      'completed',
      'replaced',
    ]);
    expect((await manager.inbox.list()).map((item) => item.kind)).toEqual(['result', 'result']);
  });

  it('are given to the run of the same fixed thread as a follow-up, when it still takes one', async () => {
    const followed: string[] = [];
    let takes = true;
    const base = fakeRuntime();
    const { manager } = setup(
      { routines: [api({ overlap: 'queue', session: { threadId: 'daily' } })] },
      {
        start: (agent, options) => ({
          ...base.runtime.start(agent, options),
          followUp: (input) => {
            if (takes) followed.push(String(input));
            return takes;
          },
        }),
      }
    );
    const first = await manager.fire('digest.api', { text: 'one' });
    const second = await manager.fire('digest.api', { text: 'two' });
    expect(second).toMatchObject({ status: 'queued', runId: first.runId, threadId: 'daily' });
    expect(followed).toHaveLength(1);
    expect(followed[0]).toContain('untrusted="true"');
    expect(followed[0]).toContain('two');
    expect((await manager.get('digest'))?.queued).toBe(0);
    takes = false;
    expect((await manager.fire('digest.api')).runId).not.toBe(first.runId);
    expect((await manager.get('digest'))?.queued).toBe(1);
    const stopping = manager.stop();
    base.started[0].settle.ok('done');
    await stopping;
  });
});

describe('a firing that cannot start', () => {
  it('gives its claims back, so the delivery sent again starts the run', async () => {
    const agents: Record<string, Agent> = {};
    const { manager, started, errors } = setup({ agents, routines: [api()] });
    const deliver = () =>
      manager.handle(
        'digest.api',
        'fire',
        request({ text: 'x' }, { authorization: 'Bearer t', 'idempotency-key': 'k' })
      );
    const failed = await deliver();
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain('worker');
    expect(errors().join()).toMatch(/agent worker, which is not in experimental_triggers/);
    agents.worker = worker();
    expect((await deliver()).body).toMatchObject({ status: 'started' });
    expect((await deliver()).body).toMatchObject({ status: 'duplicate' });
    expect(started).toHaveLength(1);
    started[0].settle.ok('done');
  });

  it('is told to whoever fires by hand, with its code', async () => {
    const { manager } = setup({
      routines: [api({ target: { workflow: 'report' } })],
    });
    await expect(manager.fire('digest.api')).rejects.toMatchObject({ code: 'CONFIGURATION_ERROR' });
    await expect(manager.fire('digest.gone')).rejects.toMatchObject({ code: 'TRIGGER_NOT_FOUND' });
    await expect(manager.fire('digest')).rejects.toMatchObject({ code: 'TRIGGER_NOT_FOUND' });
  });
});

describe('the limit of events an hour', () => {
  it('says when to come back, counts only events that were let in and moves with the hour', async () => {
    freeze();
    const { manager, started } = setup({
      routines: [
        api({ overlap: 'parallel', triggers: [{ kind: 'api', token: 't', maxPerHour: 2 }] }),
      ],
    });
    const fire = async (token = 't') => {
      const answer = await manager.handle(
        'digest.api',
        'fire',
        request({}, { authorization: `Bearer ${token}` })
      );
      return [answer.status, answer.headers?.['Retry-After']];
    };
    expect(await fire('wrong')).toEqual([401, undefined]);
    expect(await fire()).toEqual([202, undefined]);
    vi.setSystemTime(NOW + 10 * MINUTE);
    expect(await fire()).toEqual([202, undefined]);
    expect(await fire()).toEqual([429, '3000']);
    vi.setSystemTime(NOW + HOUR - 1);
    expect(await fire()).toEqual([429, '1']);
    vi.setSystemTime(NOW + HOUR);
    expect(await fire()).toEqual([202, undefined]);
    expect(await fire()).toEqual([429, '600']);
    for (const run of started) run.settle.ok('done');
  });
});

describe('what a run came to', () => {
  const finished = async (extra: Partial<RoutineDefinition>, settle: (run: Settle) => void) => {
    const notified: RunNotification[] = [];
    const { manager, started } = setup(
      { routines: [api(extra)] },
      { notify: async (notification) => void notified.push(notification) }
    );
    await manager.fire('digest.api');
    settle(started[0].settle);
    await manager.idle();
    return {
      items: await manager.inbox.list(),
      runs: await manager.history(),
      notified: notified.map((notification) => notification.type),
      options: started[0].options,
    };
  };

  it('is shortened for the inbox, the whole kept as its body', async () => {
    const long = `${'word '.repeat(100)}end`;
    const { items } = await finished({ name: 'Daily digest' }, (run) => run.ok(long));
    expect(items).toMatchObject([{ kind: 'result', title: 'Daily digest', body: long }]);
    expect(items[0].summary).toHaveLength(300);
    expect(items[0].summary.endsWith('...')).toBe(true);
    const short = await finished({}, (run) => run.ok('  a\n b '));
    expect(short.items[0]).toMatchObject({ title: 'digest', summary: 'a b' });
    expect(short.items[0]).not.toHaveProperty('body');
  });

  it('is kept in the history when the routine wants no notice of it', async () => {
    const notify = { result: false, failure: false };
    const done = await finished({ notify }, (run) => run.ok('done'));
    expect([done.items, done.notified, done.runs[0].status]).toEqual([[], [], 'completed']);
    const failed = await finished({ notify }, (run) => run.fail(new Error('down')));
    expect([failed.items, failed.notified]).toEqual([[], []]);
    expect(failed.runs[0]).toMatchObject({ status: 'failed', reason: 'down' });
  });

  it('belongs to the user and the owner of the routine', async () => {
    const owner = { channelType: 'telegram', channelId: '1' };
    const { items, options, notified } = await finished({ userId: 'alice', owner }, (run) =>
      run.fail(new Error('down'))
    );
    expect(options.userId).toBe('alice');
    expect(items[0]).toMatchObject({
      kind: 'failure',
      userId: 'alice',
      metadata: { owner },
      body: 'down',
    });
    expect(notified).toEqual(['routine_failed']);
  });

  it('reaches the inbox though the history and the notification hooks fail', async () => {
    class NoHistory extends experimental_InMemoryRoutineStore {
      override async recordRun(): Promise<void> {
        throw new Error('no history');
      }
    }
    const { manager, started, errors } = setup(
      { store: new NoHistory(), routines: [api()] },
      {
        notify: async () => {
          throw new Error('no hooks');
        },
      }
    );
    await manager.fire('digest.api');
    started[0].settle.ok('done');
    await manager.idle();
    expect((await manager.inbox.list()).map((item) => item.summary)).toEqual(['done']);
    expect(errors().join('\n')).toMatch(/no history[^]*no hooks/);
  });
});

describe('a routine that runs a workflow', () => {
  const run = async (
    outcome: () => Promise<RoutineWorkflowOutcome>,
    respond?: RoutineWorkflow['respond']
  ) => {
    const made = setup({
      workflows: { flow: { name: 'flow', run: outcome, ...(respond && { respond }) } },
      routines: [api({ target: { workflow: 'flow' } })],
    });
    await made.manager.fire('digest.api');
    await made.manager.idle();
    return made.manager;
  };

  it.each<[string, () => Promise<RoutineWorkflowOutcome>, string, string]>([
    [
      'says it failed',
      async () => ({ status: 'failed', error: 'step 2', workflowRunId: 'wf' }),
      'failed',
      'step 2',
    ],
    [
      'throws',
      async () => {
        throw new Error('no executor');
      },
      'failed',
      'no executor',
    ],
  ])('that %s lands in the inbox', async (_label, outcome, status, summary) => {
    const manager = await run(outcome);
    expect((await manager.history())[0].status).toBe(status);
    const [item] = await manager.inbox.list();
    expect(item.kind).toBe(status === 'failed' ? 'failure' : 'result');
    expect(item.summary).toContain(summary);
  });

  const waiting = async (respond?: RoutineWorkflow['respond']) => {
    const manager = await run(async () => ({ status: 'waiting', workflowRunId: 'wf' }), respond);
    expect((await manager.history())[0]).toMatchObject({ status: 'paused', workflowRunId: 'wf' });
    expect(await manager.inbox.list()).toEqual([]);
    const item = await manager.inbox.add({
      kind: 'approval',
      title: 'Ship it?',
      summary: '',
      routineId: 'digest',
      approvalId: 'ap_1',
      runId: 'trg_digest.api.1',
    });
    return { manager, item };
  };

  it('takes the answer to its approval once, whichever way it is given', async () => {
    const answers: unknown[][] = [];
    const respond: RoutineWorkflow['respond'] = async (...args) => void answers.push(args);
    const { manager, item } = await waiting(respond);
    await expect(manager.respond(item.id, {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect((await manager.inbox.get(item.id))?.answeredAt).toBeUndefined();
    expect(await manager.respond(item.id, { decision: false, respondedBy: 'bob' })).toMatchObject({
      status: 'started',
      routineId: 'digest',
    });
    await expect(manager.respond(item.id, { decision: true })).rejects.toMatchObject({
      code: 'INBOX_ITEM_ANSWERED',
    });
    const second = await waiting(respond);
    await second.manager.respond(second.item.id, { decisions: { ap_1: { approved: true } } });
    const third = await waiting(respond);
    await third.manager.respond(third.item.id, { defaultDecision: { approved: false } });
    expect(answers).toEqual([
      ['ap_1', false, 'bob'],
      ['ap_1', true, undefined],
      ['ap_1', false, undefined],
    ]);
  });

  it('gives the answer back when it could not take it, unless it was answered elsewhere', async () => {
    let code: ErrorCode = ErrorCode.INTERNAL_ERROR;
    const { manager, item } = await waiting(async () => {
      throw new CogitatorError({ message: 'refused', code });
    });
    await expect(manager.respond(item.id, { decision: true })).rejects.toThrow('refused');
    expect((await manager.inbox.get(item.id))?.answeredAt).toBeUndefined();
    code = ErrorCode.INBOX_ITEM_ANSWERED;
    await expect(manager.respond(item.id, { decision: true })).rejects.toThrow('refused');
    expect((await manager.inbox.get(item.id))?.answeredAt).toBeDefined();
  });

  it('that takes no answers leaves the item unanswered', async () => {
    const { manager, item } = await waiting();
    await expect(manager.respond(item.id, { decision: true })).rejects.toMatchObject({
      code: 'TRIGGER_NOT_FOUND',
    });
    expect((await manager.inbox.get(item.id))?.answeredAt).toBeUndefined();
  });
});

describe('answers that find nothing to answer', () => {
  it.each([
    ['a result', { kind: 'result' as const, runId: 'r', threadId: 't', routineId: 'digest' }],
    ['no thread', { kind: 'approval' as const, runId: 'r', routineId: 'digest' }],
    ['a routine that is gone', { kind: 'question' as const, runId: 'r', threadId: 't' }],
    [
      'an agent that is gone',
      {
        kind: 'question' as const,
        runId: 'r',
        threadId: 't',
        source: 'agent' as const,
        metadata: { agent: 'nobody' },
      },
    ],
  ])('%s is refused and stays unanswered', async (_label, item) => {
    const { manager, resumed } = setup({ routines: [api()] });
    const added = await manager.inbox.add({ title: 'x', summary: '', ...item });
    await expect(
      manager.respond(added.id, { defaultDecision: { approved: true } })
    ).rejects.toMatchObject({ code: 'TRIGGER_NOT_FOUND' });
    expect((await manager.inbox.get(added.id))?.answeredAt).toBeUndefined();
    expect(resumed).toEqual([]);
  });
});

describe('routines and their triggers', () => {
  const cron = (extra: Partial<RoutineDefinition> = {}, spec = {}) =>
    routine({
      triggers: [{ kind: 'cron', cron: '0 * * * *', timezone: 'UTC', ...spec }],
      ...extra,
    });

  it('show no secret, whatever kind the trigger is', async () => {
    const secret = 'hunter2';
    const { manager } = setup({
      routines: [
        routine({
          triggers: [
            { kind: 'api', token: secret },
            { kind: 'webhook', secret },
            { kind: 'github', secret },
            { kind: 'slack', signingSecret: secret },
            { kind: 'email', id: 'mailgun', provider: 'mailgun', signingKey: secret },
            {
              kind: 'email',
              id: 'postmark',
              provider: 'postmark',
              token: secret,
              basicAuth: { username: 'u', password: secret },
            },
          ],
        }),
      ],
    });
    const shown = await manager.list();
    expect(shown[0].triggers).toHaveLength(6);
    expect(JSON.stringify(shown)).not.toContain(secret);
  });

  it('removed ones take their schedule and their token with them', async () => {
    const { manager, started } = setup();
    const saved = routine({
      id: 'saved',
      triggers: [{ kind: 'api' }, { kind: 'cron', cron: '@daily' }],
    });
    await manager.create(saved);
    const { token } = await manager.issueToken('saved.api');
    expect(await manager.remove('saved')).toBe(true);
    expect(await manager.remove('saved')).toBe(false);
    expect(await manager.scheduler.list()).toEqual([]);
    await manager.create(saved);
    const answer = await manager.handle(
      'saved.api',
      'fire',
      request({}, { authorization: `Bearer ${token}` })
    );
    expect(answer.status).toBe(401);
    expect(started).toEqual([]);
  });

  it('issue a token only for an API trigger without one of its own', async () => {
    const { manager } = setup({ routines: [api(), cron({ id: 'timed' })] });
    await expect(manager.issueToken('digest.api')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(manager.issueToken('timed.cron')).rejects.toMatchObject({
      code: 'TRIGGER_NOT_FOUND',
    });
  });

  it.each<[string, RoutineDefinition]>([
    ['the id of one in code', api()],
    ['no prompt', routine({ id: 'x', prompt: ' ' })],
    ['a target in code', routine({ id: 'x', target: { agent: worker() } })],
    ['no target', routine({ id: 'x', target: {} as RoutineDefinition['target'] })],
    ['a limit of none', routine({ id: 'x', maxConcurrent: 0 })],
    ['a thread without an id', routine({ id: 'x', session: { threadId: '' } })],
    ['a window back in time', routine({ id: 'x', catchUpWindowMs: -1 })],
    ['two triggers of one id', cron({ id: 'x', triggers: [{ kind: 'api' }, { kind: 'api' }] })],
    ['an id that would split wrong', routine({ id: 'x', triggers: [{ kind: 'api', id: 'a.b' }] })],
    ['no events an hour', routine({ id: 'x', triggers: [{ kind: 'api', maxPerHour: 0 }] })],
  ])('are not saved with %s', async (_label, definition) => {
    const { manager } = setup({ routines: [api()] });
    await expect(manager.create(definition)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await manager.store.listRoutines()).toEqual([]);
  });

  it('pause as a whole, by hand or in their definition, and refuse a name nobody has', async () => {
    freeze();
    const { manager, started } = setup({
      routines: [
        routine({
          triggers: [
            { kind: 'api', token: 't' },
            { kind: 'cron', cron: '0 * * * *' },
          ],
        }),
        api({ id: 'off', enabled: false }),
      ],
    });
    await manager.start();
    const status = async (id: string) =>
      (await manager.handle(id, 'fire', request({}, { authorization: 'Bearer t' }))).status;
    await manager.setEnabled('digest', false);
    expect(await status('digest.api')).toBe(409);
    expect(await status('off.api')).toBe(409);
    vi.setSystemTime(NOW + HOUR);
    await manager.scheduler.processNow();
    expect(started).toEqual([]);
    await manager.setEnabled('digest', true);
    expect((await manager.get('digest'))?.triggers[1].nextFireAt).toBe(NOW + HOUR + 30 * MINUTE);
    expect(await status('digest.api')).toBe(202);
    started[0].settle.ok('done');
    for (const id of ['gone', 'digest.gone', 'gone.api']) {
      await expect(manager.setEnabled(id, true)).rejects.toMatchObject({
        code: 'TRIGGER_NOT_FOUND',
      });
    }
  });

  it('keep one schedule across restarts, brought in line with their definition', async () => {
    freeze();
    const schedules = new InMemoryTimerStore();
    const store = new experimental_InMemoryRoutineStore();
    const start = async (definition: RoutineDefinition) => {
      const { manager } = setup({ store, schedules, routines: [definition] });
      await manager.start();
      await manager.stop();
      return schedules.getPending();
    };
    const [first] = await start(cron());
    expect(first).toMatchObject({
      cron: '0 * * * *',
      catchUp: 'latest',
      catchUpWindowMs: 7 * 24 * HOUR,
      firesAt: NOW + 30 * MINUTE,
    });
    const { id } = first;
    vi.setSystemTime(NOW + MINUTE);
    expect(await start(cron())).toEqual([expect.objectContaining({ id, firesAt: first.firesAt })]);
    expect(
      await start(
        cron({ catchUp: 'none', catchUpWindowMs: 5, enabled: false }, { cron: '45 * * * *' })
      )
    ).toEqual([
      expect.objectContaining({
        id,
        cron: '45 * * * *',
        firesAt: NOW + 15 * MINUTE,
        catchUp: 'none',
        catchUpWindowMs: 5,
        enabled: false,
      }),
    ]);
    expect(await start(cron({}, { timezone: 'Asia/Kolkata' }))).toEqual([
      expect.objectContaining({ id, timezone: 'Asia/Kolkata', firesAt: NOW + HOUR, enabled: true }),
    ]);
    expect(await start(api())).toEqual([]);
  });

  it('drop a schedule whose trigger is gone, instead of firing it', async () => {
    const schedules = new InMemoryTimerStore();
    await schedules.schedule({
      workflowId: 'routines',
      runId: 'digest',
      nodeId: 'cron',
      firesAt: Date.now() - 1,
      type: 'cron',
      cron: '0 * * * *',
      trigger: { routineId: 'gone', triggerId: 'cron' },
    });
    const { manager, started, errors } = setup({ schedules, routines: [api()] });
    await manager.scheduler.processNow();
    expect(started).toEqual([]);
    expect(await schedules.getPending()).toEqual([]);
    expect(errors().join()).toMatch(/gone\.cron, which is gone/);
  });

  it('fire each occurrence once, though two managers share the stores', async () => {
    freeze();
    const shared = {
      schedules: new InMemoryTimerStore(),
      store: new experimental_InMemoryRoutineStore(),
      routines: [cron({ overlap: 'parallel' })],
    };
    const [a, b] = [setup(shared), setup(shared)];
    await a.manager.start();
    await b.manager.start();
    expect(await shared.schedules.getPending()).toHaveLength(1);
    for (let hour = 1; hour <= 2; hour++) {
      vi.setSystemTime(NOW + hour * HOUR);
      await Promise.all([a.manager.scheduler.processNow(), b.manager.scheduler.processNow()]);
    }
    const runIds = [...a.started, ...b.started].map((run) => run.options.runId);
    expect(runIds.sort()).toEqual([
      `trg_digest.cron.${NOW + 30 * MINUTE}`,
      `trg_digest.cron.${NOW + 90 * MINUTE}`,
    ]);
    const recorded = await a.manager.history();
    expect(recorded.map((run) => run.scheduledFor).sort()).toEqual([
      NOW + 30 * MINUTE,
      NOW + 90 * MINUTE,
    ]);
    for (const run of [...a.started, ...b.started]) run.settle.ok('done');
  });
});

describe('routines of plugins', () => {
  const plugged = (
    definitions: RoutineDefinition[],
    pluginTargets?: TriggersConfig['pluginTargets']
  ) => {
    let entries: PluginRoutineEntry[] = definitions.map((definition) => ({
      plugin: 'p@code',
      routine: definition,
    }));
    const listeners: (() => void)[] = [];
    const made = setup(pluginTargets ? { pluginTargets } : {}, {
      plugins: {
        routines: () => entries,
        lease: () => ({ release: () => undefined, snapshot: {} as never }),
        onChange: (listener) => {
          listeners.push(listener);
          return () => void listeners.splice(listeners.indexOf(listener), 1);
        },
      },
    });
    const change = async (next: RoutineDefinition[]) => {
      entries = next.map((definition) => ({ plugin: 'p@code', routine: definition }));
      for (const listener of listeners) listener();
      await made.manager.idle();
    };
    return { ...made, change, listeners };
  };
  const targets = { agents: ['worker'], workflows: ['flow'] };

  it.each<[string, Partial<RoutineDefinition>, TriggersConfig['pluginTargets'], RegExp]>([
    ['with no target allowed', {}, undefined, /targets agent worker/],
    ['on another agent', { target: { agent: 'admin' } }, targets, /targets agent admin/],
    ['on another workflow', { target: { workflow: 'x' } }, targets, /targets workflow x/],
    ['in a thread of its choice', { session: { threadId: 'ceo' } }, targets, /continue a thread/],
    ['for a user', { userId: 'ceo' }, targets, /userId or owner/],
    ['for an owner', { owner: { channelId: 'c' } as never }, targets, /userId or owner/],
    [
      'with a broken schedule',
      { triggers: [{ kind: 'cron', cron: 'nope' }] },
      targets,
      /p:job\.cron: Invalid cron/,
    ],
  ])('do not run %s', async (_label, extra, pluginTargets, error) => {
    const { manager, errors } = plugged([api({ id: 'p:job', ...extra })], pluginTargets);
    await manager.start();
    expect(await manager.list()).toEqual([]);
    expect(errors().join()).toMatch(error);
    await expect(manager.fire('p:job.api')).rejects.toMatchObject({ code: 'TRIGGER_NOT_FOUND' });
  });

  it('come, change and go with their plugin, their schedules too', async () => {
    const timed = (expression: string) =>
      routine({ id: 'p:job', triggers: [{ kind: 'cron', cron: expression }] });
    const { manager, change, listeners } = plugged([timed('0 1 * * *')], targets);
    await manager.start();
    const [entry] = await manager.scheduler.list();
    expect(entry.cron).toBe('0 1 * * *');
    await change([timed('0 2 * * *')]);
    expect(await manager.scheduler.list()).toEqual([
      expect.objectContaining({ id: entry.id, cron: '0 2 * * *' }),
    ]);
    await change([]);
    expect(await manager.list()).toEqual([]);
    expect(await manager.scheduler.list()).toEqual([]);
    await manager.stop();
    expect(listeners).toEqual([]);
  });

  it('never take the place of a routine in code', async () => {
    const { manager, change } = plugged([], targets);
    await manager.create(routine({ id: 'p:job', prompt: 'from the store' }));
    await manager.start();
    await change([routine({ id: 'p:job', prompt: 'from the plugin' })]);
    expect((await manager.get('p:job'))?.origin).toBe('plugin');
    const code = setup(
      { routines: [routine({ id: 'p:job', prompt: 'from code' })], pluginTargets: targets },
      {
        plugins: {
          routines: () => [
            { plugin: 'p@code', routine: routine({ id: 'p:job', prompt: 'from the plugin' }) },
          ],
          lease: () => ({ release: () => undefined, snapshot: {} as never }),
          onChange: () => () => undefined,
        },
      }
    );
    await code.manager.start();
    expect((await code.manager.list()).map((info) => info.routine.prompt)).toEqual(['from code']);
  });
});

describe('tasks agents gave themselves', () => {
  const add = (
    manager: experimental_TriggerManager,
    metadata: Record<string, unknown> = {},
    agent = 'worker'
  ) =>
    manager.scheduler.add({
      at: NOW,
      trigger: { agent },
      metadata: { description: 'Remind', source: 'agent', ...metadata },
    });

  it('go on in the thread and for the user they were set for', async () => {
    freeze();
    const { manager, started } = setup();
    const task = await add(manager, { threadId: 'chat', userId: 'alice' });
    await manager.scheduler.processNow();
    expect(started[0].options).toMatchObject({
      threadId: 'chat',
      userId: 'alice',
      runId: `trg_${task.id}_${NOW}`,
    });
    started[0].settle.ok('x'.repeat(301));
    await manager.idle();
    expect(await manager.scheduler.get(task.id)).toMatchObject({ fired: true });
    expect(await manager.inbox.list()).toMatchObject([
      {
        kind: 'result',
        title: 'Scheduled task: Remind',
        userId: 'alice',
        body: 'x'.repeat(301),
      },
    ]);
  });

  it('that fail are tried again after 1, 2, 4 and 8 seconds, then told of once', async () => {
    freeze();
    const { manager, started } = setup();
    const { id } = await add(manager);
    const waits: number[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(await manager.inbox.list()).toEqual([]);
      await manager.scheduler.processNow();
      expect(started).toHaveLength(attempt + 1);
      started[attempt].settle.fail(new Error(`down ${attempt}`));
      await manager.idle();
      const entry = await manager.scheduler.get(id);
      waits.push(entry!.firesAt - Date.now());
      vi.setSystemTime(entry!.firesAt);
    }
    expect(waits.slice(0, 4)).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(await manager.inbox.list()).toMatchObject([
      { kind: 'failure', title: 'Scheduled task failed: Remind', summary: 'down 4' },
    ]);
    await manager.scheduler.processNow();
    expect(started).toHaveLength(5);
    expect(await manager.scheduler.get(id)).toMatchObject({
      fired: false,
      lastRunStatus: 'skipped',
    });
  });

  it('of best effort are told of at once and not tried again', async () => {
    freeze();
    const { manager, started } = setup();
    const { id } = await add(manager, { bestEffort: true });
    await manager.scheduler.processNow();
    started[0].settle.fail(new Error('down'));
    await manager.idle();
    expect(await manager.scheduler.get(id)).toMatchObject({ fired: true, lastError: 'down' });
    expect((await manager.inbox.list()).map((item) => item.kind)).toEqual(['failure']);
  });

  it('are held past five minutes while their run goes on, and started once', async () => {
    freeze();
    const { manager, started } = setup();
    const { id } = await add(manager);
    await manager.scheduler.processNow();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect((await manager.scheduler.get(id))!.firesAt).toBeGreaterThan(Date.now());
    await manager.scheduler.processNow();
    expect(started).toHaveLength(1);
    started[0].settle.ok('done');
    await manager.idle();
    expect((await manager.scheduler.get(id))?.fired).toBe(true);
  });

  it('of an agent that is gone start nothing', async () => {
    freeze();
    const { manager, started } = setup();
    const { id } = await add(manager, {}, 'nobody');
    await manager.scheduler.processNow();
    expect(started).toEqual([]);
    expect(await manager.scheduler.get(id)).toMatchObject({
      consecutiveErrors: 1,
      lastError: expect.stringContaining('nobody'),
    });
  });
});

describe('durable runs a stopped process left', () => {
  it('of a routine that is gone end without an item, their record dropped', async () => {
    const store = new experimental_InMemoryRoutineStore();
    await store.saveActiveRun({
      runId: 'trg_gone.api.1',
      kind: 'routine',
      eventId: 'e',
      triggerId: 'gone.api',
      routineId: 'gone',
      source: 'api',
      at: 1,
      threadId: 't',
    });
    const base = fakeRuntime();
    const { manager, errors } = setup(
      { store, inbox: new experimental_InMemoryInboxStore() },
      {
        durable: true,
        recoverRuns: async () => ({
          resumed: [
            { runId: 'trg_gone.api.1', handle: base.runtime.start(worker(), { input: 'x' }) },
          ],
          kept: ['trg_gone.api.1'],
        }),
      }
    );
    await manager.start();
    expect(errors().join()).toMatch(/came back, but the routine is gone/);
    base.started[0].settle.ok('done');
    await vi.waitFor(async () => expect(await store.listActiveRuns()).toEqual([]));
    expect(await manager.inbox.list()).toEqual([]);
  });
});
