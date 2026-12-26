import { describe, it, expect, vi, afterEach } from 'vitest';
import type { SelfModifyingEvent, SelfModifyingEventType } from '@cogitator-ai/types';
import { SelfModifyingEventEmitter } from '../events';

const event = (type: SelfModifyingEventType) =>
  ({ type, runId: 'test', timestamp: new Date(), data: {} }) as SelfModifyingEvent;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SelfModifyingEventEmitter', () => {
  it('calls the handlers of the event and the ones for everything, until they leave', async () => {
    const emitter = new SelfModifyingEventEmitter();
    const [started, all, left] = [vi.fn(), vi.fn(), vi.fn()];
    emitter.on('run_started', started);
    emitter.on('*', all);
    const leave = emitter.on('run_started', left);
    await emitter.emit(event('run_started'));
    leave();
    await emitter.emit(event('run_started'));
    await emitter.emit(event('run_completed'));
    emitter.off('run_started', started);
    await emitter.emit(event('run_started'));
    expect([started, all, left].map((handler) => handler.mock.calls.length)).toEqual([2, 4, 1]);
  });

  it('reports a handler that fails and still waits for the others', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const emitter = new SelfModifyingEventEmitter();
    let finished = false;
    emitter.on('run_started', () => {
      throw new Error('sync');
    });
    emitter.on('run_started', async () => {
      throw new Error('async');
    });
    emitter.on('run_started', async () => {
      await new Promise((resolve) => setImmediate(resolve));
      finished = true;
    });
    await emitter.emit(event('run_started'));
    expect(finished).toBe(true);
    expect(report.mock.calls.map(([, reason]) => (reason as Error).message)).toEqual([
      'sync',
      'async',
    ]);
  });

  it('removes the listeners of one event, or all of them', () => {
    const emitter = new SelfModifyingEventEmitter();
    const counts = () =>
      (['run_started', 'run_completed', '*'] as const).map((type) => emitter.listenerCount(type));
    emitter.on('run_started', vi.fn());
    emitter.on('run_started', vi.fn());
    emitter.on('run_completed', vi.fn());
    emitter.on('*', vi.fn());
    expect(counts()).toEqual([2, 1, 1]);
    emitter.removeAllListeners('run_started');
    expect(counts()).toEqual([0, 1, 1]);
    emitter.removeAllListeners();
    expect(counts()).toEqual([0, 0, 0]);
  });
});
