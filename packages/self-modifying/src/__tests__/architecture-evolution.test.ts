import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type {
  ArchitectureConfig,
  ArchitectureEvolutionConfig,
  EvolutionCandidate,
  EvolutionStrategy as Strategy,
  TaskProfile,
  Tool,
} from '@cogitator-ai/types';
import {
  CapabilityAnalyzer,
  EvolutionStrategy,
  ParameterOptimizer,
  parseCandidateGenerationResponse,
  parsePerformanceAnalysisResponse,
  parseTaskProfileResponse,
} from '../architecture-evolution';
import { backend, promptOf } from './fixtures';

const words = (count: number) => Array<string>(count).fill('x').join(' ');

/** Makes Math.random give these values in turn, and the last one from then on. */
function roll(...values: number[]) {
  const queue = [...values];
  return vi
    .spyOn(Math, 'random')
    .mockImplementation(() => (queue.length > 1 ? queue.shift()! : queue[0]));
}

/** Makes Math.random a fixed sequence that is still evenly spread. */
function seedRandom() {
  let state = 42;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CapabilityAnalyzer without a model', () => {
  const analyzer = new CapabilityAnalyzer();

  it.each<[string, Partial<TaskProfile>]>([
    [
      'Refactor the TypeScript class',
      {
        domain: 'coding',
        complexity: 'trivial',
        requiresReasoning: true,
        requiresCreativity: false,
        reasoningDepth: 'shallow',
        creativityLevel: 'low',
        accuracyRequirement: 'high',
        estimatedTokens: 208,
        requiresTools: false,
        toolIntensity: 'none',
        timeConstraint: 'none',
      },
    ],
    [
      'Imagine a detailed story',
      {
        domain: 'creative',
        complexity: 'complex',
        requiresReasoning: false,
        requiresCreativity: true,
        reasoningDepth: 'deep',
        creativityLevel: 'high',
        accuracyRequirement: 'moderate',
      },
    ],
    [
      'solve the logic problem',
      { domain: 'reasoning', reasoningDepth: 'moderate', requiresReasoning: true },
    ],
    ['show the proof', { domain: 'reasoning', complexity: 'simple', reasoningDepth: 'deep' }],
    [
      'evaluate the hypothesis',
      { domain: 'reasoning', complexity: 'moderate', reasoningDepth: 'exhaustive' },
    ],
    [
      'what is the history of science',
      { domain: 'factual', accuracyRequirement: 'high', requiresReasoning: false },
    ],
    ['hello, thanks', { domain: 'conversational' }],
    ['the capital of the contest latest', { domain: 'general', creativityLevel: 'low' }],
    [
      'summarize it',
      { complexity: 'moderate', reasoningDepth: 'moderate', creativityLevel: 'moderate' },
    ],
    ['list it', { complexity: 'simple', reasoningDepth: 'shallow' }],
    ['an advanced but simple thing', { complexity: 'expert', reasoningDepth: 'exhaustive' }],
    ['a breakthrough', { complexity: 'extreme', reasoningDepth: 'exhaustive' }],
    ['give the exact number', { accuracyRequirement: 'critical' }],
    ['roughly how many', { accuracyRequirement: 'approximate' }],
    ['asap', { timeConstraint: 'strict' }],
    ['do it soon', { timeConstraint: 'moderate' }],
    ['no rush', { timeConstraint: 'relaxed' }],
    ['search it', { requiresTools: true, toolIntensity: 'light' }],
    ['search, fetch and query', { requiresTools: true, toolIntensity: 'moderate' }],
    ['search, fetch, query, find, run and call', { toolIntensity: 'heavy' }],
  ])('%s', async (text, profile) => {
    expect(await analyzer.analyzeTask(text)).toMatchObject(profile);
  });

  it.each([
    [9, 'trivial', 218],
    [10, 'simple', 230],
    [29, 'simple', 287],
    [30, 'moderate', 350],
    [99, 'moderate', 695],
    [100, 'complex', 1000],
    [299, 'complex', 2592],
    [300, 'extreme', 3800],
    [5000, 'extreme', 32_000],
  ])('judges a task of %d words by its length', async (count, complexity, estimatedTokens) => {
    expect(await analyzer.analyzeTask(words(count))).toMatchObject({ complexity, estimatedTokens });
  });

  it('counts the tools a task names', async () => {
    const tools = [{ name: 'Weather' }] as Tool[];
    expect(
      (await analyzer.analyzeTask('weather now', { availableTools: tools })).toolIntensity
    ).toBe('light');
    expect(
      (await analyzer.analyzeTask('find weather', { availableTools: tools })).toolIntensity
    ).toBe('moderate');
  });
});

