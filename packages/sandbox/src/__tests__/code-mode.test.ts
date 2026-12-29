import { expect, it, vi } from 'vitest';
import { runCodeMode } from '../code-mode';

it('rejects invalid budgets, images, programs and pre-cancelled runs before starting Docker', async () => {
  const invoke = vi.fn(async () => 0);
  for (const limits of [
    { image: '--privileged' },
    { maxBytes: -1 },
    { maxCalls: 1.5 },
    { timeoutMs: 0 },
    { maxCalls: 101 },
  ]) {
    await expect(runCodeMode({ code: 'return 1', invoke, limits })).rejects.toThrow();
  }
  for (const code of [' ', 'あ'.repeat(30_000)]) {
    await expect(runCodeMode({ code, invoke })).rejects.toThrow('64 KiB');
  }
  await expect(
    runCodeMode({ code: 'return 0', invoke, signal: AbortSignal.abort(new Error('stopped')) })
  ).rejects.toThrow('stopped');
  expect(invoke).not.toHaveBeenCalled();
});
