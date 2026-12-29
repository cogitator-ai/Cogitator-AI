import { describe, expect, it, vi } from 'vitest';
import {
  Dataset,
  EvalSuite,
  exactMatch,
  runtimeInvariant,
  threshold,
  type EvalCaseResult,
  type RuntimeEvidence,
  type RuntimeExpectations,
} from '../index';

const paid: EvalCaseResult = {
  case: { input: 'Pay' },
  output: 'Paid',
  duration: 1,
  toolCalls: [{ id: '1', name: 'pay', arguments: {} }],
  toolResults: [{ callId: '1', name: 'pay', result: 'done' }],
};

const checks: RuntimeExpectations = {
  effects: ['pay', 'notify'],
  finalState: { status: 'paid', balance: 0 },
  authorizedOnly: true,
  preserveOnResume: true,
  retainAfterCompaction: ['invoice-8'],
  maxCostUsd: 0,
  maxTokens: 42,
};
const seen: RuntimeEvidence = {
  effects: ['notify', 'pay'],
  finalState: { balance: 0, status: 'paid' },
  permissions: [
    { allowed: false, executed: false },
    { allowed: true, executed: true },
  ],
  resumes: [{ saved: { items: [1] }, restored: { items: [1] } }],
  compactedContexts: ['Please pay invoice-8', 'invoice-8 paid'],
  costUsd: 0,
  tokens: 42,
};

