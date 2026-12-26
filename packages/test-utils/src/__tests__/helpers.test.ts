import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ChatStreamChunk } from '@cogitator-ai/types';
import { eventually, waitFor, withTimeout } from '../helpers/async';
import { collectStreamToolCalls } from '../helpers/streams';

describe('async helpers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waitFor gives the value once there is one, and fails when none comes in time', async () => {
    const appears = Date.now() + 100;
    const found = waitFor(() => Date.now() >= appears && 'ready', { timeout: 200, interval: 20 });
    const never = expect(waitFor(() => 0, { timeout: 200, interval: 20 })).rejects.toThrow(
      'waitFor timed out after 200ms'
    );

    await vi.advanceTimersByTimeAsync(200);

    expect(await found).toBe('ready');
    await never;
  });

  it('eventually passes once the assertion holds, and fails with its last error when it never does', async () => {
    let tries = 0;
    const holds = eventually(() => expect(++tries).toBe(3), { timeout: 200, interval: 20 });
    let failures = 0;
    const never = expect(
      eventually(
        () => {
          throw new Error(`failure ${++failures}`);
        },
        { timeout: 60, interval: 20 }
      )
    ).rejects.toThrow('failure 3');

    await vi.advanceTimersByTimeAsync(200);

    await holds;
    expect(tries).toBe(3);
    await never;
  });

  it('withTimeout gives the outcome of the promise, or fails when it takes too long', async () => {
    await expect(withTimeout(Promise.resolve('value'), 50)).resolves.toBe('value');
    await expect(withTimeout(Promise.reject(new Error('own')), 50)).rejects.toThrow('own');
    const late = expect(withTimeout(new Promise(() => undefined), 50)).rejects.toThrow(
      'Operation timed out after 50ms'
    );

    await vi.advanceTimersByTimeAsync(50);

    await late;
  });

  it('withTimeout leaves no timer to wait for once the promise settled', async () => {
    await withTimeout(Promise.resolve('value'), 60_000);
    await withTimeout(Promise.reject(new Error('own')), 60_000).catch(() => undefined);

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('collectStreamToolCalls', () => {
  it('collects the complete calls of every chunk and leaves out the pieces', async () => {
    async function* stream(): AsyncGenerator<ChatStreamChunk> {
      yield { id: '1', delta: { content: 'thinking' } };
      yield { id: '1', delta: { toolCalls: [{ id: 'a', name: 'search' }] } };
      yield { id: '1', delta: { toolCalls: [{ id: 'a', name: 'search', arguments: { q: 1 } }] } };
      yield { id: '1', delta: { toolCalls: [{ id: 'b', name: 'read', arguments: {} }] } };
    }

    expect(await collectStreamToolCalls(stream())).toEqual([
      { name: 'search', arguments: { q: 1 } },
      { name: 'read', arguments: {} },
    ]);
  });
});
