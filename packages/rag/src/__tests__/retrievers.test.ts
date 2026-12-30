import { describe, it, expect, beforeEach } from 'vitest';
import { HybridSearch, InMemoryEmbeddingAdapter } from '@cogitator-ai/memory';
import type {
  EmbeddingAdapter,
  EmbeddingService,
  RetrievalConfig,
  RetrievalResult,
} from '@cogitator-ai/types';
import { createRetriever } from '../retrievers/create-retriever';

const QUERY = 'query';
const VECTORS: Record<string, number[]> = {
  [QUERY]: [1, 0, 0],
  best: [1, 0, 0],
  twin: [99, 1, 0],
  near: [4, 3, 0],
  other: [3, 0, 4],
  far: [0, 1, 0],
};

const service: EmbeddingService = {
  dimensions: 3,
  model: 'fixed',
  embed: async (text) => VECTORS[text] ?? [0, 0, 1],
  embedBatch: async () => {
    throw new Error('the stored vectors need no embedding again');
  },
};

const ids = (results: RetrievalResult[]) => results.map((result) => result.chunkId);

const failing = {
  search: async () => ({ success: false as const, error: 'store down' }),
} as unknown as EmbeddingAdapter;

let store: InMemoryEmbeddingAdapter;

async function add(...names: string[]): Promise<void> {
  for (const name of names) {
    await store.addEmbedding({
      sourceId: name,
      sourceType: 'document',
      vector: VECTORS[name]!,
      content: name,
      metadata: { documentId: `doc-${name}`, source: `/kb/${name}.md`, lang: name.length },
    });
  }
}

beforeEach(() => {
  store = new InMemoryEmbeddingAdapter();
});

describe.each(['similarity', 'mmr', 'hybrid'] as const)('%s retriever', (strategy) => {
  function retriever(
    defaults: { topK?: number; threshold?: number } = {},
    adapter?: EmbeddingAdapter
  ) {
    const embeddingAdapter = adapter ?? store;
    return strategy === 'hybrid'
      ? createRetriever({
          strategy,
          hybridSearch: new HybridSearch({ embeddingAdapter, embeddingService: service }),
          ...defaults,
        })
      : createRetriever({
          strategy,
          embeddingAdapter,
          embeddingService: service,
          ...(strategy === 'mmr' && { lambda: 1 }),
          ...defaults,
        });
  }

  it('returns the closest chunks first with their document and source', async () => {
    await add('far', 'near', 'best');

    const results = await retriever().retrieve(QUERY);

    expect(ids(results)).toEqual(['best', 'near', 'far']);
    expect(results[0]).toMatchObject({
      documentId: 'doc-best',
      content: 'best',
      source: '/kb/best.md',
    });
  });

  it('takes limit and threshold from the defaults, and from the query before them', async () => {
    await add('far', 'other', 'near', 'best');
    const configured = retriever({ topK: 1, threshold: 0.7 });

    expect(ids(await configured.retrieve(QUERY))).toEqual(['best']);
    expect(ids(await configured.retrieve(QUERY, { topK: 9 }))).toEqual(['best', 'near']);
    expect(ids(await configured.retrieve(QUERY, { topK: 9, threshold: 0.5 }))).toEqual([
      'best',
      'near',
      'other',
    ]);
  });

  it('returns ten chunks at most and any score from zero without defaults', async () => {
    for (let i = 0; i < 12; i++) await add('far');
    expect(await retriever().retrieve(QUERY)).toHaveLength(10);
  });

  it('returns nothing from an empty store', async () => {
    expect(await retriever().retrieve(QUERY)).toEqual([]);
  });

  it('searches only the chunks the filter lets through', async () => {
    await add('best', 'far');
    const filter: RetrievalConfig['filter'] = { metadata: { lang: 3 } };
    expect(ids(await retriever().retrieve(QUERY, { filter }))).toEqual(['far']);
  });

  it('names a chunk stored without document metadata by its own id', async () => {
    await store.addEmbedding({
      sourceId: 'bare',
      sourceType: 'document',
      vector: [1, 0, 0],
      content: 'bare',
    });
    expect((await retriever().retrieve(QUERY))[0]).toMatchObject({
      documentId: 'bare',
      source: 'document',
    });
  });

  it('fails when the store does, instead of answering with nothing', async () => {
    await expect(retriever({}, failing).retrieve(QUERY)).rejects.toThrow('store down');
  });
});