describe('CapabilityAnalyzer with a model', () => {
  const analyzerOf = (reply: () => string) => {
    const llm = backend(reply);
    return {
      llm,
      analyzer: new CapabilityAnalyzer({
        llm,
        model: 'm',
        enableLLMAnalysis: true,
        maxTokens: 300,
      }),
    };
  };

  it('takes the profile of the model', async () => {
    const { llm, analyzer } = analyzerOf(() => '{"domain": "coding", "complexity": "expert"}');
    expect(
      await analyzer.analyzeTask('hello', {
        previousTasks: ['a', 'b', 'c', 'd'],
        constraints: { maxCost: 2, maxLatency: 900 },
      })
    ).toMatchObject({ domain: 'coding', complexity: 'expert' });
    const [request] = llm.chat.mock.calls[0];
    expect(request).toMatchObject({ model: 'm', maxTokens: 300 });
    for (const part of ['hello', 'Previous tasks: b, c, d', 'Max cost: $2', 'Max latency: 900ms']) {
      expect(promptOf(request)).toContain(part);
    }
  });

  it.each([
    ['cannot be read', () => 'no idea'],
    [
      'fails',
      () => {
        throw new Error('offline');
      },
    ],
  ])('judges by itself when the answer %s', async (_what, reply) => {
    expect((await analyzerOf(reply).analyzer.analyzeTask('hello, thanks')).domain).toBe(
      'conversational'
    );
  });

  it('asks again only for another task or context, after a minute or a cleared cache', async () => {
    const { llm, analyzer } = analyzerOf(() => '{}');
    const calls = async (...args: Parameters<CapabilityAnalyzer['analyzeTask']>) => {
      await analyzer.analyzeTask(...args);
      return llm.chat.mock.calls.length;
    };
    const long = words(500);
    expect(await calls(long)).toBe(1);
    expect(await calls(` ${long.toUpperCase()} `)).toBe(1);
    expect(await calls(`${long} y`)).toBe(2);
    expect(await calls(long, { previousTasks: ['a'] })).toBe(3);
    expect(await calls(long, { constraints: { maxCost: 1 } })).toBe(4);
    expect(await calls(long, { availableTools: [{ name: 'a' }] as Tool[] })).toBe(5);
    vi.advanceTimersByTime(59_999);
    expect(await calls(long)).toBe(5);
    vi.advanceTimersByTime(1);
    expect(await calls(long)).toBe(6);
    analyzer.clearCache();
    expect(await calls(long)).toBe(7);
  });

  it('forgets the oldest profiles when it holds too many', async () => {
    const { llm, analyzer } = analyzerOf(() => '{}');
    for (let i = 0; i <= 100; i++) {
      await analyzer.analyzeTask(`task ${i}`);
      vi.advanceTimersByTime(1);
    }
    await analyzer.analyzeTask('task 20');
    expect(llm.chat).toHaveBeenCalledTimes(101);
    await analyzer.analyzeTask('task 19');
    expect(llm.chat).toHaveBeenCalledTimes(102);
  });
});

