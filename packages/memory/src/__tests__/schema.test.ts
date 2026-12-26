import { describe, it, expect } from 'vitest';
import type {
  ContextBuilderConfig,
  EmbeddingServiceConfig,
  MongoDBAdapterConfig,
  PostgresAdapterConfig,
  QdrantAdapterConfig,
  RedisAdapterConfig,
  SQLiteAdapterConfig,
} from '@cogitator-ai/types';
import {
  ContextBuilderConfigSchema,
  EmbeddingServiceConfigSchema,
  MemoryAdapterConfigSchema,
} from '../schema';

const adapters = [
  { provider: 'memory' },
  {
    provider: 'redis',
    url: 'redis://localhost:6379',
    host: '10.0.0.1',
    port: 6380,
    cluster: { nodes: [{ host: '10.0.0.1', port: 6379 }], scaleReads: 'slave' },
    keyPrefix: 'app:',
    ttl: 0,
    password: 'secret',
  } satisfies Required<RedisAdapterConfig>,
  {
    provider: 'postgres',
    connectionString: 'postgresql://localhost/db',
    schema: 'app',
    poolSize: 10,
    dimensions: 1536,
  } satisfies Required<PostgresAdapterConfig>,
  {
    provider: 'sqlite',
    path: './data.db',
    walMode: false,
  } satisfies Required<SQLiteAdapterConfig>,
  {
    provider: 'mongodb',
    uri: 'mongodb://localhost:27017',
    database: 'app',
    collectionPrefix: 'mem_',
  } satisfies Required<MongoDBAdapterConfig>,
  {
    provider: 'qdrant',
    url: 'http://localhost:6333',
    apiKey: 'key',
    collection: 'embeddings',
    dimensions: 768,
  } satisfies Required<QdrantAdapterConfig>,
];

const embeddings: Required<EmbeddingServiceConfig>[] = [
  { provider: 'openai', apiKey: 'k', model: 'm', baseUrl: 'https://a.test/v1', dimensions: 512 },
  {
    provider: 'ollama',
    model: 'm',
    baseUrl: 'http://localhost:11434',
    dimensions: 512,
    headers: { 'X-Gateway-Key': 'secret' },
  },
  { provider: 'google', apiKey: 'k', model: 'm', baseUrl: 'https://a.test/v1', dimensions: 512 },
];

describe('memory config schemas', () => {
  it.each(adapters)('keep every option of the $provider adapter', (config) => {
    expect(MemoryAdapterConfigSchema.parse(config)).toEqual(config);
  });

  it.each(embeddings)('keep every option of $provider embeddings', (config) => {
    expect(EmbeddingServiceConfigSchema.parse(config)).toEqual(config);
  });

  it('keep the budgets and the graph options of a context builder', () => {
    const config: Required<ContextBuilderConfig> = {
      maxTokens: 8192,
      reserveTokens: 512,
      strategy: 'hybrid',
      includeSystemPrompt: true,
      includeFacts: false,
      includeSemanticContext: true,
      includeGraphContext: true,
      graphContextOptions: { maxNodes: 5, maxDepth: 2, userId: 'u1' },
      partitions: { facts: { share: 0.2 }, recall: { share: 1, required: true } },
      timeZone: 'Asia/Tokyo',
    };

    expect(ContextBuilderConfigSchema.parse(config)).toEqual(config);
    expect(ContextBuilderConfigSchema.parse({ strategy: 'recent' })).toEqual({
      strategy: 'recent',
    });
  });

  it.each([
    ['an unknown adapter', MemoryAdapterConfigSchema, { provider: 'dynamodb' }],
    ['postgres without a connection string', MemoryAdapterConfigSchema, { provider: 'postgres' }],
    ['a negative ttl', MemoryAdapterConfigSchema, { provider: 'redis', ttl: -10 }],
    ['qdrant without dimensions', MemoryAdapterConfigSchema, { provider: 'qdrant' }],
    ['openai without a key', EmbeddingServiceConfigSchema, { provider: 'openai' }],
    [
      'a base URL that is none',
      EmbeddingServiceConfigSchema,
      { provider: 'ollama', baseUrl: 'localhost' },
    ],
    [
      'a header value with a line break',
      EmbeddingServiceConfigSchema,
      { provider: 'ollama', headers: { 'X-Gateway-Key': 'secret\nInjected: value' } },
    ],
    ['a budget of nothing', ContextBuilderConfigSchema, { strategy: 'recent', maxTokens: 0 }],
    [
      'a share above the whole budget',
      ContextBuilderConfigSchema,
      { strategy: 'recent', partitions: { facts: { share: 1.5 } } },
    ],
  ])('refuse %s', (_name, schema, config) => {
    expect(schema.safeParse(config).success).toBe(false);
  });
});
