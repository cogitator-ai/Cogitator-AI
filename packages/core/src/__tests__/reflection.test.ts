import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentContext,
  Insight,
  ReflectionAction,
  ReflectionConfig,
} from '@cogitator-ai/types';
import { InMemoryInsightStore } from '../reflection/insight-store';
import { parseReflectionResponse } from '../reflection/prompts';
import { ReflectionEngine } from '../reflection/reflection-engine';
import { answer, scriptedBackend, userTexts, type ScriptedTurn } from './helpers/scripted-backend';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

const insight = (id: string, overrides: Partial<Insight> = {}): Insight => ({
  id,
  type: 'tip',
  content: id,
  context: '',
  confidence: 0.8,
  usageCount: 0,
  createdAt: new Date(),
  lastUsedAt: new Date(),
  agentId: 'a1',
  source: { runId: 'r1', reflectionId: 'ref1' },
  ...overrides,
});
const idsOf = (insights: Insight[]): string[] => insights.map((each) => each.id);
const daysAgo = (days: number) => new Date(NOW - days * DAY);

describe('InMemoryInsightStore', () => {
  let store: InMemoryInsightStore;

  beforeEach(() => {
    store = new InMemoryInsightStore();
  });

  it.each<[string, Partial<Insight>, Partial<Insight>]>([
    ['shares more words with the task', { content: 'Validate USER input' }, { content: 'user' }],
    ['applies to the task', { context: 'on user input' }, { context: 'on network calls' }],
    ['is surer', { confidence: 0.9 }, { confidence: 0.1 }],
    ['was used more', { usageCount: 3 }, { usageCount: 1 }],
    ['was used lately', { lastUsedAt: daysAgo(1) }, { lastUsedAt: daysAgo(20) }],
    ['warns of a mistake', { type: 'mistake' }, { type: 'pattern' }],
    ['is about the task, not only popular', { content: 'user input' }, { usageCount: 1000 }],
  ])('ranks an insight higher that %s', async (_, better, worse) => {
    await store.storeMany([insight('worse', worse), insight('better', better)]);

    expect(idsOf(await store.findRelevant('a1', 'check the user input'))).toEqual([
      'better',
      'worse',
    ]);
    expect(idsOf(await store.findRelevant('a1', 'check the user input', 1))).toEqual(['better']);
  });

  it('goes by words of more than three letters and leaves out what is worth nothing', async () => {
    await store.storeMany([
      insight('sure', { content: 'something else' }),
      insight('short', { content: 'see the api', confidence: 0.1 }),
      insight('forgotten', { confidence: 0, lastUsedAt: daysAgo(90) }),
    ]);

    expect(idsOf(await store.findRelevant('a1', 'the api'))).toEqual(['sure', 'short']);
  });

  it('gives the insights of one agent, the last used first', async () => {
    await store.storeMany([
      insight('old', { lastUsedAt: daysAgo(2) }),
      insight('new', { lastUsedAt: daysAgo(1) }),
      insight('other', { agentId: 'a2' }),
    ]);
    expect(idsOf(await store.getAll('a1'))).toEqual(['new', 'old']);
    expect(idsOf(await store.findRelevant('a2', 'x'))).toEqual(['other']);

    await store.markUsed('old');
    await store.markUsed('gone');
    expect(idsOf(await store.getAll('a1'))).toEqual(['old', 'new']);
    expect(await store.getById('old')).toMatchObject({ usageCount: 1, lastUsedAt: new Date(NOW) });

    expect(await store.delete('old')).toBe(true);
    expect(await store.delete('old')).toBe(false);
    expect(idsOf(await store.getAll('a1'))).toEqual(['new']);
    await store.clear('a1');
    await store.clear('gone');
    expect(await store.getAll('a1')).toEqual([]);
    expect(await store.getById('new')).toBeNull();
    expect(await store.findRelevant('a1', 'x')).toEqual([]);
    expect(store.getStats()).toEqual({ totalInsights: 1, agentCount: 1 });
  });

  it('prunes what was used least, is least sure and oldest', async () => {
    await store.storeMany([
      insight('unsure', { confidence: 0.1 }),
      insight('old', { lastUsedAt: daysAgo(10) }),
      insight('used', { usageCount: 5, confidence: 0.1, lastUsedAt: daysAgo(5) }),
      insight('sure', { confidence: 1 }),
      insight('other', { agentId: 'a2', confidence: 0 }),
    ]);

    expect(await store.prune('a1', 4)).toBe(0);
    expect(await store.prune('a1', 2)).toBe(2);

    expect(idsOf(await store.getAll('a1')).sort()).toEqual(['sure', 'used']);
    expect(await store.getById('unsure')).toBeNull();
    expect(await store.prune('a2', 1)).toBe(0);
    expect(await store.prune('gone', 0)).toBe(0);
  });
});

