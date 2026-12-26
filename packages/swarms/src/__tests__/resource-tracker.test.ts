import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ResourceTracker } from '../resources/tracker';
import { createMockRunResult } from './strategies/__mocks__/mock-helpers';

const used = (totalTokens: number, cost: number, duration = 10) =>
  createMockRunResult('ok', {
    usage: { inputTokens: 0, outputTokens: 0, totalTokens, cost, duration },
  });

describe('ResourceTracker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should tell what is left of every budget, never less than nothing', () => {
    const tracker = new ResourceTracker({ tokenBudget: 100, costLimit: 1, timeout: 5000 });
    tracker.trackAgentRun('a', used(30, 0.25));
    vi.advanceTimersByTime(2000);

    expect(tracker.getRemainingBudget()).toEqual({ tokens: 70, cost: 0.75, time: 3000 });
    expect(tracker.isWithinBudget()).toBe(true);

    tracker.trackAgentRun('a', used(300, 3));
    vi.advanceTimersByTime(9000);
    expect(tracker.getRemainingBudget()).toEqual({ tokens: 0, cost: 0, time: 0 });
    expect(tracker.isWithinBudget()).toBe(false);
  });

  it('should have no limits without a configuration', () => {
    const tracker = new ResourceTracker();
    tracker.trackAgentRun('a', used(1e9, 1e6));

    expect(tracker.isWithinBudget()).toBe(true);
    expect(tracker.getRemainingBudget()).toEqual({
      tokens: undefined,
      cost: undefined,
      time: undefined,
    });
  });

  it('should add up the runs of an agent and hand out copies', () => {
    const tracker = new ResourceTracker();
    tracker.trackAgentRun('a', used(10, 0.5, 100));
    tracker.trackAgentRun('a', used(5, 0.25, 50));
    const usage = tracker.getAgentUsage('a')!;
    expect(usage).toEqual({ tokens: 15, cost: 0.75, runs: 2, duration: 150 });

    usage.tokens = 0;
    tracker.getUsage().agentUsage.get('a')!.cost = 0;
    expect(tracker.getAgentUsage('a')).toEqual({ tokens: 15, cost: 0.75, runs: 2, duration: 150 });
    expect(tracker.getAgentUsage('b')).toBeUndefined();
  });

  it('should start from nothing after a reset', () => {
    const tracker = new ResourceTracker({ tokenBudget: 10, timeout: 100 });
    tracker.trackAgentRun('a', used(10, 1));
    vi.advanceTimersByTime(100);

    tracker.reset();

    expect(tracker.isWithinBudget()).toBe(true);
    expect(tracker.getUsage()).toEqual({
      totalTokens: 0,
      totalCost: 0,
      elapsedTime: 0,
      agentUsage: new Map(),
    });
  });
});
