import { describe, expect, it } from 'vitest';
import type { BudgetUsage, BudgetWarning, SessionSpend } from '@cogitator-ai/types';
import {
  RunBudget,
  SessionLedger,
  addToSession,
  budgetInterrupt,
  freshestSpend,
  usageOf,
  type RunBudgetOptions,
} from '../cogitator/run-budget';

const NOTHING = { costUsd: 0, tokens: 0, toolCalls: 0 };

const budgetOf = (
  over: Partial<RunBudgetOptions>,
  session: SessionSpend | SessionLedger = NOTHING,
  state?: ReturnType<RunBudget['state']>
) =>
  new RunBudget(
    { runId: 'r', threadId: 't', config: {}, agentLimits: () => undefined, ...over },
    session,
    state
  );

const usage = (over: Partial<BudgetUsage> = {}): BudgetUsage => ({
  scope: 'session',
  metric: 'cost',
  used: 1,
  limit: 1,
  ...over,
});

describe('where a budget stops a run', () => {
  it('is at the limit before a model call, and past it for tool calls', () => {
    const budget = budgetOf({
      config: { session: { maxCostUsd: 1, maxTokens: 100, maxToolCalls: 3 } },
    });
    budget.noteModel('a', 0.99, 99);
    budget.noteToolCalls('a', 1);
    expect(budget.beforeModel('a', 0, 0)).toBeUndefined();
    expect(budget.beforeTools('a', 2)).toBeUndefined();
    expect(budget.beforeTools('a', 3)).toEqual({
      scope: 'session',
      metric: 'toolCalls',
      used: 1,
      limit: 3,
    });

    budget.noteModel('a', 0, 1);
    expect(budget.beforeModel('a', 0, 0)).toMatchObject({ metric: 'tokens', used: 100 });
  });

  it('is the budget of the agent for what that agent spent, over the one for every agent', () => {
    const budget = budgetOf({
      config: { agent: { maxTokens: 10 } },
      agentLimits: (id) => (id === 'rich' ? { maxTokens: 50 } : undefined),
    });
    budget.noteModel('rich', 0, 20);
    budget.noteModel('poor', 0, 10);

    expect(budget.beforeModel('rich', 0, 0)).toBeUndefined();
    expect(budget.beforeModel('poor', 0, 0)).toMatchObject({
      scope: 'agent',
      agentId: 'poor',
      used: 10,
      limit: 10,
    });
    expect(budget.beforeModel('new', 0, 0)).toBeUndefined();
  });

  it('is the limits of the run by what the run used, whatever the session spent', () => {
    const costs: number[] = [];
    const budget = budgetOf(
      {
        maxTokensPerRun: 100,
        costLimits: (runCost) => {
          costs.push(runCost);
          return [
            { scope: 'run', used: runCost, limit: 1 },
            { scope: 'day', used: 4, limit: 5 },
          ];
        },
      },
      { costUsd: 50, tokens: 5000, toolCalls: 0 }
    );

    expect(budget.beforeModel('a', 0.5, 99)).toBeUndefined();
    expect(budget.beforeModel('a', 0.5, 100)).toMatchObject({ scope: 'run', metric: 'tokens' });
    expect(budget.beforeModel('a', 1, 0)).toMatchObject({ scope: 'run', metric: 'cost', used: 1 });
    expect(costs).toEqual([0.5, 0.5, 1]);
    expect(budget.beforeTools('a', 1_000)).toBeUndefined();
  });

  it.each<[string, Partial<RunBudgetOptions>, [boolean, boolean, boolean]]>([
    ['nothing', {}, [false, false, false]],
    ['no limit in it', { config: { session: {}, warnAt: 0.5 } }, [false, false, false]],
    ['session money', { config: { session: { maxCostUsd: 1 } } }, [true, true, true]],
    ['session calls', { config: { session: { maxToolCalls: 1 } } }, [true, true, false]],
    ['agent tokens', { config: { agent: { maxTokens: 1 } } }, [true, true, false]],
    [
      'an agent of its own',
      { agentBudgets: true, agentLimits: () => ({ maxCostUsd: 1 }) },
      [true, true, true],
    ],
    ['tokens per run', { maxTokensPerRun: 1 }, [true, false, false]],
    ['cost routing', { costLimits: () => [] }, [true, false, true]],
    ['money the resume gave', { explicit: { session: { maxCostUsd: 1 } } }, [false, false, true]],
  ])('is known of a budget with %s', (_name, options, expected) => {
    const budget = budgetOf(options);
    expect([budget.configured, budget.keepsSession, budget.limitsCost('a')]).toEqual(expected);
  });
});

