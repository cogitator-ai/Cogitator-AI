import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExecutionTrace,
  MetricEvaluatorConfig,
  MetricFn,
  Reflection,
  RunResult,
  TraceQuery,
} from '@cogitator-ai/types';
import {
  AgentOptimizer,
  createContainsMetric,
  createExactMatchMetric,
  createSuccessMetric,
  DemoSelector,
  InMemoryTraceStore,
  InstructionOptimizer,
  MetricEvaluator,
} from '../learning/index';
import { InMemoryInsightStore } from '../reflection/insight-store';
import { toolStep, traceOf } from './helpers/causal';
import { answer, scriptedBackend, userTexts, type ScriptedTurn } from './helpers/scripted-backend';

const DAY = 24 * 60 * 60 * 1000;

const trace = (id: string, overrides: Partial<ExecutionTrace> = {}): ExecutionTrace =>
  traceOf([], { id, runId: `run_${id}`, ...overrides });
const idsOf = (traces: ExecutionTrace[]): string[] => traces.map((each) => each.id);
const json = (value: unknown) => answer(JSON.stringify(value));
const down: ScriptedTurn = async () => {
  throw new Error('model is down');
};

afterEach(() => {
  vi.useRealTimers();
});

describe('InMemoryTraceStore', () => {
  let store: InMemoryTraceStore;

  beforeEach(() => {
    store = new InMemoryTraceStore();
  });

  it.each<[string, TraceQuery, string[]]>([
    ['everything', {}, ['c', 'other', 'a', 'b']],
    ['an agent', { agentId: 'a1' }, ['c', 'a', 'b']],
    ['an unknown agent', { agentId: 'nobody' }, []],
    ['a score', { agentId: 'a1', minScore: 0.6 }, ['c', 'a']],
    ['demos', { isDemo: true }, ['c']],
    ['no demos', { agentId: 'a1', isDemo: false }, ['a', 'b']],
    ['one of some labels', { labels: ['x', 'z'] }, ['a']],
    ['a distributed trace', { traceId: 'tr' }, ['b']],
    ['a time', { fromDate: new Date(2), toDate: new Date(3) }, ['c', 'b']],
    ['a number of traces', { limit: 2 }, ['c', 'other']],
  ])('finds traces by %s, the best first', async (_, query, ids) => {
    await store.storeMany([
      trace('a', { score: 0.6, createdAt: new Date(1), labels: ['x', 'y'] }),
      trace('b', { score: 0.5, createdAt: new Date(2), traceId: 'tr' }),
      trace('c', { score: 0.9, createdAt: new Date(3), isDemo: true }),
      trace('other', { score: 0.7, createdAt: new Date(4), agentId: 'a2' }),
    ]);

    expect(idsOf(await store.query(query))).toEqual(ids);
  });

  it('gives the traces of an agent, the latest first, and one by its run', async () => {
    await store.store(trace('old', { createdAt: new Date(1) }));
    await store.store(trace('new', { createdAt: new Date(2) }));
    await store.store(trace('other', { agentId: 'a2' }));

    expect(idsOf(await store.getAll('a1'))).toEqual(['new', 'old']);
    expect((await store.getByRunId('run_old'))?.id).toBe('old');
    expect((await store.get('new'))?.runId).toBe('run_new');
    expect(await store.getByRunId('gone')).toBeNull();
    expect(await store.get('gone')).toBeNull();
  });

  it('forgets what a replaced trace was found by', async () => {
    await store.store(trace('same', { runId: 'before', isDemo: true }));
    await store.store(trace('same', { runId: 'after', agentId: 'a2' }));

    expect(await store.getByRunId('before')).toBeNull();
    expect(await store.getAll('a1')).toEqual([]);
    expect(await store.getDemos('a1')).toEqual([]);
    expect((await store.getByRunId('after'))?.id).toBe('same');
    expect(idsOf(await store.getAll('a2'))).toEqual(['same']);
  });

  it('gives the best demos', async () => {
    await store.storeMany([
      trace('a', { score: 0.8 }),
      trace('b', { score: 0.9 }),
      trace('c', { score: 0.7 }),
      trace('d', { score: 1 }),
    ]);
    for (const id of ['a', 'b', 'c', 'gone']) await store.markAsDemo(id);
    await store.unmarkAsDemo('c');

    expect(idsOf(await store.getDemos('a1'))).toEqual(['b', 'a']);
    expect(idsOf(await store.getDemos('a1', 1))).toEqual(['b']);
    expect((await store.get('c'))?.isDemo).toBe(false);
    expect((await store.get('a'))?.isDemo).toBe(true);
  });

  it('prunes the weakest and oldest traces but never a demo first', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 100 * DAY });
    const now = new Date();
    await store.storeMany([
      trace('weak', { score: 0.3, createdAt: now }),
      trace('demo', { score: 0.1, createdAt: new Date(0), isDemo: true }),
      trace('good', { score: 0.8, createdAt: new Date(90 * DAY) }),
      trace('good but old', { score: 0.9, createdAt: new Date(50 * DAY) }),
      trace('fair', { score: 0.5, createdAt: now }),
      trace('other', { score: 0, agentId: 'a2' }),
    ]);

    expect(await store.prune('a1', 5)).toBe(0);
    expect(await store.prune('a1', 3)).toBe(2);

    expect(idsOf(await store.getAll('a1')).sort()).toEqual(['demo', 'fair', 'good']);
    expect(await store.getByRunId('run_weak')).toBeNull();
    expect(await store.getAll('a2')).toHaveLength(1);
  });

  it('counts the traces of an agent and of all', async () => {
    await store.storeMany([
      trace('a', { score: 0.95, isDemo: true }),
      trace('b', { score: 0.2 }),
      trace('c', { score: 1 }),
      trace('d', { score: 0.7 }),
      trace('other', { agentId: 'a2' }),
    ]);

    expect(await store.getStats('a1')).toEqual({
      totalTraces: 4,
      demoCount: 1,
      averageScore: expect.closeTo(0.7125),
      scoreDistribution: [
        { bucket: '0.9-1', count: 2 },
        { bucket: '0.7-0.8', count: 1 },
        { bucket: '0.2-0.3', count: 1 },
      ],
      topPerformers: ['c', 'a', 'd', 'b'],
    });
    expect(store.getGlobalStats()).toEqual({ totalTraces: 5, agentCount: 2, demoCount: 1 });

    await store.clear('a1');
    expect((await store.getStats('a1')).totalTraces).toBe(0);
    expect(store.getGlobalStats()).toEqual({ totalTraces: 1, agentCount: 1, demoCount: 0 });
    expect(await store.delete('other')).toBe(true);
    expect(await store.delete('other')).toBe(false);
  });
});