describe('parseReflectionResponse', () => {
  const full = {
    wasSuccessful: true,
    confidence: 0.85,
    reasoning: 'fine',
    insights: [{ type: 'tip', content: 'c', context: 'x' }],
  };

  it.each([
    ['plain JSON', JSON.stringify(full)],
    ['a JSON block', `\`\`\`json\n${JSON.stringify(full)}\n\`\`\``],
    ['a code block', `\n\`\`\`\n${JSON.stringify(full)}\n\`\`\`\n`],
  ])('reads %s', (_, text) => {
    expect(parseReflectionResponse(text)).toEqual(full);
  });

  it.each([
    ['wasSuccessful', 'yes', false],
    ['confidence', 1.5, 0.5],
    ['confidence', -0.1, 0.5],
    ['confidence', '0.9', 0.5],
    ['confidence', 0, 0],
    ['confidence', 1, 1],
    ['reasoning', null, ''],
    ['insights', 'none', []],
    [
      'insights',
      [
        null,
        'text',
        { content: 'c', context: 'x' },
        { type: 'tip', context: 'x' },
        { type: 'tip', content: 'c' },
        ...full.insights,
      ],
      full.insights,
    ],
  ])('takes %s %j as %j', (field, value, taken) => {
    expect(parseReflectionResponse(JSON.stringify({ ...full, [field]: value }))).toEqual({
      ...full,
      [field]: taken,
    });
  });

  it.each(['It went well', 'null', ''])('reads nothing from %j', (text) => {
    expect(parseReflectionResponse(text)).toBeNull();
  });
});

