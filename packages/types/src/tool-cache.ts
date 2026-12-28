import type { Tool } from './tool';
import type { EmbeddingService } from './memory';

export type CacheStrategy = 'exact' | 'semantic';

export type DurationString = `${number}${'ms' | 's' | 'm' | 'h' | 'd' | 'w'}`;

export interface ToolCacheConfig {
  strategy: CacheStrategy;
  similarity?: number;
  ttl: DurationString;
  maxSize: number;
  storage: 'memory' | 'redis';
  keyPrefix?: string;
  /**
   * Who gets a cached answer: `shared` (default) everyone who makes the same call, `user` only the
   * user it was made for (`RunOptions.userId`). For a tool whose answer depends on who asks. A run
   * without a user goes past a cache kept per user.
   */
  scope?: 'shared' | 'user';
  embeddingService?: EmbeddingService;
  onHit?: (key: string, params: unknown) => void;
  onMiss?: (key: string, params: unknown) => void;
  /** Called with the key of each entry removed by `invalidate()` or evicted to make room (`maxSize`) */
  onEvict?: (key: string) => void;
}

export interface CacheEntry<TResult = unknown> {
  key: string;
  result: TResult;
  embedding?: number[];
  createdAt: number;
  expiresAt: number;
  hits: number;
  lastAccessedAt: number;
}

export interface CacheStats {
  hits: number;
  misses: number;
  size: number;
  evictions: number;
  hitRate: number;
}

export interface ToolCacheStorage {
  get(key: string): Promise<CacheEntry | null>;
  set(key: string, entry: CacheEntry): Promise<void>;
  delete(key: string): Promise<void>;
  has(key: string): Promise<boolean>;
  clear(): Promise<void>;
  /** The entries closest in meaning, of those whose key is `keyPrefix` and a hash when it is given */
  findSimilar?(
    embedding: number[],
    threshold: number,
    limit?: number,
    keyPrefix?: string
  ): Promise<Array<CacheEntry & { score: number }>>;
  getOldest(): Promise<CacheEntry | null>;
  size(): Promise<number>;
  getStats(): CacheStats;
  recordHit(): void;
  recordMiss(): void;
  recordEviction(): void;
}

export interface CachedTool<TParams = unknown, TResult = unknown> extends Tool<TParams, TResult> {
  cache: {
    stats(): CacheStats;
    clear(): Promise<void>;
    /** Drops the answer of a call, of `userId` in a cache kept per user, which needs it */
    invalidate(params: TParams, options?: { userId?: string }): Promise<boolean>;
    /** Keeps answers ahead of the calls, each of its `userId` in a cache kept per user */
    warmup(entries: Array<{ params: TParams; result: TResult; userId?: string }>): Promise<void>;
  };
}

export interface WithCacheOptions extends ToolCacheConfig {
  redisClient?: RedisClientLike;
}

export interface RedisClientLike {
  get(key: string): Promise<string | null>;
  setex(key: string, seconds: number, value: string): Promise<string>;
  del(...keys: string[]): Promise<number>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  zadd(key: string, score: number, member: string): Promise<number>;
  zrange(key: string, start: number, stop: string): Promise<string[]>;
  zrem(key: string, ...members: string[]): Promise<number>;
  incr(key: string): Promise<number>;
  decr(key: string): Promise<number>;
  exists(...keys: string[]): Promise<number>;
  /** ioredis' `SCAN cursor MATCH pattern COUNT count` */
  scan(
    cursor: number | string,
    matchToken: 'MATCH',
    pattern: string,
    countToken: 'COUNT',
    count: number | string
  ): Promise<[cursor: string, keys: string[]]>;
}
