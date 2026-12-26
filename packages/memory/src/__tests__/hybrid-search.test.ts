import { describe, it, expect } from 'vitest';
import type { EmbeddingService, HybridSearchConfig } from '@cogitator-ai/types';
import { HybridSearch } from '../search/hybrid-search';
import { InMemoryEmbeddingAdapter } from '../adapters/memory-embedding';

const embeddingService: EmbeddingService = {
  embed: async (text) => (text.includes('auth') ? [1, 0] : [0, 1]),
  embedBatch: async (texts) => texts.map(() => [0, 1]),
  dimensions: 2,
  model: 'fake',
};

async function storeOf(entries: Record<string, [number[], string]>) {
  const store = new InMemoryEmbeddingAdapter();
  for (const [sourceId, [vector, content]] of Object.entries(entries)) {
    await store.addEmbedding({ sourceId, sourceType: 'document', vector, content });
  }
  return store;
}

const searchIn = (store: InMemoryEmbeddingAdapter, config: Partial<HybridSearchConfig> = {}) =>
  new HybridSearch({
    embeddingAdapter: store,
    embeddingService,
    keywordAdapter: store,
    ...config,
  });

const found = (result: Awaited<ReturnType<HybridSearch['search']>>) =>
  result.success ? result.data.map((r) => r.sourceId) : result.error;

const entries: Record<string, [number[], string]> = {
  vectorOnly: [[1, 0], 'login flow'],
  both: [[0.9, 0.2], 'auth and user management for every tenant'],
  keywordOnly: [[0, 1], 'auth auth'],
};

describe('HybridSearch', () => {
  it('searches by meaning, by words, or by both', async () => {
    const search = searchIn(await storeOf(entries));
    const query = 'auth';

    const vector = await search.search({ query, strategy: 'vector', threshold: 0.5 });
    expect(found(vector)).toEqual(['vectorOnly', 'both']);
    expect(vector.success && vector.data[0]).toMatchObject({ score: 1, vectorScore: 1 });

    expect(found(await search.search({ query, strategy: 'keyword' }))).toEqual([
      'keywordOnly',
      'both',
    ]);
    expect(found(await search.search({ query, strategy: 'hybrid', threshold: 0.5 }))).toEqual([
      'both',
      'vectorOnly',
      'keywordOnly',
    ]);
  });

  it('finds the entry second in both searches when only one is asked for', async () => {
    const search = searchIn(await storeOf(entries));

    const result = await search.search({
      query: 'auth',
      strategy: 'hybrid',
      threshold: 0.5,
      limit: 1,
    });

    expect(found(result)).toEqual(['both']);
  });

  it('weighs the searches by the call, then by the config', async () => {
    const { vectorOnly, keywordOnly } = entries;
    const store = await storeOf({ vectorOnly, keywordOnly });
    const search = searchIn(store, { defaultWeights: { bm25: 0.9, vector: 0.1 } });
    const options = { query: 'auth', strategy: 'hybrid', threshold: 0.5 } as const;

    expect(found(await search.search(options))).toEqual(['keywordOnly', 'vectorOnly']);
    expect(found(await search.search({ ...options, weights: { bm25: 0.1, vector: 0.9 } }))).toEqual(
      ['vectorOnly', 'keywordOnly']
    );
  });

  it.each(['search', 'keywordSearch'] as const)(
    'fails when %s of the store fails instead of returning half the results',
    async (method) => {
      const store = await storeOf(entries);
      store[method] = async () => ({ success: false, error: 'store is down' });

      const result = await searchIn(store).search({ query: 'auth', strategy: 'hybrid' });

      expect(result).toEqual({ success: false, error: 'store is down' });
    }
  );

  describe('without a keyword adapter', () => {
    async function local() {
      const search = searchIn(await storeOf({}), { keywordAdapter: undefined });
      search.indexDocument('one', 'cats at home', { userId: 'alice' });
      search.indexDocument('two', 'cats at work');
      search.indexDocument('three', 'cats at sea');
      return search;
    }

    it('searches the documents indexed locally', async () => {
      const search = await local();

      const all = await search.search({ query: 'cats home', strategy: 'keyword' });
      expect(found(all)).toEqual(['one', 'two', 'three']);
      expect(all.success && all.data[0].metadata).toEqual({ userId: 'alice' });
      expect(all.success && 'metadata' in all.data[1]).toBe(false);

      const filtered = await search.search({
        query: 'cats',
        strategy: 'keyword',
        filter: { userId: 'bob' },
        limit: 1,
      });
      expect(found(filtered)).toEqual(['two']);
    });

    it('forgets removed documents and the metadata of replaced ones', async () => {
      const search = await local();
      search.removeDocument('two');
      search.indexDocument('one', 'cats at home');

      const options = { query: 'cats', strategy: 'keyword', filter: { userId: 'bob' } } as const;
      expect(found(await search.search(options))).toEqual(['three', 'one']);

      search.clearIndex();
      expect(search.indexSize).toBe(0);
      expect(found(await search.search(options))).toEqual([]);
    });
  });
});