describe('MetricEvaluator', () => {
  const failedReflection = {
    analysis: { wasSuccessful: false },
  } as Reflection;

  it.each<[string, ExecutionTrace, number]>([
    ['nothing went wrong', traceOf([toolStep('a')]), 1],
    ['a tool failed', traceOf([toolStep('a'), toolStep('b', null, 'boom')]), 0],
    [
      'the run judged itself a failure',
      traceOf([
        { index: 0, type: 'reflection', timestamp: 0, duration: 0, reflection: failedReflection },
      ]),
      0,
    ],
  ])('measures success when %s', (_, run, value) => {
    expect(new MetricEvaluator().successMetric(run)).toMatchObject({ value, passed: value === 1 });
  });

  const halfFailed = traceOf([toolStep('a'), toolStep('b', null, 'boom')], {
    output: 'It is Paris',
  });
  it.each<[string, ExecutionTrace, unknown, number, boolean]>([
    ['no tool was called', traceOf([]), 'Rome', 1, true],
    ['half of the calls worked', halfFailed, undefined, 0.5, false],
    ['the output has the expected text', halfFailed, 'paris', 0.7, true],
    ['the output lacks the expected text', halfFailed, 'Rome', 0.3, false],
    ['the expected value is not text', halfFailed, { city: 'Rome' }, 0.5, false],
    ['all worked and the text is there', traceOf([toolStep('a')], { output: 'ok' }), 'ok', 1, true],
    [
      'a call has no result',
      traceOf([{ ...toolStep('a'), toolResult: undefined }]),
      undefined,
      0,
      false,
    ],
  ])('measures tool accuracy when %s', (_, run, expected, value, passed) => {
    const result = new MetricEvaluator().toolAccuracyMetric(run, expected);

    expect(result.value).toBeCloseTo(value);
    expect(result.passed).toBe(passed);
  });

  it.each([
    [10_000, 30_000, 1],
    [20_000, 30_000, 0.7],
    [0, 60_000, 0.8],
    [100_000, 300_000, 0.1],
  ])('measures the efficiency of %d tokens in %d ms', (tokens, duration, value) => {
    const run = traceOf([], {
      duration,
      usage: { inputTokens: tokens / 2, outputTokens: tokens / 2, cost: 0 },
    });

    expect(new MetricEvaluator().efficiencyMetric(run).value).toBeCloseTo(value);
  });

  it.each<[string, ScriptedTurn, number, boolean, boolean]>([
    ['a score', json({ score: 0.65, reasoning: 'x' }), 0.65, false, true],
    ['a score in a code block', answer('```json\n{"score": 0.9}\n```'), 0.9, true, true],
    ['zero', json({ score: 0 }), 0, false, false],
    ['too much', json({ score: 5 }), 1, true, true],
    ['less than nothing', json({ score: -1 }), 0, false, false],
    ['no number', json({ score: 'high' }), 0.5, false, false],
    ['no JSON', answer('great!'), 0.5, false, false],
  ])('takes %s from the judge', async (_, turn, value, complete, coherent) => {
    const evaluator = new MetricEvaluator({ llm: scriptedBackend([turn]).backend, model: 'm' });

    expect(await evaluator.completenessMetric(traceOf([]))).toMatchObject({
      value,
      passed: complete,
    });
    expect(await evaluator.coherenceMetric(traceOf([]))).toMatchObject({ value, passed: coherent });
  });

  it('gives the reasons of the judge', async () => {
    const turns = [json({ score: 1, reasoning: 'covers it all' })];
    const evaluator = new MetricEvaluator({ llm: scriptedBackend(turns).backend, model: 'm' });

    expect((await evaluator.completenessMetric(traceOf([]))).reasoning).toBe('covers it all');
  });

  it('has a neutral score when the judge is down or there is none', async () => {
    const without = new MetricEvaluator();
    const broken = new MetricEvaluator({ llm: scriptedBackend([down]).backend, model: 'm' });

    expect((await broken.completenessMetric(traceOf([]))).value).toBe(0.5);
    expect((await broken.coherenceMetric(traceOf([]))).value).toBe(0.6);
    expect((await without.coherenceMetric(traceOf([]))).value).toBe(0.7);
    expect((await without.completenessMetric(trace('a', { output: 'short' }))).passed).toBe(false);
    expect((await without.completenessMetric(trace('a', { output: 'long enough' }))).passed).toBe(
      true
    );
  });

  const metric = (name: string, value: number): [string, MetricFn] => [
    name,
    () => ({ name, value, passed: true }),
  ];
  it.each<[MetricEvaluatorConfig['aggregation'], number]>([
    ['weighted-average', 0.65],
    ['average', 0.5],
    ['min', 0.2],
    ['product', 0.16],
  ])('aggregates scores by %s', async (aggregation, score) => {
    const config: MetricEvaluatorConfig = {
      metrics: [
        { name: 'a', type: 'numeric', description: '', weight: 1 },
        { name: 'b', type: 'numeric', description: '', weight: 3 },
      ],
      aggregation,
      passThreshold: 0.5,
    };
    const evaluator = new MetricEvaluator({ config });
    evaluator.registerMetric(...metric('a', 0.2));
    evaluator.registerMetric(...metric('b', 0.8));

    const evaluation = await evaluator.evaluate(traceOf([]));

    expect(evaluation.score).toBeCloseTo(score);
    expect(evaluation.passed).toBe(score >= 0.5);
  });

  it('weighs a metric by the entry it is registered under, whatever name it returns', async () => {
    const evaluator = new MetricEvaluator({
      config: {
        metrics: [
          { name: 'mine', type: 'numeric', description: '', weight: 3 },
          { name: 'success', type: 'boolean', description: '', weight: 1 },
        ],
      },
    });
    evaluator.registerMetric('mine', () => ({ name: 'exact_match', value: 0, passed: false }));

    expect((await evaluator.evaluate(traceOf([]))).score).toBe(0.25);
  });

  it('adds a registered metric to the configured ones and lets it replace a built-in one', async () => {
    const evaluator = new MetricEvaluator({
      config: {
        metrics: [
          { name: 'success', type: 'boolean', description: '' },
          { name: 'unheard_of', type: 'numeric', description: '' },
        ],
        aggregation: 'average',
      },
    });
    evaluator.registerMetric(...metric('success', 0.1));
    evaluator.registerMetric(...metric('extra', 0.3));

    const { results } = await evaluator.evaluate(traceOf([]));

    expect(results.map((result) => [result.name, result.value])).toEqual([
      ['success', 0.1],
      ['unheard_of', 0.5],
      ['extra', 0.3],
    ]);
  });

  it('judges every trace of a batch by its own expected value', async () => {
    const evaluator = new MetricEvaluator({ config: { metrics: [], passThreshold: 1 } });
    evaluator.registerMetric('exact_match', createExactMatchMetric());

    const batch = await evaluator.evaluateBatch(
      [trace('a', { output: 'Rome' }), trace('b', { output: 'Rome' })],
      ['Rome', 'Paris']
    );

    expect([...batch].map(([id, evaluation]) => [id, evaluation.passed])).toEqual([
      ['a', true],
      ['b', false],
    ]);
  });

  it.each<[string, string | undefined, string, unknown, number]>([
    ['the same text', undefined, ' PARIS\n', 'Paris', 1],
    ['another text', undefined, 'London', 'Paris', 0],
    ['nothing expected', undefined, 'London', undefined, 1],
    ['a field', 'result.answer', '{"result":{"answer":"Paris"}}', 'Paris', 1],
    ['a field with another value', 'result.answer', '{"result":{"answer":"Rome"}}', 'Paris', 0],
    ['a missing field', 'no.such', '{"data":"hello"}', 'hello', 0],
    ['a field of plain text', 'answer', 'Paris', 'Paris', 1],
    ['a number', 'n', '{"n":4}', 4, 1],
  ])('matches exactly with %s', async (_, path, output, expected, value) => {
    expect(await createExactMatchMetric(path)(trace('a', { output }), expected)).toMatchObject({
      value,
      passed: value === 1,
    });
  });

  it.each([
    [['Paris', 'France'], 1, true],
    [['paris', 'Rome'], 0.5, true],
    [['Rome', 'Oslo', 'Paris'], 1 / 3, false],
    [[], 1, true],
  ])('looks for the keywords %j', async (keywords, value, passed) => {
    const result = await createContainsMetric(keywords)(trace('a', { output: 'Paris, France' }));

    expect(result.value).toBeCloseTo(value);
    expect(result.passed).toBe(passed);
  });

  it('has a success metric to register', async () => {
    const success = createSuccessMetric();

    expect(await success(traceOf([toolStep('a')]))).toMatchObject({ value: 1, passed: true });
    expect(await success(traceOf([toolStep('a'), toolStep('b', null, 'boom')]))).toMatchObject({
      value: 0,
      passed: false,
    });
  });
});