const candidate = (
  id: string,
  score: number,
  evaluationCount: number,
  config: Partial<ArchitectureConfig> = {}
): EvolutionCandidate => ({
  id,
  config,
  score,
  evaluationCount,
  expectedImprovement: 0,
  risk: 'low',
  generation: 0,
});

describe('EvolutionStrategy', () => {
  const strategyOf = (strategy: Strategy) => new EvolutionStrategy({ strategy });

  it('needs a candidate and takes the only one', () => {
    const strategy = strategyOf({ type: 'ucb' });
    expect(() => strategy.select([])).toThrow('No candidates');
    const one = candidate('a', 0.4, 3);
    expect(strategy.select([one])).toMatchObject({
      candidate: one,
      score: 0.4,
      isExploration: false,
    });
    expect(strategy.getExplorationRate()).toBe(1);
  });

  it('epsilon-greedy takes the best, and at the rate of epsilon a new or random one', () => {
    const strategy = strategyOf({ type: 'epsilon_greedy', epsilon: 0.2 });
    const tried = [candidate('a', 0.3, 2), candidate('b', 0.9, 2), candidate('c', 0.5, 2)];
    const fresh = [...tried, candidate('d', 0, 0), candidate('e', 0, 0)];
    const pick = (candidates: EvolutionCandidate[], ...rolls: number[]) => {
      roll(...rolls);
      const { candidate: chosen, score, isExploration } = strategy.select(candidates);
      return [chosen.id, score, isExploration];
    };
    expect(pick(tried, 0.2)).toEqual(['b', 0.9, false]);
    expect(pick(tried, 0.19, 0.99)).toEqual(['c', 0.5, true]);
    expect(pick(tried, 0, 0)).toEqual(['a', 0.3, true]);
    expect(pick(fresh, 0, 0)).toEqual(['d', 0, true]);
    expect(pick(fresh, 0, 0.99)).toEqual(['e', 0, true]);
  });

  it('UCB tries every candidate once, then weighs the score against how little it knows', () => {
    const strategy = strategyOf({ type: 'ucb', explorationConstant: 0.5 });
    const known = candidate('known', 0.8, 50);
    const rare = candidate('rare', 0.6, 2);
    expect(strategy.select([known, candidate('new', 0, 0), rare])).toMatchObject({
      candidate: { id: 'new' },
      score: 0,
      isExploration: true,
    });
    const second = strategy.select([known, rare]);
    expect(second.candidate.id).toBe('rare');
    expect(second.score).toBeCloseTo(0.6 + 0.5 * Math.sqrt(Math.log(3) / 2));
    expect(second.isExploration).toBe(false);
    expect(strategyOf({ type: 'ucb', explorationConstant: 0 }).select([known, rare])).toMatchObject(
      {
        candidate: known,
        score: 0.8,
      }
    );
    expect(strategyOf({ type: 'ucb' }).select([known, rare]).isExploration).toBe(true);
  });

  it.each([
    [0.9, 100, 91 / 102, false],
    [0.5, 4, 0.5, false],
    [0.5, 2, 0.5, true],
    [0.7, 0, 0.5, true],
  ])(
    'Thompson sampling draws from what %d over %d runs says',
    (score, count, mean, isExploration) => {
      seedRandom();
      const strategy = strategyOf({ type: 'thompson_sampling' });
      const subject = candidate('subject', score, count);
      const hopeless = candidate('hopeless', 0, 100_000);
      const draws = Array.from({ length: 2000 }, () =>
        strategy.select([hopeless, subject, hopeless])
      );
      const samples = draws.map((draw) => draw.score);
      const average = samples.reduce((a, b) => a + b, 0) / samples.length;
      const variance = samples.reduce((sum, s) => sum + (s - average) ** 2, 0) / samples.length;
      const size = count + 3;
      expect(average).toBeCloseTo(mean, 1);
      expect(Math.abs(average - mean)).toBeLessThan(0.02);
      expect(variance / ((mean * (1 - mean)) / size)).toBeCloseTo(1, 0);
      expect(draws.at(-1)).toMatchObject({ candidate: { id: 'subject' }, isExploration });
    }
  );

  it('averages the rewards of a candidate, each held between 0 and 1', () => {
    const strategy = strategyOf({ type: 'ucb' });
    const subject = candidate('a', 0.5, 0);
    for (const reward of [0.6, 5, -3]) strategy.updateCandidate(subject, reward);
    expect(subject.evaluationCount).toBe(3);
    expect(subject.score).toBeCloseTo(1.6 / 3);
  });

  it.each<[Strategy, number]>([
    [{ type: 'epsilon_greedy', epsilon: 0.3 }, 0.3],
    [{ type: 'ucb', explorationConstant: 1 }, 0.5],
    [{ type: 'ucb', explorationConstant: 5 }, 1],
    [{ type: 'thompson_sampling' }, 1 / Math.sqrt(5)],
  ])('explores less with time: %j', (options, rate) => {
    const strategy = strategyOf(options);
    for (let i = 0; i < 4; i++) strategy.select([candidate('a', 0.5, 1), candidate('b', 0.4, 1)]);
    expect(strategy.getExplorationRate()).toBeCloseTo(rate);
    strategy.reset();
    expect(strategy.getExplorationRate()).toBe(1);
  });

  it.each([
    [[candidate('a', 0.5, 9), candidate('b', 0.5, 0)], true],
    [[candidate('a', 0.5, 5), candidate('b', 0.5, 4)], true],
    [[candidate('a', 0.9, 5), candidate('b', 0.5, 5)], true],
    [[candidate('a', 0.75, 5), candidate('b', 0.5, 5)], false],
  ])('case %#: more exploration is needed: %s', (candidates, expected) => {
    expect(strategyOf({ type: 'ucb' }).shouldExploreMore(candidates)).toBe(expected);
  });
});

