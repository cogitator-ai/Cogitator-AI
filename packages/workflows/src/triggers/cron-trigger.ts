/**
 * Cron Trigger
 *
 * Cron-based workflow scheduling with timezone support,
 * catch-up for missed runs, and concurrency control.
 */

import { nanoid } from 'nanoid';
import type { CronTriggerConfig, TriggerContext, WorkflowTrigger } from '@cogitator-ai/types';
import { planOccurrences } from '@cogitator-ai/core';
import { getNextCronOccurrence, isValidCronExpression, workflowsCron } from '../timers/cron-parser';

/**
 * Cron trigger state
 */
export interface CronTriggerState {
  triggerId: string;
  workflowName: string;
  config: CronTriggerConfig;
  createdAt: number;
  lastRun?: number;
  nextRun?: number;
  runCount: number;
  errorCount: number;
  lastError?: string;
  activeRuns: number;
  enabled: boolean;
}

/**
 * Cron trigger handler result
 */
export interface CronTriggerResult {
  triggered: boolean;
  runId?: string;
  skipped?: boolean;
  reason?: string;
  nextRun?: number;
}

/** How long a trigger waits at most before it looks at the clock again: it may have moved, or the machine slept */
const MAX_WAIT_MS = 60_000;

/**
 * Cron trigger executor
 */
export class CronTriggerExecutor {
  private triggers = new Map<string, CronTriggerState>();
  private timeouts = new Map<string, ReturnType<typeof setTimeout>>();
  private onFire?: (trigger: WorkflowTrigger, context: TriggerContext) => Promise<string>;

  constructor(
    options: {
      onFire?: (trigger: WorkflowTrigger, context: TriggerContext) => Promise<string>;
    } = {}
  ) {
    this.onFire = options.onFire;
  }

  /**
   * Register a cron trigger
   */
  register(workflowName: string, config: CronTriggerConfig, externalId?: string): string {
    const triggerId = externalId ?? nanoid();

    if (!isValidCronExpression(config.expression)) {
      throw new Error(`Invalid cron expression: ${config.expression}`);
    }

    const nextRun = this.calculateNextRun(config);

    const state: CronTriggerState = {
      triggerId,
      workflowName,
      config,
      createdAt: Date.now(),
      nextRun,
      runCount: 0,
      errorCount: 0,
      activeRuns: 0,
      enabled: config.enabled,
    };

    this.triggers.set(triggerId, state);

    if (config.enabled) {
      this.scheduleNext(triggerId);

      if (config.runImmediately) {
        this.fire(triggerId).catch(() => {});
      }
    }

    return triggerId;
  }

  /**
   * Unregister a trigger
   */
  unregister(triggerId: string): void {
    this.clearTimer(triggerId);
    this.triggers.delete(triggerId);
  }

  /**
   * Enable a trigger
   */
  enable(triggerId: string): void {
    const state = this.triggers.get(triggerId);
    if (!state) throw new Error(`Trigger not found: ${triggerId}`);

    state.enabled = true;
    state.config.enabled = true;
    state.nextRun = this.calculateNextRun(state.config);
    this.scheduleNext(triggerId);
  }

  /**
   * Disable a trigger
   */
  disable(triggerId: string): void {
    const state = this.triggers.get(triggerId);
    if (!state) throw new Error(`Trigger not found: ${triggerId}`);

    state.enabled = false;
    state.config.enabled = false;

    this.clearTimer(triggerId);
  }

  /**
   * Get trigger state
   */
  getState(triggerId: string): CronTriggerState | undefined {
    return this.triggers.get(triggerId);
  }

  /**
   * Get all triggers for a workflow
   */
  getTriggersForWorkflow(workflowName: string): CronTriggerState[] {
    return Array.from(this.triggers.values()).filter((t) => t.workflowName === workflowName);
  }

  /**
   * Get all enabled triggers
   */
  getEnabledTriggers(): CronTriggerState[] {
    return Array.from(this.triggers.values()).filter((t) => t.enabled);
  }

  /**
   * Manually fire a trigger.
   * Pass fireAt to replay a historical occurrence (catch-up).
   */
  async fire(triggerId: string, fireAt?: number): Promise<CronTriggerResult> {
    const state = this.triggers.get(triggerId);
    if (!state) {
      return {
        triggered: false,
        reason: 'Trigger not found',
      };
    }

    return this.run(state, fireAt ?? Date.now(), fireAt ?? state.nextRun);
  }

  private async run(
    state: CronTriggerState,
    timestamp: number,
    scheduled: number | undefined
  ): Promise<CronTriggerResult> {
    const { maxConcurrent } = state.config;
    if (state.activeRuns >= (maxConcurrent ?? 1)) {
      return {
        triggered: false,
        skipped: true,
        reason:
          maxConcurrent === undefined
            ? 'Fire already in progress'
            : `Max concurrent runs reached: ${maxConcurrent}`,
        nextRun: state.nextRun,
      };
    }

    const context: TriggerContext = {
      triggerId: state.triggerId,
      triggerType: 'cron',
      timestamp,
      metadata: {
        expression: state.config.expression,
        timezone: state.config.timezone,
        scheduled,
      },
    };

    try {
      if (state.config.condition && !state.config.condition(context)) {
        return {
          triggered: false,
          skipped: true,
          reason: 'Condition not met',
          nextRun: state.nextRun,
        };
      }

      const input =
        typeof state.config.input === 'function' ? state.config.input(context) : state.config.input;

      if (input) {
        context.payload = input;
      }
    } catch (error) {
      state.errorCount++;
      state.lastError = error instanceof Error ? error.message : String(error);

      return {
        triggered: false,
        reason: state.lastError,
        nextRun: state.nextRun,
      };
    }

    state.activeRuns++;
    state.lastRun = timestamp;

    try {
      const trigger = this.toWorkflowTrigger(state);
      const runId = await this.onFire?.(trigger, context);

      state.runCount++;

      return {
        triggered: true,
        runId,
        nextRun: state.nextRun,
      };
    } catch (error) {
      state.errorCount++;
      state.lastError = error instanceof Error ? error.message : String(error);

      return {
        triggered: false,
        reason: state.lastError,
        nextRun: state.nextRun,
      };
    } finally {
      state.activeRuns--;
    }
  }

