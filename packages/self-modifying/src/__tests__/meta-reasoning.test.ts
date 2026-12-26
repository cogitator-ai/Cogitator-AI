import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type {
  MetaAssessment,
  MetaObservation,
  MetaRecommendation,
  MetaTrigger,
  ReasoningMode,
  TaskProfile,
} from '@cogitator-ai/types';
import {
  DEFAULT_MODE_PROFILES,
  MetaReasoner,
  ObservationCollector,
  StrategySelector,
  parseMetaAssessmentResponse,
  type ActionRecord,
  type MetaReasoningOverrides,
  type ObservationContext,
} from '../meta-reasoning';
import { backend, promptOf } from './fixtures';

const MODES = Object.keys(DEFAULT_MODE_PROFILES) as ReasoningMode[];

const context = (over: Partial<ObservationContext> = {}): ObservationContext => ({
  runId: 'r',
  iteration: 1,
  goal: 'Ship it',
  currentMode: 'analytical',
  tokensUsed: 100,
  timeElapsed: 5,
  iterationsRemaining: 4,
  budgetRemaining: 0.8,
  ...over,
});

const call = (toolName: string, input: unknown = {}, error?: string): ActionRecord => ({
  type: 'tool_call',
  toolName,
  input,
  error,
  timestamp: 0,
});

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ObservationCollector', () => {
  let collector: ObservationCollector;

  beforeEach(() => {
    collector = new ObservationCollector();
    collector.initializeRun('r');
  });

  const observe = (actions: ActionRecord[] = []) => {
    for (const action of actions) collector.recordAction('r', action);
    return collector.collect(context(), []);
  };

  it('starts neutral', () => {
    expect(observe()).toMatchObject({
      progressScore: 0,
      progressDelta: 0,
      stagnationCount: 0,
      currentConfidence: 0.5,
      confidenceTrend: 'stable',
      toolSuccessRate: 1,
      errorRate: 0,
      repetitionScore: 0,
      goal: 'Ship it',
      budgetRemaining: 0.8,
    });
  });

  it('measures success and repetition of the actions', () => {
    const seen = observe([
      { type: 'thought', timestamp: 0 },
      call('search', { q: 'a' }),
      call('search', { q: 'a' }),
      call('search', { q: 'b' }),
      call('fetch', { q: 'a' }, 'offline'),
    ]);
    expect(seen).toMatchObject({
      progressScore: 0.8,
      toolSuccessRate: 0.75,
      errorRate: 0.25,
      repetitionScore: 0.25,
    });
    expect(observe([{ type: 'thought', timestamp: 0 }]).recentActions?.map((a) => a.error)).toEqual(
      [undefined, undefined, undefined, 'offline', undefined]
    );
  });

  it('counts the steps without progress and starts over after some', () => {
    const counts = [[], [], [], [call('a')], [call('a')]].map(
      (actions) => observe(actions).stagnationCount
    );
    expect(counts).toEqual([0, 1, 2, 0, 1]);
  });

  it.each<[number[], MetaObservation['confidenceTrend']]>([
    [[0.9, 0.1], 'stable'],
    [[0.2, 0.5, 0.9], 'rising'],
    [[0.9, 0.5, 0.2], 'falling'],
    [[0.5, 0.6, 0.6], 'stable'],
    [[0, 0.9, 0.9, 0.9], 'stable'],
  ])('sees where the confidence %j goes', (values, trend) => {
    for (const value of values) collector.recordConfidence('r', value);
    expect(observe()).toMatchObject({
      confidenceTrend: trend,
      currentConfidence: values.at(-1),
      confidenceHistory: values,
    });
  });

  it('looks at the last 100 actions and the last 10 confidences', () => {
    collector.recordAction('r', call('a', {}, 'failed'));
    for (let i = 0; i < 100; i++) {
      collector.recordAction('r', call('a', i));
      collector.recordConfidence('r', i);
    }
    const seen = observe();
    expect(seen.progressScore).toBe(1);
    expect(seen.confidenceHistory).toEqual([90, 91, 92, 93, 94, 95, 96, 97, 98, 99]);
  });

  it('forgets a run and ignores one it does not know', () => {
    observe([call('a')]);
    expect(collector.getLatestObservation('r')?.progressScore).toBe(1);
    collector.cleanupRun('r');
    expect(collector.getLatestObservation('r')).toBeNull();
    collector.recordConfidence('r', 0.9);
    expect(observe([call('a')])).toMatchObject({ progressScore: 0, currentConfidence: 0.5 });
  });
});

