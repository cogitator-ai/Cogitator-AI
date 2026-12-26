import { describe, it, expect } from 'vitest';
import type { TaskState } from '../types';
import { isStreamFinalState, isTerminalState } from '../types';

describe('task states', () => {
  it.each<[TaskState, { terminal: boolean; endsStream: boolean }]>([
    ['submitted', { terminal: false, endsStream: false }],
    ['working', { terminal: false, endsStream: false }],
    ['unknown', { terminal: false, endsStream: false }],
    ['input-required', { terminal: false, endsStream: true }],
    ['auth-required', { terminal: false, endsStream: true }],
    ['completed', { terminal: true, endsStream: true }],
    ['failed', { terminal: true, endsStream: true }],
    ['canceled', { terminal: true, endsStream: true }],
    ['rejected', { terminal: true, endsStream: true }],
  ])('%s: %j', (state, { terminal, endsStream }) => {
    expect(isTerminalState(state)).toBe(terminal);
    expect(isStreamFinalState(state)).toBe(endsStream);
  });
});