describe('DemoSelector', () => {
  let store: InMemoryTraceStore;

  beforeEach(() => {
    store = new InMemoryTraceStore();
  });

  const selecting = async (
    demos: Array<Partial<ExecutionTrace>>,
    options: { maxDemos?: number; diversityWeight?: number } = {}
  ) => {
    const selector = new DemoSelector({ traceStore: store, minScore: 0.5, ...options });
    for (const [i, overrides] of demos.entries()) {
      const demo = trace(`t${i}`, overrides);
      await store.store(demo);
      await selector.addDemo(demo);
    }
    return selector;
  };
  const inputs = (demos: Array<{ input: string }>) => demos.map((demo) => demo.input);

  it('prefers demos about the same thing, then better ones', async () => {
    const selector = await selecting(
      [
        { input: 'weather in Oslo', score: 0.9 },
        { input: 'explain neural networks', score: 0.8 },
        { input: 'a poem', score: 1 },
      ],
      { diversityWeight: 0 }
    );

    expect(inputs(await selector.selectDemos('a1', 'How do neural networks learn?', 2))).toEqual([
      'explain neural networks',
      'a poem',
    ]);
    expect(await selector.selectDemos('a1', 'anything', 0)).toEqual([]);
    expect(await selector.selectDemos('a2', 'anything', 3)).toEqual([]);
  });

  it('prefers a demo that differs from the first one', async () => {
    const demos = [
      { input: 'sum two numbers', score: 1 },
      { input: 'sum two numbers', score: 0.95 },
      { input: 'write a poem', score: 0.9 },
    ];

    expect(
      inputs(await (await selecting(demos, { diversityWeight: 0.5 })).selectDemos('a1', 'x', 2))
    ).toEqual(['sum two numbers', 'write a poem']);
    expect(
      inputs(await (await selecting(demos, { diversityWeight: 0 })).selectDemos('a1', 'x', 2))
    ).toEqual(['sum two numbers', 'sum two numbers']);
  });

  it('does not take a copy of any demo it already picked', async () => {
    const selector = await selecting(
      ['alpha beta', 'gamma delta', 'alpha beta', 'epsilon zeta'].map((input, i) => ({
        input,
        score: 1 - i / 20,
      })),
      { diversityWeight: 1 }
    );

    expect(new Set(inputs(await selector.selectDemos('a1', 'x', 3))).size).toBe(3);
  });

  it('knows the demos an earlier process marked', async () => {
    await selecting([{ input: 'sum two numbers', score: 0.9 }]);
    const later = new DemoSelector({ traceStore: store });

    expect(inputs(await later.selectDemos('a1', 'x', 5))).toEqual(['sum two numbers']);
    expect((await later.getDemoStats('a1')).totalDemos).toBe(1);
    expect(later.getAllDemos('a1')).toHaveLength(1);
  });

  it('refuses a weak trace', async () => {
    const selector = await selecting([{ input: 'just enough', score: 0.5 }]);
    expect(inputs(await selector.selectDemos('a1', 'x', 5))).toEqual(['just enough']);
    await store.store(trace('weak', { score: 0.49 }));

    await expect(selector.addDemo(trace('weak', { score: 0.49 }))).rejects.toThrow('below minimum');

    expect((await store.get('weak'))?.isDemo).toBe(false);
  });

  it('keeps the best demos and gives the trace of a dropped one back', async () => {
    const selector = await selecting(
      [{ score: 0.8 }, { score: 0.6 }, { score: 0.9 }].map((demo) => demo),
      { maxDemos: 2 }
    );

    expect(selector.getAllDemos('a1').map((demo) => demo.traceId)).toEqual(['t2', 't0']);
    expect(idsOf(await store.getDemos('a1'))).toEqual(['t2', 't0']);

    await selector.removeDemo(selector.getAllDemos('a1')[0].id);
    await selector.removeDemo('gone');
    expect(selector.getAllDemos('a1').map((demo) => demo.traceId)).toEqual(['t0']);
    expect(idsOf(await store.getDemos('a1'))).toEqual(['t0']);
  });

  it('counts how demos are used', async () => {
    const selector = await selecting([
      { input: 'neural networks', score: 0.8 },
      { input: 'a poem', score: 0.6 },
    ]);
    await selector.selectDemos('a1', 'neural networks', 1);

    const [first, second] = selector.getAllDemos('a1');
    expect(await selector.getDemoStats('a1')).toMatchObject({
      totalDemos: 2,
      averageScore: expect.closeTo(0.7),
      usageDistribution: [
        { demoId: first.id, count: 1 },
        { demoId: second.id, count: 0 },
      ],
      coverageGaps: [expect.any(String)],
    });
    expect(selector.getDemo(first.id)?.traceId).toBe('t0');
    expect(await selector.getDemoStats('a2')).toMatchObject({ totalDemos: 0, averageScore: 0 });
  });

  it('writes demos with their first five tool calls into a prompt', async () => {
    const steps = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => toolStep(name));
    const selector = await selecting([
      { input: '2+2?', output: '4', score: 1, steps },
      { input: 'hi', output: 'hello', score: 0.9 },
    ]);

    expect(selector.formatDemosForPrompt(selector.getAllDemos('a1'))).toBe(
      '\n\nHere are some examples of successful executions:\n\n' +
        'Example 1:\nInput: 2+2?\nOutput: 4\n' +
        'Steps: Used a tool → Used b tool → Used c tool → Used d tool → Used e tool\n\n' +
        'Example 2:\nInput: hi\nOutput: hello'
    );
    expect(selector.formatDemosForPrompt([])).toBe('');
  });
});

