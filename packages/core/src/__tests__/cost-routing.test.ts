import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BudgetConfig, TaskRequirements } from '@cogitator-ai/types';
import { BudgetEnforcer } from '../cost-routing/budget-enforcer';
import { CostAwareRouter } from '../cost-routing/cost-router';
import { CostTracker } from '../cost-routing/cost-tracker';
import { TaskAnalyzer } from '../cost-routing/task-analyzer';
import { getLogger } from '../logger';

const HOUR = 3_600_000;

const call = (
  cost: number,
  over: Partial<{ runId: string; agentId: string; model: string }> = {}
) => ({
  runId: 'run1',
  agentId: 'agent1',
  model: 'gpt-4o',
  inputTokens: 1000,
  outputTokens: 500,
  cost,
  ...over,
});

describe('TaskAnalyzer', () => {
  it.each<[string, Partial<TaskRequirements>]>([
    [
      'What is 2+2?',
      {
        complexity: 'simple',
        needsReasoning: 'basic',
        needsSpeed: 'balanced',
        costSensitivity: 'medium',
        needsVision: false,
        needsToolCalling: false,
        needsLongContext: false,
        domains: [],
      },
    ],
    ['Analyze this image and describe what you see', { needsVision: true }],
    ['Search the web for the latest news about AI', { needsToolCalling: true }],
    ['I foresee capillary action', { needsVision: false, needsToolCalling: false }],
    ['Analyze this entire codebase repository', { needsLongContext: true }],
    ['word '.repeat(501), { needsLongContext: true }],
    ['Analyze and synthesize these complex arguments', { needsReasoning: 'advanced' }],
    ['Summarize this document', { needsReasoning: 'moderate' }],
    ['Quick answer: what time is it?', { needsSpeed: 'fast' }],
    ['Provide a thorough and comprehensive analysis', { needsSpeed: 'slow-ok' }],
    ['Give me a cheap and budget-friendly solution', { costSensitivity: 'high' }],
    ['I need the best and most accurate result', { costSensitivity: 'low' }],
    ['First look at the logs', { complexity: 'moderate' }],
    ['word '.repeat(150), { complexity: 'moderate' }],
    ['One. Two. Three. Four. Five. Six.', { complexity: 'moderate' }],
    [`First ${'word '.repeat(350)}`, { complexity: 'complex' }],
    [
      'First, list the patterns. If any is unused then drop it. One. Two. Three. Four. '.repeat(10),
      { complexity: 'complex' },
    ],
    [
      'Analyze financial data and write code to visualize the statistics',
      { domains: ['code', 'math', 'creative', 'analysis', 'finance'] },
    ],
  ])('reads %j', (task, expected) => {
    expect(new TaskAnalyzer().analyze(task)).toMatchObject(expected);
  });
});

describe('CostTracker', () => {
  let tracker: CostTracker;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000 * HOUR });
    tracker = new CostTracker();
  });
  afterEach(() => vi.useRealTimers());

  it('sums the calls by run, model and agent', () => {
    tracker.record(call(0.05));
    tracker.record(call(0.025));
    tracker.record(call(0.01, { runId: 'run2', agentId: 'agent2', model: 'gpt-4o-mini' }));

    expect(tracker.getRunCost('run1')).toBeCloseTo(0.075, 9);
    const summary = tracker.getSummary();
    expect(summary).toMatchObject({
      totalInputTokens: 3000,
      totalOutputTokens: 1500,
      runCount: 2,
      byModel: { 'gpt-4o-mini': 0.01 },
      byAgent: { agent2: 0.01 },
    });
    expect(summary.totalCost).toBeCloseTo(0.085, 9);
    expect(summary.byModel['gpt-4o']).toBeCloseTo(0.075, 9);
  });

  it('counts a call for an hour and a day', () => {
    tracker.record(call(1));
    vi.setSystemTime(Date.now() + HOUR - 1);
    tracker.record(call(2));
    expect([tracker.getHourlyCost(), tracker.getDailyCost()]).toEqual([3, 3]);

    vi.setSystemTime(Date.now() + 1);
    expect([tracker.getHourlyCost(), tracker.getDailyCost()]).toEqual([2, 3]);

    vi.setSystemTime(Date.now() + 23 * HOUR);
    expect([tracker.getHourlyCost(), tracker.getDailyCost()]).toEqual([0, 2]);
    expect(tracker.getSummary().totalCost).toBe(3);
  });

  it('filters by agent, run and time', () => {
    tracker.record(call(1));
    vi.setSystemTime(Date.now() + HOUR);
    const since = new Date();
    tracker.record(call(2, { runId: 'run2' }));
    tracker.record(call(4, { agentId: 'agent2' }));

    const costs = (filter: Parameters<CostTracker['getRecords']>[0]) => [
      tracker.getSummary(filter).totalCost,
      tracker.getRecords(filter).reduce((sum, record) => sum + record.cost, 0),
    ];
    expect(costs({ agentId: 'agent1' })).toEqual([3, 3]);
    expect(costs({ runId: 'run1' })).toEqual([5, 5]);
    expect(costs({ since })).toEqual([6, 6]);
  });

  it('keeps the newest 10000 records', () => {
    for (let i = 0; i < 10_050; i++) {
      vi.setSystemTime(i * HOUR);
      tracker.record(call(1, { runId: `run_${i}` }));
    }

    expect(tracker.getRecords()).toHaveLength(10_000);
    expect(tracker.getRunCost('run_49')).toBe(0);
    expect(tracker.getRunCost('run_50')).toBe(1);
  });

  it('forgets everything on clear', () => {
    tracker.record(call(1));
    tracker.clear();

    expect(tracker.getSummary()).toMatchObject({ totalCost: 0, runCount: 0 });
    expect([tracker.getHourlyCost(), tracker.getDailyCost()]).toEqual([0, 0]);
  });
});