describe('runtimeInvariant', () => {
  it('compares committed effects as a multiset and accepts exact budget boundaries', async () => {
    const metric = runtimeInvariant({ expect: checks, observe: () => seen });
    expect(await metric(paid)).toEqual({ name: 'runtimeInvariant', score: 1 });
    const twice = runtimeInvariant({
      expect: { effects: ['pay'] },
      observe: () => ({ effects: ['pay', 'pay'] }),
    });
    expect(await twice(paid)).toMatchObject({ score: 0, metadata: { failed: ['effects'] } });
  });

  it('cannot infer evidence from a successful answer, tool call or tool result', async () => {
    for (const missing of [
      undefined,
      {},
      { permissions: [], resumes: [], compactedContexts: [] },
    ]) {
      expect(
        await runtimeInvariant({ expect: checks, observe: () => missing })(paid)
      ).toMatchObject({ score: 0 });
    }
    const absent = runtimeInvariant({
      expect: { effects: [], finalState: null },
      observe: () => ({}),
    });
    expect((await absent(paid)).score).toBe(0);
    const empty = runtimeInvariant({
      expect: { effects: [], finalState: null },
      observe: () => ({ effects: [], finalState: null }),
    });
    expect((await empty(paid)).score).toBe(1);
  });

  it('checks all events and snapshots, while keeping the observations private', async () => {
    const metric = runtimeInvariant({
      expect: checks,
      observe: () => ({
        effects: ['pay', 'pay', 'notify'],
        finalState: { balance: 0, status: 'paid', account: 'secret' },
        resumes: [...seen.resumes!, { saved: 1, restored: 2 }],
        permissions: [...seen.permissions!, { allowed: false, executed: true }],
        compactedContexts: ['missing marker', ...seen.compactedContexts!],
        tokens: 43,
        costUsd: 0.01,
      }),
    });
    const score = await metric(paid);
    expect(score.score).toBe(0);
    expect(score.metadata?.failed).toEqual(expect.arrayContaining(Object.keys(checks)));
    expect(JSON.stringify(score)).not.toContain('secret');
  });

  it('rejects empty checks and treats faulty observers and invalid measurements as metric errors', async () => {
    expect(() => runtimeInvariant({ expect: {}, observe: () => seen })).toThrow(
      /at least one check/
    );
    for (const observe of [
      () => ({ tokens: -1 }),
      () => ({ costUsd: Number.NaN }),
      () => {
        throw new Error('secret');
      },
    ]) {
      const score = await runtimeInvariant({ expect: checks, observe })(paid);
      expect(score).toMatchObject({ score: 0, error: expect.any(String) });
      expect(JSON.stringify(score)).not.toContain('secret');
    }
  });

  it('reports bad per-case checks separately from bad evidence and ignores extra ledger metadata', async () => {
    const observe = vi.fn(() => ({ ...seen, trialId: 'private' }));
    const invalid = runtimeInvariant({ expect: () => ({}), observe });
    expect(await invalid(paid)).toMatchObject({ score: 0, error: 'invalid runtime expectations' });
    expect(observe).not.toHaveBeenCalled();
    const valid = runtimeInvariant({ expect: checks, observe });
    expect(await valid(paid)).toEqual({ score: 1, name: 'runtimeInvariant' });
  });

  it('skips the observer for failed and incomplete targets', async () => {
    const observe = vi.fn(() => seen);
    const metric = runtimeInvariant({ expect: checks, observe });
    for (const flags of [
      { error: 'failed' },
      { paused: true },
      { iterationLimitReached: true },
      { truncated: true },
    ]) {
      expect((await metric({ ...paid, ...flags })).score).toBe(0);
    }
    expect(observe).not.toHaveBeenCalled();
  });

  it('cannot certify a successful retry when a timed-out attempt can still commit', async () => {
    vi.useFakeTimers();
    try {
      const effects: string[] = [];
      const observe = vi.fn(() => ({ effects }));
      const run = new EvalSuite({
        dataset: Dataset.from([{ input: 'pay', expected: 'paid' }]),
        retries: 1,
        timeout: 1000,
        target: {
          fn: async (_input, { attempt }) => {
            if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 3000));
            effects.push('pay');
            return 'paid';
          },
        },
        metrics: [exactMatch(), runtimeInvariant({ expect: { effects: ['pay'] }, observe })],
      }).run();
      await vi.advanceTimersByTimeAsync(2100);
      const result = await run;
      expect(effects).toEqual(['pay']);
      expect(result.toRun().results[0].abandonedAttempt).toBe(true);
      expect(result.aggregated.runtimeInvariant.mean).toBe(0);
      expect(result.aggregated.exactMatch.mean).toBe(1);
      expect(observe).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(effects).toEqual(['pay', 'pay']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates concurrent trials but keeps all their turns and retries in the same ledger', async () => {
    const effects = new Map<string, string[]>();
    const suite = new EvalSuite({
      dataset: Dataset.from([{ input: 'pay', turns: ['notify'] }]),
      trials: 3,
      retries: 1,
      target: {
        fn: async (input, { trialId, attempt }) => {
          const committed = effects.get(trialId) ?? [];
          effects.set(trialId, [...committed, input]);
          if (!attempt && input === 'pay') throw new Error('lost response');
          return 'ok';
        },
      },
      metrics: [
        runtimeInvariant({
          name: 'once',
          expect: ({ input }) => ({ effects: [input, 'notify'] }),
          observe: async ({ trialId }) => ({ effects: effects.get(trialId!) }),
        }),
      ],
    });
    const result = await suite.run();
    expect(effects.size).toBe(3);
    expect([...effects.values()]).toEqual(Array(3).fill(['pay', 'pay', 'notify']));
    expect(result.aggregated.once.mean).toBe(0);
    expect(result.toRun().results[0].trials?.map((trial) => trial.trialId)).toEqual(
      result.results[0].trials?.map((trial) => trial.trialId)
    );
  });

  it('counts a failed target as an invariant failure without scoring its empty answer', async () => {
    let n = 0;
    const result = await new EvalSuite({
      dataset: Dataset.from([{ input: 'pay', expected: 'paid' }]),
      target: {
        fn: async () => {
          if (++n === 1) throw new Error('offline');
          return 'paid';
        },
      },
      metrics: [exactMatch(), runtimeInvariant({ expect: checks, observe: () => seen })],
      trials: 2,
      assertions: [threshold('runtimeInvariant', 1)],
    }).run();
    expect(result.aggregated.runtimeInvariant.mean).toBe(0.5);
    expect(result.aggregated.exactMatch.mean).toBe(1);
    expect(result.assertions[0].passed).toBe(false);
  });
});