describe('ReflectionEngine', () => {
  const context: AgentContext = {
    agentId: 'a1',
    agentName: 'Test',
    runId: 'r1',
    threadId: 't1',
    goal: 'write a report',
    iterationIndex: 2,
    previousActions: [{ type: 'tool_call', toolName: 'open_file' }],
    availableTools: ['search', 'calc'],
  };
  const search: ReflectionAction = {
    type: 'tool_call',
    toolName: 'search',
    input: { query: 'sales' },
    output: ['found'],
    duration: 50,
  };
  const failure: ReflectionAction = { type: 'error', toolName: 'search', error: 'timed out' };
  const thought = (overrides: Record<string, unknown> = {}): ScriptedTurn =>
    answer(
      JSON.stringify({
        wasSuccessful: true,
        confidence: 0.8,
        reasoning: 'fine',
        insights: [{ type: 'pattern', content: 'cache it', context: 'on search' }],
        ...overrides,
      })
    );
  const reflecting = (turns: ScriptedTurn[], config: Partial<ReflectionConfig> = {}) => {
    const { backend, requests } = scriptedBackend(turns);
    const insightStore = new InMemoryInsightStore();
    const engine = new ReflectionEngine({
      llm: backend,
      insightStore,
      config: { enabled: true, reflectionModel: 'small', ...config },
    });
    const prompt = () => userTexts(requests.at(-1)!)[0];
    return { engine, insightStore, requests, prompt };
  };

  it('learns from a tool call and keeps what it learned', async () => {
    const { engine, insightStore, requests, prompt } = reflecting([
      thought({ whatCouldImprove: 'be exact', alternativesConsidered: ['calc'] }),
    ]);

    const result = await engine.reflectOnToolCall(search, context);

    expect(result).toMatchObject({
      shouldAdjustStrategy: false,
      suggestedAction: 'be exact',
      reflection: {
        runId: 'r1',
        agentId: 'a1',
        goal: 'write a report',
        iterationIndex: 2,
        action: search,
        analysis: {
          wasSuccessful: true,
          confidence: 0.8,
          reasoning: 'fine',
          alternativesConsidered: ['calc'],
          whatCouldImprove: 'be exact',
        },
      },
    });
    expect(await insightStore.getAll('a1')).toEqual([
      expect.objectContaining({
        type: 'pattern',
        content: 'cache it',
        context: 'on search',
        confidence: 0.8,
        usageCount: 0,
        source: { runId: 'r1', reflectionId: result.reflection.id },
      }),
    ]);
    expect(engine.getRunReflections('r1')).toEqual([result.reflection]);
    expect(requests[0].model).toBe('small');
    for (const part of [
      'Tool: search',
      '"sales"',
      '"found"',
      '50ms',
      'Iteration: 3',
      'search, calc',
    ]) {
      expect(prompt()).toContain(part);
    }

    await engine.reflectOnToolCall(search, context);
    expect(prompt()).toContain('Relevant past learnings:\n- cache it');
  });

  it.each([
    [0.49, true],
    [0.5, false],
  ])('changes its strategy or not at a confidence of %d', async (confidence, adjusts) => {
    const { engine } = reflecting([thought({ confidence })]);

    expect((await engine.reflectOnToolCall(search, context)).shouldAdjustStrategy).toBe(adjusts);
  });

  it.each([
    ['advice', { whatCouldImprove: 'wait longer' }, 'wait longer'],
    ['no advice', {}, 'Consider alternative approaches'],
  ])('always changes its strategy after an error, with %s', async (_, given, suggestedAction) => {
    const { engine, insightStore, prompt } = reflecting([thought(given)]);
    await insightStore.storeMany([
      insight('raise the limit when a call timed out'),
      insight('unrelated', { agentId: 'a2' }),
    ]);

    const result = await engine.reflectOnError(failure, context);

    expect(result).toMatchObject({ shouldAdjustStrategy: true, suggestedAction });
    for (const part of ['Error: timed out', '1. tool_call: open_file', '- raise the limit']) {
      expect(prompt()).toContain(part);
    }
    expect(prompt()).not.toContain('unrelated');
  });

  it('looks back on a whole run', async () => {
    const { engine, insightStore, prompt } = reflecting([thought({ whatCouldImprove: 'faster' })]);

    const result = await engine.reflectOnRun(
      context,
      [search, failure],
      `${'x'.repeat(500)}CUT`,
      false
    );

    expect(result).toMatchObject({
      shouldAdjustStrategy: false,
      suggestedAction: 'faster',
      reflection: { action: { type: 'response' } },
    });
    expect(await insightStore.getAll('a1')).toHaveLength(1);
    for (const part of [
      '1. tool_call: search - OK\n2. error: search - ERROR: timed out',
      'Final outcome: FAILED',
      'xxx...',
    ]) {
      expect(prompt()).toContain(part);
    }
    expect(prompt()).not.toContain('CUT');
  });

  it.each<
    [string, (engine: ReflectionEngine) => ReturnType<ReflectionEngine['reflectOnError']>, boolean]
  >([
    ['a tool call', (engine) => engine.reflectOnToolCall(search, context), true],
    ['an error', (engine) => engine.reflectOnError(failure, context), false],
    ['a good run', (engine) => engine.reflectOnRun(context, [], 'done', true), true],
    ['a failed run', (engine) => engine.reflectOnRun(context, [], 'done', false), false],
  ])(
    'goes by the outcome of %s when the model writes no JSON',
    async (_, reflect, wasSuccessful) => {
      const { engine, insightStore } = reflecting([answer('it went well')]);

      const result = await reflect(engine);

      expect(result.shouldAdjustStrategy).toBe(!wasSuccessful);
      expect(result.reflection).toMatchObject({
        analysis: { wasSuccessful, confidence: 0.5 },
        insights: [],
      });
      expect(engine.getRunReflections('r1')).toEqual([result.reflection]);
      expect(await insightStore.getAll('a1')).toEqual([]);
    }
  );

  it.each<[string, Partial<ReflectionConfig>, number, number]>([
    ['is sure enough', { minConfidenceToStore: 0.8 }, 0.8, 1],
    ['is not sure enough', { minConfidenceToStore: 0.81 }, 0.8, 0],
    ['is not sure at all', {}, 0.29, 0],
    ['must not store any', { storeInsights: false }, 1, 0],
  ])('stores what it learned or not when it %s', async (_, config, confidence, stored) => {
    const { engine, insightStore } = reflecting([thought({ confidence })], config);

    const { reflection } = await engine.reflectOnToolCall(search, context);

    expect(await insightStore.getAll('a1')).toHaveLength(stored);
    expect(reflection.insights).toHaveLength(1);
  });

  it('keeps only as many insights of an agent as it may', async () => {
    const { engine, insightStore } = reflecting([thought()], { maxInsightsPerAgent: 2 });

    for (let i = 0; i < 3; i++) await engine.reflectOnToolCall(search, context);

    expect(await insightStore.getAll('a1')).toHaveLength(2);
  });

  it('takes an insight of an unknown kind for a tip', async () => {
    const { engine } = reflecting([
      thought({ insights: [{ type: 'epiphany', content: 'c', context: 'x' }] }),
    ]);

    const { reflection } = await engine.reflectOnToolCall(search, context);

    expect(reflection.insights[0].type).toBe('tip');
  });

  it('counts the insights it hands out as used', async () => {
    const { engine, insightStore } = reflecting([thought()]);
    await insightStore.storeMany([insight('a report needs dates'), insight('b'), insight('c')]);

    const given = await engine.getRelevantInsights(context, 2);

    expect(given).toHaveLength(2);
    expect(given[0].id).toBe('a report needs dates');
    expect(await insightStore.getById(given[0].id)).toMatchObject({ usageCount: 1 });
  });

  it('sums up what an agent learned', async () => {
    const { engine, insightStore } = reflecting([
      thought({ confidence: 0.9, insights: [] }),
      thought({ confidence: 0.5, insights: [], wasSuccessful: false }),
    ]);
    await insightStore.storeMany([
      insight('m1', { type: 'mistake', content: 'guessed' }),
      insight('m2', { type: 'mistake', content: 'guessed' }),
      insight('p', { type: 'pattern', content: 'plan first', usageCount: 1 }),
      insight('s', { type: 'success', content: 'cached', usageCount: 3, confidence: 0.5 }),
    ]);
    await engine.reflectOnToolCall(search, context);
    await engine.reflectOnToolCall(search, { ...context, runId: 'r2' });
    await engine.reflectOnToolCall(search, { ...context, runId: 'r3', agentId: 'a2' });

    const summary = await engine.getSummary('a1');

    expect(summary).toMatchObject({
      totalReflections: 2,
      successRate: 0.5,
      averageConfidence: expect.closeTo(0.7),
      commonMistakes: ['guessed'],
      learnedPatterns: ['plan first', 'cached'],
    });
    expect(idsOf(summary.topInsights).slice(0, 2)).toEqual(['s', 'p']);
    expect(await engine.getSummary('nobody')).toMatchObject({
      totalReflections: 0,
      successRate: 0,
      averageConfidence: 0,
    });
  });

  it('remembers the reflections of the last hundred runs', async () => {
    const { engine } = reflecting([answer('')]);

    for (let i = 0; i <= 100; i++) {
      await engine.reflectOnToolCall(search, { ...context, runId: `run-${i}` });
    }

    expect(engine.getRunReflections('run-0')).toEqual([]);
    expect(engine.getRunReflections('run-1')).toHaveLength(1);
    expect(engine.getRunReflections('run-100')).toHaveLength(1);
  });

  it('refuses to reflect without a model for it', async () => {
    const { engine, requests } = reflecting([thought()], { reflectionModel: '' });

    await expect(engine.reflectOnToolCall(search, context)).rejects.toThrow('reflectionModel');
    expect(requests).toEqual([]);
  });
});