describe('mmr retriever', () => {
  const mmr = (lambda?: number, embeddingAdapter: EmbeddingAdapter = store) =>
    createRetriever({ strategy: 'mmr', embeddingAdapter, embeddingService: service, lambda });

  it('prefers a different chunk to a near copy of a chosen one', async () => {
    await add('best', 'twin', 'other');

    expect(ids(await mmr(0.4).retrieve(QUERY, { topK: 2 }))).toEqual(['best', 'other']);
    expect(ids(await mmr(1).retrieve(QUERY, { topK: 2 }))).toEqual(['best', 'twin']);
    expect(ids(await mmr(1).retrieve(QUERY, { topK: 2, mmrLambda: 0.4 }))).toEqual([
      'best',
      'other',
    ]);
  });

  it('scores a chunk by relevance less its likeness to the chosen ones', async () => {
    await add('best', 'near');

    const results = await mmr().retrieve(QUERY);

    expect(results[0]!.score).toBeCloseTo(0.7);
    expect(results[1]!.score).toBeCloseTo(0.7 * 0.8 - 0.3 * 0.8);
    expect(results[1]!.metadata).toMatchObject({ originalScore: 0.8 });
  });

  it('looks for different chunks among three times as many candidates', async () => {
    await add('best', 'twin', 'near', 'other');

    expect(ids(await mmr(0.1).retrieve(QUERY, { topK: 1 }))).toEqual(['best']);
    const limits: (number | undefined)[] = [];
    const watched = {
      search: async (options: Parameters<EmbeddingAdapter['search']>[0]) => {
        limits.push(options.limit);
        return store.search(options);
      },
    } as unknown as EmbeddingAdapter;
    await mmr(0.1, watched).retrieve(QUERY, { topK: 4 });
    expect(limits).toEqual([12]);
  });

  it('refuses stored vectors of another embedding model', async () => {
    await add('best');
    await store.addEmbedding({
      sourceId: 'old',
      sourceType: 'document',
      vector: [1, 0],
      content: 'old',
    });
    const search = store.search.bind(store);
    const mixed = {
      search: async () => {
        const all = await search({ vector: [1, 0, 0], limit: 1 });
        const old = await store.getBySources(['old']);
        if (!all.success || !old.success) throw new Error('unexpected');
        return { success: true as const, data: [...all.data, { ...old.data[0]!, score: 0.5 }] };
      },
    } as unknown as EmbeddingAdapter;

    await expect(mmr(0.5, mixed).retrieve(QUERY)).rejects.toThrow('dimension mismatch: 2 vs 3');
  });
});

describe('hybrid retriever', () => {
  it('weighs keyword hits against vector hits', async () => {
    const chunks = ['far', 'best'];
    const ranked = async (weights: { bm25: number; vector: number }) => {
      store = new InMemoryEmbeddingAdapter();
      await add(...chunks);
      const hybridSearch = new HybridSearch({
        embeddingAdapter: store,
        embeddingService: { ...service, embed: async () => VECTORS.best! },
        keywordAdapter: store,
      });
      return ids(
        await createRetriever({ strategy: 'hybrid', hybridSearch, weights }).retrieve('far', {
          threshold: 0.1,
        })
      );
    };

    expect((await ranked({ bm25: 0.9, vector: 0.1 }))[0]).toBe('far');
    expect((await ranked({ bm25: 0.1, vector: 0.9 }))[0]).toBe('best');
  });
});

