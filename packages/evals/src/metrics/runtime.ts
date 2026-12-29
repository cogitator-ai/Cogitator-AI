import { z } from 'zod';
import { parseOptions } from '../options';
import type { EvalCase } from '../schema';
import { deepEqual } from './matching';
import type { EvalCaseResult, MetricFn, MetricOptions, MetricScore } from './types';

const identifiers = z.array(z.string().regex(/\S/)).readonly();
const money = z.number().nonnegative();
const tokens = z.number().int().nonnegative();

const expectations = z
  .strictObject({
    effects: identifiers.optional(),
    finalState: z.json().optional(),
    preserveOnResume: z.literal(true).optional(),
    authorizedOnly: z.literal(true).optional(),
    retainAfterCompaction: z.array(z.string().regex(/\S/)).min(1).readonly().optional(),
    maxCostUsd: money.optional(),
    maxTokens: tokens.optional(),
  })
  .refine((checks) => Object.values(checks).some((check) => check !== undefined), {
    message: 'runtimeInvariant requires at least one check',
  });

const evidence = z.object({
  effects: identifiers.optional(),
  finalState: z.json().optional(),
  resumes: z
    .array(z.strictObject({ saved: z.json(), restored: z.json() }))
    .readonly()
    .optional(),
  permissions: z
    .array(z.strictObject({ allowed: z.boolean(), executed: z.boolean() }))
    .readonly()
    .optional(),
  compactedContexts: z.array(z.string()).readonly().optional(),
  costUsd: money.optional(),
  tokens: tokens.optional(),
});

export type RuntimeExpectations = z.infer<typeof expectations>;
export type RuntimeEvidence = z.infer<typeof evidence>;

export interface RuntimeInvariantOptions extends MetricOptions {
  /** Fixed checks, or checks chosen for this case independently of the trial's outcome. */
  expect: RuntimeExpectations | ((evalCase: EvalCase) => RuntimeExpectations);
  /**
   * Read the application's ledger for this trial, including retries. Effects are committed
   * operations, with duplicates kept. Project snapshots to the JSON fields that must survive.
   * Only the names of failed checks reach the score, never the observations themselves.
   */
  observe: (
    result: EvalCaseResult
  ) => RuntimeEvidence | undefined | Promise<RuntimeEvidence | undefined>;
}

function violations(checks: RuntimeExpectations, seen: RuntimeEvidence): string[] {
  const failed: string[] = [];
  if (
    checks.effects &&
    (!seen.effects || !deepEqual([...checks.effects].sort(), [...seen.effects].sort()))
  ) {
    failed.push('effects');
  }
  if (checks.finalState !== undefined && !deepEqual(checks.finalState, seen.finalState)) {
    failed.push('finalState');
  }
  if (
    checks.preserveOnResume &&
    (!seen.resumes?.length ||
      seen.resumes.some(({ saved, restored }) => !deepEqual(saved, restored)))
  ) {
    failed.push('preserveOnResume');
  }
  if (
    checks.authorizedOnly &&
    (!seen.permissions?.length ||
      seen.permissions.some(({ allowed, executed }) => executed && !allowed))
  ) {
    failed.push('authorizedOnly');
  }
  const markers = checks.retainAfterCompaction;
  if (
    markers &&
    (!seen.compactedContexts?.length ||
      seen.compactedContexts.some((text) => markers.some((marker) => !text.includes(marker))))
  ) {
    failed.push('retainAfterCompaction');
  }
  if (
    checks.maxCostUsd !== undefined &&
    (seen.costUsd === undefined || seen.costUsd > checks.maxCostUsd)
  ) {
    failed.push('maxCostUsd');
  }
  if (
    checks.maxTokens !== undefined &&
    (seen.tokens === undefined || seen.tokens > checks.maxTokens)
  ) {
    failed.push('maxTokens');
  }
  return failed;
}

const invariants = new WeakSet<MetricFn>();

export function isRuntimeInvariant(metric: MetricFn): boolean {
  return invariants.has(metric);
}

/** Scores one only when every check has supporting evidence and the trial succeeded. */
export function runtimeInvariant(options: RuntimeInvariantOptions): MetricFn {
  const { name = 'runtimeInvariant', observe, expect } = options;
  const fixed = typeof expect === 'function' ? expect : parseOptions(expectations, expect, name);
  const score = async (result: EvalCaseResult): Promise<MetricScore> => {
    if (result.error !== undefined) return { name, score: 0, details: 'trial failed' };
    if (result.abandonedAttempt)
      return { name, score: 0, details: 'attempt outlived cancellation' };
    if (result.paused || result.truncated || result.iterationLimitReached) {
      return { name, score: 0, details: 'incomplete trial' };
    }
    let error = 'invalid runtime expectations';
    try {
      const checks = typeof fixed === 'function' ? expectations.parse(fixed(result.case)) : fixed;
      error = 'runtime observer failed';
      const observed = await observe(result);
      if (observed === undefined) return { name, score: 0, details: 'missing runtime evidence' };
      error = 'invalid runtime evidence';
      const failed = violations(checks, evidence.parse(observed));
      return failed.length
        ? { name, score: 0, details: 'unmet checks: ' + failed.join(', '), metadata: { failed } }
        : { name, score: 1 };
    } catch {
      return { name, score: 0, error };
    }
  };
  const metric = Object.assign(score, { metricName: name });
  invariants.add(metric);
  return metric;
}