describe('StrategySelector', () => {
  const selectorOf = (allowedModes = MODES) =>
    new StrategySelector({ allowedModes, modeProfiles: DEFAULT_MODE_PROFILES });

  const task = (over: Partial<TaskProfile>): TaskProfile => ({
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
    timeConstraint: 'moderate',
    ...over,
  });

  it.each<[ReasoningMode, Partial<TaskProfile>, number]>([
    ['analytical', {}, 0.5],
    ['analytical', { requiresReasoning: true }, 0.7],
    ['analytical', { requiresReasoning: true, complexity: 'complex' }, 0.8],
    ['analytical', { complexity: 'expert' }, 0.6],
    ['creative', {}, 0.5],
    ['creative', { requiresCreativity: true }, 0.8],
    ['creative', { requiresCreativity: true, complexity: 'simple' }, 0.9],
    ['systematic', {}, 0.5],
    ['systematic', { complexity: 'expert' }, 0.7],
    ['systematic', { complexity: 'extreme' }, 0.7],
    ['systematic', { timeConstraint: 'none' }, 0.6],
    ['systematic', { timeConstraint: 'relaxed' }, 0.6],
    ['intuitive', {}, 0.5],
    ['intuitive', { timeConstraint: 'strict' }, 0.8],
    ['intuitive', { timeConstraint: 'strict', complexity: 'simple' }, 1],
    ['reflective', { complexity: 'complex' }, 0.5],
    ['reflective', { requiresReasoning: true }, 0.65],
    ['reflective', { requiresReasoning: true, complexity: 'simple' }, 0.5],
    ['exploratory', { requiresCreativity: true }, 0.5],
    ['exploratory', { requiresCreativity: true, requiresReasoning: true }, 0.7],
    ['exploratory', { requiresTools: false }, 0.6],
  ])('scores %s for %j as %d', (mode, over, score) => {
    expect(selectorOf([mode]).scoreModesForTask(task(over))[0].score).toBeCloseTo(score);
  });

  it('selects the best allowed mode', () => {
    const story = task({ requiresCreativity: true });
    expect(selectorOf().selectForTask(story)).toBe('creative');
    expect(selectorOf(['intuitive', 'reflective']).selectForTask(story)).toBe('intuitive');
    expect(selectorOf([]).selectForTask(story)).toBe('analytical');
  });

  const observation = (over: Partial<MetaObservation>) => ({
    ...new ObservationCollector().collect(context(), []),
    ...over,
  });

  it.each<[Partial<MetaObservation>, ReasoningMode | null]>([
    [{ stagnationCount: 2, repetitionScore: 0.5 }, null],
    [{ stagnationCount: 3 }, 'creative'],
    [{ confidenceTrend: 'falling' }, 'creative'],
    [{ repetitionScore: 0.51 }, 'creative'],
    [{ stagnationCount: 3, currentMode: 'creative' }, 'systematic'],
    [{ stagnationCount: 3, currentMode: 'systematic' }, 'exploratory'],
    [{ stagnationCount: 3, currentMode: 'intuitive' }, 'analytical'],
    [{ stagnationCount: 3, currentMode: 'reflective' }, 'intuitive'],
    [{ stagnationCount: 3, currentMode: 'exploratory' }, 'analytical'],
  ])('after %j switches to %s', (over, mode) => {
    expect(selectorOf().suggestSwitch(observation(over))).toBe(mode);
    expect(selectorOf([...MODES].reverse()).suggestSwitch(observation(over))).toBe(mode);
  });

  it('switches to an allowed mode only', () => {
    const stuck = observation({ stagnationCount: 3 });
    expect(selectorOf(['analytical', 'reflective']).suggestSwitch(stuck)).toBe('reflective');
    expect(selectorOf(['analytical']).suggestSwitch(stuck)).toBeNull();
  });

  it('knows how often a mode worked', () => {
    const selector = selectorOf();
    expect(selector.getSuccessRate('creative')).toBe(0.5);
    selector.recordModeOutcome('a', 'creative', true);
    selector.recordModeOutcome('a', 'creative', true);
    selector.recordModeOutcome('b', 'creative', false);
    selector.recordModeOutcome('b', 'analytical', false);
    expect(selector.getSuccessRate('creative')).toBeCloseTo(2 / 3);
    selector.cleanupRun('a');
    expect(selector.getSuccessRate('creative')).toBe(0);
  });
});

