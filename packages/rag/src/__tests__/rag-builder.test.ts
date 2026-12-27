import { describe, it, expect } from 'vitest';
import { InMemoryEmbeddingAdapter } from '@cogitator-ai/memory';
import type { DocumentLoader, EmbeddingService } from '@cogitator-ai/types';
import { RAGPipelineBuilder } from '../rag-builder';

const loader: DocumentLoader = {
  supportedTypes: ['text'],
  load: async (source) => [
    { id: 'd1', content: 'cats purr. dogs bark.', source, sourceType: 'text' },
  ],
};
const embeddingService: EmbeddingService = {
  dimensions: 2,
  model: 'topics',
  embed: async (text) => (text.includes('cats') ? [1, 0] : [0, 1]),
  embedBatch: async (texts) => texts.map((text) => (text.includes('cats') ? [1, 0] : [0, 1])),
};

describe('RAGPipelineBuilder', () => {
  it.each(['fixed', 'recursive', 'semantic'] as const)(
    'builds a working pipeline from the %s chunking config alone',
    async (strategy) => {
      const pipeline = new RAGPipelineBuilder()
        .withLoader(loader)
        .withEmbeddingService(embeddingService)
        .withEmbeddingAdapter(new InMemoryEmbeddingAdapter())
        .withConfig({ chunking: { strategy, chunkSize: 10 }, retrieval: { topK: 1 } })
        .build();

      await pipeline.ingest('pets');
      const results = await pipeline.query('cats');

      expect(results.map((result) => result.content)).toEqual(['cats purr.']);
    }
  );

  it('uses the chunker and retriever it was given instead of its own', async () => {
    const stored = new InMemoryEmbeddingAdapter();
    const pipeline = new RAGPipelineBuilder()
      .withLoader(loader)
      .withChunker({
        chunk: (content, documentId) => [
          { id: 'whole', documentId, content, startOffset: 0, endOffset: content.length, order: 0 },
        ],
      })
      .withEmbeddingService(embeddingService)
      .withEmbeddingAdapter(stored)
      .withRetriever({
        retrieve: async (query) => [{ chunkId: 'c', documentId: 'd', content: query, score: 1 }],
      })
      .withConfig({ chunking: { strategy: 'fixed', chunkSize: 5 } })
      .build();

    await pipeline.ingest('pets');

    expect(stored.size).toBe(1);
    expect(await pipeline.query('mine')).toMatchObject([{ content: 'mine' }]);
  });

  it.each([
    ['loader', /loader is required/],
    ['embeddingService', /embeddingService is required/],
    ['embeddingAdapter', /embeddingAdapter is required/],
    ['config', /config is required/],
  ])('refuses to build without %s', (missing, message) => {
    const builder = new RAGPipelineBuilder();
    if (missing !== 'loader') builder.withLoader(loader);
    if (missing !== 'embeddingService') builder.withEmbeddingService(embeddingService);
    if (missing !== 'embeddingAdapter')
      builder.withEmbeddingAdapter(new InMemoryEmbeddingAdapter());
    if (missing !== 'config') {
      builder.withConfig({ chunking: { strategy: 'fixed', chunkSize: 10 } });
    }
    expect(() => builder.build()).toThrow(message);
  });
});