describe('multi-query retriever', () => {
  const hits: Record<string, [string, number][]> = {
    q: [],
    'variant 1': [
      ['a', 0.5],
      ['b', 0.8],
    ],
    'variant 2': [
      ['a', 0.95],
      ['c', 0.85],
    ],
    'variant 3': [
      ['d', 0.7],
      ['b', 0.75],
    ],
  };

  function setup(variants: unknown[] = ['variant 1', 'variant 2', 'variant 3']) {
    const searched: [string, Partial<RetrievalConfig> | undefined][] = [];
    const expanded: string[] = [];
    const retriever = (options: { topK?: number; threshold?: number; maxQueries?: number } = {}) =>
      createRetriever({
        strategy: 'multi-query',
        baseRetriever: {
          retrieve: async (query, config) => {
            searched.push([query, config]);
            if (query === 'down') throw new Error('store down');
            return (hits[query] ?? []).map(([chunkId, score]) => ({
              chunkId,
              documentId: 'doc',
              content: chunkId,
              score,
            }));
          },
        },
        expandQuery: async (query) => {
          expanded.push(query);
          return variants as string[];
        },
        ...options,
      });
    return { retriever, searched, expanded };
  }

  it('merges the hits of the query and its variants, best score of each chunk first', async () => {
    const { retriever, searched, expanded } = setup();

    const results = await retriever().retrieve('q', { threshold: 0.4 });

    expect(expanded).toEqual(['q']);
    expect(searched).toEqual(
      ['q', 'variant 1', 'variant 2', 'variant 3'].map((query) => [query, { threshold: 0.4 }])
    );
    expect(results.map((result) => [result.chunkId, result.score])).toEqual([
      ['a', 0.95],
      ['c', 0.85],
      ['b', 0.8],
      ['d', 0.7],
    ]);
  });

  it('caps the merged results by topK', async () => {
    const { retriever } = setup();
    expect(ids(await retriever({ topK: 3 }).retrieve('q'))).toEqual(['a', 'c', 'b']);
    expect(ids(await retriever({ topK: 3 }).retrieve('q', { topK: 1 }))).toEqual(['a']);
  });

  it('forwards default threshold unless the call sets one, and adds nothing when neither does', async () => {
    const withDefault = setup(['variant 1']);
    await withDefault.retriever({ threshold: 0.5 }).retrieve('q');
    expect(withDefault.searched).toEqual([
      ['q', { threshold: 0.5 }],
      ['variant 1', { threshold: 0.5 }],
    ]);

    const overridden = setup(['variant 1']);
    await overridden.retriever({ threshold: 0.5 }).retrieve('q', { topK: 2, threshold: 0.2 });
    expect(overridden.searched).toEqual([
      ['q', { topK: 2, threshold: 0.2 }],
      ['variant 1', { topK: 2, threshold: 0.2 }],
    ]);

    const zeroOverride = setup(['variant 1']);
    await zeroOverride.retriever({ threshold: 0.5 }).retrieve('q', { threshold: 0 });
    expect(zeroOverride.searched).toEqual([
      ['q', { threshold: 0 }],
      ['variant 1', { threshold: 0 }],
    ]);

    const noThreshold = setup(['variant 1']);
    await noThreshold.retriever().retrieve('q');
    expect(noThreshold.searched).toEqual([
      ['q', undefined],
      ['variant 1', undefined],
    ]);

    const callOptionsOnly = setup(['variant 1']);
    const callOptions = { topK: 2 };
    await callOptionsOnly.retriever().retrieve('q', callOptions);
    expect(callOptionsOnly.searched).toEqual([
      ['q', callOptions],
      ['variant 1', callOptions],
    ]);
  });

  it('answers with the variants that worked when some fail', async () => {
    const { retriever } = setup(['down', 'variant 3']);
    expect(ids(await retriever().retrieve('q'))).toEqual(['b', 'd']);
  });

  it('skips variants a model gave as something else than text', async () => {
    const { retriever, searched } = setup([null, 7, { query: 'x' }, 'variant 3']);
    await retriever().retrieve(' Q ');
    expect(searched.map(([query]) => query)).toEqual([' Q ', 'variant 3']);
  });
});