describe('InstructionOptimizer', () => {
  const gaps = json({ gaps: [{ description: 'vague', frequency: 9, suggestedFix: 'be exact' }] });
  const candidates = (...instructions: string[]) =>
    json({ candidates: [...instructions.map((text) => ({ instructions: text })), null, {}] });
  const optimizing = (turns: ScriptedTurn[], insightStore?: InMemoryInsightStore) => {
    const { backend, requests } = scriptedBackend(turns);
    const optimizer = new InstructionOptimizer({
      llm: backend,
      model: 'm',
      traceStore: new InMemoryTraceStore(),
      insightStore,
      candidateCount: 2,
    });
    const optimize = (traces = [trace('a', { score: 0.2, input: 'question' })]) =>
      optimizer.optimize('a1', 'Answer.', { traces });
    return { optimize, requests };
  };

  it('takes the candidate judged best and works its weaknesses in', async () => {
    const { optimize, requests } = optimizing([
      gaps,
      candidates('first', 'second', 'one too many'),
      json({ score: 0.6, weaknesses: ['long'] }),
      json({ score: 0.9, weaknesses: ['no examples'] }),
      json({ score: 0.3 }),
      json({ instructions: 'second, with examples' }),
      json({ score: 0.95 }),
    ]);

    const result = await optimize();

    expect(result).toMatchObject({
      originalInstructions: 'Answer.',
      optimizedInstructions: 'second, with examples',
      improvement: expect.closeTo(0.65),
      candidatesEvaluated: 2,
      gapsAddressed: [{ description: 'vague', frequency: 5, suggestedFix: 'be exact' }],
    });
    expect(requests).toHaveLength(7);
    const texts = requests.map((request) => userTexts(request)[0]);
    expect(texts[0]).toContain('question');
    expect(texts[1]).toContain('vague');
    expect(texts[4]).toContain('Answer.');
    expect(texts[5]).toContain('1. no examples');
    expect(texts[5]).not.toContain('long');
    expect(texts[6]).toContain('second, with examples');
  });

  it.each<[string, ScriptedTurn[], string, number]>([
    [
      'they are judged worse than the current ones',
      [json({ score: 0.2 }), json({ score: 0.7 })],
      'better',
      -0.5,
    ],
    ['nobody could judge a candidate', [answer('sorry'), json({ score: 0.1 })], 'Answer.', 0],
    ['a candidate got no number', [json({ score: 'high' }), json({ score: 0.1 })], 'Answer.', 0],
    ['the current ones could not be judged', [json({ score: 0.9 }), down], 'Answer.', 0],
    [
      'the refined ones are worse',
      [
        json({ score: 0.9, weaknesses: ['long'] }),
        json({ score: 0.4 }),
        json({ instructions: 'ruined' }),
        json({ score: 0.5 }),
      ],
      'better',
      0.5,
    ],
  ])('does not claim an improvement it did not see when %s', async (_, turns, kept, gain) => {
    const { optimize } = optimizing([gaps, candidates('better'), ...turns]);

    expect(await optimize()).toMatchObject({
      optimizedInstructions: kept,
      improvement: expect.closeTo(gain),
    });
  });

  it('takes a judged candidate before one nobody could judge', async () => {
    const { optimize } = optimizing([
      gaps,
      candidates('unjudged', 'judged'),
      answer('sorry'),
      json({ score: 0.45 }),
      json({ score: 0.1 }),
    ]);

    expect((await optimize()).optimizedInstructions).toBe('judged');
  });

  it('keeps the best candidate when it has no weaknesses or cannot be refined', async () => {
    const perfect = optimizing([gaps, candidates('better'), answer('```json\n{"score":1}\n```')]);
    expect((await perfect.optimize()).optimizedInstructions).toBe('better');
    expect(perfect.requests).toHaveLength(4);

    const unrefined = optimizing([
      gaps,
      candidates('better'),
      json({ score: 1, weaknesses: ['long'] }),
      json({ score: 0 }),
      answer('sorry'),
    ]);
    expect((await unrefined.optimize()).optimizedInstructions).toBe('better');
  });

  it('tells the model what the agent learned before', async () => {
    const insightStore = new InMemoryInsightStore();
    await insightStore.store({
      id: 'i1',
      type: 'tip',
      content: 'quote the source',
      context: 'answers',
      confidence: 1,
      usageCount: 0,
      createdAt: new Date(),
      lastUsedAt: new Date(),
      agentId: 'a1',
      source: { runId: 'r', reflectionId: 'r' },
    });
    const { optimize, requests } = optimizing([gaps, candidates()], insightStore);

    await optimize();

    expect(userTexts(requests[1])[0]).toContain('quote the source');
  });

  it.each<[string, ScriptedTurn[], number]>([
    ['the model finds nothing to improve', [json({ gaps: [] })], 1],
    ['the analysis is not JSON', [answer('all good')], 1],
    ['the model is down', [down], 1],
    ['there are no candidates', [gaps, json({ candidates: [] })], 2],
    ['the candidates are not JSON', [gaps, answer('try harder')], 2],
    ['the model goes down after the analysis', [gaps, down], 2],
  ])('keeps the instructions when %s', async (_, turns, calls) => {
    const { optimize, requests } = optimizing(turns);

    expect(await optimize()).toMatchObject({
      optimizedInstructions: 'Answer.',
      improvement: 0,
      candidatesEvaluated: 0,
    });
    expect(requests).toHaveLength(calls);
  });

  it('goes by the stored traces of the agent, twenty at most', async () => {
    const { backend, requests } = scriptedBackend([json({ gaps: [] })]);
    const traceStore = new InMemoryTraceStore();
    for (let i = 1; i <= 21; i++) {
      await traceStore.store(
        trace(`t${i}`, { score: 0.2, input: `question ${i}.`, createdAt: new Date(i) })
      );
    }

    await new InstructionOptimizer({ llm: backend, model: 'm', traceStore }).optimize('a1', 'x');

    const [prompt] = userTexts(requests[0]);
    expect(prompt).toContain('question 21.');
    expect(prompt).not.toContain('question 1.');
  });

  it('asks nothing when there are no traces', async () => {
    const { optimize, requests } = optimizing([gaps]);

    expect(await optimize([])).toMatchObject({ optimizedInstructions: 'Answer.', improvement: 0 });
    expect(requests).toEqual([]);
  });
});

