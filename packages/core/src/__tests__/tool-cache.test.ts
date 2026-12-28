import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { EmbeddingService, ToolContext, WithCacheOptions } from '@cogitator-ai/types';
import { tool } from '../tool';
import {
  cosineSimilarity,
  generateCacheKey,
  paramsToQueryString,
  parseDuration,
  withCache,
} from '../cache/index';
import { getLogger } from '../logger';
import { FakeRedis } from './helpers/fake-redis';
import { createToolContext } from './helpers/tool-context';

const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('parseDuration', () => {
  it('reads every unit, fractions, and a space before the unit', () => {
    const durations = ['250ms', '30s', '5m', '24h', '7d', '2w', '1.25h', '10 S'];

    expect(durations.map(parseDuration)).toEqual([
      250, 30_000, 300_000, 86_400_000, 604_800_000, 1_209_600_000, 4_500_000, 10_000,
    ]);
  });

  it.each(['10', '-5m', 'in 5m', '5m or so'])('refuses "%s"', (duration) => {
    expect(() => parseDuration(duration)).toThrow(`Invalid duration format: ${duration}`);
  });
});

describe('generateCacheKey', () => {
  it('keeps the format of keys already in a shared cache', () => {
    const params = { query: 'hooks', filter: { b: [2, 1], a: null }, at: new Date(0) };

    expect(generateCacheKey({ toolName: 'search', params })).toBe(
      'toolcache:search:07db1da53f500eaa'
    );
    expect(generateCacheKey({ toolName: 'search', params, prefix: 'app' })).toBe(
      'app:search:07db1da53f500eaa'
    );
    expect(generateCacheKey({ toolName: 'search', params, prefix: 'app:' })).toBe(
      'app:search:07db1da53f500eaa'
    );
  });

  it('is the same whatever the order of the fields, also of nested ones', () => {
    expect(generateCacheKey({ toolName: 't', params: { a: 1, b: { c: 2, d: 3 } } })).toBe(
      generateCacheKey({ toolName: 't', params: { b: { d: 3, c: 2 }, a: 1 } })
    );
  });

  it('tells apart what JSON cannot hold', () => {
    const values = [
      new Map([['a', 1]]),
      new Map([['b', 1]]),
      new Set(['a']),
      new Set(['b']),
      [['a', 1]],
      1n,
      2n,
      1,
      '1n',
      {},
    ];

    const keys = values.map((ids) => generateCacheKey({ toolName: 't', params: { ids } }));

    expect(new Set(keys).size).toBe(values.length);
  });

  it('differs for every other call', () => {
    const calls = [
      { x: 1 },
      { x: '1' },
      { x: 2 },
      { y: 1 },
      { x: null },
      {},
      [],
      { x: [1, 2] },
      { x: [2, 1] },
      { x: { y: 1 } },
      { x: new Date(1) },
      { x: new Date(2) },
    ];
    const keys = calls.map((params) => generateCacheKey({ toolName: 't', params }));

    expect(new Set([...keys, generateCacheKey({ toolName: 'u', params: { x: 1 } })]).size).toBe(
      calls.length + 1
    );
  });
});

describe('paramsToQueryString', () => {
  it.each([
    ['plain text', 'hello', 'hello'],
    ['the first field that holds a question', { text: 'b', query: 'a', limit: 3 }, 'a'],
    ['the next one when the first is not text', { query: 7, question: 'why' }, 'why'],
    ['everything when no field does', { city: 'Porto', days: 2 }, '{"city":"Porto","days":2}'],
    ['a number', 42, '42'],
    ['nothing', null, 'null'],
  ])('embeds %s', (_name, params, text) => {
    expect(paramsToQueryString(params)).toBe(text);
  });
});

describe('cosineSimilarity', () => {
  it('compares directions, whatever the lengths, and never vectors of two models', () => {
    const pairs = [
      [[1, 2, 3], [2, 4, 6], 1],
      [[1, 0], [0, 1], 0],
      [[1, 0], [-1, 0], -1],
      [[1, 0], [1, 1], Math.SQRT1_2],
      [[0, 0], [1, 2], 0],
      [[1, 2], [1, 2, 3], 0],
    ] as const;

    for (const [a, b, similarity] of pairs) {
      expect(cosineSimilarity([...a], [...b])).toBeCloseTo(similarity, 10);
    }
  });
});

