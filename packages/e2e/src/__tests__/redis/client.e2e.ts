import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRedisClient, detectRedisMode, type RedisClient } from '@cogitator-ai/redis';

const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';
const describeRedis = process.env.TEST_REDIS === 'true' ? describe : describe.skip;

describeRedis('Redis: Client Operations', () => {
  let client: RedisClient;
  const testPrefix = `e2e-test-${Date.now()}:`;

  beforeAll(async () => {
    client = await createRedisClient({
      mode: 'standalone',
      url: REDIS_URL,
      keyPrefix: testPrefix,
    });
  });

  afterAll(async () => {
    const keys = await client.keys('*');
    if (keys.length > 0) await client.del(...keys);
    await client.quit();
  });

  it('runs a Lua script and sorted set commands on prefixed keys', async () => {
    const script = "redis.call('SET', KEYS[1], ARGV[1]); return redis.call('GET', KEYS[1])";
    expect(await client.eval(script, 1, 'eval-key', 'from-lua')).toBe('from-lua');
    expect(await client.get('eval-key')).toBe('from-lua');

    await client.zadd('zset', 3, 'gamma');
    await client.zadd('zset', 1, 'alpha');
    await client.zadd('zset', 2, 'beta');
    expect(await client.zrange('zset', 0, -1)).toEqual(['alpha', 'beta', 'gamma']);
    expect(await client.zrem('zset', 'beta')).toBe(1);
    expect(await client.zrange('zset', 0, -1)).toEqual(['alpha', 'gamma']);

    const plain = await createRedisClient({ mode: 'standalone', url: REDIS_URL, keyPrefix: '' });
    try {
      expect(await plain.get(`${testPrefix}eval-key`)).toBe('from-lua');
    } finally {
      await plain.quit();
    }
  });

  it('keys is relative to the key prefix so results can be deleted', async () => {
    await client.set('cache:a', '1');
    await client.setex('cache:b', 60, '2');
    await client.set('other', '3');

    const keys = await client.keys('cache:*');
    expect(keys.sort()).toEqual(['cache:a', 'cache:b']);
    expect(await client.mget(...keys.sort())).toEqual(['1', '2']);

    expect(await client.del(...keys)).toBe(2);
    expect(await client.keys('cache:*')).toEqual([]);
    expect(await client.get('other')).toBe('3');
  });

  it('pub/sub delivers only exact channels to every subscriber', async () => {
    const subscriber = client.duplicate();
    const first: string[] = [];
    const second: string[] = [];
    const channel = `${testPrefix}events`;

    try {
      await subscriber.subscribe(channel, (_ch, message) => first.push(message));
      await subscriber.subscribe(channel, (_ch, message) => second.push(message));
      await subscriber.subscribe(`prefix-${channel}`, () => undefined);

      await client.publish(`prefix-${channel}`, 'ignored');
      await client.publish(channel, 'hello');
      await expect.poll(() => second.length, { timeout: 5000 }).toBe(1);

      expect(first).toEqual(['hello']);
      expect(second).toEqual(['hello']);

      await subscriber.unsubscribe(channel);
      const last: string[] = [];
      await subscriber.subscribe(`${testPrefix}last`, (_ch, message) => last.push(message));
      await client.publish(channel, 'after-unsubscribe');
      await client.publish(`${testPrefix}last`, 'done');
      await expect.poll(() => last, { timeout: 5000 }).toEqual(['done']);
      expect(first).toEqual(['hello']);
    } finally {
      await subscriber.quit();
    }
  });

  it('detectRedisMode reports standalone for a single node', async () => {
    const local = new URL(REDIS_URL);
    expect(await detectRedisMode({ host: local.hostname, port: Number(local.port || 6379) })).toBe(
      'standalone'
    );
  });
});
