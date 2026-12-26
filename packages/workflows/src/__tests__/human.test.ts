import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  InMemoryApprovalStore,
  ESCALATED,
  withDelegation,
  WebhookNotifier,
  CompositeNotifier,
  executeHumanNode,
  filteredNotifier,
  priorityRouter,
  slackNotifier,
  approvalNode,
  choiceNode,
  inputNode,
  ratingNode,
  chainNode,
  managementChain,
  type HumanNodeContext,
} from '../human/index';
import type {
  ApprovalChainStep,
  ApprovalNotifier,
  ApprovalRequest,
  ApprovalResponse,
  ApprovalStore,
  HumanNodeConfig,
  WorkflowState,
} from '@cogitator-ai/types';

interface TestState extends WorkflowState {
  value: number;
}

type Approval = HumanNodeConfig<TestState>['approval'];

const NOW = Date.parse('2026-01-01T00:00:00Z');

const request = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id: 'req-1',
  workflowId: 'wf-1',
  runId: 'run-1',
  nodeId: 'node-1',
  type: 'approve-reject',
  title: 'Refund',
  assignee: 'alice',
  createdAt: NOW,
  ...overrides,
});

const response = (
  requestId: string,
  decision: unknown,
  overrides: Partial<ApprovalResponse> = {}
): ApprovalResponse => ({
  requestId,
  decision,
  respondedBy: 'manager',
  respondedAt: NOW,
  ...overrides,
});

/** A notifier that writes down what it was told. */
function recorder() {
  const told: unknown[][] = [];
  const notifier: ApprovalNotifier = {
    notify: async (r) => void told.push(['request', r.id]),
    notifyTimeout: async (r) => void told.push(['timeout', r.id]),
    notifyEscalation: async (r, reason) => void told.push(['escalation', r.id, reason]),
    notifyDelegation: async (r, from, to) => void told.push(['delegation', r.id, from, to]),
  };
  return { told, notifier };
}

async function tellAll(notifier: ApprovalNotifier, about: ApprovalRequest) {
  await notifier.notify(about);
  await notifier.notifyTimeout(about);
  await notifier.notifyEscalation(about, 'late');
  await notifier.notifyDelegation(about, 'alice', 'bob');
}

const everything = [
  ['request', 'req-1'],
  ['timeout', 'req-1'],
  ['escalation', 'req-1', 'late'],
  ['delegation', 'req-1', 'alice', 'bob'],
];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('withDelegation', () => {
  it('asks the new assignee and takes the request off the old one', async () => {
    const base = new InMemoryApprovalStore();
    const onDelegation = vi.fn();
    const store = withDelegation(base, { onDelegation });
    await store.createRequest(request({ metadata: { amount: 5 } }));

    await store.submitResponse(
      response('req-1', null, {
        respondedBy: 'alice',
        delegatedTo: 'bob',
        delegationReason: 'Out of office',
      })
    );

    expect(await store.getPendingForAssignee('alice')).toEqual([]);
    const [delegated] = await store.getPendingForAssignee('bob');
    expect(delegated).toMatchObject({
      title: 'Refund',
      metadata: {
        amount: 5,
        originalRequestId: 'req-1',
        delegatedFrom: 'alice',
        delegationReason: 'Out of office',
      },
    });
    expect(onDelegation).toHaveBeenCalledExactlyOnceWith(delegated, 'alice', 'bob');

    await store.submitResponse(response(delegated.id, true));
    expect((await store.getResponse(delegated.id))?.decision).toBe(true);
    expect(onDelegation).toHaveBeenCalledTimes(1);
  });
});