describe.each(['memory', 'redis'] as const)('withCache in %s', (storage) => {
  const context = createToolContext();

  /** A cached tool that answers `<query> #<n>` on its nth run, and what the cache reported */
  function setup(
    options: Partial<WithCacheOptions> = {},
    run: (query: string, context: ToolContext) => unknown = (query) => query
  ) {
    const calls: string[] = [];
    const events: string[] = [];
    const search = tool({
      name: 'search',
      description: 'Searches',
      parameters: z.object({ query: z.string(), limit: z.number().optional() }),
      requiresApproval: true,
      execute: async ({ query }, given) => {
        calls.push(query);
        return run(`${query} #${calls.length}`, given);
      },
    });
    const cached = withCache(search, {
      strategy: 'exact',
      ttl: '10m',
      maxSize: 100,
      storage,
      redisClient: new FakeRedis(),
      onHit: (key, params) => events.push(`hit ${key} ${JSON.stringify(params)}`),
      onMiss: (key) => events.push(`miss ${key}`),
      onEvict: (key) => events.push(`evict ${key}`),
      ...options,
    });
    const ask = (query: string, limit?: number) =>
      cached.execute({ query, ...(limit !== undefined && { limit }) }, context);
    return { search, cached, calls, events, ask };
  }
  const keyOf = (query: string) => generateCacheKey({ toolName: 'search', params: { query } });

  it('answers the same call from the cache, any other from the tool', async () => {
    const { calls, events, cached, ask } = setup();

    expect(await ask('a')).toBe('a #1');
    expect(await ask('a')).toBe('a #1');
    expect(await ask('a', 5)).toBe('a #2');
    expect(await cached.execute({ limit: 5, query: 'a' }, context)).toBe('a #2');

    await ask('b');

    expect(calls).toEqual(['a', 'a', 'b']);
    expect(events.slice(0, 2)).toEqual([`miss ${keyOf('a')}`, `hit ${keyOf('a')} {"query":"a"}`]);
    expect(cached.cache.stats()).toEqual({
      hits: 2,
      misses: 3,
      hitRate: 0.4,
      size: 3,
      evictions: 0,
    });
  });

  it('stays the tool it wraps, its approval included, and hands on the context', async () => {
    const { search, cached } = setup({}, (_query, given) => given.runId);

    expect({ ...cached, execute: search.execute, cache: undefined }).toEqual({
      ...search,
      cache: undefined,
    });
    expect(cached.requiresApproval).toBe(true);
    expect(await cached.execute({ query: 'a' }, createToolContext({ runId: 'run-7' }))).toBe(
      'run-7'
    );
  });

  it('runs the tool again once the answer is older than the ttl', async () => {
    const { ask } = setup();
    await ask('a');

    vi.setSystemTime(Date.now() + 10 * MINUTE - 1);
    expect(await ask('a')).toBe('a #1');
    vi.setSystemTime(Date.now() + 2);
    expect(await ask('a')).toBe('a #2');
  });

  it('drops the answer used least lately past maxSize', async () => {
    const { ask, calls, events, cached } = setup({ maxSize: 2 });
    for (const query of ['a', 'b', 'a', 'c']) {
      vi.setSystemTime(Date.now() + 1000);
      await ask(query);
    }

    expect(events.at(-1)).toBe(`evict ${keyOf('b')}`);
    expect(cached.cache.stats()).toMatchObject({ size: 2, evictions: 1 });
    await ask('a');
    await ask('c');
    expect(calls).toEqual(['a', 'b', 'c']);
  });

  it('keeps an empty answer, and never a failure', async () => {
    const empty = setup({}, () => null);
    expect(await empty.ask('a')).toBeNull();
    expect(await empty.ask('a')).toBeNull();
    expect(empty.calls).toHaveLength(1);

    let down = true;
    const flaky = setup({}, (query) => {
      if (down) throw new Error('rate limited');
      return query;
    });
    await expect(flaky.ask('a')).rejects.toThrow('rate limited');
    down = false;
    expect(await flaky.ask('a')).toBe('a #2');
  });

  it('gives everyone an answer of their own to change', async () => {
    const { cached } = setup({}, () => ({ items: ['a'], at: new Date(0) }));
    const read = async () =>
      (await cached.execute({ query: 'a' }, context)) as { items: string[]; at: unknown };

    for (let i = 0; i < 3; i++) {
      const answer = await read();
      expect(answer.items).toEqual(['a']);
      answer.items.push('mine');
    }
  });

  it('needs none of the callbacks, and keeps its keys under toolcache', async () => {
    const redisClient = new FakeRedis();
    const { ask, calls, cached } = setup({
      maxSize: 1,
      redisClient,
      onHit: undefined,
      onMiss: undefined,
      onEvict: undefined,
    });
    for (const query of ['a', 'a', 'b']) await ask(query);
    await cached.cache.invalidate({ query: 'b' });
    await ask('b');

    expect(calls).toEqual(['a', 'b', 'b']);
    expect(redisClient.keys().every((key) => key.startsWith('toolcache:'))).toBe(true);
    expect(redisClient.keys()).toHaveLength(storage === 'redis' ? 3 : 0);
  });

  it('keeps its keys under a prefix of yours', async () => {
    const { ask, events } = setup({ keyPrefix: 'mine' });
    await ask('a');

    expect(events).toEqual([expect.stringMatching(/^miss mine:search:/)]);
  });

  it('lets go of one answer or of all', async () => {
    const { ask, calls, events, cached } = setup();
    await ask('a');
    await ask('b');

    expect(await cached.cache.invalidate({ query: 'a' })).toBe(true);
    expect(await cached.cache.invalidate({ query: 'a' })).toBe(false);
    expect(events.filter((event) => event.startsWith('evict'))).toEqual([`evict ${keyOf('a')}`]);
    await ask('a');
    await ask('b');
    expect(calls).toEqual(['a', 'b', 'a']);

    await cached.cache.clear();
    expect(cached.cache.stats().size).toBe(0);
    await ask('b');
    expect(calls).toEqual(['a', 'b', 'a', 'b']);
  });

  describe('per user', () => {
    const as = (userId?: string) => createToolContext({ ...(userId !== undefined && { userId }) });

    it('gives a user only the answers of their own calls', async () => {
      const { cached, calls } = setup({ scope: 'user' });
      const ask = (query: string, userId: string) => cached.execute({ query }, as(userId));

      expect(await ask('orders', 'ann')).toBe('orders #1');
      expect(await ask('orders', 'bob')).toBe('orders #2');
      expect(await ask('orders', 'ann')).toBe('orders #1');
      expect(await ask('orders', 'bob')).toBe('orders #2');
      expect(calls).toHaveLength(2);
    });

    it('caches nothing of a run that names no user', async () => {
      const { cached, events } = setup({ scope: 'user' });

      expect(await cached.execute({ query: 'orders' }, as())).toBe('orders #1');
      expect(await cached.execute({ query: 'orders' }, as(''))).toBe('orders #2');
      expect(events).toEqual([]);
      expect(cached.cache.stats()).toMatchObject({ size: 0, hits: 0, misses: 0 });
    });

    it('warms and lets go of the answers of the user named, who has to be', async () => {
      const { cached } = setup({ scope: 'user' });
      const params = { query: 'orders' };
      await cached.cache.warmup([
        { params, result: 'of ann', userId: 'ann' },
        { params, result: 'of bob', userId: 'bob' },
      ]);

      expect(await cached.execute(params, as('ann'))).toBe('of ann');
      expect(await cached.cache.invalidate(params, { userId: 'ann' })).toBe(true);
      expect(await cached.execute(params, as('ann'))).toBe('orders #1');
      expect(await cached.execute(params, as('bob'))).toBe('of bob');
      await expect(cached.cache.invalidate(params)).rejects.toThrow('userId');
      await expect(cached.cache.warmup([{ params, result: 'x' }])).rejects.toThrow('userId');
    });

    it('shares the answers with everyone unless told otherwise', async () => {
      const { cached } = setup();

      expect(await cached.execute({ query: 'orders' }, as('ann'))).toBe('orders #1');
      expect(await cached.execute({ query: 'orders' }, as('bob'))).toBe('orders #1');
    });
  });

  it('answers from what it was warmed with', async () => {
    const { ask, calls, cached } = setup();
    await cached.cache.warmup([
      { params: { query: 'a' }, result: 'warm a' },
      { params: { query: 'b' }, result: 'warm b' },
    ]);

    expect([await ask('a'), await ask('b')]).toEqual(['warm a', 'warm b']);
    expect(calls).toEqual([]);
    vi.setSystemTime(Date.now() + 10 * MINUTE + 1);
    expect(await ask('a')).toBe('a #1');
  });

  describe('by meaning', () => {
    /** Embeds a text as the angle it names, in degrees */
    function angles(): EmbeddingService & { texts: string[] } {
      const texts: string[] = [];
      const embed = async (text: string) => {
        texts.push(text);
        const angle = (Number.parseFloat(text) * Math.PI) / 180;
        if (Number.isNaN(angle)) throw new Error('embedding model down');
        return [Math.cos(angle), Math.sin(angle)];
      };
      return {
        texts,
        embed,
        embedBatch: (all) => Promise.all(all.map(embed)),
        dimensions: 2,
        model: 'angles',
      };
    }
    const semantic = (options: Partial<WithCacheOptions> = {}) =>
      setup({ strategy: 'semantic', embeddingService: angles(), ...options });

    it('answers a question like an earlier one, 0.95 alike unless told otherwise', async () => {
      const { ask, events, cached } = semantic();
      await ask('0');

      expect(await ask('18')).toBe('0 #1');
      expect(events.at(-1)).toBe(`hit ${keyOf('0')} {"query":"18"}`);
      expect(cached.cache.stats()).toMatchObject({ hits: 1, misses: 1 });
      expect(await ask('-19')).toBe('-19 #2');

      const strict = semantic({ similarity: 0.99 });
      await strict.ask('0');
      expect(await strict.ask('8')).toBe('0 #1');
      expect(await strict.ask('9')).toBe('9 #2');
    });

    it('never takes the answer of another tool that shares the cache', async () => {
      const shared = { redisClient: new FakeRedis(), embeddingService: angles() };
      const { ask } = semantic(shared);
      const named = (name: string) =>
        withCache(
          tool({
            name,
            description: name,
            parameters: z.object({ query: z.string() }),
            execute: async () => `from ${name}`,
          }),
          { strategy: 'semantic', ttl: '10m', maxSize: 100, storage, ...shared }
        );
      await ask('0');
      await named('search_news').execute({ query: '1' }, context);

      expect(await named('news').execute({ query: '2' }, context)).toBe('from news');
      expect(await ask('3')).toBe('0 #1');
    });

    it('never takes the answer of another user, nor of a shared cache under one prefix', async () => {
      const shared = { redisClient: new FakeRedis(), embeddingService: angles() };
      const everyone = semantic(shared);
      const { cached } = semantic({ ...shared, scope: 'user' });
      const ask = (query: string, userId: string) =>
        cached.execute({ query }, createToolContext({ userId }));
      expect(await ask('0', 'ann')).toBe('0 #1');

      expect(await ask('1', 'bob')).toBe('1 #2');
      expect(await ask('2', 'ann')).toBe('0 #1');
      expect(await everyone.ask('3')).toBe('3 #1');
    });

    it('takes the closest of the answers that would do', async () => {
      const { ask, cached } = semantic({ similarity: 0.5, onHit: undefined });
      await cached.cache.warmup(
        ['0', '100', '61', '20'].map((query) => ({ params: { query }, result: `at ${query}` }))
      );

      expect(await ask('50')).toBe('at 61');
    });

    it('gives no answer older than the ttl', async () => {
      const { ask } = semantic();
      await ask('0');
      vi.setSystemTime(Date.now() + 10 * MINUTE + 1);

      expect(await ask('1')).toBe('1 #2');
    });

    it('counts a use by meaning when it picks what to drop', async () => {
      const { ask, events } = semantic({ maxSize: 2 });
      for (const query of ['0', '90', '1', '180']) {
        vi.setSystemTime(Date.now() + 1000);
        await ask(query);
      }

      expect(events.at(-1)).toBe(`evict ${keyOf('90')}`);
    });

    it('finds the answers it was warmed with', async () => {
      const { ask, cached } = semantic();
      await cached.cache.warmup([{ params: { query: '45' }, result: 'warm' }]);

      expect(await ask('46')).toBe('warm');
    });

    it('runs the tool when the embedding fails, and still keeps the exact answer', async () => {
      const { ask, calls, cached } = semantic();
      await cached.cache.warmup([{ params: { query: 'north' }, result: 'warm' }]);

      expect(await ask('north')).toBe('warm');
      expect(await ask('south')).toBe('south #1');
      expect(await ask('south')).toBe('south #1');
      expect(await ask('10')).toBe('10 #2');
      expect(calls).toEqual(['south', '10']);
    });

    it('embeds nothing for the exact strategy, and needs no service', async () => {
      const service = angles();
      const exact = setup({ embeddingService: service });
      await exact.ask('0');
      await exact.cached.cache.warmup([{ params: { query: '5' }, result: 'warm' }]);
      expect(await exact.ask('1')).toBe('1 #2');
      expect(service.texts).toEqual([]);

      const none = setup({ strategy: 'semantic' });
      await none.ask('0');
      expect(await none.ask('0')).toBe('0 #1');
      expect(await none.ask('1')).toBe('1 #2');
    });
  });
});

it.each(['get', 'setex', 'zadd'] as const)(
  'answers from the tool when the %s of Redis fails, and says so',
  async (command) => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const redisClient = new FakeRedis();
    redisClient[command] = (async () => {
      throw new Error('ECONNREFUSED');
    }) as never;
    let runs = 0;
    const cached = withCache(
      tool({
        name: 'search',
        description: 'Searches',
        parameters: z.object({}),
        execute: async () => ++runs,
      }),
      { strategy: 'exact', ttl: '1h', maxSize: 1, storage: 'redis', redisClient }
    );

    expect(await cached.execute({}, createToolContext())).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('going on without it'), {
      tool: 'search',
      error: 'ECONNREFUSED',
    });
    warn.mockRestore();
  }
);

it('refuses a Redis cache without a client', () => {
  const now = tool({
    name: 'now',
    description: 'Now',
    parameters: z.object({}),
    execute: async () => 0,
  });

  expect(() =>
    withCache(now, { strategy: 'exact', ttl: '1h', maxSize: 1, storage: 'redis' })
  ).toThrow('redisClient required for redis storage');
});
