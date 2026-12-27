import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionTrace, OptimizationResult, OptimizationRun } from '@cogitator-ai/types';
import {
  ABTestingFramework,
  AgentOptimizer,
  AutoOptimizer,
  PromptMonitor,
  RollbackManager,
} from '../learning/index';
import type { AutoOptimizerConfig } from '../learning/index';
import { InMemoryABTestStore, InMemoryInstructionVersionStore } from '../learning/prompt-stores';
import { traceOf } from './helpers/causal';
import { answer, scriptedBackend } from './helpers/scripted-backend';

const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

const compiled = (overrides: Partial<OptimizationResult> = {}): OptimizationResult => ({
  success: true,
  instructionsBefore: 'old',
  instructionsAfter: 'new',
  demosAdded: [],
  demosRemoved: [],
  scoreBefore: 0.5,
  scoreAfter: 0.8,
  improvement: 0.3,
  tracesEvaluated: 1,
  bootstrapRounds: 1,
  duration: 1,
  tokensUsed: 0,
  errors: [],
  ...overrides,
});

async function optimizing(
  config: Partial<AutoOptimizerConfig> = {},
  result: OptimizationResult = compiled()
) {
  const agentOptimizer = new AgentOptimizer({
    llm: scriptedBackend([answer('{}')]).backend,
    model: 'm',
  });
  const compiledFrom: string[] = [];
  agentOptimizer.compile = async (agent) => {
    compiledFrom.push(agent.instructions);
    return result;
  };
  const abTesting = new ABTestingFramework({
    store: new InMemoryABTestStore(),
    defaultMinSampleSize: 3,
  });
  const rollbackManager = new RollbackManager({ store: new InMemoryInstructionVersionStore() });
  const events: string[] = [];
  const auto = new AutoOptimizer({
    enabled: true,
    triggerAfterRuns: 2,
    minRunsForOptimization: 2,
    requireABTest: false,
    agentOptimizer,
    abTesting,
    monitor: new PromptMonitor(),
    rollbackManager,
    onOptimizationStart: () => events.push('start'),
    onOptimizationComplete: (run: OptimizationRun) => events.push(run.status),
    onRollback: (agentId, reason) => events.push(`${agentId}: ${reason}`),
    ...config,
  });
  const deploy = (instructions: string) =>
    rollbackManager.deployVersion('a1', instructions, 'manual');
  await deploy('older');
  await deploy('old');
  const runs = async (count: number, overrides: Partial<ExecutionTrace> = {}) => {
    for (let i = 0; i < count; i++) await auto.recordExecution(traceOf([], overrides));
  };
  const current = async () => (await rollbackManager.getCurrentVersion('a1'))!;
  return { auto, abTesting, rollbackManager, events, compiledFrom, runs, current, deploy };
}

