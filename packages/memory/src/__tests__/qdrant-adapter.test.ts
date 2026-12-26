import { describe, it, expect, expectTypeOf, beforeEach, vi } from 'vitest';
import type { QdrantClient as RealQdrantClient, Schemas } from '@qdrant/js-client-rest';
import type { MemoryResult } from '@cogitator-ai/types';
import { QdrantAdapter } from '../adapters/qdrant';
import { createEmbeddingAdapter } from '../adapters/index';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type ClientSurface = Pick<
  RealQdrantClient,
  | 'getCollections'
  | 'createCollection'
  | 'upsert'
  | 'query'
  | 'delete'
  | 'scroll'
  | 'createPayloadIndex'
>;

const updated: Schemas['UpdateResult'] = { operation_id: 1, status: 'completed' };

const mockClient = {
  getCollections: vi.fn<ClientSurface['getCollections']>(),
  createCollection: vi.fn<ClientSurface['createCollection']>().mockResolvedValue(true),
  upsert: vi.fn<ClientSurface['upsert']>().mockResolvedValue(updated),
  query: vi.fn<ClientSurface['query']>(),
  delete: vi.fn<ClientSurface['delete']>().mockResolvedValue(updated),
  scroll: vi.fn<ClientSurface['scroll']>(),
  createPayloadIndex: vi.fn<ClientSurface['createPayloadIndex']>().mockResolvedValue(updated),
} satisfies ClientSurface;

const clientOptions: unknown[] = [];

vi.mock('@qdrant/js-client-rest', () => {
  class QdrantClient {
    constructor(options: unknown) {
      clientOptions.push(options);
      return mockClient;
    }
  }
  return { QdrantClient };
});

function upsertedPoints(): Schemas['PointStruct'][] {
  return mockClient.upsert.mock.calls.flatMap(([, operation]) =>
    'points' in operation ? operation.points : []
  );
}

function scored(
  id: string,
  score: number,
  payload: Record<string, unknown> | null
): Schemas['ScoredPoint'] {
  return { id, version: 1, score, payload };
}

describe('the mocked Qdrant client', () => {
  it('only stubs methods the real @qdrant/js-client-rest client has', async () => {
    const real =
      await vi.importActual<typeof import('@qdrant/js-client-rest')>('@qdrant/js-client-rest');
    const prototype = real.QdrantClient.prototype as unknown as Record<string, unknown>;
    for (const method of Object.keys(mockClient)) {
      expect(typeof prototype[method], `QdrantClient.${method}`).toBe('function');
    }
  });
});

describe('createEmbeddingAdapter', () => {
  it('returns an adapter typed with the connect and disconnect it must be called with', async () => {
    mockClient.getCollections.mockResolvedValue({ collections: [] });
    const adapter = await createEmbeddingAdapter({ provider: 'qdrant', dimensions: 8 });

    expectTypeOf(adapter.connect).returns.toEqualTypeOf<Promise<MemoryResult<void>>>();
    expectTypeOf(adapter.disconnect).returns.toEqualTypeOf<Promise<MemoryResult<void>>>();
    expect(await adapter.connect()).toEqual({ success: true, data: undefined });
    expect(await adapter.disconnect()).toEqual({ success: true, data: undefined });
  });
});

