import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { CacheEntry, RedisClientLike, ToolCacheStorage } from '@cogitator-ai/types';
import { createToolCacheStorage } from '../cache/index';
import { FakeRedis } from './helpers/fake-redis';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

function entry(key: string, overrides: Partial<CacheEntry> = {}): CacheEntry {
  const now = Date.now();
  return {
    key,
    result: { value: key },
    createdAt: now,
    expiresAt: now + 60_000,
    hits: 0,
    lastAccessedAt: now,
    ...overrides,
  };
}

const keysOf = (found: readonly CacheEntry[]) => found.map(({ key }) => key);

/** Stores the entries `keys` one second apart, so the first is the one used least lately */
async function fill(storage: ToolCacheStorage, keys: string[]) {
  for (const key of keys) {
    vi.setSystemTime(Date.now() + 1000);
    await storage.set(key, entry(key));
  }
}

describe.each(['memory', 'redis'] as const)('createToolCacheStorage in %s', (type) => {
  const create = (options: { maxSize?: number; onEvict?: (key: string) => void } = {}) =>
    createToolCacheStorage(type, { redisClient: new FakeRedis(), ...options });

  it('counts the uses of an entry and when it was used last', async () => {
    const storage = create();
    await fill(storage, ['a', 'b']);
    expect((await storage.getOldest())?.key).toBe('a');

    vi.setSystemTime(Date.now() + 1000);
    await storage.get('b');
    vi.setSystemTime(Date.now() + 1000);
    const used = await storage.get('b');

    expect(used).toMatchObject({ hits: 2, lastAccessedAt: Date.now() });
  });

  it('knows nothing of an entry past its time, or never stored', async () => {
    const storage = create();
    expect(await storage.getOldest()).toBeNull();
    await fill(storage, ['a']);
    expect(await storage.has('a')).toBe(true);
    vi.setSystemTime(Date.now() + 60_001);

    expect(await storage.has('a')).toBe(false);
    expect(await storage.get('a')).toBeNull();
    expect(await storage.has('b')).toBe(false);
  });

  it('drops the entries used least lately past maxSize, and says which', async () => {
    const evicted: string[] = [];
    const storage = create({ maxSize: 2, onEvict: (key) => evicted.push(key) });
    await fill(storage, ['a', 'b', 'c', 'd']);

    expect(evicted).toEqual(['a', 'b']);
    expect(await storage.size()).toBe(2);
    expect(storage.getStats()).toMatchObject({ size: 2, evictions: 2 });
  });

  it('makes no room for an entry it has already', async () => {
    const storage = create({ maxSize: 2 });
    await fill(storage, ['a', 'b', 'b', 'a']);

    expect(await storage.has('a')).toBe(true);
    expect(await storage.has('b')).toBe(true);
    expect(storage.getStats()).toMatchObject({ size: 2, evictions: 0 });
  });

  it('gives the closest entries first, as many as asked', async () => {
    const storage = create();
    await storage.set('far', entry('far', { embedding: [0, 1] }));
    await storage.set('near', entry('near', { embedding: [3, 1] }));
    await storage.set('same', entry('same', { embedding: [1, 0] }));
    await storage.set('plain', entry('plain'));
    await storage.set('near2', entry('near2', { embedding: [2, 1] }));

    expect(keysOf(await storage.findSimilar!([1, 0], 0.5, 5))).toEqual(['same', 'near', 'near2']);
    expect(keysOf(await storage.findSimilar!([1, 0], 1, 5))).toEqual(['same']);
    expect(keysOf(await storage.findSimilar!([1, 0], 0.5))).toEqual(['same']);
  });
});

it('keeps nothing in memory with a maxSize of 0', async () => {
  const storage = createToolCacheStorage('memory', { maxSize: 0 });
  await storage.set('a', entry('a'));

  expect(await storage.get('a')).toBeNull();
});