describe('notifiers', () => {
  const urgent = request({ priority: 'urgent' });

  it('CompositeNotifier reaches every channel, also past one that fails', async () => {
    const { told, notifier } = recorder();
    const down: ApprovalNotifier = {
      notify: () => Promise.reject(new Error('down')),
      notifyTimeout: () => Promise.reject(new Error('down')),
      notifyEscalation: () => Promise.reject(new Error('down')),
      notifyDelegation: () => Promise.reject(new Error('down')),
    };

    await tellAll(new CompositeNotifier([down, notifier]), request());
    expect(told).toEqual(everything);
    await expect(
      new CompositeNotifier([down, notifier], { continueOnError: false }).notify(request())
    ).rejects.toThrow('down');
    expect(told).toHaveLength(4);
  });

  it('filteredNotifier passes on only what its filter takes', async () => {
    const { told, notifier } = recorder();
    const filtered = filteredNotifier(notifier, (r) => r.id === 'req-1');
    await tellAll(filtered, request({ id: 'other' }));
    expect(told).toEqual([]);
    await tellAll(filtered, request());
    expect(told).toEqual(everything);
  });

  it('priorityRouter picks the channel of the priority, else the default one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const channels = { urgent: recorder(), high: recorder(), low: recorder(), default: recorder() };
    const router = priorityRouter({
      urgent: channels.urgent.notifier,
      high: channels.high.notifier,
      low: channels.low.notifier,
      default: channels.default.notifier,
    });
    await tellAll(router, urgent);
    for (const priority of ['high', 'normal', 'low', undefined] as const) {
      await router.notify(request({ id: String(priority), priority }));
    }

    expect(channels.urgent.told).toEqual(everything);
    expect(channels.high.told).toEqual([['request', 'high']]);
    expect(channels.low.told).toEqual([['request', 'low']]);
    expect(channels.default.told).toEqual([
      ['request', 'normal'],
      ['request', 'undefined'],
    ]);
    expect(warn).not.toHaveBeenCalled();

    await tellAll(priorityRouter({}), urgent);
    expect(warn).toHaveBeenCalledTimes(4);
  });

  describe('WebhookNotifier', () => {
    type Fetch = (url: string, init: RequestInit) => Promise<Partial<Response>>;
    const fetchMock = vi.fn<Fetch>();
    const bodies = () =>
      fetchMock.mock.calls.map(
        ([, init]) => JSON.parse(String(init.body)) as Record<string, unknown>
      );

    beforeEach(() => {
      fetchMock.mockReset().mockResolvedValue({ ok: true });
      vi.stubGlobal('fetch', fetchMock);
    });

    it('posts every event with the request and what is special about it', async () => {
      const notifier = new WebhookNotifier({
        url: 'https://example.com/hook',
        headers: { 'X-Key': 'k' },
      });
      await tellAll(notifier, request({ timeoutAction: 'reject', metadata: { state: 'secret' } }));

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://example.com/hook');
      expect(init).toMatchObject({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Key': 'k' },
      });
      expect(bodies()).toEqual(
        [
          { event: 'request' },
          { event: 'timeout', action: 'reject' },
          { event: 'escalation', reason: 'late' },
          { event: 'delegation', from: 'alice', to: 'bob' },
        ].map((extra) => ({ ...extra, request: request(), timestamp: NOW }))
      );
    });

    it.each<[string, () => Promise<Partial<Response>>, number, string]>([
      ['a server error', async () => ({ ok: false, status: 503 }), 3, 'Webhook failed: 503'],
      ['too many requests', async () => ({ ok: false, status: 429 }), 3, 'Webhook failed: 429'],
      ['a network error', () => Promise.reject(new Error('refused')), 3, 'refused'],
      ['a refusal', async () => ({ ok: false, status: 404 }), 1, 'Webhook failed: 404'],
    ])('after %s tries as often as it makes sense', async (_name, answer, calls, message) => {
      const start = Date.now();
      const at: number[] = [];
      fetchMock.mockImplementation(() => {
        at.push(Date.now() - start);
        return answer();
      });
      const sent = new WebhookNotifier({ url: 'https://x/' }).notify(request());
      const failure = expect(sent).rejects.toThrow(message);
      await vi.runAllTimersAsync();
      await failure;

      expect(at).toEqual([0, 1000, 3000].slice(0, calls));
    });

    it('gives up an attempt that takes too long and tries again', async () => {
      fetchMock.mockImplementationOnce(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError'))
            );
          })
      );
      const sent = new WebhookNotifier({ url: 'https://x/', timeout: 50 }).notify(request());
      await vi.advanceTimersByTimeAsync(1050);

      await expect(sent).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('slackNotifier posts a Slack message for every event', async () => {
      const notifier = slackNotifier('https://hooks.slack/x', { channel: '#ops' });
      const about = request({
        priority: 'urgent',
        description: '5 EUR',
        escalateTo: 'boss',
        timeoutAction: 'fail',
      });
      await tellAll(notifier, about);

      const [asked, timeout, escalation, delegation] = bodies();
      expect(asked).toEqual({
        channel: '#ops',
        username: 'Approval Bot',
        icon_emoji: ':clipboard:',
        text: ':rotating_light: *New Approval Request*\n*Refund*\n5 EUR',
        attachments: [
          {
            color: 'danger',
            fields: [
              { title: 'ID', value: 'req-1', short: true },
              { title: 'Type', value: 'approve-reject', short: true },
              { title: 'Assignee', value: 'alice', short: true },
              { title: 'Priority', value: 'urgent', short: true },
            ],
          },
        ],
      });
      expect(timeout.text).toContain('Action: fail');
      expect(escalation.text).toContain('Reason: late\nEscalated to: boss');
      expect(delegation.text).toMatch(/From: alice .* To: bob/);
    });
  });
});

