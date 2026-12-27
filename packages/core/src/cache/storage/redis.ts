import type {
  CacheEntry,
  CacheStats,
  ToolCacheStorage,
  RedisClientLike,
} from '@cogitator-ai/types';
import { cosineSimilarity, toolKeyPrefix } from '../cache-key';

const PRUNE_BATCH_SIZE = 100;
const SCAN_BATCH_SIZE = 100;

export interface RedisToolCacheStorageConfig {
  client: RedisClientLike;
  /** Prefix of every key the cache writes; a `:` is added when it does not end with one */
  keyPrefix?: string;
  maxSize?: number;
  /** Called with the key of each entry dropped to make room */
  onEvict?: (key: string) => void;
}

export class RedisToolCacheStorage implements ToolCacheStorage {
  private client: RedisClientLike;
  private prefix: string;
  private maxSize: number;
  private lruKey: string;
  private counterKey: string;
  private onEvict?: (key: string) => void;
  private stats: CacheStats = {
    hits: 0,
    misses: 0,
    size: 0,
    evictions: 0,
    hitRate: 0,
  };

  constructor(config: RedisToolCacheStorageConfig) {
    this.client = config.client;
    const prefix = config.keyPrefix ?? 'toolcache:';
    this.prefix = prefix.endsWith(':') ? prefix : `${prefix}:`;
    this.onEvict = config.onEvict;
    this.maxSize = config.maxSize ?? 1000;
    this.lruKey = `${this.prefix}lru`;
    this.counterKey = `${this.prefix}counter`;
  }

  private entryKey(key: string): string {
    return `${this.prefix}entry:${key}`;
  }

  private updateHitRate(): void {
    const total = this.stats.hits + this.stats.misses;
    this.stats.hitRate = total > 0 ? this.stats.hits / total : 0;
  }

  recordHit(): void {
    this.stats.hits++;
    this.updateHitRate();
  }

  recordMiss(): void {
    this.stats.misses++;
    this.updateHitRate();
  }

  recordEviction(): void {
    this.stats.evictions++;
  }

  getStats(): CacheStats {
    return { ...this.stats };
  }

  async get(key: string): Promise<CacheEntry | null> {
    const data = await this.client.get(this.entryKey(key));
    if (!data) return null;

    const entry = JSON.parse(data) as CacheEntry;

    if (Date.now() > entry.expiresAt) {
      await this.delete(key);
      return null;
    }

    entry.hits++;
    entry.lastAccessedAt = Date.now();

    const ttlSeconds = Math.ceil((entry.expiresAt - Date.now()) / 1000);
    if (ttlSeconds > 0) {
      await this.write(key, entry, ttlSeconds);
    }

    return entry;
  }

  /** Writes an entry and counts it when it joins the use order, where an expired one still is */
  private async write(key: string, entry: CacheEntry, ttlSeconds: number): Promise<void> {
    await this.client.setex(this.entryKey(key), ttlSeconds, JSON.stringify(entry));
    const added = await this.client.zadd(this.lruKey, entry.lastAccessedAt, key);
    if (added > 0) await this.client.incr(this.counterKey);
  }

  async set(key: string, entry: CacheEntry): Promise<void> {
    const isKnown = (await this.client.exists(this.entryKey(key))) > 0;
    if (!isKnown && (await this.size()) >= this.maxSize) {
      await this.pruneExpired();
      if ((await this.size()) >= this.maxSize) await this.evictOldest();
    }

    const ttlSeconds = Math.ceil((entry.expiresAt - Date.now()) / 1000);
    if (ttlSeconds > 0) {
      await this.write(key, entry, ttlSeconds);
    }

    this.stats.size = await this.size();
  }

  async delete(key: string): Promise<void> {
    await this.client.del(this.entryKey(key));
    const removed = await this.client.zrem(this.lruKey, key);
    if (removed > 0) await this.client.decr(this.counterKey);
    this.stats.size = await this.size();
  }

  async has(key: string): Promise<boolean> {
    const data = await this.client.get(this.entryKey(key));
    return data !== null;
  }

  async clear(): Promise<void> {
    let cursor = '0';
    do {
      const [nextCursor, keys] = await this.client.scan(
        cursor,
        'MATCH',
        `${this.prefix}*`,
        'COUNT',
        SCAN_BATCH_SIZE
      );
      cursor = String(nextCursor);
      if (keys.length > 0) {
        await this.client.del(...keys);
      }
    } while (cursor !== '0');
    this.stats.size = 0;
  }

  async getOldest(): Promise<CacheEntry | null> {
    const keys = await this.client.zrange(this.lruKey, 0, '0');
    if (keys.length === 0) return null;
    return this.get(keys[0]);
  }

  async size(): Promise<number> {
    const val = await this.client.get(this.counterKey);
    return val ? Math.max(0, parseInt(val, 10)) : 0;
  }

  async findSimilar(
    embedding: number[],
    threshold: number,
    limit: number = 1,
    keyPrefix?: string
  ): Promise<Array<CacheEntry & { score: number }>> {
    const results: Array<CacheEntry & { score: number }> = [];
    const now = Date.now();
    const pattern = `${this.prefix}entry:*`;

    let cursor = '0';
    do {
      const [nextCursor, keys] = await this.client.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        SCAN_BATCH_SIZE
      );
      cursor = String(nextCursor);

      if (keys.length === 0) continue;

      const values = await this.client.mget(...keys);
      for (const data of values) {
        if (!data) continue;

        const entry = JSON.parse(data) as CacheEntry;
        if (now > entry.expiresAt) continue;
        if (!entry.embedding) continue;
        if (keyPrefix !== undefined && toolKeyPrefix(entry.key) !== keyPrefix) continue;

        const score = cosineSimilarity(embedding, entry.embedding);
        if (score >= threshold) {
          results.push({ ...entry, score });
        }
      }
    } while (cursor !== '0');

    return results.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  private async pruneExpired(): Promise<void> {
    const members = await this.client.zrange(this.lruKey, 0, '-1');
    for (let start = 0; start < members.length; start += PRUNE_BATCH_SIZE) {
      const batch = members.slice(start, start + PRUNE_BATCH_SIZE);
      const values = await this.client.mget(...batch.map((member) => this.entryKey(member)));
      const expired = batch.filter((_, index) => values[index] === null);
      if (expired.length === 0) continue;

      const removed = await this.client.zrem(this.lruKey, ...expired);
      await Promise.all(Array.from({ length: removed }, () => this.client.decr(this.counterKey)));
    }
  }

  private async evictOldest(): Promise<void> {
    const keys = await this.client.zrange(this.lruKey, 0, '0');
    if (keys.length > 0) {
      await this.delete(keys[0]);
      this.recordEviction();
      this.onEvict?.(keys[0]);
    }
  }
}
