/**
 * Utilities for parsing resource limits
 */

import type { SandboxResourceLimits } from '@cogitator-ai/types';

/**
 * Parse memory string to bytes. Accepts `B`, `KB`/`K`/`KiB`, `MB`/`M`/`MiB`, `GB`/`G`/`GiB`
 * and `TB`/`T`/`TiB` (binary multiples, case-insensitive, Docker-style short suffixes included).
 * @example parseMemory('256MB') => 268435456
 */
export function parseMemory(memory: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(B|K|KB|KIB|M|MB|MIB|G|GB|GIB|T|TB|TIB)?$/i.exec(memory.trim());
  if (!match) {
    throw new Error(`Invalid memory format: ${memory}`);
  }

  const value = parseFloat(match[1]);
  const unit = (match[2] ?? 'B').toUpperCase().replace(/I?B$/, '') || 'B';

  const multipliers: Record<string, number> = {
    B: 1,
    K: 1024,
    M: 1024 * 1024,
    G: 1024 * 1024 * 1024,
    T: 1024 * 1024 * 1024 * 1024,
  };

  return Math.floor(value * multipliers[unit]);
}

/**
 * The limits of a container, memory in bytes. Throws for one that is not positive: Docker reads
 * a limit of 0 (and of -1 for processes) as no limit at all
 */
export function parseLimits({
  memory,
  cpus,
  pidsLimit,
}: Pick<SandboxResourceLimits, 'memory' | 'cpus' | 'pidsLimit'>): {
  memory?: number;
  cpus?: number;
  pidsLimit?: number;
} {
  const bytes = memory ? parseMemory(memory) : undefined;
  if (bytes !== undefined && bytes <= 0) {
    throw new Error(`Memory limit must be positive: ${memory}`);
  }
  if (cpus !== undefined && (!Number.isFinite(cpus) || cpus <= 0)) {
    throw new Error(`CPU limit must be a positive number: ${cpus}`);
  }
  if (pidsLimit !== undefined && (!Number.isInteger(pidsLimit) || pidsLimit <= 0)) {
    throw new Error(`PID limit must be a positive integer: ${pidsLimit}`);
  }
  return { memory: bytes, cpus, pidsLimit };
}

/**
 * Parse CPU count to nanoseconds (Docker format)
 * @example parseCpus(0.5) => 500000000
 */
export function cpusToNanoCpus(cpus: number): number {
  return Math.floor(cpus * 1e9);
}