describe('QdrantAdapter', () => {
  let adapter: QdrantAdapter;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockClient.getCollections.mockResolvedValue({
      collections: [{ name: 'other' }, { name: 'docs' }],
    });
    mockClient.query.mockResolvedValue({ points: [] });
    adapter = new QdrantAdapter({ provider: 'qdrant', collection: 'docs', dimensions: 2 });
    await adapter.connect();
  });

  const embedding = () => ({
    sourceId: 'entry_1',
    sourceType: 'message' as const,
    vector: [0.1, 0.2],
    content: 'First',
    metadata: { threadId: 't' },
  });

  describe('connect', () => {
    it('makes a missing collection for the vector size, with the fields it filters by indexed', async () => {
      const fresh = new QdrantAdapter({ provider: 'qdrant', apiKey: 'k', dimensions: 768 });
      mockClient.createPayloadIndex.mockClear();

      expect((await fresh.connect()).success).toBe(true);

      expect(clientOptions.at(-1)).toEqual({ url: 'http://localhost:6333', apiKey: 'k' });
      expect(mockClient.createCollection.mock.calls).toEqual([
        ['cogitator', { vectors: { size: 768, distance: 'Cosine' } }],
      ]);
      expect(mockClient.createPayloadIndex.mock.calls.map(([, index]) => index.field_name)).toEqual(
        ['sourceId', 'sourceType', 'metadata.threadId']
      );
    });

    it('leaves an existing collection as it is', () => {
      expect(mockClient.createCollection).not.toHaveBeenCalled();
    });

    it('connects without payload indexes it may not create, with a warning', async () => {
      mockClient.createPayloadIndex.mockRejectedValueOnce(new Error('forbidden'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const result = await new QdrantAdapter({ provider: 'qdrant', dimensions: 8 }).connect();

      expect(result.success).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('sourceId'), 'forbidden');
      warn.mockRestore();
    });

    it('stays disconnected when the collection cannot be made', async () => {
      const fresh = new QdrantAdapter({ provider: 'qdrant', dimensions: 8 });
      mockClient.createCollection.mockRejectedValueOnce(new Error('Insufficient permissions'));

      expect(await fresh.connect()).toEqual({ success: false, error: 'Insufficient permissions' });
      expect(await fresh.search({ vector: [1] })).toEqual({
        success: false,
        error: 'Not connected',
      });
    });
  });

  describe('points', () => {
    it('stores an embedding under a UUID that Qdrant accepts, and deletes the same point', async () => {
      const added = [
        await adapter.addEmbedding(embedding()),
        await adapter.addEmbedding(embedding()),
      ].map((result) => {
        if (!result.success) throw new Error(result.error);
        return result.data;
      });
      await adapter.deleteEmbedding(added[1]!.id);
      await adapter.deleteBySource('entry_1');

      const points = upsertedPoints();
      expect(points.map((point) => point.payload)).toEqual(
        added.map(({ id, createdAt }) => ({
          embeddingId: id,
          sourceId: 'entry_1',
          sourceType: 'message',
          content: 'First',
          createdAt: createdAt.toISOString(),
          metadata: { threadId: 't' },
        }))
      );
      expect(new Set(points.map(({ id }) => id)).size).toBe(2);
      for (const { id } of points) expect(id).toMatch(UUID_PATTERN);
      expect(mockClient.delete.mock.calls).toEqual([
        ['docs', { wait: true, points: [points[1]?.id] }],
        [
          'docs',
          { wait: true, filter: { must: [{ key: 'sourceId', match: { value: 'entry_1' } }] } },
        ],
      ]);
    });

    it('replaces a source with one point whose id is the same in every process', async () => {
      const other = new QdrantAdapter({ provider: 'qdrant', collection: 'docs', dimensions: 2 });
      await other.connect();

      await adapter.replaceBySource(embedding());
      await other.replaceBySource({ ...embedding(), content: 'Second' });
      await adapter.replaceBySource({ ...embedding(), sourceId: 'entry_2' });

      const [first, second, unrelated] = upsertedPoints();
      expect(first?.id).toMatch(UUID_PATTERN);
      expect(second?.id).toBe(first?.id);
      expect(second?.payload).toMatchObject({ content: 'Second', sourceId: 'entry_1' });
      expect(unrelated?.id).not.toBe(first?.id);
      expect(mockClient.delete.mock.calls[0]).toEqual([
        'docs',
        {
          wait: true,
          filter: {
            must: [{ key: 'sourceId', match: { value: 'entry_1' } }],
            must_not: [{ has_id: [first?.id] }],
          },
        },
      ]);
    });

    it('deletes nothing of a source whose new point could not be written', async () => {
      mockClient.upsert.mockRejectedValueOnce(new Error('disk full'));

      expect(await adapter.replaceBySource(embedding())).toEqual({
        success: false,
        error: 'disk full',
      });
      expect(mockClient.delete).not.toHaveBeenCalled();
    });

    it('reads the points of sources with their vectors, page by page', async () => {
      const point = (id: string, sourceId: string): Schemas['Record'] => ({
        id,
        payload: {
          embeddingId: `emb_${id}`,
          sourceId,
          sourceType: 'message',
          content: sourceId,
          createdAt: new Date(0).toISOString(),
          metadata: { threadId: 't' },
        },
        vector: [0.5, 0.25],
      });
      mockClient.scroll
        .mockResolvedValueOnce({ points: [point('p1', 'e1')], next_page_offset: 0 })
        .mockResolvedValueOnce({ points: [point('p2', 'e2')], next_page_offset: null });

      const result = await adapter.getBySources(['e1', 'e2']);

      expect(result.success && result.data.map((e) => [e.id, e.sourceId, e.vector])).toEqual([
        ['emb_p1', 'e1', [0.5, 0.25]],
        ['emb_p2', 'e2', [0.5, 0.25]],
      ]);
      const page = {
        filter: { must: [{ key: 'sourceId', match: { any: ['e1', 'e2'] } }] },
        limit: 256,
        with_payload: true,
        with_vector: true,
      };
      expect(mockClient.scroll.mock.calls).toEqual([
        ['docs', page],
        ['docs', { ...page, offset: 0 }],
      ]);
    });

    it('asks for nothing when there are no sources', async () => {
      expect(await adapter.getBySources([])).toEqual({ success: true, data: [] });
      expect(mockClient.scroll).not.toHaveBeenCalled();
    });

    it('maps a point without payload instead of failing the whole search', async () => {
      mockClient.query.mockResolvedValueOnce({ points: [scored('emb_1', 0.5, null)] });

      const result = await adapter.search({ vector: [0.1] });

      expect(result.success && result.data).toEqual([
        expect.objectContaining({ id: 'emb_1', score: 0.5, metadata: {}, vector: [] }),
      ]);
    });
  });

  describe('filters', () => {
    it('searches only what every filter lets through, a user also what belongs to no one', async () => {
      await adapter.search({
        vector: [0.1],
        limit: 3,
        threshold: 0.8,
        filter: {
          sourceTypes: ['fact', 'document'],
          agentId: 'a',
          threadId: 't',
          userId: 'alice',
          metadata: { namespace: 'docs', page: 2 },
        },
      });

      expect(mockClient.query.mock.calls).toEqual([
        [
          'docs',
          {
            query: [0.1],
            limit: 3,
            score_threshold: 0.8,
            with_payload: true,
            filter: {
              must: [
                { key: 'sourceType', match: { any: ['fact', 'document'] } },
                { key: 'metadata.threadId', match: { value: 't' } },
                { key: 'metadata.agentId', match: { value: 'a' } },
                {
                  should: [
                    { key: 'metadata.userId', match: { value: 'alice' } },
                    { is_empty: { key: 'metadata.userId' } },
                  ],
                },
                { key: 'metadata.namespace', match: { value: 'docs' } },
                { key: 'metadata.page', match: { value: 2 } },
              ],
            },
          },
        ],
      ]);
    });

    it('finds nothing for an empty list of source types, and everything without a filter', async () => {
      await adapter.search({ vector: [0.1], filter: { sourceTypes: [] } });
      await adapter.search({ vector: [0.1], filter: {} });

      expect(mockClient.query.mock.calls.map(([, query]) => query.filter)).toEqual([
        { must: [{ key: 'sourceType', match: { any: ['__no_source_type__'] } }] },
        undefined,
      ]);
    });

    it('deletes only what a filter matches, and refuses one without conditions', async () => {
      const refused = await adapter.deleteByFilter({ metadata: {} });
      expect(refused.success).toBe(false);
      expect(mockClient.delete).not.toHaveBeenCalled();

      await adapter.deleteByFilter({ sourceType: 'document', metadata: { source: '/a.md' } });
      expect(mockClient.delete.mock.calls).toEqual([
        [
          'docs',
          {
            wait: true,
            filter: {
              must: [
                { key: 'sourceType', match: { value: 'document' } },
                { key: 'metadata.source', match: { value: '/a.md' } },
              ],
            },
          },
        ],
      ]);
    });
  });

  it.each<[string, () => Promise<MemoryResult<unknown>>]>([
    ['addEmbedding', () => adapter.addEmbedding(embedding())],
    ['replaceBySource', () => adapter.replaceBySource(embedding())],
    ['search', () => adapter.search({ vector: [1] })],
    ['getBySources', () => adapter.getBySources(['s'])],
    ['deleteEmbedding', () => adapter.deleteEmbedding('e')],
    ['deleteBySource', () => adapter.deleteBySource('s')],
    ['deleteByFilter', () => adapter.deleteByFilter({ sourceType: 'fact' })],
  ])('%s says why it failed instead of throwing', async (_name, call) => {
    const lost = new Error('fetch failed');
    for (const method of ['upsert', 'query', 'scroll', 'delete'] as const) {
      mockClient[method].mockRejectedValueOnce(lost);
    }

    expect(await call()).toEqual({ success: false, error: 'fetch failed' });

    for (const method of ['upsert', 'query', 'scroll', 'delete'] as const) {
      mockClient[method].mockReset();
    }
    await adapter.disconnect();
    expect(await call()).toEqual({ success: false, error: 'Not connected' });
  });

  it('refuses a search without a vector', async () => {
    expect((await adapter.search({})).success).toBe(false);
    expect(mockClient.query).not.toHaveBeenCalled();
  });
});
