import { createHash } from 'node:crypto';

export interface CacheKeyOptions {
  toolName: string;
  params: unknown;
  /** Key prefix (default `toolcache`); a `:` is added when it does not end with one */
  prefix?: string;
  /** The user whose answer it is; a key without one is shared */
  userId?: string;
}

export function generateCacheKey(options: CacheKeyOptions): string {
  const { toolName, params, prefix = 'toolcache', userId } = options;
  const paramsStr = stableStringify(params);
  const hash = createHash('sha256').update(`${toolName}:${paramsStr}`).digest('hex').slice(0, 16);
  const separator = prefix.endsWith(':') ? '' : ':';
  const owner =
    userId === undefined
      ? ''
      : `user-${createHash('sha256').update(userId).digest('hex').slice(0, 32)}:`;
  return `${prefix}${separator}${toolName}:${owner}${hash}`;
}

export function stableStringify(obj: unknown): string {
  if (typeof obj === 'bigint') return `${obj}n`;

  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj);
  }

  if (obj instanceof Date) {
    return JSON.stringify(obj.toISOString());
  }

  if (Array.isArray(obj)) {
    return '[' + obj.map(stableStringify).join(',') + ']';
  }

  if (obj instanceof Map || obj instanceof Set) {
    return `${obj instanceof Map ? 'Map' : 'Set'}${stableStringify([...obj])}`;
  }

  const keys = Object.keys(obj).sort();
  const pairs = keys.map(
    (k) => `${JSON.stringify(k)}:${stableStringify((obj as Record<string, unknown>)[k])}`
  );
  return '{' + pairs.join(',') + '}';
}

/**
 * The part of a cache key before its hash, the same for every call of one tool (and of one user,
 * in a cache kept per user)
 */
export function toolKeyPrefix(cacheKey: string): string {
  return cacheKey.slice(0, cacheKey.lastIndexOf(':') + 1);
}

export function paramsToQueryString(params: unknown): string {
  if (typeof params === 'string') return params;

  if (typeof params === 'object' && params !== null) {
    const obj = params as Record<string, unknown>;
    const queryFields = ['query', 'q', 'search', 'text', 'input', 'prompt', 'question'];
    for (const field of queryFields) {
      if (typeof obj[field] === 'string') {
        return obj[field] as string;
      }
    }
    return JSON.stringify(params);
  }

  return String(params);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  const magnitude = Math.sqrt(normA) * Math.sqrt(normB);
  return magnitude === 0 ? 0 : dotProduct / magnitude;
}

export function parseDuration(duration: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)$/i.exec(duration);
  if (!match) {
    throw new Error(`Invalid duration format: ${duration}`);
  }

  const value = parseFloat(match[1]);
  const unit = match[2].toLowerCase();

  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3600_000,
    d: 86400_000,
    w: 604800_000,
  };

  return Math.floor(value * multipliers[unit]);
}
