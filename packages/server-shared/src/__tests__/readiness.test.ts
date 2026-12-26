import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { MemoryAdapter } from '@cogitator-ai/types';
import { DEFAULT_READINESS_TIMEOUT_MS, checkReadiness, type ReadinessTarget } from '../readiness';

const READY = { statusCode: 200, body: { status: 'ok', checks: { memory: 'ok' } } };
const NOT_READY = { statusCode: 503, body: { status: 'error', checks: { memory: 'error' } } };
const NOTHING_TO_CHECK = { statusCode: 200, body: { status: 'ok', checks: {} } };

const SECRET = 'connect ECONNREFUSED redis://user:secret@internal-db.prod:6379';

let logged: MockInstance<typeof console.error>;

beforeEach(() => {
  vi.useFakeTimers();
  logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function memoryWith(healthCheck?: () => Promise<unknown>): MemoryAdapter {
  return { provider: 'custom', ...(healthCheck && { healthCheck }) } as unknown as MemoryAdapter;
}

function serving(memory: MemoryAdapter | undefined, memoryConfigured?: boolean): ReadinessTarget {
  return { getMemory: async () => memory, memoryConfigured };
}

const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

const never = () => new Promise<never>(() => undefined);

describe('checkReadiness', () => {
  it('is ready when the memory answers its health check, and logs nothing', async () => {
    const target = serving(memoryWith(async () => ({ success: true, data: undefined })));
    expect(await checkReadiness(target)).toEqual(READY);
    expect(logged).not.toHaveBeenCalled();
  });

  it('does not hold a memory without a health check against the server', async () => {
    expect(await checkReadiness(serving(memoryWith()))).toEqual({
      statusCode: 200,
      body: { status: 'ok', checks: { memory: 'unchecked' } },
    });
  });

  it.each<[string, ReadinessTarget | null | undefined]>([
    ['no server', undefined],
    ['null', null],
    ['a server without memory', serving(undefined, false)],
  ])('has nothing to check for %s', async (_name, target) => {
    expect(await checkReadiness(target)).toEqual(NOTHING_TO_CHECK);
  });

  it.each<[string, ReadinessTarget]>([
    [
      'the health check reports a failure',
      serving(memoryWith(async () => ({ success: false, error: SECRET }))),
    ],
    [
      'the health check throws',
      serving(
        memoryWith(async () => {
          throw new Error(SECRET);
        })
      ),
    ],
    [
      'connecting throws',
      {
        getMemory: async () => {
          throw new Error(SECRET);
        },
      },
    ],
    ['the configured memory did not connect', serving(undefined, true)],
    ['the configured memory was never set up', { memoryConfigured: true }],
  ])('is not ready when %s, and tells why only in the log', async (_name, target) => {
    const result = await checkReadiness(target);
    expect(result).toEqual(NOT_READY);
    expect(logged).toHaveBeenCalledOnce();
  });

  it('stops waiting at the deadline for a health check that hangs', async () => {
    const answer = vi.fn();
    void checkReadiness(serving(memoryWith(never))).then(answer);

    await vi.advanceTimersByTimeAsync(DEFAULT_READINESS_TIMEOUT_MS - 1);
    expect(answer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toHaveBeenCalledWith(NOT_READY);
  });

  it('holds connecting and the health check to one deadline together', async () => {
    const memory = memoryWith(() => after(40, { success: true, data: undefined }));
    const target: ReadinessTarget = { getMemory: () => after(30, memory) };

    const inTime = checkReadiness(target, { timeoutMs: 71 });
    await vi.advanceTimersByTimeAsync(71);
    expect(await inTime).toEqual(READY);

    const late = checkReadiness(target, { timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    expect(await late).toEqual(NOT_READY);
  });

  it('keeps no timer once the memory answered', async () => {
    await checkReadiness(serving(memoryWith(async () => ({ success: true, data: undefined }))));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares one health check between probes at the same time, and starts anew for a later one', async () => {
    const healthCheck = vi.fn(() => after(10, { success: true, data: undefined }));
    const target = serving(memoryWith(healthCheck));

    const probes = Promise.all([checkReadiness(target), checkReadiness(target)]);
    await vi.advanceTimersByTimeAsync(10);
    expect(await probes).toEqual([READY, READY]);
    expect(healthCheck).toHaveBeenCalledOnce();

    const later = checkReadiness(target);
    await vi.advanceTimersByTimeAsync(10);
    expect(await later).toEqual(READY);
    expect(healthCheck).toHaveBeenCalledTimes(2);
  });

  it('asks anew after a health check that never answered, once and not twice', async () => {
    let hangs = true;
    const healthCheck = vi.fn(() =>
      hangs ? never() : after(10, { success: true, data: undefined })
    );
    const target = serving(memoryWith(healthCheck));
    const first = checkReadiness(target);
    await vi.advanceTimersByTimeAsync(DEFAULT_READINESS_TIMEOUT_MS - 5);
    const joined = checkReadiness(target);
    await vi.advanceTimersByTimeAsync(5);
    expect(await first).toEqual(NOT_READY);

    hangs = false;
    const recovered = checkReadiness(target);
    await vi.advanceTimersByTimeAsync(10);
    expect(await recovered).toEqual(READY);

    hangs = true;
    const again = checkReadiness(target);
    await vi.advanceTimersByTimeAsync(DEFAULT_READINESS_TIMEOUT_MS - 15);
    expect(await joined).toEqual(NOT_READY);
    void checkReadiness(target);
    await vi.advanceTimersByTimeAsync(0);
    expect(healthCheck).toHaveBeenCalledTimes(3);
    await vi.runAllTimersAsync();
    expect(await again).toEqual(NOT_READY);
  });

  it('calls getMemory as a method of the server', async () => {
    const target = {
      memory: memoryWith(async () => ({ success: true, data: undefined })),
      async getMemory() {
        return this.memory;
      },
    };
    expect(await checkReadiness(target)).toEqual(READY);
  });
});