describe('executeHumanNode', () => {
  let store: InMemoryApprovalStore;
  let requested: ApprovalRequest[];
  const flush = () => vi.advanceTimersByTimeAsync(0);

  const run = (approval: Partial<Approval> = {}, context: Partial<HumanNodeContext> = {}) =>
    executeHumanNode<TestState>(
      { value: 10 },
      { name: 'ask', approval: { type: 'approve-reject', title: 'Refund', ...approval } },
      {
        workflowId: 'wf-1',
        runId: 'run-1',
        nodeId: 'node-1',
        approvalStore: store,
        onApprovalRequired: (r) => requested.push(r),
        ...context,
      }
    );

  const answer = (decision: unknown, index = requested.length - 1) =>
    store.submitResponse(response(requested[index].id, decision));

  beforeEach(() => {
    store = new InMemoryApprovalStore();
    requested = [];
  });

  afterEach(() => {
    store.dispose();
  });

  it('asks with what the state says, and tells the notifier once', async () => {
    const { told, notifier } = recorder();
    const node = approvalNode<TestState>('review', {
      title: 'Review',
      description: (state) => `value ${state.value}`,
      assignee: (state) => (state.value > 5 ? 'senior' : 'junior'),
      timeout: 1000,
      timeoutAction: 'reject',
      priority: 'high',
    });
    const running = run(node.approval, { approvalNotifier: notifier });
    await flush();

    const [pending] = await store.getPendingForAssignee('senior');
    expect(pending).toMatchObject({
      workflowId: 'wf-1',
      runId: 'run-1',
      nodeId: 'node-1',
      type: 'approve-reject',
      title: 'Review',
      description: 'value 10',
      deadline: NOW + 1000,
      timeoutAction: 'reject',
      priority: 'high',
      metadata: { state: { value: 10 } },
    });
    expect(told).toEqual([['request', pending.id]]);

    await answer(true);
    expect(await running).toMatchObject({
      approved: true,
      decision: true,
      state: { value: 10 },
      timedOut: false,
      escalated: false,
      withdrawn: false,
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(told).toHaveLength(1);
  });

  const choices = [
    { id: 'a', label: 'A', value: 'a' },
    { id: 'b', label: 'B', value: 'b' },
  ];
  it.each<[string, Approval, unknown, boolean]>([
    ['approval', approvalNode('n', { title: 'T' }).approval, true, true],
    ['approval', approvalNode('n', { title: 'T' }).approval, 'approve', true],
    ['approval', approvalNode('n', { title: 'T' }).approval, false, false],
    ['approval', approvalNode('n', { title: 'T' }).approval, 'yes', false],
    ['choice', choiceNode('n', { title: 'T', choices }).approval, 'b', true],
    ['choice', choiceNode('n', { title: 'T', choices }).approval, null, false],
    ['input', inputNode('n', { title: 'T' }).approval, 'my text', true],
    ['input', inputNode('n', { title: 'T' }).approval, '  ', false],
    ['rating', ratingNode('n', { title: 'T' }).approval, 0, true],
    ['rating', ratingNode('n', { title: 'T' }).approval, '4', false],
  ])(
    'takes %s nodes answered as %o %o for approved: %s',
    async (_n, approval, decision, approved) => {
      const running = run(approval);
      await flush();
      expect(requested[0].choices).toEqual(approval.choices);
      await answer(decision);
      expect(await running).toMatchObject({ approved, decision });
    }
  );

  it.each<[Partial<Approval>, boolean, unknown]>([
    [{ timeoutAction: 'approve' }, true, true],
    [{ timeoutAction: 'reject' }, false, false],
    [{ timeoutAction: 'fail' }, false, { error: 'Timeout exceeded, no response received' }],
    [{ timeoutAction: 'escalate' }, false, { error: 'Timeout exceeded, no response received' }],
    [{ type: 'multi-choice', choices }, false, { error: 'Timeout exceeded, no response received' }],
  ])(
    'when nobody answers in time, %o makes it approved: %s',
    async (approval, approved, decision) => {
      const { told, notifier } = recorder();
      const running = run({ timeout: 50, ...approval }, { approvalNotifier: notifier });
      await vi.advanceTimersByTimeAsync(49);
      expect(await store.getPendingRequests()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(await running).toMatchObject({ approved, decision, timedOut: true, escalated: false });
      expect(told.map(([event]) => event)).toEqual(['request', 'timeout']);
      expect(await store.getPendingRequests()).toEqual([]);
    }
  );

  it('keeps an answer that beat the timeout from another process', async () => {
    const unseen: ApprovalStore = Object.assign(Object.create(store) as InMemoryApprovalStore, {
      onResponse: () => () => undefined,
    });
    const running = run({ timeout: 30, timeoutAction: 'reject' }, { approvalStore: unseen });
    await flush();
    await answer(true);
    await vi.advanceTimersByTimeAsync(30);

    expect(await running).toMatchObject({
      approved: true,
      timedOut: false,
      response: { respondedBy: 'manager' },
    });
  });

  it('reports a request deleted while waiting as withdrawn', async () => {
    const running = run({ type: 'free-form' });
    await flush();
    await store.deleteRequest(requested[0].id);

    expect(await running).toMatchObject({ approved: false, withdrawn: true });
  });

  it('withdraws the request when the run is aborted, and asks again after it resumes', async () => {
    const controller = new AbortController();
    const running = run({ timeout: 1000 }, { signal: controller.signal });
    const failure = expect(running).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    controller.abort();
    await failure;
    expect(await store.getPendingRequests()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    const again = run();
    await flush();
    await answer(true);
    expect((await again).approved).toBe(true);
    expect(requested).toHaveLength(2);
  });

  it('asks nothing in a run that is already aborted', async () => {
    await expect(run({}, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(await store.getPendingRequests()).toEqual([]);
    expect(requested).toEqual([]);
  });

  it('is not stopped by an observer that throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const running = run(
      {},
      {
        onApprovalRequired: (r) => {
          requested.push(r);
          throw new Error('observer down');
        },
      }
    );
    await flush();
    await answer(true);
    expect((await running).approved).toBe(true);
  });

  describe('escalation', () => {
    const HALF_AN_HOUR = 30 * 60_000;
    const escalating: Partial<Approval> = {
      assignee: 'agent',
      assigneeGroup: ['agents'],
      timeout: 20,
      timeoutAction: 'escalate',
      escalateTo: 'supervisor',
    };

    it('hands a request nobody answered to the next person, whose answer counts', async () => {
      const { told, notifier } = recorder();
      const running = run(escalating, { approvalNotifier: notifier });
      await vi.advanceTimersByTimeAsync(20);

      const [first, second] = requested;
      expect(second).toMatchObject({
        assignee: 'supervisor',
        assigneeGroup: undefined,
        deadline: NOW + 20 + HALF_AN_HOUR,
        metadata: { state: { value: 10 }, escalatedFrom: 'agent' },
      });
      expect(told).toEqual([
        ['request', first.id],
        ['timeout', first.id],
        ['escalation', first.id, 'Timeout exceeded'],
        ['request', second.id],
      ]);

      await answer(true);
      expect(await running).toMatchObject({
        approved: true,
        escalated: true,
        timedOut: false,
        response: { respondedBy: 'manager' },
      });
      expect(await store.getPendingRequests()).toEqual([]);
      expect(await store.getResponse(first.id)).toMatchObject({ respondedBy: ESCALATED });
    });

    it('gives a node that runs again the decision of the escalation', async () => {
      const running = run(escalating);
      await vi.advanceTimersByTimeAsync(20);
      await answer(true);
      await running;

      expect(await run(escalating)).toMatchObject({ approved: true, escalated: true });
      expect(requested).toHaveLength(2);
    });

    it('fails when the next person does not answer in half an hour either', async () => {
      const running = run(escalating);
      await vi.advanceTimersByTimeAsync(20 + HALF_AN_HOUR - 1);
      expect(await store.getPendingForAssignee('supervisor')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(await running).toMatchObject({ approved: false, escalated: true, timedOut: true });
      expect(await store.getPendingRequests()).toEqual([]);
    });

    it('withdraws the escalated request when the run is aborted', async () => {
      const controller = new AbortController();
      const running = run(escalating, { signal: controller.signal });
      const failure = expect(running).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(20);
      controller.abort();
      await failure;

      expect(await store.getPendingForAssignee('supervisor')).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('waits longer than one timer can before it acts for nobody', async () => {
    const DAY = 24 * 60 * 60_000;
    const running = run({ timeout: 30 * DAY, timeoutAction: 'approve' });
    await vi.advanceTimersByTimeAsync(30 * DAY - 1);
    expect(await store.getPendingRequests()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(await running).toMatchObject({ approved: true, timedOut: true });
  });

  describe('delegation', () => {
    const handOn = async (index: number, to: string) =>
      withDelegation(store).submitResponse(
        response(requested[index].id, null, { respondedBy: 'alice', delegatedTo: to })
      );

    it.each([
      ['approve-reject', false, false],
      ['approve-reject', true, true],
      ['multi-choice', 'red', true],
    ] as const)(
      'takes the answer of the delegate to a %s request: %s',
      async (type, decision, approved) => {
        let settled = false;
        const running = run({ type, assignee: 'alice', assigneeGroup: ['agents'] });
        void running.then(() => (settled = true));
        await flush();
        await handOn(0, 'bob');
        await flush();

        expect(settled).toBe(false);
        expect(await store.getPendingForAssignee('agents')).toEqual([]);
        expect(await store.getPendingForAssignee('bob')).toMatchObject([
          { id: requested[1].id, metadata: { delegatedFrom: 'alice' } },
        ]);
        await answer(decision);
        expect(await running).toMatchObject({ approved, decision, escalated: false });
      }
    );

    it('follows a request handed on twice, to a node that runs again too', async () => {
      const controller = new AbortController();
      const stopped = expect(run({ assignee: 'alice' }, { signal: controller.signal })).rejects;
      const failure = stopped.toMatchObject({ name: 'AbortError' });
      await flush();
      await handOn(0, 'bob');
      await flush();
      await handOn(1, 'carol');
      await flush();
      controller.abort();
      await failure;
      expect(await store.getPendingRequests()).toEqual([]);

      const again = run({ assignee: 'alice' });
      await flush();
      expect(await store.getPendingRequests()).toMatchObject([{ assignee: 'carol' }]);
      await answer(true);
      expect(await again).toMatchObject({ approved: true, response: { respondedBy: 'manager' } });
    });

    it('gives the delegate the time the request had left', async () => {
      const running = run({ assignee: 'alice', timeout: 100, timeoutAction: 'reject' });
      await vi.advanceTimersByTimeAsync(60);
      await handOn(0, 'bob');
      await vi.advanceTimersByTimeAsync(39);
      expect(await store.getPendingForAssignee('bob')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await running).toMatchObject({ approved: false, timedOut: true });
    });

    it('follows an escalated request that is handed on', async () => {
      const running = run({ timeout: 20, timeoutAction: 'escalate', escalateTo: 'supervisor' });
      await vi.advanceTimersByTimeAsync(20);
      await handOn(1, 'deputy');
      await flush();
      expect(await store.getPendingForAssignee('deputy')).toHaveLength(1);
      await answer(true);
      expect(await running).toMatchObject({ approved: true, escalated: true });
    });

    it('asks nobody else once the request has an answer', async () => {
      const running = run({ assignee: 'alice' });
      await flush();
      await answer(true);
      await expect(handOn(0, 'bob')).rejects.toMatchObject({
        name: 'ApprovalAlreadyAnsweredError',
        existing: { decision: true },
      });
      expect(await store.getPendingForAssignee('bob')).toEqual([]);
      expect(await running).toMatchObject({ approved: true });
    });

    it('keeps the first of two hand-ons made at once', async () => {
      const running = run({ assignee: 'alice' });
      await flush();
      const both = await Promise.allSettled([handOn(0, 'bob'), handOn(0, 'carol')]);
      expect(both.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
      await flush();
      expect(await store.getPendingRequests()).toMatchObject([{ assignee: 'bob' }]);
      await answer(true);
      expect(await running).toMatchObject({ approved: true });
    });
  });

  describe('chains', () => {
    const step = (assignee: string, overrides: Partial<ApprovalChainStep> = {}) => ({
      assignee,
      required: true,
      ...overrides,
    });
    const chain = (...steps: ApprovalChainStep[]) =>
      chainNode<TestState>('chain', { title: 'Budget', chain: steps }).approval;

    it('asks one person after the other, each seeing the answers before', async () => {
      const running = run(
        managementChain<TestState>('budget', {
          title: 'Budget',
          manager: 'm',
          director: 'd',
          vp: 'v',
          timeoutPerStep: 1000,
        }).approval
      );
      for (const [i, assignee] of ['m', 'd', 'v'].entries()) {
        await flush();
        expect((await store.getPendingRequests()).map((r) => r.assignee)).toEqual([assignee]);
        expect(requested[i]).toMatchObject({
          title: `Budget (Step ${i + 1}/3)`,
          deadline: NOW + 1000,
          metadata: { chainStep: i, chainTotal: 3, role: ['Manager', 'Director', 'VP'][i] },
        });
        expect(requested[i].metadata?.previousResponses).toHaveLength(i);
        await answer(true);
      }

      expect(await running).toMatchObject({ approved: true, decision: true });
    });

    it('stops at the first required person who says no', async () => {
      const running = run(chain(step('m'), step('d')));
      await flush();
      await answer(false);

      expect(await running).toMatchObject({ approved: false, decision: false, timedOut: false });
      expect(requested).toHaveLength(1);
    });

    it('goes on past an optional no and a skipped timeout, not past a required timeout', async () => {
      const running = run(
        chain(
          step('optional', { required: false }),
          step('away', { timeout: 50, timeoutAction: 'skip' }),
          step('needed', { timeout: 50 }),
          step('never asked')
        )
      );
      await flush();
      await answer(false);
      await vi.advanceTimersByTimeAsync(100);

      expect(await running).toMatchObject({ approved: false, timedOut: true });
      expect(requested.map((r) => r.assignee)).toEqual(['optional', 'away', 'needed']);
    });
  });
});
