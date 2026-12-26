import { describe, it, expect } from 'vitest';
import type { MemoryResult } from '@cogitator-ai/types';
import { InMemoryEmbeddingAdapter } from '../adapters/memory-embedding';

async function seeded(): Promise<InMemoryEmbeddingAdapter> {
  const store = new InMemoryEmbeddingAdapter();
  await store.addEmbedding({
    sourceId: 'c1',
    sourceType: 'document',
    vector: [1, 0],
    content: 'cats chapter one',
    metadata: { source: '/a.md', namespace: 'docs' },
  });
  await store.addEmbedding({
    sourceId: 'c2',
    sourceType: 'document',
    vector: [1, 0],
    content: 'cats chapter two',
    metadata: { source: '/b.md', namespace: 'docs' },
  });
  await store.addEmbedding({
    sourceId: 'f1',
    sourceType: 'fact',
    vector: [1, 0],
    content: 'cats are private',
    metadata: { source: '/a.md', userId: 'alice' },
  });
  return store;
}

const sources = (result: MemoryResult<{ sourceId: string }[]>) =>
  result.success ? result.data.map((e) => e.sourceId) : result.error;

describe('InMemoryEmbeddingAdapter', () => {
  it('finds nothing of a deleted embedding by words', async () => {
    const store = await seeded();

    await store.deleteByFilter({ sourceType: 'document', metadata: { source: '/a.md' } });

    expect(sources(await store.keywordSearch({ query: 'chapter' }))).toEqual(['c2']);
    expect(sources(await store.search({ vector: [1, 0] }))).toEqual(['c2', 'f1']);
  });

  it('refuses a delete filter without conditions', async () => {
    const store = await seeded();

    expect((await store.deleteByFilter({ metadata: {} })).success).toBe(false);
    expect(store.size).toBe(3);
  });

  it('keeps a keyword search to the filter and the limit', async () => {
    const store = await seeded();

    expect(
      sources(await store.keywordSearch({ query: 'cats', filter: { userId: 'bob' } }))
    ).toEqual(['c1', 'c2']);
    expect(
      sources(await store.keywordSearch({ query: 'cats', filter: { userId: 'bob' }, limit: 1 }))
    ).toEqual(['c1']);
  });

  it('finds the words of a user below many better matches of others', async () => {
    const store = new InMemoryEmbeddingAdapter();
    const add = (sourceId: string, content: string, userId: string) =>
      store.addEmbedding({
        sourceId,
        sourceType: 'fact',
        vector: [1],
        content,
        metadata: { userId },
      });
    for (let i = 0; i < 30; i++) await add(`other${i}`, 'parcel', 'bob');
    await add('mine', 'the parcel went to Porto by train', 'ana');

    expect(
      sources(await store.keywordSearch({ query: 'parcel', limit: 5, filter: { userId: 'ana' } }))
    ).toEqual(['mine']);
  });

  it('scores by the angle between vectors, whatever their length', async () => {
    const store = new InMemoryEmbeddingAdapter();
    const vectors = { long: [30, 40], zero: [0, 0], otherSize: [3, 4, 0] };
    for (const [sourceId, vector] of Object.entries(vectors)) {
      await store.addEmbedding({ sourceId, sourceType: 'document', vector, content: sourceId });
    }

    const found = await store.search({ vector: [0.3, 0.4], threshold: 0 });

    expect(found.success && found.data.map((e) => [e.sourceId, e.score])).toEqual([
      ['long', expect.closeTo(1, 10)],
      ['zero', 0],
      ['otherSize', 0],
    ]);
  });

  it('refuses a search without a vector', async () => {
    const store = await seeded();

    expect((await store.search({ query: 'cats' })).success).toBe(false);
  });

  it('starts over after a clear', async () => {
    const store = await seeded();
    store.clear();

    expect(store.size).toBe(0);
    expect(sources(await store.search({ vector: [1, 0], threshold: 0 }))).toEqual([]);
    expect(sources(await store.keywordSearch({ query: 'cats' }))).toEqual([]);
  });
});
