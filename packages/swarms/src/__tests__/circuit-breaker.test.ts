import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CircuitBreaker } from '../resources/circuit-breaker';

describe('CircuitBreaker', () => {
  let breaker: CircuitBreaker;
  let states: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    breaker = new CircuitBreaker({ threshold: 3, resetTimeout: 1000, successThreshold: 2 });
    states = [];
    breaker.onStateChange((state) => {
      states.push(state);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const fail = (times: number) => {
    for (let i = 0; i < times; i++) breaker.recordFailure();
  };

  it('should open after threshold failures in a row', () => {
    fail(2);
    breaker.recordSuccess();
    fail(2);
    expect(breaker.getState()).toBe('closed');
    expect(breaker.canExecute()).toBe(true);

    fail(1);
    expect(breaker.getState()).toBe('open');
    expect(breaker.canExecute()).toBe(false);
  });

  it('should try again after resetTimeout and close after enough successes', () => {
    fail(3);
    vi.advanceTimersByTime(999);
    expect(breaker.canExecute()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(breaker.canExecute()).toBe(true);

    breaker.recordSuccess();
    expect(breaker.getState()).toBe('half-open');
    breaker.recordSuccess();

    expect(states).toEqual(['open', 'half-open', 'closed']);
    fail(2);
    expect(breaker.getState()).toBe('closed');
  });

  it('should open again on a failure while trying, for another resetTimeout', () => {
    fail(3);
    vi.advanceTimersByTime(1000);
    breaker.recordSuccess();
    fail(1);

    expect(breaker.getState()).toBe('open');
    vi.advanceTimersByTime(999);
    expect(breaker.canExecute()).toBe(false);
    vi.advanceTimersByTime(1);
    breaker.recordSuccess();
    expect(breaker.getState()).toBe('half-open');
  });

  it('should close after a single success by default', () => {
    breaker = new CircuitBreaker({ threshold: 1, resetTimeout: 0 });
    fail(1);
    breaker.recordSuccess();

    expect(breaker.getState()).toBe('closed');
  });

  it('should close on reset', () => {
    fail(3);
    breaker.reset();

    expect(breaker.canExecute()).toBe(true);
    fail(2);
    expect(breaker.getState()).toBe('closed');
  });

  it('should notify the other listeners when one throws or unsubscribes', () => {
    const late: string[] = [];
    breaker = new CircuitBreaker({ threshold: 1, resetTimeout: 1000 });
    const unsubscribe = breaker.onStateChange(() => {
      late.push('first');
      throw new Error('listener bug');
    });
    breaker.onStateChange((state) => {
      late.push(state);
    });

    fail(1);
    unsubscribe();
    unsubscribe();
    breaker.reset();

    expect(late).toEqual(['first', 'open', 'closed']);
  });
});
