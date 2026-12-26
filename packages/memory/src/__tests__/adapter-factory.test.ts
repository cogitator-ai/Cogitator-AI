import { describe, expect, it } from 'vitest';
import type { MemoryAdapterConfigUnion } from '../adapters/index';
import { createEmbeddingAdapter, createMemoryAdapter } from '../adapters/index';

describe('adapter factories', () => {
  it.each<MemoryAdapterConfigUnion>([
    { provider: 'memory' },
    { provider: 'redis' },
    { provider: 'postgres', connectionString: 'postgresql://localhost/db' },
    { provider: 'sqlite', path: ':memory:' },
    { provider: 'mongodb', uri: 'mongodb://localhost' },
  ])('make the $provider adapter', async (config) => {
    expect((await createMemoryAdapter(config)).provider).toBe(config.provider);
  });

  it('make the qdrant embedding store, and refuse a provider they do not know', async () => {
    const store = await createEmbeddingAdapter({ provider: 'qdrant', dimensions: 3 });
    expect(store.constructor.name).toBe('QdrantAdapter');

    const unknown = { provider: 'dynamodb' } as unknown as MemoryAdapterConfigUnion;
    await expect(createMemoryAdapter(unknown)).rejects.toThrow('Unknown memory provider: dynamodb');
  });
});