describe('the answer to a budget', () => {
  const reached = { config: { session: { maxCostUsd: 1 }, allowRaise: true } };

  it('raises a session limit for later runs, and a run limit for this run alone', () => {
    const budget = budgetOf({ ...reached, maxTokensPerRun: 10 });
    budget.noteModel('a', 2, 20);

    expect(budget.answer(usage(), { action: 'continue', limit: 3 })).toBe('continue');
    expect(budget.beforeModel('a', 0, 20)).toMatchObject({ scope: 'run', limit: 10 });
    budget.answer(usage({ scope: 'run', metric: 'tokens' }), { action: 'continue', limit: 30 });
    expect(budget.beforeModel('a', 0, 20)).toBeUndefined();
    expect(budget.beforeModel('a', 0, 30)).toMatchObject({ scope: 'run', limit: 30 });

    expect(budget.pendingRecord().raised).toEqual({ 'session.cost': 3 });
    expect(budget.state().raised).toEqual({ 'session.cost': 3, 'run.tokens': 30 });
  });

  it('without a limit lifts it for the run, also after a pause', () => {
    const budget = budgetOf(reached);
    budget.noteModel('a', 2, 20);
    budget.answer(usage(), { action: 'continue' });
    expect(budget.beforeModel('a', 0, 0)).toBeUndefined();

    const state = budget.state();
    expect(state.lifted).toEqual(['session.cost']);
    const resumed = budgetOf(reached, NOTHING, state);
    expect(resumed.beforeModel('a', 0, 0)).toBeUndefined();
    const held = budgetOf({ ...reached, explicit: { session: { maxCostUsd: 2 } } }, NOTHING, state);
    expect(held.beforeModel('a', 0, 0)).toMatchObject({ used: 2, limit: 2 });
  });

  it('only stops the run where raising is not allowed', () => {
    const budget = budgetOf({ config: { session: { maxCostUsd: 1 } } });
    budget.noteModel('a', 2, 0);
    expect(budget.answer(usage(), { action: 'continue', limit: 10 })).toBe('stop');
    expect(budget.beforeModel('a', 0, 0)).toBeDefined();
    expect(budgetOf(reached).answer(usage(), { action: 'stop' })).toBe('stop');
  });

  it('finds the budget its interrupt was about', () => {
    const about = usage({ scope: 'agent', metric: 'toolCalls', agentId: 'a.b', used: 3, limit: 2 });
    const interrupt = budgetInterrupt(about);
    expect(interrupt.id).toBe('budget:agent:a.b.toolCalls');
    expect(usageOf(interrupt)).toEqual(about);
    expect(usageOf({ ...interrupt, details: { ...about, scope: 'year' } })).toBeUndefined();
    expect(usageOf({ ...interrupt, details: undefined })).toBeUndefined();
  });
});

describe('budget warnings', () => {
  it('come once a limit, from the warning share on and short of the limit itself', () => {
    const warnings: BudgetWarning[] = [];
    const budget = budgetOf({
      config: { session: { maxTokens: 100, maxCostUsd: 1 }, allowRaise: true },
      onWarning: (warning) => warnings.push(warning),
    });
    const spendTokens = (tokens: number) => {
      budget.noteModel('a', 0, tokens);
      budget.warn('a', 0, 0);
      return warnings.length;
    };

    expect(spendTokens(79)).toBe(0);
    expect(spendTokens(1)).toBe(1);
    expect(warnings[0]).toEqual({
      scope: 'session',
      metric: 'tokens',
      used: 80,
      limit: 100,
      runId: 'r',
      threadId: 't',
    });
    expect(spendTokens(10)).toBe(1);

    budget.answer(usage({ metric: 'tokens' }), { action: 'continue', limit: 110 });
    expect(spendTokens(0)).toBe(2);
    expect(warnings[1]).toMatchObject({ used: 90, limit: 110 });
  });

  it('do not come for a limit reached already, nor for a limit of nothing', () => {
    const warnings: BudgetWarning[] = [];
    const budget = budgetOf({
      config: {
        session: { maxTokens: 10, maxToolCalls: 0 },
        warnAt: 0.5,
        onWarning: (warning) => warnings.push(warning),
      },
    });
    budget.noteModel('a', 0, 10);
    budget.warn('a', 0, 0);
    expect(warnings).toEqual([]);
  });
});