describe('ParameterOptimizer', () => {
  const baseConfig: ArchitectureConfig = {
    model: 'base',
    temperature: 0.7,
    maxTokens: 4096,
    toolStrategy: 'sequential',
    reflectionDepth: 1,
  };
  const profile = parseTaskProfileResponse('{"domain": "coding"}')!;
  const good = { successRate: 1, latency: 3000, tokenUsage: 1000, qualityScore: 0.9 };
  const bad = { successRate: 0, latency: 60_000, tokenUsage: 20_000, qualityScore: 0 };

  const proposal = (id: string, config: Partial<ArchitectureConfig>, risk = 'low') => ({
    id,
    config,
    risk,
  });

  function optimizerOf(
    proposals: unknown,
    config: Partial<ArchitectureEvolutionConfig> = {},
    availableModels?: string[]
  ) {
    const llm = backend((request) => {
      const system = String(request.messages[0].content);
      if (system.includes('task analysis expert')) return JSON.stringify(profile);
      if (system.includes('performance analyst')) {
        return '{"recommendation": "cool", "confidence": 0.8, "analysis": "Cooler wins", "shouldAdopt": true}';
      }
      if (proposals instanceof Error) throw proposals;
      return JSON.stringify(proposals);
    });
    const optimizer = new ParameterOptimizer({
      llm,
      model: 'm',
      maxTokens: 500,
      baseConfig,
      availableModels,
      config: { enabled: true, strategy: { type: 'ucb' }, ...config },
    });
    const record = async (id: string, metrics = good) => {
      vi.advanceTimersByTime(1);
      await optimizer.recordOutcome(id, profile, metrics);
    };
    const ids = () => optimizer.getCandidates().map(({ id }) => id);
    return { llm, optimizer, record, ids };
  }

  it('starts from the baseline and tries what the model proposes', async () => {
    const { optimizer, llm, record } = optimizerOf(
      [proposal('cool', { temperature: 0.2 }), proposal('big', { model: 'large' })],
      {},
      ['large']
    );
    expect(await optimizer.optimize('Fix the bug')).toMatchObject({
      recommendedConfig: baseConfig,
      taskProfile: profile,
      candidate: { id: 'baseline' },
      shouldAdopt: true,
      confidence: 0.5,
      metrics: { generation: 0, bestScore: 0, averageScore: 0, diversity: 1, convergenceRate: 0 },
    });
    await record('baseline');
    expect(await optimizer.optimize('Fix the bug')).toMatchObject({
      recommendedConfig: { ...baseConfig, temperature: 0.2 },
      candidate: { id: 'cool' },
      shouldAdopt: true,
    });
    await record('cool');
    expect((await optimizer.optimize('Fix the bug')).recommendedConfig.model).toBe('large');
    expect(llm.chat.mock.calls.map(([request]) => request.maxTokens)).toEqual([500, 500]);
    expect(promptOf(llm.chat.mock.calls[1][0])).toContain('Only use models from this list: large.');
  });

  it('leaves out risky proposals and those over the limit', async () => {
    const { optimizer, ids, llm } = optimizerOf(
      [
        proposal('risky', { temperature: 2 }, 'high'),
        proposal('a', { temperature: 0.1 }),
        proposal('model', { model: 'invented' }),
        proposal('b', { temperature: 0.2 }),
        proposal('c', { temperature: 0.3 }),
      ],
      { maxCandidates: 3 }
    );
    await optimizer.optimize('x');
    expect(ids()).toEqual(['baseline', 'a', 'b']);
    expect(promptOf(llm.chat.mock.calls[1][0])).toContain('Do not change the model.');
  });

  it('works with the baseline alone when nothing can be proposed', async () => {
    const { optimizer, ids } = optimizerOf(new Error('offline'));
    expect((await optimizer.optimize('x')).recommendedConfig).toEqual(baseConfig);
    expect(ids()).toEqual(['baseline']);
  });

  it('rewards success, quality, speed and thrift', async () => {
    const { optimizer, record } = optimizerOf([]);
    await optimizer.optimize('x');
    await record('missing');
    await record('baseline');
    await record('baseline', bad);
    const reward = 0.4 + 0.3 * 0.9 + 0.15 * 0.9 + 0.15 * 0.9;
    expect(optimizer.getHistory().map(({ score }) => score)).toEqual([expect.closeTo(reward), 0]);
    expect(optimizer.getHistory()[0]).toMatchObject({
      metrics: good,
      taskProfile: profile,
      config: {},
    });
    expect(optimizer.getCandidates()[0]).toMatchObject({
      score: expect.closeTo(reward / 2),
      evaluationCount: 2,
    });
    for (let i = 0; i < 100; i++) await record('baseline');
    expect(optimizer.getHistory()).toHaveLength(100);
    expect(optimizer.getHistory()[0].score).toBeCloseTo(reward);
  });

  it('advises against a candidate that did clearly worse than the best', async () => {
    const strategy: Strategy = { type: 'epsilon_greedy', epsilon: 0.5 };
    const proposals = [
      proposal('cool', { temperature: 0.2, maxTokens: 3200 }),
      proposal('hot', { temperature: 1, maxTokens: 6400 }),
    ];
    const { optimizer, record } = optimizerOf(proposals, { strategy, adaptationThreshold: 0.3 });
    await optimizer.optimize('x');
    await record('baseline', { ...good, qualityScore: 0.1 });
    await record('cool', good);
    await record('hot', bad);
    const choose = (index: number) => {
      roll(0, index / 3 + 0.01);
      return optimizer.optimize('x');
    };
    expect(await choose(0)).toMatchObject({ candidate: { id: 'baseline' }, shouldAdopt: true });
    expect(await choose(1)).toMatchObject({
      candidate: { id: 'cool' },
      shouldAdopt: true,
      confidence: expect.closeTo(0.94),
    });
    expect(await choose(2)).toMatchObject({
      candidate: { id: 'hot' },
      shouldAdopt: false,
      confidence: 0,
    });
    const { metrics } = await choose(1);
    expect(metrics.bestScore).toBeCloseTo(0.94);
    expect(metrics.averageScore).toBeCloseTo((0.7 + 0.94) / 3);
    expect(metrics.diversity).toBeCloseTo((0 + 0 + (0.4 + 0.1) / 2) / 3);
  });

  it('breeds new candidates from the best once each was tried enough', async () => {
    const { optimizer, record, ids } = optimizerOf(
      [
        proposal('cool', { temperature: 0.2 }),
        proposal('deep', { reflectionDepth: 5 }),
        proposal('new', { maxTokens: 200 }),
      ],
      { evaluationWindow: 4, minEvaluationsBeforeEvolution: 2, maxCandidates: 8 }
    );
    await optimizer.optimize('x');
    roll(0.99);
    await record('baseline', bad);
    await record('cool');
    await record('cool');
    await record('deep');
    await record('deep');
    expect(ids()).toEqual(['baseline', 'cool', 'deep', 'new']);
    await record('baseline', bad);
    expect(ids()).toEqual(['cool', 'deep', 'new', 'gen1_0', 'gen1_1', 'gen1_2', 'gen1_crossover']);
    const bred = optimizer.getCandidates().slice(3);
    expect(bred.map(({ config }) => config)).toEqual([
      { temperature: 0.2 },
      { reflectionDepth: 5 },
      {},
      { reflectionDepth: 5 },
    ]);
    expect(bred[0]).toMatchObject({ generation: 1, score: 0, evaluationCount: 0 });
    expect((await optimizer.optimize('x')).metrics).toMatchObject({ generation: 1 });
  });

  it('keeps mutations inside the allowed ranges', async () => {
    const mutate = async (config: Partial<ArchitectureConfig>, amount: number) => {
      vi.restoreAllMocks();
      const { optimizer, record } = optimizerOf([proposal('p', config)], {
        evaluationWindow: 1,
        minEvaluationsBeforeEvolution: 1,
      });
      await optimizer.optimize('x');
      roll(0, amount, 0, amount, 0, amount);
      await record('p');
      return optimizer.getCandidates().find(({ id }) => id === 'gen1_0')?.config;
    };
    expect(await mutate({ temperature: 0.05, maxTokens: 200, reflectionDepth: 0 }, 0)).toEqual({
      temperature: 0,
      maxTokens: 100,
      reflectionDepth: 0,
    });
    expect(
      await mutate({ temperature: 1.95, maxTokens: 31_900, reflectionDepth: 5 }, 0.99)
    ).toEqual({
      temperature: 2,
      maxTokens: 32_000,
      reflectionDepth: 5,
    });
    const fromBase = await mutate({ toolStrategy: 'parallel' }, 0.99);
    expect(fromBase).toMatchObject({
      toolStrategy: 'parallel',
      maxTokens: 4586,
      reflectionDepth: 2,
    });
    expect(fromBase?.temperature).toBeCloseTo(0.847);
  });

  it('asks for an analysis with the averages of each candidate', async () => {
    const { optimizer, record, llm } = optimizerOf([proposal('cool', { temperature: 0.2 })]);
    await optimizer.optimize('x');
    for (let i = 0; i < 2; i++) await record('baseline');
    await record('cool');
    await record('cool', { ...good, latency: 5000 });
    expect(await optimizer.analyzePerformance()).toBeNull();
    await record('baseline');
    expect(await optimizer.analyzePerformance()).toEqual({
      recommendation: 'cool',
      confidence: 0.8,
      analysis: 'Cooler wins',
      shouldAdopt: true,
    });
    const prompt = promptOf(llm.chat.mock.calls.at(-1)?.[0]);
    expect(prompt).toContain('"avgLatency":4000');
    expect(prompt).toContain('"avgLatency":3000');
    llm.chat.mockRejectedValue(new Error('offline'));
    expect(await optimizer.analyzePerformance()).toBeNull();
  });

  it('starts over after a reset', async () => {
    const { optimizer, record, llm, ids } = optimizerOf([proposal('cool', { temperature: 0.2 })]);
    await optimizer.optimize('x');
    await record('baseline');
    optimizer.reset();
    expect(ids()).toEqual([]);
    expect(optimizer.getHistory()).toEqual([]);
    expect((await optimizer.optimize('x')).candidate?.id).toBe('baseline');
    expect(llm.chat).toHaveBeenCalledTimes(3);
  });
});