describe('the Redis cache', () => {
  let redis: FakeRedis;

  beforeEach(() => {
    redis = new FakeRedis();
  });

  const cache = (options: { keyPrefix?: string; maxSize?: number } = {}) =>
    createToolCacheStorage('redis', { redisClient: redis, ...options });

  it('counts an entry stored again after Redis expired it once', async () => {
    const storage = cache({ maxSize: 5 });
    for (let round = 0; round < 6; round++) {
      await storage.set('a', entry('a'));
      vi.setSystemTime(Date.now() + 61_000);
    }
    await fill(storage, ['a', 'b']);

    expect(await storage.size()).toBe(2);
    expect(storage.getStats().evictions).toBe(0);
    await storage.delete('a');
    await storage.delete('a');
    expect(await storage.size()).toBe(1);
  });

  it('refuses to start without a client', () => {
    expect(() => createToolCacheStorage('redis')).toThrow('redisClient required for redis storage');
  });

  it.each([
    [undefined, 'toolcache'],
    ['app', 'app'],
    ['app:', 'app'],
  ])('names its keys under the prefix %s', async (keyPrefix, name) => {
    await cache({ ...(keyPrefix && { keyPrefix }) }).set('search:abc', entry('search:abc'));

    expect(redis.keys().sort()).toEqual([
      `${name}:counter`,
      `${name}:entry:search:abc`,
      `${name}:lru`,
    ]);
  });

  it('has Redis expire an entry with it, also after it was used', async () => {
    const storage = cache();
    const expiry = () => redis.strings.get('toolcache:entry:a')?.expiresAt;
    await storage.set('a', entry('a'));
    expect(expiry()).toBe(Date.now() + 60_000);

    const end = Date.now() + 60_000;
    vi.setSystemTime(Date.now() + 20_000);
    await storage.get('a');
    expect(expiry()).toBe(end);
  });

  it('stores no entry that is over already', async () => {
    const storage = cache();
    await storage.set('a', entry('a', { expiresAt: Date.now() }));

    expect(await storage.size()).toBe(0);
    expect(redis.keys()).toEqual([]);
  });

  it('drops an entry Redis still holds past its time', async () => {
    const storage = cache();
    await storage.set('a', entry('a', { expiresAt: Date.now() + 1500, embedding: [1, 0] }));
    vi.setSystemTime(Date.now() + 1600);
    expect(await redis.exists('toolcache:entry:a')).toBe(1);

    expect(await storage.findSimilar!([1, 0], 0.5)).toEqual([]);
    expect(await storage.get('a')).toBeNull();
    expect(await redis.exists('toolcache:entry:a')).toBe(0);
    expect(await storage.size()).toBe(0);
  });

  it('counts an entry stored again or deleted twice once', async () => {
    const storage = cache();
    await fill(storage, ['a', 'b', 'a']);
    expect(await storage.size()).toBe(2);

    await storage.delete('a');
    await storage.delete('a');
    expect(await storage.size()).toBe(1);
    expect(storage.getStats().size).toBe(1);
  });

  it('makes room out of what Redis expired before it drops anything in use', async () => {
    const storage = cache({ maxSize: 150 });
    const old = Array.from({ length: 149 }, (_, i) => `old${i}`);
    for (const key of old) await storage.set(key, entry(key, { expiresAt: Date.now() + 1000 }));
    await storage.set('kept', entry('kept', { lastAccessedAt: 0 }));
    vi.setSystemTime(Date.now() + 2000);

    await storage.set('new', entry('new'));

    expect(await storage.size()).toBe(2);
    expect(storage.getStats().evictions).toBe(0);
    expect(await redis.zrange('toolcache:lru', 0, '-1')).toEqual(['kept', 'new']);
  });

  it('searches and clears more keys than one scan returns, its own alone', async () => {
    const storage = cache({ keyPrefix: 'mine' });
    const other = cache({ keyPrefix: 'other' });
    await other.set('a', entry('a'));
    for (let i = 0; i < 250; i++) {
      await storage.set(`k${i}`, entry(`k${i}`, { embedding: [1, 0] }));
    }
    expect(await storage.findSimilar!([1, 0], 0.9, 1000)).toHaveLength(250);

    await storage.clear();

    expect(redis.keys().sort()).toEqual(['other:counter', 'other:entry:a', 'other:lru']);
    expect(storage.getStats().size).toBe(0);
  });
});

describe('RedisClientLike', () => {
  it('takes the scan and zrange of ioredis 5 and 6', () => {
    type Callback<T> = (err?: Error | null, result?: T) => void;
    type ScanReply = [cursor: string, elements: string[]];
    interface Ioredis {
      scan(cursor: number | string, callback?: Callback<ScanReply>): Promise<ScanReply>;
      scan(
        cursor: number | string,
        patternToken: 'MATCH',
        pattern: string,
        countToken: 'COUNT',
        count: number | string,
        callback?: Callback<ScanReply>
      ): Promise<ScanReply>;
      zrange(
        key: string,
        start: string | number,
        stop: string,
        callback?: Callback<string[]>
      ): Promise<string[]>;
    }

    expectTypeOf<Ioredis['scan']>().toExtend<RedisClientLike['scan']>();
    expectTypeOf<Ioredis['zrange']>().toExtend<RedisClientLike['zrange']>();
  });
});