describe('the spending of a session', () => {
  const config = { session: { maxTokens: 100 } };

  it('is its record and what every run going on has not recorded yet', () => {
    const ledger = new SessionLedger({ costUsd: 1, tokens: 40, toolCalls: 0 });
    const one = budgetOf({ config }, ledger);
    const two = budgetOf({ config }, ledger);
    one.noteModel('a', 0, 30);
    two.noteModel('b', 0, 30);

    expect(one.sessionTotals()).toMatchObject({
      tokens: 100,
      agents: { a: { tokens: 30 }, b: { tokens: 30 } },
    });
    expect(two.beforeModel('b', 0, 0)).toMatchObject({ used: 100, limit: 100 });

    one.markRecorded(addToSession(ledger.record, one.pendingRecord().spend, {}));
    expect(one.pendingRecord().spend).toMatchObject({ ...NOTHING });
    expect(ledger.record.tokens).toBe(70);
    expect(ledger.totals().tokens).toBe(100);

    expect(one.leave()).toBe(false);
    expect(ledger.idle).toBe(false);
    expect(two.leave()).toBe(true);
    expect(ledger.totals().tokens).toBe(70);
  });

  it('counts a paused run once when it goes on', () => {
    const before = budgetOf({ config }, NOTHING);
    before.noteModel('a', 0.5, 30);
    before.noteToolCalls('a', 2);
    const record = addToSession(NOTHING, before.pendingRecord().spend, {});
    before.markRecorded(record);

    const after = budgetOf({ config }, record, before.state());
    after.noteModel('a', 0.25, 5);

    expect(after.runTotals()).toEqual({ costUsd: 0.75, tokens: 35 });
    expect(after.pendingRecord().spend).toEqual({
      costUsd: 0.25,
      tokens: 5,
      toolCalls: 0,
      agents: { a: { costUsd: 0.25, tokens: 5, toolCalls: 0 } },
    });
    expect(after.sessionTotals()).toMatchObject({ costUsd: 0.75, tokens: 35, toolCalls: 2 });
  });

  it('keeps what no agent is named for, and the limits it raised', () => {
    const session: SessionSpend = {
      costUsd: 1,
      tokens: 10,
      toolCalls: 1,
      agents: { a: { costUsd: 1, tokens: 10, toolCalls: 1 } },
      raised: { 'session.cost': 2, 'session.tokens': 20 },
    };
    const added = addToSession(
      session,
      {
        costUsd: 3,
        tokens: 30,
        toolCalls: 3,
        agents: { a: { costUsd: 1, tokens: 10, toolCalls: 1 } },
      },
      { 'session.cost': 5 }
    );

    expect(added).toEqual({
      costUsd: 4,
      tokens: 40,
      toolCalls: 4,
      agents: { a: { costUsd: 2, tokens: 20, toolCalls: 2 } },
      raised: { 'session.cost': 5, 'session.tokens': 20 },
    });
    expect(session.agents).toEqual({ a: { costUsd: 1, tokens: 10, toolCalls: 1 } });
  });

  it('takes the higher of two limits raised, from the fresher counters', () => {
    const fresher = freshestSpend(
      { ...NOTHING, raised: { 'session.cost': 5, 'session.tokens': 7 } },
      {
        costUsd: 1,
        tokens: 1,
        toolCalls: 1,
        agents: { b: { costUsd: 1, tokens: 1, toolCalls: 1 } },
        raised: { 'session.cost': 3 },
      }
    );
    expect(fresher).toEqual({
      costUsd: 1,
      tokens: 1,
      toolCalls: 1,
      agents: { b: { costUsd: 1, tokens: 1, toolCalls: 1 } },
      raised: { 'session.cost': 5, 'session.tokens': 7 },
    });
    expect(freshestSpend(NOTHING, NOTHING)).toEqual(NOTHING);
  });
});