describe('MetaReasoner', () => {
  function reasonerOf(config: MetaReasoningOverrides = {}, answer: unknown = {}) {
    const llm = backend(() => (typeof answer === 'string' ? answer : JSON.stringify(answer)));
    const reasoner = new MetaReasoner({ llm, model: 'thinker', config });
    reasoner.initializeRun('r');
    return { llm, reasoner };
  }

  const advice = (recommendation: Partial<MetaRecommendation>): MetaAssessment => ({
    id: 'meta_1',
    observationId: 'obs_1',
    timestamp: 0,
    onTrack: false,
    confidence: 1,
    reasoning: '',
    issues: [],
    opportunities: [],
    recommendation: { action: 'continue', confidence: 0.9, reasoning: 'stuck', ...recommendation },
    assessmentDuration: 0,
    assessmentCost: 0,
  });

  const toCreative = advice({ action: 'switch_mode', newMode: 'creative' });
  const warmer = (temperature: number) =>
    advice({ action: 'adjust_parameters', parameterChanges: { temperature } });

  const state = { iteration: 1, confidence: 0.9, progressDelta: 0, stagnationCount: 0 };

  describe('triggers', () => {
    const triggers: MetaTrigger[] = [
      'on_failure',
      'on_low_confidence',
      'on_stagnation',
      'periodic',
      'iteration_complete',
    ];

    it.each<[MetaTrigger, Partial<typeof state>, boolean]>([
      ['iteration_complete', { iteration: 0 }, false],
      ['iteration_complete', { iteration: 2 }, false],
      ['iteration_complete', { iteration: 6 }, true],
      ['on_low_confidence', { confidence: 0.3 }, false],
      ['on_low_confidence', { confidence: 0.29 }, true],
      ['confidence_drop', { confidence: 0.3 }, false],
      ['confidence_drop', { confidence: 0.29 }, true],
      ['on_stagnation', { stagnationCount: 1 }, false],
      ['on_stagnation', { stagnationCount: 2 }, true],
      ['progress_stall', { stagnationCount: 2 }, true],
      ['on_failure', {}, true],
      ['tool_call_failed', {}, true],
      ['on_request', {}, true],
      ['explicit_request', {}, true],
      ['periodic', {}, true],
    ])('%s with %j: %s', (trigger, over, fires) => {
      const { reasoner } = reasonerOf({ triggers });
      expect(reasoner.shouldTrigger('r', trigger, { ...state, ...over })).toBe(fires);
    });

    it('only the configured ones fire, under either name, and a request always', () => {
      const { reasoner } = reasonerOf({ triggers: ['tool_call_failed'] });
      const fires = (trigger: MetaTrigger) =>
        reasoner.shouldTrigger('r', trigger, { ...state, confidence: 0, stagnationCount: 9 });
      expect(fires('on_failure')).toBe(true);
      expect(fires('on_low_confidence')).toBe(false);
      expect(fires('progress_stall')).toBe(false);
      expect(fires('on_request')).toBe(true);
      expect(reasonerOf({ enabled: false }).reasoner.shouldTrigger('r', 'on_request', state)).toBe(
        false
      );
    });

    it('wait for the cooldown and stop at the maximum of assessments', async () => {
      const { reasoner } = reasonerOf({ maxMetaAssessments: 2 });
      const fires = (trigger: MetaTrigger) => reasoner.shouldTrigger('r', trigger, state);
      const assess = () => reasoner.assess(reasoner.observe(context(), []));
      await assess();
      vi.advanceTimersByTime(9_999);
      expect(fires('on_failure')).toBe(false);
      vi.advanceTimersByTime(1);
      expect(fires('on_failure')).toBe(true);
      vi.advanceTimersByTime(19_999);
      expect(fires('periodic')).toBe(false);
      vi.advanceTimersByTime(1);
      expect(fires('periodic')).toBe(true);
      await assess();
      vi.advanceTimersByTime(60_000);
      expect(fires('on_failure')).toBe(false);
      reasoner.initializeRun('other');
      expect(reasoner.shouldTrigger('other', 'on_failure', state)).toBe(true);
    });
  });

  describe('assess', () => {
    it('asks the meta model with the state of the run and reads its advice', async () => {
      const { reasoner, llm } = reasonerOf(
        { metaModel: 'judge', maxMetaTokens: 400, allowedModes: ['analytical', 'reflective'] },
        {
          onTrack: false,
          confidence: 0.8,
          reasoning: 'Repeats itself',
          issues: [{ type: 'repetition', severity: 'high', description: 'same call' }],
          opportunities: [
            { type: 'mode_switch', description: 'reflect', expectedImprovement: 0.4 },
          ],
          recommendation: {
            action: 'switch_mode',
            newMode: 'reflective',
            confidence: 0.9,
            reasoning: 'r',
          },
        }
      );
      reasoner.recordAction('r', call('search', {}, 'offline'));
      reasoner.recordConfidence('r', 0.4);
      const assessment = await reasoner.assess(
        reasoner.observe(context(), [{ type: 'hint', content: 'try later' } as never])
      );

      const [request] = llm.chat.mock.calls[0];
      expect(request).toMatchObject({ model: 'judge', maxTokens: 400 });
      for (const part of [
        'Ship it',
        'Mode: analytical\nTemperature: 0.3',
        'Current confidence: 40.0%',
        'Trend: stable\n- History: [40%]',
        'Budget remaining: 80.0%',
        'Tool success rate: 0.0%',
        '- tool_call: search (ERROR: offline)',
        '- [hint] try later',
        '## Available Modes for Switching\n- analytical\n- reflective\n',
      ]) {
        expect(promptOf(request)).toContain(part);
      }
      expect(assessment).toMatchObject({
        observationId: 'obs_r_1',
        onTrack: false,
        confidence: 0.8,
        issues: [{ type: 'repetition', severity: 'high' }],
        opportunities: [{ type: 'mode_switch', confidence: 0.4, description: 'reflect' }],
        recommendation: { action: 'switch_mode', newMode: 'reflective' },
        requiresAdaptation: true,
      });
      expect(assessment.assessmentCost).toBeCloseTo(0.0001);
    });

    it('decides by itself when the answer cannot be read', async () => {
      const { reasoner } = reasonerOf({}, 'I think it is fine');
      const calm = reasoner.observe(context(), []);
      expect(await reasoner.assess({ ...calm, currentConfidence: 0.6 })).toMatchObject({
        onTrack: true,
        recommendation: { action: 'continue' },
        requiresAdaptation: false,
      });
      expect(await reasoner.assess({ ...calm, stagnationCount: 3 })).toMatchObject({
        onTrack: false,
        recommendation: { action: 'switch_mode', newMode: 'creative', confidence: 0.6 },
        requiresAdaptation: true,
      });
    });
  });

  describe('adapt', () => {
    it.each<[string, Partial<MetaRecommendation>]>([
      ['nothing to do', { action: 'continue' }],
      ['low confidence', { action: 'switch_mode', newMode: 'creative', confidence: 0.59 }],
      ['no mode', { action: 'switch_mode' }],
      ['the mode it is in', { action: 'switch_mode', newMode: 'analytical' }],
      ['a mode that is not allowed', { action: 'switch_mode', newMode: 'reflective' }],
      ['no parameters', { action: 'adjust_parameters' }],
      [
        'the parameters it has',
        { action: 'adjust_parameters', parameterChanges: { temperature: 0.3, depth: 3 } },
      ],
      ['no context', { action: 'inject_context' }],
      ['an abort', { action: 'abort' }],
    ])('changes nothing for %s', async (_what, recommendation) => {
      const { reasoner } = reasonerOf({ allowedModes: ['analytical', 'creative'] });
      expect(await reasoner.adapt('r', advice(recommendation))).toBeNull();
      expect(reasoner.getCurrentConfig('r')).toEqual(DEFAULT_MODE_PROFILES.analytical);
      expect(reasoner.getRunStats('r').adaptations).toBe(0);
    });

    it('acts on advice that is just sure enough', async () => {
      const sure = { ...toCreative.recommendation, confidence: 0.6 };
      expect(await reasonerOf().reasoner.adapt('r', advice(sure))).not.toBeNull();
    });

    it('switches the mode of this run', async () => {
      const { reasoner } = reasonerOf({ modeProfiles: { creative: { temperature: 0.95 } } });
      reasoner.initializeRun('other');
      expect(await reasoner.adapt('r', toCreative)).toMatchObject({
        assessmentId: 'meta_1',
        type: 'mode_switch',
        previousMode: 'analytical',
        newMode: 'creative',
        before: DEFAULT_MODE_PROFILES.analytical,
        after: { mode: 'creative', temperature: 0.95, depth: 2 },
        reason: 'stuck',
        rollbackable: true,
        rollbackDeadline: Date.now() + 30_000,
      });
      expect(reasoner.getCurrentMode('r')).toBe('creative');
      expect(reasoner.getCurrentConfig('r').temperature).toBe(0.95);
      expect(reasoner.getCurrentMode('other')).toBe('analytical');
    });

    it('waits between adaptations and stops at the maximum, not counting rollbacks', async () => {
      const { reasoner } = reasonerOf({ maxAdaptations: 2 });
      const first = await reasoner.adapt('r', warmer(0.5));
      reasoner.rollback('r', first!.id);
      vi.advanceTimersByTime(14_999);
      expect(await reasoner.adapt('r', warmer(0.6))).toBeNull();
      vi.advanceTimersByTime(1);
      expect(await reasoner.adapt('r', warmer(0.6))).not.toBeNull();
      vi.advanceTimersByTime(15_000);
      expect(await reasoner.adapt('r', warmer(0.7))).toBeNull();
    });

    it('keeps the mode when it only adds context', async () => {
      const { reasoner } = reasonerOf();
      const adaptation = await reasoner.adapt(
        'r',
        advice({ action: 'inject_context', contextAddition: 'Hint' })
      );
      expect(adaptation).toMatchObject({ type: 'context_injection', newMode: 'analytical' });
      expect(adaptation?.after).toEqual(adaptation?.before);
    });
  });

  describe('rollback', () => {
    const quick = { adaptationCooldown: 0 };

    it('gives back the mode and the parameters from before each change', async () => {
      const { reasoner } = reasonerOf(quick);
      const steps = [
        warmer(0.5),
        advice({ action: 'adjust_parameters', parameterChanges: { depth: 5 } }),
        toCreative,
      ];
      const configs = [reasoner.getCurrentConfig('r')];
      const ids = [];
      for (const step of steps) {
        ids.push((await reasoner.adapt('r', step))!.id);
        configs.push(reasoner.getCurrentConfig('r'));
      }
      expect(configs.map(({ mode, temperature, depth }) => [mode, temperature, depth])).toEqual([
        ['analytical', 0.3, 3],
        ['analytical', 0.5, 3],
        ['analytical', 0.5, 5],
        ['creative', 0.9, 2],
      ]);
      for (const step of [2, 1, 0]) {
        expect(reasoner.rollback('r', ids[step])).toMatchObject({
          type: 'rollback',
          isRollback: true,
          rollbackable: false,
          after: configs[step],
        });
        expect(reasoner.getCurrentConfig('r')).toEqual(configs[step]);
      }
      expect(reasoner.rollback('r', ids[0])).toBeNull();
      expect(reasoner.rollback('r', 'missing')).toBeNull();
    });

    it('takes the last change when none is named', async () => {
      const { reasoner } = reasonerOf(quick);
      expect(reasoner.rollback('r')).toBeNull();
      await reasoner.adapt('r', warmer(0.5));
      await reasoner.adapt('r', toCreative);
      reasoner.rollback('r');
      expect(reasoner.getCurrentConfig('r')).toMatchObject({
        mode: 'analytical',
        temperature: 0.5,
      });
    });

    it('is possible inside the window and only when enabled', async () => {
      const { reasoner } = reasonerOf(quick);
      const early = await reasoner.adapt('r', toCreative);
      vi.advanceTimersByTime(30_000);
      expect(reasoner.rollback('r', early!.id)).not.toBeNull();
      const late = await reasoner.adapt('r', toCreative);
      vi.advanceTimersByTime(30_001);
      expect(reasoner.rollback('r', late!.id)).toBeNull();
      expect(reasoner.getCurrentMode('r')).toBe('creative');

      const fixed = reasonerOf({ enableRollback: false }).reasoner;
      const adaptation = await fixed.adapt('r', toCreative);
      expect(adaptation).toMatchObject({ rollbackable: false, rollbackDeadline: undefined });
      expect(fixed.rollback('r')).toBeNull();
    });

    it.each([
      [true, true, 'creative'],
      [false, true, 'analytical'],
      [false, false, 'creative'],
    ])(
      'after improved=%s with rollbackOnDecline=%s the mode is %s',
      async (improved, rollbackOnDecline, mode) => {
        const { reasoner } = reasonerOf({ rollbackOnDecline });
        const adaptation = await reasoner.adapt('r', toCreative);
        const outcome = { improved, progressDelta: 0, confidenceDelta: 0 };
        reasoner.recordOutcome('r', 'missing', outcome);
        expect(reasoner.getCurrentMode('r')).toBe('creative');
        reasoner.recordOutcome('r', adaptation!.id, outcome);
        expect(reasoner.getCurrentMode('r')).toBe(mode);
        expect(reasoner.getRunStats('r').successfulAdaptations).toBe(improved ? 1 : 0);
      }
    );
  });

  it('counts what happened in a run and forgets it all', async () => {
    const { reasoner } = reasonerOf();
    await reasoner.assess(reasoner.observe(context(), []));
    await reasoner.adapt('r', toCreative);
    expect(reasoner.getRunStats('r')).toEqual({
      observations: 1,
      assessments: 1,
      adaptations: 1,
      currentMode: 'creative',
      successfulAdaptations: 0,
    });
    reasoner.cleanupRun('r');
    expect(reasoner.getRunStats('r')).toEqual({
      observations: 0,
      assessments: 0,
      adaptations: 0,
      currentMode: 'analytical',
      successfulAdaptations: 0,
    });
    expect(reasoner.shouldTrigger('r', 'on_failure', state)).toBe(true);
    expect(await reasoner.adapt('r', warmer(0.5))).not.toBeNull();
    reasoner.cleanupRun('r');
    expect(reasoner.getCurrentConfig('r').temperature).toBe(0.3);
  });
});