describe('AutoOptimizer', () => {
  it('deploys better instructions after enough runs and starts counting again', async () => {
    const { auto, runs, current, events, compiledFrom } = await optimizing();

    await runs(1);
    expect(compiledFrom).toEqual([]);
    await runs(1);

    expect(compiledFrom).toEqual(['old']);
    const run = auto.getActiveRun('a1')!;
    expect(run.status).toBe('completed');
    expect(await current()).toMatchObject({
      id: run.deployedVersionId,
      instructions: 'new',
      source: 'optimization',
      sourceId: run.id,
    });
    expect(events).toEqual(['start', 'completed']);
    expect(auto.getRunCount('a1')).toBe(0);
    await runs(1);
    expect(compiledFrom).toHaveLength(1);
  });

  it('waits for the smallest number of runs it needs', async () => {
    const { runs, compiledFrom } = await optimizing({ triggerAfterRuns: 1 });

    await runs(1);
    expect(compiledFrom).toEqual([]);
    await runs(1);
    expect(compiledFrom).toHaveLength(1);
  });

  it('does nothing while it is off', async () => {
    const { auto, runs, compiledFrom, current } = await optimizing({ enabled: false });

    await runs(5);
    expect(compiledFrom).toEqual([]);
    expect((await current()).metrics.runCount).toBe(0);

    auto.setEnabled(true);
    await runs(2);
    expect(compiledFrom).toHaveLength(1);
  });

  it('optimizes no more often than allowed on a day', async () => {
    const { auto, runs, compiledFrom } = await optimizing({ maxOptimizationsPerDay: 2 });

    await runs(8);
    expect(compiledFrom).toHaveLength(2);
    expect(auto.getDailyOptimizationCount('a1')).toBe(2);

    vi.setSystemTime(DAY);
    expect(auto.getDailyOptimizationCount('a1')).toBe(0);
    await runs(2);
    expect(compiledFrom).toHaveLength(3);
    expect(auto.getDailyOptimizationCount('a1')).toBe(1);
  });

  it.each<[string, Partial<OptimizationResult>, string]>([
    ['nothing got better', { improvement: 0 }, 'No improvement found'],
    [
      'compiling had errors',
      { success: false, errors: ['no model', 'no data'] },
      'no model; no data',
    ],
  ])('keeps the instructions when %s', async (_, result, error) => {
    const { auto, runs, current, events } = await optimizing({}, compiled(result));

    await runs(2);

    expect(auto.getActiveRun('a1')).toMatchObject({ status: 'completed', error });
    expect((await current()).instructions).toBe('old');
    expect(auto.getDailyOptimizationCount('a1')).toBe(0);
    expect(events).toEqual(['start', 'completed']);
  });

  it('records the runs of the deployed version', async () => {
    const { runs, current } = await optimizing({ triggerAfterRuns: 100 });

    const usage = { inputTokens: 1, outputTokens: 1, cost: 0.5 };
    const metrics = { ...traceOf([]).metrics, success: false };
    await runs(1, { score: 0.4, duration: 100, usage });
    await runs(1, { score: 0.8, duration: 300, usage, metrics });
    await runs(1, { score: 0, prompt: { key: 'a1' } });

    expect((await current()).metrics).toMatchObject({
      runCount: 2,
      avgScore: expect.closeTo(0.6),
      avgLatency: 200,
      totalCost: 1,
      successRate: 0.5,
    });
  });

  it('leaves an agent alone while someone else tests its instructions', async () => {
    const { abTesting, runs, compiledFrom } = await optimizing();
    const { id } = await abTesting.createTest({
      agentId: 'a1',
      name: 'by hand',
      controlInstructions: 'old',
      treatmentInstructions: 'other',
      minSampleSize: 100,
    });
    await abTesting.startTest(id);

    await runs(4, { usage: { inputTokens: 1, outputTokens: 1, cost: 0.5 } });

    expect(compiledFrom).toEqual([]);
    expect((await abTesting.getTest(id))?.controlResults).toMatchObject({
      sampleSize: 4,
      totalCost: 2,
    });
  });

  describe('with an A/B test', () => {
    const testing = async () => {
      const setup = await optimizing({ requireABTest: true });
      const run = await setup.auto.triggerOptimization('a1');
      const record = async (variant: 'control' | 'treatment', scores: number[]) => {
        for (const score of scores) {
          await setup.abTesting.recordResult(run.abTestId!, variant, score, 1, 0);
        }
      };
      return { ...setup, run, record };
    };

    it('deploys the new instructions only once they have won', async () => {
      const { run, record, runs, current, events, abTesting } = await testing();
      expect(run.status).toBe('testing');
      expect(await abTesting.getActiveTest('a1')).toMatchObject({
        controlInstructions: 'old',
        treatmentInstructions: 'new',
      });

      await record('treatment', [0.9, 0.92, 0.91]);
      await runs(1, { score: 0.1 });
      await runs(1, { score: 0.12 });
      expect((await current()).instructions).toBe('old');
      await runs(1, { score: 0.11 });

      expect(run).toMatchObject({ status: 'completed', abTestOutcome: { winner: 'treatment' } });
      expect(await current()).toMatchObject({
        id: run.deployedVersionId,
        instructions: 'new',
        source: 'ab_test',
        sourceId: run.abTestId,
      });
      expect(events.slice(0, 2)).toEqual(['start', 'completed']);
    });

    it('keeps the old instructions when the new ones did worse', async () => {
      const { run, record, runs, current } = await testing();

      await record('treatment', [0.1, 0.12, 0.11]);
      await runs(1, { score: 0.9 });
      await runs(1, { score: 0.92 });
      await runs(1, { score: 0.91 });

      expect(run).toMatchObject({ status: 'completed', abTestOutcome: { winner: 'control' } });
      expect((await current()).instructions).toBe('old');
    });

    it('does not start another optimization while the test runs', async () => {
      const { runs, compiledFrom } = await testing();

      await runs(4, { score: 0.5 });

      expect(compiledFrom).toHaveLength(1);
    });

    it('counts a run for the variant whose instructions are deployed', async () => {
      const { run, runs, deploy, abTesting } = await testing();

      await runs(1);
      await deploy('new');
      await runs(1);
      await runs(1, { prompt: { key: 'a1' } });

      expect(await abTesting.getTest(run.abTestId!)).toMatchObject({
        controlResults: { sampleSize: 1 },
        treatmentResults: { sampleSize: 1 },
      });
    });
  });

  describe('when an agent gets worse', () => {
    const worse = async (enableAutoRollback: boolean, score: number, duration = 0) => {
      const monitor = new PromptMonitor({ enableAutoRollback });
      monitor.computeBaselineFromHistory('a1', [traceOf([], { score: 1, duration: 100 })]);
      const setup = await optimizing({ monitor, triggerAfterRuns: 100, requireABTest: true });
      const run = await setup.auto.triggerOptimization('a1');
      setup.events.length = 0;
      await setup.runs(5, { score, duration });
      return { ...setup, monitor, run };
    };

    it('goes back to the version before and gives up the running optimization', async () => {
      const { current, events, monitor, run } = await worse(true, 0);

      expect(await current()).toMatchObject({ instructions: 'older', source: 'rollback' });
      expect(run).toMatchObject({ status: 'rolled_back', error: 'Critical alert: score_drop' });
      expect(events).toEqual(['rolled_back', 'a1: Critical alert: score_drop']);
      expect(monitor.getAlerts('a1')).toMatchObject([{ actionTaken: true }]);
      expect(monitor.getCurrentMetrics('a1')).toBeNull();
      expect(monitor.canRollback('a1')).toBe(false);
    });

    it('goes back once for all that got worse, and not again before the cooldown is over', async () => {
      const { rollbackManager, monitor, deploy, runs, current, events } = await worse(
        true,
        0,
        9000
      );

      expect((await current()).instructions).toBe('older');
      expect(events.at(-1)).toBe('a1: Critical alert: score_drop, latency_spike');
      expect(monitor.getAlerts('a1').map((alert) => alert.actionTaken)).toEqual([true, true]);

      await deploy('newer');
      await runs(5, { score: 0 });
      expect((await current()).instructions).toBe('newer');

      vi.setSystemTime(DAY);
      await runs(5, { score: 0 });
      expect((await rollbackManager.getCurrentVersion('a1'))?.source).toBe('rollback');
    });

    it('ends the A/B test that would go on serving the instructions it left', async () => {
      const { abTesting, run } = await worse(true, 0);

      expect(await abTesting.getActiveTest('a1')).toBeNull();
      expect((await abTesting.getTest(run.abTestId!))?.status).toBe('cancelled');
    });

    it.each([
      ['rolling back is off', false, 0],
      ['it is not that bad', true, 0.8],
    ])('stays when %s', async (_, enableAutoRollback, score) => {
      const { current, events, run } = await worse(enableAutoRollback, score);

      expect((await current()).instructions).toBe('old');
      expect(run.status).toBe('testing');
      expect(events).toEqual([]);
    });

    it('says that it could not go back without an earlier version', async () => {
      const rollbackManager = new RollbackManager({ store: new InMemoryInstructionVersionStore() });
      const { auto, events } = await optimizing({ rollbackManager });

      expect(await auto.forceRollback('a1', 'by hand')).toBe(false);
      expect(events).toEqual([]);
    });
  });
});
