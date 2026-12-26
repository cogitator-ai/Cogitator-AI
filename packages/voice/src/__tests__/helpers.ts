import { vi } from 'vitest';

/** `vi.waitFor` that looks again every 2 ms, so a test ends as soon as what it waits for is there */
export function until<T>(check: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(check, { interval: 2 });
}
