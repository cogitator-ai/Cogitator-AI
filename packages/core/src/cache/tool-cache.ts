import type {
  Tool,
  ToolContext,
  CachedTool,
  CacheEntry,
  ToolCacheStorage,
  WithCacheOptions,
  RedisClientLike,
} from '@cogitator-ai/types';
import { getLogger } from '../logger';
import { parseDuration, generateCacheKey, paramsToQueryString, toolKeyPrefix } from './cache-key';
import { InMemoryToolCacheStorage } from './storage/memory';
import { RedisToolCacheStorage } from './storage/redis';

export function withCache<TParams, TResult>(
  tool: Tool<TParams, TResult>,
  config: WithCacheOptions
): CachedTool<TParams, TResult> {
  const ttlMs = parseDuration(config.ttl);
  const similarity = config.similarity ?? 0.95;
  const prefix = config.keyPrefix ?? 'toolcache';

  let storage: ToolCacheStorage;
  if (config.storage === 'redis') {
    if (!config.redisClient) {
      throw new Error('redisClient required for redis storage');
    }
    storage = new RedisToolCacheStorage({
      client: config.redisClient,
      keyPrefix: prefix,
      maxSize: config.maxSize,
      onEvict: config.onEvict,
    });
  } else {
    storage = new InMemoryToolCacheStorage(config.maxSize, { onEvict: config.onEvict });
  }

  /** A storage that is down makes the cache useless, not the tool */
  const attempt = async <T>(what: string, use: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await use();
    } catch (error) {
      getLogger().warn(`Tool cache could not ${what}, going on without it`, {
        tool: tool.name,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  };

  const perUser = config.scope === 'user';
  const keyOf = (params: TParams, userId: string | undefined): string => {
    if (perUser && !userId) {
      throw new Error(`The cache of ${tool.name} is kept per user: name the userId`);
    }
    return generateCacheKey({
      toolName: tool.name,
      params,
      prefix,
      ...(perUser && { userId }),
    });
  };

  const cachedExecute = async (params: TParams, context: ToolContext): Promise<TResult> => {
    if (perUser && !context.userId) return tool.execute(params, context);
    const cacheKey = keyOf(params, context.userId);

    const exactMatch = await attempt('look up a call', () => storage.get(cacheKey));
    if (exactMatch) {
      storage.recordHit();
      config.onHit?.(cacheKey, params);
      return exactMatch.result as TResult;
    }

    if (config.strategy === 'semantic' && config.embeddingService && storage.findSimilar) {
      try {
        const queryStr = paramsToQueryString(params);
        const queryEmbedding = await config.embeddingService.embed(queryStr);

        const similar = await storage.findSimilar(
          queryEmbedding,
          similarity,
          1,
          toolKeyPrefix(cacheKey)
        );
        if (similar.length > 0) {
          storage.recordHit();
          config.onHit?.(similar[0].key, params);
          await storage.get(similar[0].key);
          return similar[0].result as TResult;
        }
      } catch {}
    }

    storage.recordMiss();
    config.onMiss?.(cacheKey, params);

    const result = await tool.execute(params, context);

    const now = Date.now();
    const entry: CacheEntry<TResult> = {
      key: cacheKey,
      result,
      createdAt: now,
      expiresAt: now + ttlMs,
      hits: 0,
      lastAccessedAt: now,
    };

    if (config.strategy === 'semantic' && config.embeddingService) {
      try {
        const queryStr = paramsToQueryString(params);
        entry.embedding = await config.embeddingService.embed(queryStr);
      } catch {}
    }

    await attempt('keep an answer', () => storage.set(cacheKey, entry));

    return result;
  };

  const cachedTool: CachedTool<TParams, TResult> = {
    ...tool,
    execute: cachedExecute,
    cache: {
      stats: () => storage.getStats(),

      clear: async () => {
        await storage.clear();
      },

      invalidate: async (params: TParams, options?: { userId?: string }): Promise<boolean> => {
        const key = keyOf(params, options?.userId);
        const existed = await storage.has(key);
        if (existed) {
          await storage.delete(key);
          config.onEvict?.(key);
        }
        return existed;
      },

      warmup: async (entries: Array<{ params: TParams; result: TResult; userId?: string }>) => {
        const now = Date.now();

        for (const { params, result, userId } of entries) {
          const key = keyOf(params, userId);

          const entry: CacheEntry<TResult> = {
            key,
            result,
            createdAt: now,
            expiresAt: now + ttlMs,
            hits: 0,
            lastAccessedAt: now,
          };

          if (config.strategy === 'semantic' && config.embeddingService) {
            try {
              const queryStr = paramsToQueryString(params);
              entry.embedding = await config.embeddingService.embed(queryStr);
            } catch {}
          }

          await storage.set(key, entry);
        }
      },
    },
  };

  return cachedTool;
}

export function createToolCacheStorage(
  type: 'memory' | 'redis',
  options: {
    maxSize?: number;
    redisClient?: RedisClientLike;
    keyPrefix?: string;
    /** Called with the key of each entry evicted to make room (`maxSize`) */
    onEvict?: (key: string) => void;
  } = {}
): ToolCacheStorage {
  if (type === 'redis') {
    if (!options.redisClient) {
      throw new Error('redisClient required for redis storage');
    }
    return new RedisToolCacheStorage({
      client: options.redisClient,
      keyPrefix: options.keyPrefix,
      maxSize: options.maxSize,
      onEvict: options.onEvict,
    });
  }

  return new InMemoryToolCacheStorage(options.maxSize, { onEvict: options.onEvict });
}