describe('BudgetEnforcer', () => {
  function enforce(config: BudgetConfig, spent = 0) {
    const tracker = new CostTracker();
    if (spent) tracker.record(call(spent));
    const warned: Array<[number, number]> = [];
    const exceeded: Array<[number, number]> = [];
    const enforcer = new BudgetEnforcer(
      {
        ...config,
        onBudgetWarning: (current, limit) => warned.push([current, limit]),
        onBudgetExceeded: (current, limit) => exceeded.push([current, limit]),
      },
      tracker
    );
    return { enforcer, tracker, warned, exceeded };
  }

  it.each<[string, BudgetConfig, number, number, [number, number]]>([
    ['per-run limit', { maxCostPerRun: 1 }, 0, 1.5, [1.5, 1]],
    ['hourly budget', { maxCostPerHour: 5 }, 4.5, 1, [5.5, 5]],
    ['daily budget', { maxCostPerDay: 100 }, 95, 10, [105, 100]],
  ])(
    'refuses to start a run whose estimate would pass the %s, and allows one that just fits',
    (name, config, spent, estimate, reported) => {
      const { enforcer, exceeded } = enforce(config, spent);

      expect(enforcer.checkBudget(reported[1] - spent)).toEqual({ allowed: true });
      expect(exceeded).toEqual([]);
      expect(enforcer.checkBudget(estimate)).toEqual({
        allowed: false,
        reason: expect.stringContaining(name) as unknown,
      });
      expect(exceeded).toEqual([reported]);
    }
  );

  it.each<[string, BudgetConfig, number, number]>([
    ['per-run limit', { maxCostPerRun: 1 }, 0, 1],
    ['hourly budget', { maxCostPerHour: 2 }, 2, 0],
    ['daily budget', { maxCostPerDay: 3 }, 3, 0],
  ])('stops a run once what was really spent reaches the %s', (name, config, spent, runCost) => {
    const { enforcer, tracker, exceeded } = enforce(config);
    expect(enforcer.checkSpent(runCost - 0.01)).toEqual({ allowed: true });

    if (spent) tracker.record(call(spent));
    expect(enforcer.checkSpent(runCost)).toEqual({
      allowed: false,
      reason: expect.stringContaining(name) as unknown,
    });
    expect(exceeded).toHaveLength(1);
  });

  it.each(['maxCostPerRun', 'maxCostPerHour', 'maxCostPerDay'])(
    'lets only calls through that cost nothing with a %s of 0',
    (limit) => {
      const { enforcer, tracker } = enforce({ [limit]: 0 });
      expect(enforcer.checkBudget(0)).toEqual({ allowed: true });
      expect(enforcer.checkSpent(0)).toEqual({ allowed: true });
      expect(enforcer.spentAgainstLimits(0)).toEqual([]);

      tracker.record(call(0.01));
      expect(enforcer.checkBudget(0.01).allowed).toBe(false);
      expect(enforcer.checkSpent(0.01).allowed).toBe(false);
      expect(enforcer.spentAgainstLimits(0.01)).toMatchObject([{ used: 0.01, limit: 0 }]);
    }
  );

  it.each([
    ['maxCostPerHour', 'checkBudget'],
    ['maxCostPerHour', 'checkSpent'],
    ['maxCostPerDay', 'checkBudget'],
    ['maxCostPerDay', 'checkSpent'],
  ] as const)('warns once at 80% of %s, asked by %s', (limit, check) => {
    const { enforcer, tracker, warned } = enforce({ [limit]: 5 }, 3.9);
    enforcer[check](0);
    expect(warned).toEqual([]);

    tracker.record(call(0.1));
    enforcer[check](0);
    enforcer[check](0);
    expect(warned).toEqual([[4, 5]]);

    enforcer.resetWarnings();
    enforcer[check](0);
    expect(warned).toHaveLength(2);
  });

  it('warns at the threshold it is given', () => {
    const { enforcer, warned } = enforce({ maxCostPerHour: 10, warningThreshold: 0.5 }, 5);
    enforcer.checkSpent(0);
    expect(warned).toEqual([[5, 10]]);
  });

  it('reports what is left, never less than nothing', () => {
    const { enforcer } = enforce({ maxCostPerHour: 1, maxCostPerDay: 100 }, 2);

    expect(enforcer.getBudgetStatus()).toEqual({
      hourlyUsed: 2,
      hourlyLimit: 1,
      hourlyRemaining: 0,
      dailyUsed: 2,
      dailyLimit: 100,
      dailyRemaining: 98,
    });
  });
});