describe('AgentOptimizer', () => {
  const runResult = (runId: string, overrides: Partial<RunResult> = {}): RunResult => ({
    runId,
    agentId: 'a1',
    threadId: 'th1',
    output: 'Paris',
    toolCalls: [],
    messages: [],
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cost: 0.01, duration: 25 },
    trace: { traceId: `trace_${runId}`, spans: [] },
    ...overrides,
  });
  const optimizer = (options: Partial<ConstructorParameters<typeof AgentOptimizer>[0]> = {}) =>
    new AgentOptimizer({
      llm: scriptedBackend([json({ score: 0.4 })]).backend,
      model: 'm',
      ...options,
    });

  it('records the model and tool calls of a run as steps of its trace', async () => {
    const span = { traceId: 'tr', kind: 'internal' as const, endTime: 0 };
    const calls = [
      { id: 'c1', name: 'calculator', arguments: { expr: '2+2' } },
      { id: 'c2', name: 'calculator', arguments: { expr: '1/0' } },
    ];
    const result = runResult('r1', {
      toolCalls: calls,
      messages: [
        { role: 'user', content: 'q' },
        { role: 'tool', content: '{"value":4}', toolCallId: 'c1', name: 'calculator' },
        { role: 'tool', content: 'not JSON', toolCallId: 'c2', name: 'calculator' },
      ],
      modelUsed: 'google/gemini',
      trace: {
        traceId: 'tr',
        spans: [
          {
            ...span,
            id: 's3',
            name: 'tool.calculator',
            status: 'error',
            startTime: 30,
            duration: 7,
            attributes: { 'tool.name': 'calculator', 'tool.call_id': 'c2', 'tool.error': 'boom' },
          },
          {
            ...span,
            id: 's2',
            name: 'tool.calculator',
            status: 'ok',
            startTime: 20,
            duration: 5,
            attributes: { 'tool.name': 'calculator', 'tool.call_id': 'c1' },
          },
          {
            ...span,
            id: 's1',
            name: 'llm.chat',
            status: 'ok',
            startTime: 10,
            duration: 9,
            attributes: { 'llm.input_tokens': 10, 'llm.output_tokens': '5' },
          },
          {
            ...span,
            id: 's0',
            name: 'agent.run',
            status: 'ok',
            startTime: 1,
            duration: 9,
            attributes: {},
          },
        ],
      },
    });
    const traceStore = new InMemoryTraceStore();

    const captured = await optimizer({ traceStore }).captureTrace(result, 'What is 2+2?', {
      expected: '4',
      labels: ['math'],
    });

    expect(captured).toMatchObject({
      id: 'r1',
      runId: 'r1',
      traceId: 'tr',
      input: 'What is 2+2?',
      output: 'Paris',
      expected: '4',
      labels: ['math'],
      model: 'google/gemini',
      duration: 25,
      usage: { inputTokens: 10, outputTokens: 5, cost: 0.01 },
      metrics: { success: false, toolAccuracy: 0.5 },
    });
    expect(captured.steps).toMatchObject([
      { type: 'llm_call', duration: 9, tokensUsed: { input: 10, output: 5 } },
      { type: 'tool_call', toolCall: calls[0], toolResult: { result: { value: 4 } } },
      { type: 'tool_call', toolCall: calls[1], toolResult: { result: 'not JSON', error: 'boom' } },
    ]);
    expect(captured.steps[1].toolResult?.error).toBeUndefined();
    expect(await traceStore.get('r1')).toEqual(captured);
  });

  it('reads why a call failed from its message when the span does not say', async () => {
    const captured = await optimizer().captureTrace(
      runResult('r1', {
        toolCalls: [{ id: 'c1', name: 'search', arguments: {} }],
        messages: [
          { role: 'user', content: 'q' },
          { role: 'tool', content: '{"error":"no such file"}', toolCallId: 'c1', name: 'search' },
        ],
        trace: {
          traceId: 'tr',
          spans: [
            {
              id: 's1',
              traceId: 'tr',
              name: 'tool.search',
              kind: 'internal',
              status: 'error',
              startTime: 0,
              endTime: 1,
              duration: 1,
              attributes: { 'tool.name': 'search', 'tool.call_id': 'c1', 'tool.success': false },
            },
          ],
        },
      }),
      'q'
    );

    expect(captured.steps[0].toolResult?.error).toBe('no such file');
  });

  it('counts the share of tool calls that worked', async () => {
    const spans = ['c1', 'c2', 'c3'].map((id, i) => ({
      id,
      traceId: 'tr',
      name: 'tool.search',
      kind: 'internal' as const,
      status: id === 'c3' ? ('error' as const) : ('ok' as const),
      startTime: i,
      endTime: i,
      duration: 0,
      attributes: { 'tool.call_id': id, ...(id === 'c3' && { 'tool.error': 'boom' }) },
    }));
    const toolCalls = spans.map(({ id }) => ({ id, name: 'search', arguments: {} }));

    const { metrics } = await optimizer().captureTrace(
      runResult('r1', { toolCalls, trace: { traceId: 'tr', spans } }),
      'q'
    );

    expect(metrics.toolAccuracy).toBeCloseTo(2 / 3);
  });

  it('scores traces with its default and custom metrics', async () => {
    const learning = optimizer({
      config: {
        defaultMetrics: ['success', 'completeness'],
        customMetrics: [
          { name: 'tone', type: 'numeric', description: 'Tone', weight: 3 },
          { name: 'success', type: 'boolean', description: 'No errors', weight: 0.7 },
        ],
      },
    });
    learning
      .getMetricEvaluator()
      .registerMetric('tone', () => ({ name: 'tone', value: 0, passed: false }));

    const captured = await learning.captureTrace(runResult('r1'), 'q');

    expect(captured.metrics.completeness).toBe(0.4);
    expect(captured.score).toBeCloseTo((0.7 * 1 + 0.3 * 0.4) / (0.7 + 0.3 + 3));
  });

  it('only scores a trace when it must not store it', async () => {
    const traceStore = new InMemoryTraceStore();

    const captured = await optimizer({ traceStore, config: { captureTraces: false } }).captureTrace(
      runResult('r1'),
      'q'
    );

    expect(captured.score).toBe(1);
    expect(await traceStore.getAll('a1')).toEqual([]);
  });

  it('keeps as many traces of an agent as it is told to', async () => {
    const traceStore = new InMemoryTraceStore();
    const learning = optimizer({ traceStore, config: { traceRetention: 2 } });

    for (const id of ['r1', 'r2', 'r3']) await learning.captureTrace(runResult(id), 'q');

    expect(await traceStore.getAll('a1')).toHaveLength(2);
  });

  it('keeps the versioned instructions a run used on its trace', async () => {
    const prompt = { key: 'a1', abTest: { id: 'ab_1', variant: 'treatment' as const } };

    const captured = await optimizer().captureTrace(runResult('r1', { prompt }), 'q');

    expect(captured.prompt).toEqual(prompt);
  });

  it('makes its best traces demos, up to its limit', async () => {
    const traceStore = new InMemoryTraceStore();
    await traceStore.storeMany([
      trace('good', { score: 0.85, input: 'neural networks' }),
      trace('best', { score: 0.99, input: 'a poem' }),
      trace('better', { score: 0.9, input: 'the weather' }),
      trace('weak', { score: 0.79 }),
    ]);
    const learning = optimizer({ traceStore, config: { maxDemosPerAgent: 2 } });

    const demos = await learning.bootstrapDemos('a1');

    expect(demos.map((demo) => demo.traceId)).toEqual(['best', 'better']);
    expect((await learning.bootstrapDemos('a1')).map((demo) => demo.traceId)).toEqual([
      'best',
      'better',
    ]);
    expect(
      (await learning.getDemosForPrompt('a1', 'will the weather change', 1)).map((d) => d.traceId)
    ).toEqual(['better']);
    expect(learning.formatDemosForPrompt(demos)).toContain('Input: a poem');
    expect(await learning.getStats('a1')).toMatchObject({
      traces: { totalTraces: 4, demoCount: 2 },
      demos: { totalDemos: 2 },
      optimization: { runsOptimized: 0, averageImprovement: 0 },
    });
  });
});