  /**
   * Check for catch-up runs (missed scheduled runs)
   */
  async catchUp(triggerId: string, since: number, maxCatchUp = 100): Promise<CronTriggerResult[]> {
    const state = this.triggers.get(triggerId);
    if (!state?.config.catchUp) {
      return [];
    }

    const results: CronTriggerResult[] = [];
    const missed = workflowsCron.between(
      state.config.expression,
      since,
      Date.now() - 1,
      state.config.timezone,
      maxCatchUp
    );
    for (const occurrence of missed) {
      results.push(await this.fire(triggerId, occurrence));
    }

    return results;
  }

  /**
   * Get all triggers
   */
  getAll(): CronTriggerState[] {
    return Array.from(this.triggers.values());
  }

  /**
   * Dispose all triggers
   */
  dispose(): void {
    for (const timeout of this.timeouts.values()) {
      clearTimeout(timeout);
    }
    this.timeouts.clear();
    this.triggers.clear();
  }

  private clearTimer(triggerId: string): void {
    const timeout = this.timeouts.get(triggerId);
    if (timeout) {
      clearTimeout(timeout);
      this.timeouts.delete(triggerId);
    }
  }

  private scheduleNext(triggerId: string): void {
    this.clearTimer(triggerId);
    const state = this.triggers.get(triggerId);
    if (!state?.enabled || state.nextRun === undefined) return;

    const delay = Math.min(Math.max(0, state.nextRun - Date.now()), MAX_WAIT_MS);
    const timeout = setTimeout(() => {
      if (state.nextRun !== undefined && Date.now() >= state.nextRun) void this.fireDue(state);
      this.scheduleNext(triggerId);
    }, delay);
    this.timeouts.set(triggerId, timeout);
  }

  /**
   * Fire the occurrence that is due and move on to the next one, whatever comes of it: a run
   * that fails, or one `condition` or `maxConcurrent` skips, is not tried again. When it fires so
   * late that later occurrences have passed too (sleep, a blocked event loop) and the trigger
   * has `catchUp`, every missed occurrence is fired with its own timestamp (at most 100) instead
   * of being skipped, until the trigger is disabled or removed.
   */
  private async fireDue(state: CronTriggerState, maxCatchUp = 100): Promise<void> {
    const due = state.nextRun;
    state.nextRun = this.calculateNextRun(state.config);
    if (!state.config.catchUp || due === undefined) {
      await this.run(state, Date.now(), due);
      return;
    }

    const plan = planOccurrences(
      {
        firesAt: due,
        cron: state.config.expression,
        ...(state.config.timezone !== undefined && { timezone: state.config.timezone }),
        catchUp: 'all',
      },
      workflowsCron,
      { now: Date.now(), graceMs: 0, maxCatchUp }
    );
    for (const occurrence of plan.fire) {
      if (!state.enabled || this.triggers.get(state.triggerId) !== state) return;
      await this.run(state, occurrence, occurrence);
    }
  }

  private calculateNextRun(config: CronTriggerConfig): number | undefined {
    try {
      const next = getNextCronOccurrence(config.expression, {
        timezone: config.timezone,
      });
      return next?.getTime();
    } catch {
      return undefined;
    }
  }

  private toWorkflowTrigger(state: CronTriggerState): WorkflowTrigger {
    return {
      id: state.triggerId,
      workflowName: state.workflowName,
      type: 'cron',
      config: state.config,
      enabled: state.enabled,
      createdAt: state.createdAt,
      lastTriggered: state.lastRun,
      nextTrigger: state.nextRun,
      triggerCount: state.runCount,
      errorCount: state.errorCount,
      lastError: state.lastError,
    };
  }
}

/**
 * Create a cron trigger executor
 */
export function createCronTrigger(
  options: {
    onFire?: (trigger: WorkflowTrigger, context: TriggerContext) => Promise<string>;
  } = {}
): CronTriggerExecutor {
  return new CronTriggerExecutor(options);
}

/**
 * Validate a cron trigger config
 */
export function validateCronTriggerConfig(config: CronTriggerConfig): string[] {
  const errors: string[] = [];

  if (!config.expression) {
    errors.push('Cron expression is required');
  } else if (!isValidCronExpression(config.expression)) {
    errors.push(`Invalid cron expression: ${config.expression}`);
  }

  if (config.timezone) {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: config.timezone });
    } catch {
      errors.push(`Invalid timezone: ${config.timezone}`);
    }
  }

  if (config.maxConcurrent !== undefined && config.maxConcurrent < 1) {
    errors.push('maxConcurrent must be at least 1');
  }

  return errors;
}
