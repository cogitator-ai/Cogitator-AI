import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CheckpointQuery,
  ExecutionCheckpoint,
  ExecutionStep,
  Message,
  RunResult,
  ToolResult,
} from '@cogitator-ai/types';
import { InMemoryTraceStore } from '../learning/trace-store';
import { InMemoryCheckpointStore, TraceComparator } from '../time-travel/index';
import { toolStep, traceOf } from './helpers/causal';

const checkpoint = (
  id: string,
  overrides: Partial<ExecutionCheckpoint> = {}
): ExecutionCheckpoint => ({
  id,
  traceId: 'tr1',
  runId: 'r1',
  agentId: 'a1',
  stepIndex: 0,
  messages: [{ role: 'user', content: 'q' }],
  toolResults: {},
  pendingToolCalls: [],
  createdAt: new Date(0),
  ...overrides,
});
const idsOf = (checkpoints: ExecutionCheckpoint[]) => checkpoints.map((each) => each.id);

describe('InMemoryCheckpointStore', () => {
  let store: InMemoryCheckpointStore;

  beforeEach(() => {
    store = new InMemoryCheckpointStore();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each<[CheckpointQuery, string[]]>([
    [{}, ['b', 'a', 'd', 'c']],
    [{ traceId: 'tr1' }, ['b', 'a', 'c']],
    [{ runId: 'r1' }, ['b', 'a']],
    [{ agentId: 'a2' }, ['d', 'c']],
    [{ label: 'x' }, ['a', 'd']],
    [{ traceId: 'tr1', agentId: 'a2' }, ['c']],
    [{ traceId: 'tr1', runId: 'r1', label: 'x' }, ['a']],
    [{ agentId: 'a1', runId: 'r2' }, []],
    [{ traceId: 'gone' }, []],
    [{ agentId: 'gone' }, []],
    [{ runId: 'gone' }, []],
    [{ label: 'gone' }, []],
    [{ after: new Date(1), before: new Date(4) }, ['b', 'c']],
    [{ limit: 2 }, ['b', 'a']],
  ])('finds checkpoints by %j in the order of their steps', async (query, ids) => {
    await store.save(checkpoint('a', { stepIndex: 1, label: 'x', createdAt: new Date(1) }));
    await store.save(checkpoint('b', { createdAt: new Date(2) }));
    await store.save(
      checkpoint('c', { stepIndex: 3, runId: 'r2', agentId: 'a2', createdAt: new Date(3) })
    );
    await store.save(
      checkpoint('d', {
        stepIndex: 2,
        traceId: 'tr2',
        runId: 'r3',
        agentId: 'a2',
        label: 'x',
        createdAt: new Date(4),
      })
    );

    expect(idsOf(await store.list(query))).toEqual(ids);
  });

  it('forgets what a replaced checkpoint was found by', async () => {
    await store.save(checkpoint('a', { label: 'old' }));
    const replacement = checkpoint('a', {
      traceId: 'tr2',
      agentId: 'a2',
      runId: 'r2',
      label: 'new',
    });
    await store.save(replacement);

    expect(await store.getByTrace('tr1')).toEqual([]);
    expect(await store.getByAgent('a1')).toEqual([]);
    expect(await store.list({ runId: 'r1' })).toEqual([]);
    expect(await store.getByLabel('old')).toEqual([]);
    expect(await store.getByTrace('tr2')).toEqual([replacement]);
    expect(await store.getByLabel('new')).toEqual([replacement]);
  });

  it('deletes one checkpoint, those of an agent or all', async () => {
    for (const id of ['a', 'b']) await store.save(checkpoint(id));
    for (const id of ['c', 'd']) await store.save(checkpoint(id, { agentId: 'a2' }));

    expect(await store.delete('a')).toBe(true);
    expect(await store.delete('a')).toBe(false);
    expect(await store.load('a')).toBeNull();
    expect(idsOf(await store.getByTrace('tr1'))).toEqual(['b', 'c', 'd']);
    await store.clear('a1');
    await store.clear('gone');
    expect(idsOf(await store.list({}))).toEqual(['c', 'd']);
    expect(idsOf(await store.getByAgent('a2', 1))).toEqual(['c']);
    await store.clear();
    expect(await store.list({})).toEqual([]);
    expect(await store.getByAgent('a2')).toEqual([]);
  });

  it('cuts a checkpoint from a trace before the result of its pending call', () => {
    const trace = traceOf(
      [toolStep('a', 1), { index: 1, type: 'llm_call', timestamp: 0, duration: 0 }, toolStep('b')],
      { traceId: 'tr1', input: 'question' }
    );
    const [first, , last] = trace.steps;

    expect(store.createFromTrace(trace, 0)).toMatchObject({
      traceId: 'tr1',
      messages: [{ role: 'user', content: 'question' }],
      toolResults: {},
      pendingToolCalls: [first.toolCall],
    });
    expect(store.createFromTrace(trace, 0).toolResults).toEqual({});
    expect(store.createFromTrace(trace, 1).pendingToolCalls).toEqual([]);
    expect(Object.keys(store.createFromTrace(trace, 2).toolResults)).toHaveLength(1);
    expect(
      store.createFromTrace(trace, 2, { label: 'here', metadata: { by: 'me' } })
    ).toMatchObject({
      toolResults: { [first.toolResult!.callId]: 1 },
      pendingToolCalls: [last.toolCall],
      label: 'here',
      metadata: { by: 'me' },
    });
    expect(Object.keys(store.createFromTrace(trace, 3).toolResults)).toHaveLength(2);
    expect(store.createFromTrace({ ...trace, traceId: undefined }, 0).traceId).toBe('t1');
  });

  describe('cutting checkpoints from a run', () => {
    const run = (
      messages: Message[],
      spans: Array<[string, Record<string, unknown>]>
    ): RunResult => ({
      output: 'final',
      runId: 'r1',
      agentId: 'a1',
      threadId: 'th1',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0, duration: 0 },
      toolCalls: [
        { id: 'c1', name: 'search', arguments: { q: 1 } },
        { id: 'c2', name: 'read', arguments: { q: 2 } },
      ],
      messages,
      trace: {
        traceId: 'tr1',
        spans: spans.map(([name, attributes], i) => ({
          id: `s${i}`,
          traceId: 'tr1',
          name,
          kind: 'internal',
          status: 'ok',
          startTime: i,
          endTime: i,
          duration: 0,
          attributes,
        })),
      },
    });
    const calling = (id: string): Message =>
      ({
        role: 'assistant',
        content: `calling ${id}`,
        toolCalls: [{ id, name: 'search', arguments: {} }],
      }) as Message;
    const returned = (id: string | undefined, content = `result of ${id}`): Message => ({
      role: 'tool',
      content,
      toolCallId: id,
      name: 'search',
    });
    const texts = (cut: ExecutionCheckpoint) => cut.messages.map((message) => message.content);

    it('counts only the calls of the run, not those of earlier turns', () => {
      const result = run(
        [
          { role: 'user', content: 'first' },
          calling('old'),
          returned('old'),
          { role: 'assistant', content: 'answer' },
          { role: 'user', content: 'second' },
          calling('c1'),
          returned('c1', '{"n":1}'),
          { role: 'assistant', content: 'final' },
        ],
        [
          ['agent.run', {}],
          ['tool.search', { 'tool.call_id': 'c1' }],
        ]
      );

      const before = store.createFromRunResult(result, 0, { label: 'here' });
      expect(before).toMatchObject({ runId: 'r1', agentId: 'a1', traceId: 'tr1', label: 'here' });
      expect(texts(before)).toEqual([
        'first',
        'calling old',
        'result of old',
        'answer',
        'second',
        'calling c1',
      ]);
      expect(before.pendingToolCalls.map((call) => call.id)).toEqual(['c1']);
      expect(before.toolResults).toEqual({});
      const after = store.createFromRunResult(result, 1);
      expect(texts(after).at(-1)).toBe('{"n":1}');
      expect(after.toolResults).toEqual({ c1: { n: 1 } });
      expect(after.pendingToolCalls).toEqual([]);
    });

    it('goes by position and name when calls have no ids', () => {
      const result = run(
        [returned(undefined, 'old'), calling('?'), returned(undefined, 'one'), calling('?')],
        [['tool.read', { result: 'one' }]]
      );

      const before = store.createFromRunResult(result, 0);
      expect(texts(before)).toEqual(['old', 'calling ?']);
      expect(before.pendingToolCalls.map((call) => call.id)).toEqual(['c2']);
      expect(texts(store.createFromRunResult(result, 1))).toEqual([
        'old',
        'calling ?',
        'one',
        'calling ?',
      ]);
    });

    it('takes the result from the span when the messages do not have it', () => {
      const result = run(
        [],
        [
          ['tool.search', { call_id: 'c1', result: 5 }],
          ['tool.read', { 'tool.call_id': 'c2' }],
        ]
      );

      expect(store.createFromRunResult(result, 2).toolResults).toEqual({ c1: 5 });
    });

    it('starts a run without tool calls before its answer', () => {
      const messages: Message[] = [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi there' },
      ];

      expect(texts(store.createFromRunResult(run(messages, []), 0))).toEqual(['hello']);
    });

    it('saves one for every tool call', async () => {
      const spans: Array<[string, Record<string, unknown>]> = [
        ['tool.search', { 'tool.call_id': 'c1' }],
        ['llm.chat', {}],
        ['tool.read', { 'tool.call_id': 'c2' }],
      ];

      const all = await store.createAllFromRunResult(run([], spans), { labelPrefix: 'p' });

      expect(all.map((each) => [each.label, each.pendingToolCalls[0].id])).toEqual([
        ['p_step_0', 'c1'],
        ['p_step_1', 'c2'],
      ]);
      expect(await store.getByTrace('tr1')).toEqual(all);
      expect((await store.createAllFromRunResult(run([], spans)))[0].label).toBeUndefined();
    });
  });
});

describe('TraceComparator', () => {
  const comparator = new TraceComparator({ traceStore: new InMemoryTraceStore() });
  const said = (response: string): ExecutionStep => ({
    index: 0,
    type: 'llm_call',
    timestamp: 0,
    duration: 0,
    response,
  });
  const called = (
    name: string,
    args: Record<string, unknown>,
    toolResult?: Partial<ToolResult>
  ) => ({
    ...toolStep(name),
    toolCall: { id: 'c', name, arguments: args },
    toolResult: toolResult && { callId: 'c', name, result: 1, ...toolResult },
  });

  it.each<[string, ExecutionStep, ExecutionStep, string, string[] | undefined]>([
    ['the same answer', said('a'), said('a'), 'identical', undefined],
    ['another answer', said('a'), said('b'), 'similar', ['LLM response differs']],
    ['another kind', said('a'), called('x', {}), 'different', ['Type: llm_call → tool_call']],
    ['the same call', called('x', { n: 1 }, {}), called('x', { n: 1 }, {}), 'identical', undefined],
    ['another tool', called('x', {}), called('y', {}), 'different', ['Tool: x → y']],
    [
      'other arguments',
      called('x', { n: 1 }),
      called('x', { n: 2 }),
      'different',
      ['Tool arguments differ'],
    ],
    ['a new result', called('x', {}), called('x', {}, {}), 'different', ['Tool result added']],
    ['no result', called('x', {}, {}), called('x', {}), 'different', ['Tool result removed']],
    [
      'another result',
      called('x', {}, { result: [1] }),
      called('x', {}, { result: [2] }),
      'different',
      ['Result data differs'],
    ],
    [
      'a result of another tool',
      called('x', {}, {}),
      called('x', {}, { name: 'y' }),
      'different',
      ['Tool name: x → y'],
    ],
    [
      'a new error',
      called('x', {}, {}),
      called('x', {}, { error: 'e' }),
      'different',
      ['Error added: e'],
    ],
    [
      'no error',
      called('x', {}, { error: 'e' }),
      called('x', {}, {}),
      'different',
      ['Error removed: e'],
    ],
    [
      'another error',
      called('x', {}, { error: 'e' }),
      called('x', {}, { error: 'f' }),
      'different',
      ['Error changed: e → f'],
    ],
  ])('tells a step with %s', (_, step1, step2, status, differences) => {
    expect(comparator.compareSteps(step1, step2)).toMatchObject({ status, step1, step2 });
    expect(comparator.compareSteps(step1, step2).differences).toEqual(differences);
  });

  it('compares whole traces', () => {
    const usage = (tokens: number) => ({ inputTokens: tokens, outputTokens: 1, cost: 0 });
    const before = traceOf([said('a'), called('x', {}), called('z', {})], {
      id: 'before',
      score: 0.7,
      duration: 1000,
      usage: usage(10),
    });
    const after = traceOf([said('b'), called('y', {})], {
      id: 'after',
      score: 0.9,
      duration: 800,
      usage: usage(15),
      metrics: { ...before.metrics, success: false },
    });

    const diff = comparator.computeDiff(before, after);

    expect(diff).toMatchObject({
      trace1Id: 'before',
      trace2Id: 'after',
      divergencePoint: 1,
      commonSteps: 1,
      trace1OnlySteps: 1,
      trace2OnlySteps: 0,
      metricsDiff: {
        success: { trace1: true, trace2: false },
        score: { trace1: 0.7, trace2: 0.9, delta: expect.closeTo(0.2) },
        tokens: { trace1: 11, trace2: 16, delta: 5 },
        duration: { trace1: 1000, trace2: 800, delta: -200 },
      },
    });
    expect(diff.stepDiffs.map((step) => [step.index, step.status])).toEqual([
      [0, 'similar'],
      [1, 'different'],
      [2, 'only_in_1'],
    ]);
    expect(comparator.computeDiff(after, before)).toMatchObject({
      trace1OnlySteps: 0,
      trace2OnlySteps: 1,
    });
    const text = comparator.formatDiff(diff);
    for (const line of [
      'Trace 1: before\nTrace 2: after',
      'Traces diverged at step 1',
      'Score:    0.700 → 0.900 (+0.2',
      'Tokens:   11 → 16 (+5)',
      'Duration: 1000ms → 800ms (-200ms)',
      '≈ Step 0: similar\n   └─ LLM response differs',
      '✗ Step 1: different\n   └─ Tool: x → y',
      '◀ Step 2: only_in_1',
    ]) {
      expect(text).toContain(line);
    }
  });

  it.each<[string, ExecutionStep[], ExecutionStep[], number | undefined]>([
    ['nowhere', [said('a'), said('b')], [said('a'), said('c')], undefined],
    ['where one ends', [said('a')], [said('a'), said('b')], 1],
    ['at the first other step', [called('x', {}), said('a')], [called('y', {})], 0],
  ])('finds that traces part %s', (_, steps1, steps2, point) => {
    expect(comparator.findDivergencePoint(steps1, steps2)).toBe(point);
  });

  it('refuses to compare a trace it does not have', async () => {
    const traceStore = new InMemoryTraceStore();
    const stored = new TraceComparator({ traceStore });
    await traceStore.store(traceOf([], { id: 'there' }));

    expect((await stored.compare('there', 'there')).divergencePoint).toBeUndefined();
    await expect(stored.compare('gone', 'there')).rejects.toThrow('Trace not found: gone');
    await expect(stored.compare('there', 'gone')).rejects.toThrow('Trace not found: gone');
  });
});