describe('CostAwareRouter', () => {
  it('counts costs and prefers local models unless told otherwise', () => {
    const router = new CostAwareRouter();
    router.recordCost(call(5));
    router.recordCost(call(2, { runId: 'run2' }));

    expect(router.getConfig()).toMatchObject({ autoSelectModel: false, preferLocal: true });
    expect(router.getRunCost('run1')).toBe(5);
    expect([router.getHourlyCost(), router.getDailyCost()]).toEqual([7, 7]);
    expect(router.spentAgainstLimits(1)).toEqual([]);
    expect(router.getBudgetStatus()).toBeUndefined();
    router.updateConfig({ budget: { maxCostPerDay: 10 } });
    expect(router.getBudgetStatus()).toMatchObject({ dailyUsed: 7, dailyRemaining: 3 });
    router.updateConfig({ budget: undefined });
    router.clearCostHistory();
    expect(router.getDailyCost()).toBe(0);
  });

  it('estimates a run by the complexity of its task and the price of its model', () => {
    const router = new CostAwareRouter({
      config: { budget: { maxCostPerRun: 0.001 } },
      pricing: () => ({ input: 1, output: 2.5 }),
    });

    expect(router.checkRunBudget('What is 2+2?', 'priced').allowed).toBe(true);
    expect(router.checkRunBudget('First look at the logs', 'priced').allowed).toBe(false);
  });

  it('checks a run against the hourly budget even when the model price is unknown', () => {
    const router = new CostAwareRouter({
      config: { budget: { maxCostPerHour: 0.01 }, trackCosts: false },
      pricing: () => null,
    });

    expect(router.checkRunBudget('hi', 'unpriced').allowed).toBe(true);
    router.recordCost(call(0.02));
    expect(router.checkRunBudget('hi', 'unpriced').allowed).toBe(false);
    expect(router.checkSpent(0).allowed).toBe(false);
    expect(router.checkBudget(0).allowed).toBe(false);
  });

  it('allows any cost without a budget, and follows a budget set later', () => {
    const router = new CostAwareRouter();
    expect(router.checkBudget(1000)).toEqual({ allowed: true });
    expect(router.checkSpent(1000)).toEqual({ allowed: true });
    expect(router.checkRunBudget('hi', 'gpt-4o')).toEqual({ allowed: true });

    router.recordCost(call(5));
    router.updateConfig({ budget: { maxCostPerDay: 4 } });
    expect(router.checkSpent(0).allowed).toBe(false);

    router.updateConfig({ budget: undefined });
    expect(router.checkSpent(0).allowed).toBe(true);
  });

  it('says what is spent against each limit that is set', () => {
    const router = new CostAwareRouter({
      config: { budget: { maxCostPerRun: 1, maxCostPerHour: 2, maxCostPerDay: 3 } },
    });
    router.recordCost(call(0.5));

    expect(router.spentAgainstLimits(0.25)).toEqual([
      { scope: 'run', used: 0.25, limit: 1 },
      { scope: 'hour', used: 0.5, limit: 2 },
      { scope: 'day', used: 0.5, limit: 3 },
    ]);

    router.updateConfig({ budget: { maxCostPerDay: 3 } });
    expect(router.spentAgainstLimits(0.25)).toEqual([{ scope: 'day', used: 0.5, limit: 3 }]);
  });

  it('keeps no costs with trackCosts off and no budget', () => {
    const router = new CostAwareRouter({ config: { trackCosts: false } });
    router.recordCost(call(5));
    expect(router.getCostSummary().totalCost).toBe(0);
  });

  it('starts anew after clearCostHistory, its warnings included', () => {
    const warned: number[] = [];
    const router = new CostAwareRouter({
      config: { budget: { maxCostPerDay: 1, onBudgetWarning: (spent) => warned.push(spent) } },
    });
    router.recordCost(call(0.9));
    router.checkSpent(0);
    router.clearCostHistory();
    expect(router.getCostSummary().totalCost).toBe(0);

    router.recordCost(call(0.8));
    router.checkSpent(0);
    expect(warned).toEqual([0.9, 0.8]);
  });

  it('says once that a budget cannot count a model without a price', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const router = new CostAwareRouter({
      config: { budget: { maxCostPerDay: 1 } },
      pricing: (model) => (model === 'priced' ? { input: 1, output: 1 } : null),
    });

    for (const model of ['priced', 'mystery', 'mystery']) router.noteUnreportedCost(model);
    new CostAwareRouter({ pricing: () => null }).noteUnreportedCost('mystery');

    expect(warn.mock.calls.map(([, details]) => details)).toEqual([{ model: 'mystery' }]);
    warn.mockRestore();
  });
});