describe('answers of the model', () => {
  it('fills a task profile up with defaults', () => {
    expect(
      parseTaskProfileResponse(
        'Profile: {"complexity": "huge", "domain": 5, "estimatedTokens": -4, "requiresTools": 1}'
      )
    ).toEqual({
      complexity: 'moderate',
      domain: 'general',
      estimatedTokens: 1000,
      requiresTools: true,
      requiresReasoning: false,
      requiresCreativity: false,
      toolIntensity: 'none',
      reasoningDepth: 'moderate',
      creativityLevel: 'moderate',
      accuracyRequirement: 'moderate',
      timeConstraint: 'none',
    });
    expect(parseTaskProfileResponse('{"estimatedTokens": 12.6}')?.estimatedTokens).toBe(13);
  });

  it('keeps only settings it knows, inside their ranges, under unique ids', () => {
    const answer = [
      {
        id: 'a',
        config: { model: 'known', temperature: 9, maxTokens: 5, reflectionDepth: 9.2 },
        risk: 'wild',
        expectedImprovement: 7,
      },
      {
        id: 'a',
        config: { model: 'invented', temperature: -1, maxTokens: 1e9, toolStrategy: 'adaptive' },
        risk: 'high',
      },
      { id: 'baseline', config: { reflectionDepth: -2 }, reasoning: 'why' },
      { config: { maxTokens: 200.4 } },
      { id: 'empty', config: { model: 'invented', toolStrategy: 'magic', temperature: '1' } },
      { id: 'none' },
      'junk',
    ];
    const parsed = parseCandidateGenerationResponse(`Try: ${JSON.stringify(answer)}`, {
      availableModels: ['known'],
    });
    expect(parsed.map(({ id, config }) => [id, config])).toEqual([
      ['a', { model: 'known', temperature: 2, maxTokens: 100, reflectionDepth: 5 }],
      ['a_1', { temperature: 0, maxTokens: 32_000, toolStrategy: 'adaptive' }],
      ['baseline_2', { reflectionDepth: 0 }],
      ['candidate_3', { maxTokens: 200 }],
    ]);
    expect(parsed[0]).toMatchObject({
      risk: 'medium',
      expectedImprovement: 1,
      score: 0,
      evaluationCount: 0,
    });
    expect(parsed[1]).toMatchObject({ risk: 'high', expectedImprovement: 0.5 });
  });

  it.each(['', 'no json', '[broken]', '[{"a": 1}', '{"a": "["}'])(
    'finds no candidates in %j',
    (response) => {
      expect(parseCandidateGenerationResponse(response)).toEqual([]);
    }
  );

  it('gives null for what is not a profile or an analysis', () => {
    for (const response of ['no json', '{broken}', '[1]']) {
      expect(parseTaskProfileResponse(response)).toBeNull();
    }
    expect(parsePerformanceAnalysisResponse('no json')).toBeNull();
    expect(parsePerformanceAnalysisResponse('{broken}')).toBeNull();
    expect(parsePerformanceAnalysisResponse('{}')).toEqual({
      recommendation: '',
      confidence: 0.5,
      shouldAdopt: false,
      analysis: '',
    });
  });
});