describe('parseMetaAssessmentResponse', () => {
  it('drops what it does not know and clamps the numbers', () => {
    const parsed = parseMetaAssessmentResponse(
      `Here: ${JSON.stringify({
        onTrack: 'yes',
        confidence: 7,
        reasoning: 5,
        issues: [
          { type: 'made_up' },
          'x',
          { type: 'high_cost', severity: 'extreme', description: 1 },
        ],
        opportunities: [
          { type: 'made_up' },
          null,
          { type: 'context_add', expectedImprovement: -1 },
          { type: 'tool_compose' },
        ],
        recommendation: {
          action: 'adjust_parameters',
          newMode: 'wild',
          parameterChanges: { temperature: 9, depth: 99.4, model: 'x' },
          contextAddition: '  hint ',
          confidence: 'high',
        },
      })}`
    );
    expect(parsed).toEqual({
      onTrack: undefined,
      confidence: 1,
      reasoning: undefined,
      issues: [{ type: 'high_cost', severity: 'medium', description: '' }],
      opportunities: [
        { type: 'context_add', description: '', expectedImprovement: 0 },
        { type: 'tool_compose', description: '', expectedImprovement: 0.5 },
      ],
      recommendation: {
        action: 'adjust_parameters',
        newMode: undefined,
        parameterChanges: { temperature: 2, depth: 10 },
        contextAddition: 'hint',
        confidence: 0,
        reasoning: '',
      },
    });
  });

  it.each([
    [
      { temperature: -1, depth: 0 },
      { temperature: 0, depth: 1 },
    ],
    [{ depth: 2.6 }, { depth: 3 }],
    [{ temperature: '1' }, undefined],
    [[1], undefined],
  ])('reads the parameters %j as %j', (parameterChanges, expected) => {
    const answer = {
      recommendation: { action: 'adjust_parameters', parameterChanges, contextAddition: ' ' },
    };
    const { recommendation } = parseMetaAssessmentResponse(JSON.stringify(answer))!;
    expect(recommendation?.parameterChanges).toEqual(expected);
    expect(recommendation?.contextAddition).toBeUndefined();
  });

  it.each([
    ['no json', null],
    ['{broken}', null],
    ['[1]', null],
    [
      '{"onTrack": true, "confidence": 0.4, "reasoning": "fine", "issues": [{"type": "high_cost", "severity": "low", "description": "d"}]}',
      {
        onTrack: true,
        confidence: 0.4,
        reasoning: 'fine',
        issues: [{ type: 'high_cost', severity: 'low', description: 'd' }],
        opportunities: [],
      },
    ],
    ['{"recommendation": {"action": "explode"}}', { issues: [], opportunities: [] }],
    ['{"recommendation": "stop"}', { issues: [], opportunities: [] }],
  ])('%s', (response, expected) => {
    expect(parseMetaAssessmentResponse(response)).toEqual(expected);
  });
});
