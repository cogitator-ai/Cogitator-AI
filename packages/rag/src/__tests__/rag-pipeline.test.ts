import { describe, it, expect, beforeEach } from 'vitest';
import { InMemoryEmbeddingAdapter } from '@cogitator-ai/memory';
import type {
  EmbeddingAdapter,
  EmbeddingService,
  RAGDocument,
  Reranker,
  RetrievalResult,
} from '@cogitator-ai/types';
import { RAGPipelineBuilder } from '../rag-builder';
import type { RAGPipelineConfigInput } from '../schema';

const doc = (id: string, content: string): RAGDocument => ({
  id,
  content,
  source: `/data/${id}.txt`,
  sourceType: 'text',
});

const contents = (results: RetrievalResult[]) => results.map((result) => result.content);

let store: InMemoryEmbeddingAdapter;
let documents: RAGDocument[];
let embedBatch: EmbeddingService['embedBatch'];

const vectorOf = (text: string) => [text.includes('cat') ? 1 : 0.1, text.includes('dog') ? 1 : 0.1];

beforeEach(() => {
  store = new InMemoryEmbeddingAdapter();
  documents = [doc('pets', 'cat one'), doc('dogs', 'dog two')];
  embedBatch = async (texts) => {
    if (texts.length === 0) throw new Error('input must not be empty');
    return texts.map(vectorOf);
  };
});

function build(
  config: Partial<RAGPipelineConfigInput> = {},
  options: { reranker?: Reranker; adapter?: EmbeddingAdapter } = {}
) {
  const builder = new RAGPipelineBuilder()
    .withLoader({ supportedTypes: ['text'], load: async () => documents })
    .withEmbeddingService({
      dimensions: 2,
      model: 'pets',
      embed: async (text) => vectorOf(text),
      embedBatch: (texts) => embedBatch(texts),
    })
    .withEmbeddingAdapter(options.adapter ?? store)
    .withConfig({ chunking: { strategy: 'fixed', chunkSize: 100 }, ...config });
  if (options.reranker) builder.withReranker(options.reranker);
  return builder.build();
}

/** The in-memory store with some methods replaced, or taken away with `undefined` */
function storeWith(changes: Partial<Record<keyof EmbeddingAdapter, unknown>>): EmbeddingAdapter {
  return new Proxy(store, {
    get(target, property) {
      if (property in changes) return changes[property as keyof EmbeddingAdapter];
      const value: unknown = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('RAGPipeline ingest', () => {
  it('counts the documents, chunks and queries it handled', async () => {
    documents = [doc('pets', 'cat '.repeat(50)), doc('empty', ' '), doc('dogs', 'dog two')];
    const pipeline = build();

    expect(await pipeline.ingest('/data')).toEqual({ documents: 3, chunks: 3, unchanged: 0 });
    await pipeline.query('cat');
    await pipeline.query('dog');

    expect(pipeline.getStats()).toEqual({
      documentsIngested: 3,
      chunksStored: 3,
      queriesProcessed: 2,
    });
  });

  it.each([
    ['fails', () => Promise.reject(new Error('rate limited')), 'rate limited'],
    ['returns too few vectors', () => Promise.resolve([]), 'Embedding count mismatch'],
  ])(
    'keeps the stored version of a source when embedding it again %s',
    async (_case, fail, message) => {
      const pipeline = build();
      await pipeline.ingest('/data');

      documents = [doc('pets', 'cat three'), doc('dogs', 'dog two')];
      embedBatch = fail;
      await expect(pipeline.ingest('/data')).rejects.toThrow(message);

      expect(contents(await pipeline.query('cat'))).toEqual(['cat one', 'dog two']);
    }
  );

  it('fails when the store cannot tell what it holds, before embedding anything', async () => {
    const texts: string[] = [];
    embedBatch = async (batch) => {
      texts.push(...batch);
      return batch.map(vectorOf);
    };
    const adapter = storeWith({
      getBySources: async () => ({ success: false, error: 'store down' }),
    });

    await expect(build({}, { adapter }).ingest('/data')).rejects.toThrow('store down');
    expect(texts).toEqual([]);
  });
});

describe('RAGPipeline removeSource', () => {
  it('fails when the store refuses or cannot delete, instead of leaving the text silently', async () => {
    await build().ingest('/data');
    const refusing = storeWith({
      deleteByFilter: async () => ({ success: false, error: 'read only' }),
    });
    const unable = storeWith({ deleteByFilter: undefined });

    await expect(build({}, { adapter: refusing }).removeSource('/data/pets.txt')).rejects.toThrow(
      'read only'
    );
    await expect(build({}, { adapter: unable }).removeSource('/data/pets.txt')).rejects.toThrow(
      'needs an embedding store with deleteByFilter'
    );
  });
});

describe('RAGPipeline query', () => {
  const reversing: Reranker = {
    rerank: async (query, results, topN) =>
      [...results]
        .reverse()
        .map((result) => ({ ...result, content: `${query}: ${result.content}` }))
        .slice(0, topN),
  };

  it('reranks the results only when enabled, up to topN', async () => {
    const plain = build({}, { reranker: reversing });
    const reranked = build({ reranking: { enabled: true, topN: 1 } }, { reranker: reversing });
    await plain.ingest('/data');

    expect(contents(await plain.query('cat'))).toEqual(['cat one', 'dog two']);
    expect(contents(await reranked.query('cat'))).toEqual(['cat: dog two']);
    expect(contents(await build({ reranking: { enabled: true } }).query('cat'))).toEqual([
      'cat one',
      'dog two',
    ]);
  });

  it('narrows the search by a metadata filter within its namespace', async () => {
    const docs = build({ namespace: 'docs' });
    const wiki = build({ namespace: 'wiki' });
    await docs.ingest('/data');
    documents = [doc('pets', 'cat of the wiki')];
    await wiki.ingest('/data');

    const filter = { metadata: { documentId: 'pets', namespace: 'docs' } };

    expect(contents(await docs.query('cat', { filter }))).toEqual(['cat one']);
    expect(contents(await wiki.query('cat', { filter }))).toEqual(['cat of the wiki']);
  });
});
