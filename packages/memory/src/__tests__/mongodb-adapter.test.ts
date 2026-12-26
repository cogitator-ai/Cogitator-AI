import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type {
  Collection,
  CreateIndexesOptions,
  Document,
  Filter,
  FindCursor,
  FindOneAndUpdateOptions,
  IndexSpecification,
  MongoClient as DriverClient,
  MongoClientOptions,
  WithId,
} from 'mongodb';
import { MongoDBAdapter } from '../adapters/mongodb';
import type { MemoryEntity, MemoryFileVersion, MemoryItem } from '@cogitator-ai/types';
import { MEMORY_FILE_CONFLICT } from '@cogitator-ai/types';

interface StoredDoc extends Document {
  _id: string;
}

type CursorSurface = Pick<
  FindCursor<WithId<StoredDoc>>,
  'sort' | 'limit' | 'batchSize' | 'toArray' | 'next' | 'close'
>;
type CollectionSurface = Pick<
  Collection<StoredDoc>,
  'insertOne' | 'updateOne' | 'updateMany' | 'deleteOne' | 'deleteMany' | 'bulkWrite' | 'replaceOne'
> & {
  countDocuments(filter: Filter<StoredDoc>): Promise<number>;
  createIndex(indexSpec: IndexSpecification, options?: CreateIndexesOptions): Promise<string>;
  findOne(filter: Filter<StoredDoc>): Promise<WithId<StoredDoc> | null>;
  find(filter: Filter<StoredDoc>, options?: Document): CursorSurface;
  findOneAndUpdate(
    filter: Filter<StoredDoc>,
    update: Document | Document[],
    options: FindOneAndUpdateOptions
  ): Promise<WithId<StoredDoc> | null>;
};
type ClientSurface = Pick<DriverClient, 'connect' | 'close'> & {
  db(name?: string): {
    collection(name: string): CollectionSurface;
    command?(cmd: Document): Promise<Document>;
  };
};

const deleted = { acknowledged: true, deletedCount: 1 };

const mockCollection = {
  countDocuments: vi.fn<CollectionSurface['countDocuments']>().mockResolvedValue(1),
  createIndex: vi.fn<CollectionSurface['createIndex']>().mockResolvedValue('index_name'),
  insertOne: vi
    .fn<CollectionSurface['insertOne']>()
    .mockResolvedValue({ acknowledged: true, insertedId: 'test-id' }),
  findOne: vi.fn<CollectionSurface['findOne']>(),
  find: vi.fn<CollectionSurface['find']>(),
  findOneAndUpdate: vi
    .fn<CollectionSurface['findOneAndUpdate']>()
    .mockResolvedValue({ _id: 'thread_123', entrySeq: 0 } as WithId<StoredDoc>),
  updateOne: vi.fn<CollectionSurface['updateOne']>().mockResolvedValue({
    acknowledged: true,
    matchedCount: 1,
    modifiedCount: 1,
    upsertedCount: 0,
    upsertedId: null,
  }),
  updateMany: vi.fn<CollectionSurface['updateMany']>().mockResolvedValue({
    acknowledged: true,
    matchedCount: 0,
    modifiedCount: 0,
    upsertedCount: 0,
    upsertedId: null,
  }),
  deleteOne: vi.fn<CollectionSurface['deleteOne']>().mockResolvedValue(deleted),
  deleteMany: vi
    .fn<CollectionSurface['deleteMany']>()
    .mockResolvedValue({ ...deleted, deletedCount: 5 }),
  bulkWrite: vi.fn<CollectionSurface['bulkWrite']>(),
  replaceOne: vi.fn<CollectionSurface['replaceOne']>().mockResolvedValue({
    acknowledged: true,
    matchedCount: 1,
    modifiedCount: 1,
    upsertedCount: 0,
    upsertedId: null,
  }),
} satisfies CollectionSurface;

const mockDb = {
  collection: vi.fn<(name: string) => CollectionSurface>().mockReturnValue(mockCollection),
  command: vi.fn().mockResolvedValue({ ok: 1 }),
} satisfies ReturnType<ClientSurface['db']>;

const mockClient = {
  connect: vi.fn<ClientSurface['connect']>(function (this: DriverClient) {
    return Promise.resolve(this);
  }),
  close: vi.fn<ClientSurface['close']>().mockResolvedValue(undefined),
  db: vi.fn<ClientSurface['db']>().mockReturnValue(mockDb),
} satisfies ClientSurface;

function cursorOver(docs: WithId<StoredDoc>[]) {
  let position = 0;
  return {
    sort: vi.fn<CursorSurface['sort']>().mockReturnThis(),
    limit: vi.fn<CursorSurface['limit']>().mockReturnThis(),
    batchSize: vi.fn<CursorSurface['batchSize']>().mockReturnThis(),
    toArray: vi.fn<CursorSurface['toArray']>().mockResolvedValue(docs),
    next: vi.fn<CursorSurface['next']>(async () => docs[position++] ?? null),
    close: vi.fn<CursorSurface['close']>().mockResolvedValue(undefined),
  } satisfies CursorSurface;
}

function failingCursor(error: Error) {
  const cursor = cursorOver([]);
  cursor.toArray.mockRejectedValue(error);
  cursor.next.mockRejectedValue(error);
  return cursor;
}

const clientOptions: Array<MongoClientOptions | undefined> = [];
const { BSON } = await vi.importActual<typeof import('mongodb')>('mongodb');

vi.mock('mongodb', () => {
  class MongoClient {
    constructor(_uri: string, options?: MongoClientOptions) {
      clientOptions.push(options);
    }
    connect = mockClient.connect;
    close = mockClient.close;
    db = mockClient.db;
  }
  return { MongoClient };
});

describe('the mocked mongodb driver', () => {
  it('only stubs methods the real mongodb driver has', async () => {
    const real = await vi.importActual<typeof import('mongodb')>('mongodb');
    const prototypes: [string, object, object][] = [
      ['MongoClient', real.MongoClient.prototype, mockClient],
      ['Db', real.Db.prototype, mockDb],
      ['Collection', real.Collection.prototype, mockCollection],
      ['FindCursor', real.FindCursor.prototype, cursorOver([])],
    ];
    for (const [name, prototype, mock] of prototypes) {
      for (const method of Object.keys(mock)) {
        expect(typeof Reflect.get(prototype, method), `${name}.${method}`).toBe('function');
      }
    }
  });
});

describe('MongoDBAdapter', () => {
  let adapter: MongoDBAdapter;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockCollection.findOne.mockReset();
    mockCollection.findOneAndUpdate.mockReset();
    mockCollection.updateOne.mockReset();
    mockCollection.updateOne.mockResolvedValue({
      acknowledged: true,
      matchedCount: 1,
      modifiedCount: 1,
      upsertedCount: 0,
      upsertedId: null,
    });
    mockCollection.find.mockReturnValue(cursorOver([]));
    mockCollection.findOne.mockResolvedValue(null);
    mockCollection.findOneAndUpdate.mockResolvedValue({ _id: 'thread_123', entrySeq: 1 });

    adapter = new MongoDBAdapter({
      provider: 'mongodb',
      uri: 'mongodb://localhost:27017',
      database: 'testdb',
    });
    await adapter.connect();
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  it('keeps its data where earlier versions did when no name is given', async () => {
    const plain = new MongoDBAdapter({ provider: 'mongodb', uri: 'mongodb://localhost:27017' });
    await plain.connect();
    await plain.getThread('t');

    expect(mockClient.db).toHaveBeenLastCalledWith('cogitator');
    expect(mockDb.collection).toHaveBeenLastCalledWith('memory_threads');
    await plain.disconnect();
  });

  describe('thread operations', () => {
    it('merges thread metadata in the database, in one atomic update', async () => {
      const now = new Date();
      mockCollection.findOneAndUpdate.mockResolvedValueOnce({
        _id: 'thread_123',
        agentId: 'agent1',
        metadata: { a: 1, b: 2 },
        createdAt: now,
        updatedAt: now,
        entrySeq: 4,
      });

      const result = await adapter.updateThread('thread_123', { b: 2, 'x.y': '$z' });

      expect(result).toEqual({
        success: true,
        data: {
          id: 'thread_123',
          agentId: 'agent1',
          metadata: { a: 1, b: 2 },
          createdAt: now,
          updatedAt: now,
        },
      });
      expect(mockCollection.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: 'thread_123' },
        [
          {
            $set: {
              metadata: {
                $mergeObjects: [
                  { $ifNull: ['$metadata', {}] },
                  { $literal: { b: 2, 'x.y': '$z' } },
                ],
              },
              updatedAt: { $literal: expect.any(Date) },
            },
          },
        ],
        { returnDocument: 'after' }
      );
    });

    it('deletes the thread, then its entries', async () => {
      const result = await adapter.deleteThread('thread_123');

      expect(result.success).toBe(true);
      expect(mockCollection.deleteOne).toHaveBeenCalledWith({ _id: 'thread_123' });
      expect(mockCollection.deleteMany).toHaveBeenCalledWith({ threadId: 'thread_123' });
      expect(mockCollection.deleteOne.mock.invocationCallOrder[0]).toBeLessThan(
        mockCollection.deleteMany.mock.invocationCallOrder[0] ?? 0
      );
    });
  });

  describe('entry operations', () => {
    const thread = {
      _id: 'thread_123',
      agentId: 'agent1',
      metadata: {},
      createdAt: new Date(0),
      updatedAt: new Date(0),
      chained: true,
    };

    beforeEach(() => {
      mockCollection.findOne.mockResolvedValue(thread);
    });

    /** The lease token the adapter took on the thread with its `n`th `findOneAndUpdate` */
    function leaseToken(n = 0): string {
      const update = mockCollection.findOneAndUpdate.mock.calls[n]?.[1];
      const token = Array.isArray(update) ? update[0]?.$set?.lease?.token?.$literal : undefined;
      if (typeof token !== 'string') throw new Error('No lease was taken');
      return token;
    }

    it('numbers the entries of a thread in the order they are added, under its write lease', async () => {
      mockCollection.findOneAndUpdate.mockResolvedValueOnce({
        ...thread,
        entrySeq: 7,
        activeLeafId: 'entry_before',
      });

      const result = await adapter.addEntry({
        threadId: 'thread_123',
        message: { role: 'user', content: 'Hello' },
        tokenCount: 1,
      });

      expect(result.success).toBe(true);
      const [filter, update, options] = mockCollection.findOneAndUpdate.mock.calls[0] ?? [];
      expect(filter).toEqual({
        _id: 'thread_123',
        $or: [{ lease: null }, { $expr: { $lt: ['$lease.until', '$$NOW'] } }],
      });
      expect(update).toEqual([
        {
          $set: {
            lease: { token: { $literal: leaseToken() }, until: { $add: ['$$NOW', 5000] } },
            entrySeq: { $add: [{ $ifNull: ['$entrySeq', 0] }, 1] },
          },
        },
      ]);
      expect(options).toEqual({ returnDocument: 'after' });
      const inserted = mockCollection.insertOne.mock.calls[0]?.[0];
      expect(inserted).toEqual(expect.objectContaining({ seq: 7, parentId: 'entry_before' }));
      expect(mockCollection.updateOne).toHaveBeenCalledWith(
        { _id: 'thread_123', 'lease.token': leaseToken() },
        { $set: { activeLeafId: inserted?._id }, $unset: { lease: '' } }
      );
      expect(mockCollection.insertOne.mock.invocationCallOrder[0]).toBeLessThan(
        mockCollection.updateOne.mock.invocationCallOrder[0]!
      );
    });

    it('starts a new root for parentId null, also when the thread has a leaf', async () => {
      mockCollection.findOneAndUpdate.mockResolvedValueOnce({
        ...thread,
        entrySeq: 2,
        activeLeafId: 'entry_leaf',
      });

      const result = await adapter.addEntry({
        threadId: 'thread_123',
        message: { role: 'user', content: 'root' },
        tokenCount: 1,
        parentId: null,
      });

      expect(result.success && result.data.parentId).toBeNull();
      expect(mockCollection.insertOne).toHaveBeenCalledWith(
        expect.objectContaining({ parentId: null })
      );
    });

    it('waits while another writer holds the lease, then adds', async () => {
      mockCollection.findOneAndUpdate
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...thread, entrySeq: 1 });

      const result = await adapter.addEntry({
        threadId: 'thread_123',
        message: { role: 'user', content: 'Hello' },
        tokenCount: 1,
      });

      expect(result.success).toBe(true);
      expect(mockCollection.findOneAndUpdate).toHaveBeenCalledTimes(2);
      expect(mockCollection.insertOne).toHaveBeenCalledTimes(1);
    });

    it('refuses an entry for a thread that does not exist', async () => {
      mockCollection.findOneAndUpdate.mockResolvedValueOnce(null);
      mockCollection.findOne.mockResolvedValue(null);

      const result = await adapter.addEntry({
        threadId: 'missing',
        message: { role: 'user', content: 'orphan' },
        tokenCount: 1,
      });

      expect(result).toEqual({ success: false, error: 'Thread not found: missing' });
      expect(mockCollection.insertOne).not.toHaveBeenCalled();
    });

    it('takes the entry back when the thread was deleted while it was added', async () => {
      mockCollection.findOneAndUpdate
        .mockResolvedValueOnce({ ...thread, entrySeq: 1 })
        .mockResolvedValueOnce(null);
      mockCollection.updateOne.mockResolvedValueOnce({
        acknowledged: true,
        matchedCount: 0,
        modifiedCount: 0,
        upsertedCount: 0,
        upsertedId: null,
      });
      mockCollection.findOne.mockResolvedValue(null);

      const result = await adapter.addEntry({
        threadId: 'thread_123',
        message: { role: 'user', content: 'late' },
        tokenCount: 1,
      });

      expect(result).toEqual({ success: false, error: 'Thread not found: thread_123' });
      const inserted = mockCollection.insertOne.mock.calls[0]?.[0];
      expect(mockCollection.deleteOne).toHaveBeenCalledWith({ _id: inserted?._id });
    });

    it('moves its entry under the leaf it finds after its lease was taken over', async () => {
      mockCollection.findOneAndUpdate
        .mockResolvedValueOnce({ ...thread, entrySeq: 1, activeLeafId: 'entry_a' })
        .mockResolvedValueOnce({ ...thread, entrySeq: 2, activeLeafId: 'entry_b' });
      mockCollection.updateOne.mockResolvedValueOnce({
        acknowledged: true,
        matchedCount: 0,
        modifiedCount: 0,
        upsertedCount: 0,
        upsertedId: null,
      });

      const result = await adapter.addEntry({
        threadId: 'thread_123',
        message: { role: 'user', content: 'Hello' },
        tokenCount: 1,
      });

      expect(result.success && [result.data.parentId, result.data.seq]).toEqual(['entry_b', 1]);
      const inserted = mockCollection.insertOne.mock.calls[0]?.[0];
      expect(mockCollection.insertOne).toHaveBeenCalledTimes(1);
      expect(mockCollection.updateOne).toHaveBeenCalledWith(
        { _id: inserted?._id },
        { $set: { parentId: 'entry_b' } }
      );
      expect(mockCollection.updateOne).toHaveBeenLastCalledWith(
        { _id: 'thread_123', 'lease.token': leaseToken(1) },
        { $set: { activeLeafId: inserted?._id }, $unset: { lease: '' } }
      );
    });

    /** The `removed` stage of the pipeline update `n` of the thread, as a delete records it */
    function recordedRemoval(n = 0): unknown {
      const update = mockCollection.updateOne.mock.calls[n]?.[1];
      return Array.isArray(update) ? update[0]?.$set : undefined;
    }

    it('records a delete on the thread, fenced by the lease, before it touches any entry', async () => {
      const entry = { _id: 'entry_123', threadId: 'thread_123', parentId: 'entry_parent' };
      mockCollection.findOne.mockResolvedValue(entry);
      mockCollection.findOneAndUpdate.mockResolvedValueOnce({
        ...thread,
        activeLeafId: 'entry_123',
      });

      const result = await adapter.deleteEntry('entry_123');

      expect(result.success).toBe(true);
      expect(mockCollection.updateOne.mock.calls[0]?.[0]).toEqual({
        _id: 'thread_123',
        'lease.token': leaseToken(),
      });
      expect(recordedRemoval()).toEqual({
        activeLeafId: { $literal: 'entry_parent' },
        removed: {
          $slice: [
            {
              $concatArrays: [
                { $ifNull: ['$removed', []] },
                [
                  {
                    id: { $literal: 'entry_123' },
                    parentId: { $literal: 'entry_parent' },
                    at: '$$NOW',
                  },
                ],
              ],
            },
            -1000,
          ],
        },
      });
      expect(mockCollection.bulkWrite).toHaveBeenCalledWith([
        {
          updateMany: {
            filter: { threadId: 'thread_123', parentId: 'entry_123' },
            update: { $set: { parentId: 'entry_parent' } },
          },
        },
      ]);
      expect(mockCollection.deleteMany).toHaveBeenCalledWith({
        threadId: 'thread_123',
        _id: { $in: ['entry_123'] },
      });
      const [recorded, released] = mockCollection.updateOne.mock.invocationCallOrder;
      const [children] = mockCollection.bulkWrite.mock.invocationCallOrder;
      const [removed] = mockCollection.deleteMany.mock.invocationCallOrder;
      expect(recorded).toBeLessThan(children!);
      expect(children).toBeLessThan(removed!);
      expect(removed).toBeLessThan(released!);
      expect(mockCollection.deleteOne).not.toHaveBeenCalled();
    });

    it('finishes a delete another writer recorded before it does anything else', async () => {
      const removed = [
        { id: 'entry_late', parentId: 'entry_gone_too', at: new Date() },
        { id: 'entry_gone_too', parentId: 'entry_root', at: new Date() },
      ];
      mockCollection.findOneAndUpdate.mockResolvedValueOnce({
        ...thread,
        entrySeq: 3,
        activeLeafId: 'entry_root',
        removed,
      });

      const result = await adapter.addEntry({
        threadId: 'thread_123',
        message: { role: 'user', content: 'after' },
        tokenCount: 1,
      });

      expect(result.success && result.data.parentId).toBe('entry_root');
      expect(mockCollection.bulkWrite).toHaveBeenCalledWith([
        {
          updateMany: {
            filter: { threadId: 'thread_123', parentId: 'entry_late' },
            update: { $set: { parentId: 'entry_root' } },
          },
        },
        {
          updateMany: {
            filter: { threadId: 'thread_123', parentId: 'entry_gone_too' },
            update: { $set: { parentId: 'entry_root' } },
          },
        },
      ]);
      expect(mockCollection.deleteMany).toHaveBeenCalledWith({
        threadId: 'thread_123',
        _id: { $in: ['entry_late', 'entry_gone_too'] },
      });
      expect(mockCollection.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
        mockCollection.insertOne.mock.invocationCallOrder[0]!
      );
    });

    it('refuses to check out or append under an entry a delete recorded, though it still exists', async () => {
      const entry = {
        _id: 'entry_late',
        threadId: 'thread_123',
        message: { role: 'user', content: 'late' },
        tokenCount: 1,
        createdAt: new Date(0),
      };
      const leased = {
        ...thread,
        activeLeafId: 'entry_root',
        removed: [{ id: 'entry_late', parentId: 'entry_root', at: new Date() }],
      };
      mockCollection.findOne.mockResolvedValue(entry);
      mockCollection.findOneAndUpdate.mockResolvedValue(leased);

      const checkedOut = await adapter.checkout('thread_123', 'entry_late');
      const appended = await adapter.addEntry({
        threadId: 'thread_123',
        message: { role: 'user', content: 'x' },
        tokenCount: 1,
        parentId: 'entry_late',
      });

      expect(checkedOut).toEqual({
        success: false,
        error: 'Entry entry_late is not in thread thread_123',
      });
      expect(appended).toEqual({
        success: false,
        error: 'Parent entry entry_late is not in thread thread_123',
      });
      expect(mockCollection.insertOne).not.toHaveBeenCalled();
    });

    const unmatched = {
      acknowledged: true,
      matchedCount: 0,
      modifiedCount: 0,
      upsertedCount: 0,
      upsertedId: null,
    } as const;

    it('inserts its entry again when a clear deleted it while its publish was held up', async () => {
      mockCollection.findOneAndUpdate
        .mockResolvedValueOnce({ ...thread, entrySeq: 1, activeLeafId: 'entry_a' })
        .mockResolvedValueOnce({ ...thread, entrySeq: 2, activeLeafId: null });
      mockCollection.updateOne
        .mockResolvedValueOnce(unmatched)
        .mockResolvedValueOnce(unmatched)
        .mockResolvedValueOnce(unmatched);

      const result = await adapter.addEntry({
        threadId: 'thread_123',
        message: { role: 'user', content: 'Hello' },
        tokenCount: 1,
      });

      expect(result.success && result.data.parentId).toBeNull();
      const [first, second] = mockCollection.insertOne.mock.calls.map(([doc]) => doc);
      expect(first).toMatchObject({ parentId: 'entry_a', seq: 1 });
      expect(second).toMatchObject({ _id: first?._id, parentId: null, seq: 1 });
      expect(mockCollection.updateOne).toHaveBeenLastCalledWith(
        { _id: 'thread_123', 'lease.token': leaseToken(1) },
        { $set: { activeLeafId: first?._id }, $unset: { lease: '' } }
      );
    });

    it('finishes a delete from its record when the delete lost the lease after the entry went', async () => {
      const entry = { _id: 'entry_123', threadId: 'thread_123', parentId: 'entry_parent' };
      const record = { id: 'entry_123', parentId: 'entry_parent', at: new Date() };
      mockCollection.findOne.mockResolvedValueOnce(entry).mockResolvedValue(entry);
      mockCollection.findOneAndUpdate
        .mockResolvedValueOnce({ ...thread, activeLeafId: 'entry_123' })
        .mockResolvedValueOnce({ ...thread, activeLeafId: 'entry_parent', removed: [record] });
      mockCollection.updateOne
        .mockResolvedValueOnce({ ...unmatched, matchedCount: 1 })
        .mockResolvedValueOnce(unmatched);

      const result = await adapter.deleteEntry('entry_123');

      expect(result.success).toBe(true);
      expect(mockCollection.findOneAndUpdate).toHaveBeenCalledTimes(2);
      expect(mockCollection.updateOne.mock.calls[1]).toEqual([
        { _id: 'thread_123', 'lease.token': leaseToken(0) },
        { $unset: { lease: '' } },
      ]);
      const reparented = {
        updateMany: {
          filter: { threadId: 'thread_123', parentId: 'entry_123' },
          update: { $set: { parentId: 'entry_parent' } },
        },
      };
      expect(mockCollection.bulkWrite.mock.calls).toEqual([[[reparented]], [[reparented]]]);
      expect(mockCollection.deleteMany).toHaveBeenCalledTimes(2);
    });

    it('chains a big thread from before trees in batches that survive a lost lease', async () => {
      let clock = 0;
      const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
      const legacy = Array.from({ length: 1600 }, (_, i) => ({
        _id: `old_${String(i).padStart(4, '0')}`,
        threadId: 'thread_123',
        createdAt: new Date(i * 1000),
        parentId: undefined as string | null | undefined,
        formatVersion: undefined as number | undefined,
      }));
      mockCollection.find.mockImplementation(() => {
        let limit = Infinity;
        const cursor = {
          ...cursorOver([]),
          toArray: vi.fn<CursorSurface['toArray']>(async () => {
            const unlinked = legacy.filter((doc) => doc.formatVersion === undefined).reverse();
            const read = unlinked.slice(0, limit).map(({ _id }) => ({ _id }));
            clock += read.length * 1.5;
            return read;
          }),
        };
        cursor.sort.mockReturnValue(cursor as unknown as ReturnType<CursorSurface['sort']>);
        cursor.limit.mockImplementation((n: number) => {
          limit = n;
          return cursor as unknown as ReturnType<CursorSurface['limit']>;
        });
        return cursor;
      });
      mockCollection.bulkWrite.mockImplementation(async (operations) => {
        for (const operation of operations) {
          if (!('updateOne' in operation)) continue;
          const doc = legacy.find((stored) => stored._id === operation.updateOne.filter._id);
          const update = operation.updateOne.update as {
            $set: { parentId: string | null; formatVersion: number };
          };
          if (doc && doc.formatVersion === undefined) Object.assign(doc, update.$set);
        }
        return {} as Awaited<ReturnType<CollectionSurface['bulkWrite']>>;
      });
      const unchained = { ...thread, chained: false };
      mockCollection.findOne.mockResolvedValue(unchained);
      mockCollection.findOneAndUpdate.mockResolvedValue(unchained);

      const result = await adapter.getThread('thread_123');
      now.mockRestore();

      expect(result.success).toBe(true);
      expect(mockCollection.findOneAndUpdate.mock.calls.length).toBeGreaterThan(1);
      expect(mockCollection.bulkWrite).toHaveBeenCalledTimes(4);
      expect(legacy.every((doc) => doc.formatVersion === 1)).toBe(true);
      expect(legacy.map((doc) => doc.parentId)).toEqual([
        null,
        ...legacy.slice(0, -1).map((doc) => doc._id),
      ]);
      expect(mockCollection.updateOne).toHaveBeenCalledWith(
        { _id: 'thread_123', 'lease.token': leaseToken(0) },
        { $set: { activeLeafId: 'old_1599' } }
      );
    });

    it('refuses to check out an entry deleted after it was looked up', async () => {
      const entry = {
        _id: 'entry_gone',
        threadId: 'thread_123',
        message: { role: 'user', content: 'gone' },
        tokenCount: 1,
        createdAt: new Date(0),
      };
      mockCollection.findOne.mockResolvedValueOnce(entry).mockResolvedValue(null);
      mockCollection.findOneAndUpdate.mockResolvedValueOnce({ ...thread });

      const result = await adapter.checkout('thread_123', 'entry_gone');

      expect(result).toEqual({
        success: false,
        error: 'Entry entry_gone is not in thread thread_123',
      });
      expect(mockCollection.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(mockCollection.updateOne).toHaveBeenCalledWith(
        { _id: 'thread_123', 'lease.token': leaseToken() },
        { $unset: { lease: '' } }
      );
    });

    it('walks a path over skeletons and reads only the entries it keeps in full', async () => {
      const at = new Date(0);
      const skeleton = (id: string, parentId: string | null) => ({
        _id: id,
        parentId,
        type: 'message',
        createdAt: at,
      });
      const full = (id: string) => ({
        ...skeleton(id, null),
        threadId: 'thread_123',
        message: { role: 'user', content: id },
        tokenCount: 1,
      });
      mockCollection.findOne.mockResolvedValue({ ...thread, activeLeafId: 'e3' });
      const scan = cursorOver([skeleton('e2', 'e1'), skeleton('e1', null)]);
      const fetched = cursorOver([full('e2'), full('e3')]);
      mockCollection.find
        .mockReturnValueOnce(cursorOver([skeleton('e3', 'e2')]))
        .mockReturnValueOnce(scan)
        .mockReturnValueOnce(fetched);

      const result = await adapter.getPath({ threadId: 'thread_123', limit: 2 });

      expect(result.success && result.data.map((entry) => entry.message.content)).toEqual([
        'e2',
        'e3',
      ]);
      const [start, scanned, read] = mockCollection.find.mock.calls;
      const projection = { _id: 1, parentId: 1, type: 1, createdAt: 1 };
      expect(start).toEqual([{ _id: 'e3', threadId: 'thread_123' }, { projection }]);
      expect(scanned).toEqual([
        { threadId: 'thread_123', createdAt: { $lte: at } },
        { projection },
      ]);
      expect(scan.batchSize).toHaveBeenCalledWith(500);
      expect(scan.next).toHaveBeenCalledTimes(1);
      expect(scan.close).toHaveBeenCalled();
      expect(read).toEqual([{ _id: { $in: ['e3', 'e2'] }, threadId: 'thread_123' }]);
    });

    it('looks a parent the scan does not hold up by its id', async () => {
      const at = new Date(1000);
      mockCollection.findOne.mockResolvedValue({ ...thread, activeLeafId: 'e2' });
      mockCollection.find
        .mockReturnValueOnce(
          cursorOver([{ _id: 'e2', parentId: 'later', type: 'message', createdAt: at }])
        )
        .mockReturnValueOnce(cursorOver([]))
        .mockReturnValueOnce(
          cursorOver([{ _id: 'later', parentId: null, type: 'message', createdAt: new Date(5000) }])
        );

      await adapter.getPath({ threadId: 'thread_123' });

      expect(mockCollection.find.mock.calls[2]).toEqual([
        { _id: 'later', threadId: 'thread_123' },
        { projection: { _id: 1, parentId: 1, type: 1, createdAt: 1 } },
      ]);
      expect(mockCollection.find.mock.calls[3]?.[0]).toEqual({
        _id: { $in: ['e2', 'later'] },
        threadId: 'thread_123',
      });
    });
    it('clears the entries numbered so far under the lease, so a late clear spares newer ones', async () => {
      mockCollection.findOneAndUpdate.mockResolvedValueOnce({ ...thread, entrySeq: 9 });

      const result = await adapter.clearThread('thread_123');

      expect(result.success).toBe(true);
      expect(mockCollection.deleteMany).toHaveBeenCalledWith({
        threadId: 'thread_123',
        $or: [{ seq: { $lte: 9 } }, { seq: { $exists: false } }, { seq: { $type: 'null' } }],
      });
      expect(mockCollection.updateOne).toHaveBeenCalledWith(
        { _id: 'thread_123', 'lease.token': leaseToken() },
        { $set: { activeLeafId: null, chained: true }, $unset: { lease: '' } }
      );
    });
  });

  describe('connection failures', () => {
    it('leaves the adapter disconnected after a failed connect, so the next connect retries', async () => {
      const fresh = new MongoDBAdapter({ provider: 'mongodb', uri: 'mongodb://down:27017' });
      vi.clearAllMocks();
      mockClient.connect
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

      const first = await fresh.connect();
      const second = await fresh.connect();

      expect(first).toEqual({ success: false, error: 'connect ECONNREFUSED' });
      expect(second).toEqual({ success: false, error: 'connect ECONNREFUSED' });
      expect(mockClient.connect).toHaveBeenCalledTimes(2);
      expect(mockClient.close).toHaveBeenCalledTimes(2);

      expect((await fresh.connect()).success).toBe(true);
      expect((await fresh.getThread('thread_1')).success).toBe(true);
      await fresh.disconnect();
    });

    it('closes the client when the indexes cannot be built', async () => {
      const fresh = new MongoDBAdapter({ provider: 'mongodb', uri: 'mongodb://localhost:27017' });
      mockCollection.createIndex.mockRejectedValueOnce(new Error('not authorized'));

      const result = await fresh.connect();

      expect(result).toEqual({ success: false, error: 'not authorized' });
      expect(mockClient.close).toHaveBeenCalledTimes(1);
      expect(await fresh.getThread('thread_1')).toEqual({
        success: false,
        error: 'Not connected',
      });
    });
  });

  describe('stored documents', () => {
    /** What the driver writes: BSON serialized with the client's or the operation's `ignoreUndefined`. */
    function asStored(doc: Document, operation?: { ignoreUndefined?: boolean }): Document {
      const ignoreUndefined =
        operation?.ignoreUndefined ?? clientOptions.at(-1)?.ignoreUndefined ?? false;
      return BSON.deserialize(BSON.serialize(doc, { ignoreUndefined }));
    }

    it('keeps fields the caller left undefined absent instead of storing null', async () => {
      const stored = new Map<string, WithId<StoredDoc>>();
      mockCollection.insertOne.mockImplementationOnce(async (doc, options) => {
        const id = String(doc._id);
        stored.set(id, { ...asStored(doc, options), _id: id });
        return { acknowledged: true, insertedId: id };
      });
      mockCollection.findOne.mockImplementation(async (filter) =>
        filter._id === 'thread_123'
          ? ({ _id: 'thread_123', chained: true } as WithId<StoredDoc>)
          : (stored.get(String(filter._id)) ?? null)
      );

      const written = await adapter.addEntry({
        threadId: 'thread_123',
        message: { role: 'user', content: 'Hello', name: undefined },
        toolCalls: undefined,
        tokenCount: 2,
      });
      if (!written.success) throw new Error(written.error);
      const doc = stored.get(written.data.id);
      const read = await adapter.getEntry(written.data.id);

      expect(doc).toBeDefined();
      expect(Object.keys(doc ?? {})).not.toContain('toolCalls');
      expect(Object.keys(doc ?? {})).not.toContain('metadata');
      expect(read.success && read.data).toEqual({
        id: written.data.id,
        threadId: 'thread_123',
        message: { role: 'user', content: 'Hello' },
        tokenCount: 2,
        createdAt: written.data.createdAt,
        type: 'message',
        parentId: null,
        seq: expect.any(Number),
        formatVersion: 2,
      });
    });

    it('keeps undefined thread metadata values absent', async () => {
      await adapter.createThread('agent1', { topic: 'dinner', channel: undefined }, 'thread_meta');

      const [, update, options] = mockCollection.updateOne.mock.calls[0] ?? [];
      const set = update && '$set' in update ? update.$set : undefined;
      const stored = asStored({ ...set }, options);

      expect(stored.metadata).toEqual({ topic: 'dinner' });
    });

    it('reads documents an earlier version stored with null optional fields as absent', async () => {
      const now = new Date();
      const legacy: WithId<StoredDoc> = {
        _id: 'entry_legacy',
        threadId: 'thread_123',
        message: { role: 'user', content: 'Hello', name: null, toolCallId: null },
        toolCalls: null,
        toolResults: null,
        tokenCount: 2,
        createdAt: now,
        metadata: null,
      };
      mockCollection.findOne.mockResolvedValueOnce(legacy);
      mockCollection.find.mockReturnValueOnce(cursorOver([legacy]));

      const single = await adapter.getEntry('entry_legacy');
      const listed = await adapter.getEntries({ threadId: 'thread_123', includeToolCalls: true });
      const expected = {
        id: 'entry_legacy',
        threadId: 'thread_123',
        message: { role: 'user', content: 'Hello' },
        tokenCount: 2,
        createdAt: now,
        type: 'message',
        parentId: null,
        formatVersion: 1,
      };

      expect(single.success && single.data).toEqual(expected);
      expect(listed.success && listed.data).toEqual([expected]);
    });
  });

  describe('listThreads', () => {
    const doc = (id: string, updatedAt: number) => ({
      _id: id,
      agentId: 'agent1',
      metadata: null,
      createdAt: new Date(0),
      updatedAt: new Date(updatedAt),
    });

    it('queries by agent, exact metadata values and update time, newest first', async () => {
      const cursor = cursorOver([doc('t2', 2000), doc('t1', 1000)]);
      mockCollection.find.mockReturnValueOnce(cursor);
      const updatedAfter = new Date(500);

      const result = await adapter.listThreads({
        agentId: 'agent1',
        metadata: { userId: 'u1', 'a.b': 1 },
        updatedAfter,
        limit: 2,
      });

      expect(mockCollection.find).toHaveBeenCalledWith({
        $and: [
          { agentId: { $eq: 'agent1' } },
          { updatedAt: { $gte: updatedAfter } },
          { 'metadata.userId': { $eq: 'u1', $not: { $type: 'array' } } },
          {
            $expr: {
              $eq: [
                { $getField: { field: { $literal: 'a.b' }, input: '$metadata' } },
                { $literal: 1 },
              ],
            },
          },
        ],
      });
      expect(cursor.sort).toHaveBeenCalledWith({ updatedAt: -1, _id: -1 });
      expect(cursor.limit).toHaveBeenCalledWith(3);
      expect(result.success && result.data.threads.map((t) => t.metadata)).toEqual([{}, {}]);
      expect(result.success && result.data.nextCursor).toBeUndefined();
    });

    it('continues after the cursor of the page before', async () => {
      mockCollection.find.mockReturnValueOnce(
        cursorOver([doc('t3', 3000), doc('t2', 3000), doc('t1', 1000)])
      );
      const first = await adapter.listThreads({ limit: 2, order: 'asc' });
      const cursor = first.success ? first.data.nextCursor : undefined;
      expect(cursor).toBeDefined();

      mockCollection.find.mockReturnValueOnce(cursorOver([]));
      await adapter.listThreads({ limit: 2, order: 'asc', ...(cursor && { cursor }) });

      const at = new Date(3000);
      expect(mockCollection.find).toHaveBeenLastCalledWith({
        $and: [{ $or: [{ updatedAt: { $gt: at } }, { updatedAt: at, _id: { $gt: 't2' } }] }],
      });
    });

    it('refuses bad options without querying', async () => {
      expect((await adapter.listThreads({ limit: 501 })).success).toBe(false);
      expect((await adapter.listThreads({ metadata: { "a'b": 'x' } })).success).toBe(false);
      expect(mockCollection.find).not.toHaveBeenCalled();
    });
  });

  describe('memory items', () => {
    const at = new Date('2026-01-01T00:00:00.000Z');
    const item: MemoryItem = {
      id: 'mem_1',
      kind: 'fact',
      content: 'Ana lives in Porto',
      entityId: 'ent_1',
      slot: 'ent_1:home city',
      status: 'active',
      trust: 'user',
      confidence: 0.9,
      scope: { agentId: 'agent1' },
      evidence: [{ entryId: 'e1', quote: 'I live in Porto' }],
      verified: true,
      saidAt: at,
      sessionAt: at,
      recordedAt: at,
    };

    /** The documents the adapter replaced, as the driver stored them */
    function replaced(): Document[] {
      return mockCollection.replaceOne.mock.calls.map(([filter, doc]) => ({
        ...BSON.deserialize(BSON.serialize(doc, { ignoreUndefined: true })),
        _id: filter._id,
      }));
    }

    it('replaces an item whole, so a slot or entity it left is no longer indexed', async () => {
      await adapter.putItem(item);
      const moved: MemoryItem = { ...item, slot: 'ent_1:work city', status: 'superseded' };
      delete moved.entityId;
      await adapter.putItem(moved);

      const [first, second] = replaced();
      expect(mockCollection.replaceOne).toHaveBeenCalledWith({ _id: 'mem_1' }, expect.anything(), {
        upsert: true,
      });
      expect(first).toMatchObject({ slot: 'ent_1:home city', entityId: 'ent_1' });
      expect(second).toMatchObject({
        _id: 'mem_1',
        agentId: 'agent1',
        kind: 'fact',
        status: 'superseded',
        slot: 'ent_1:work city',
        recordedAt: at,
      });
      expect(Object.keys(second ?? {})).not.toContain('entityId');
      expect(Object.keys(second ?? {})).not.toContain('expiredAt');
      expect(second?.item).toEqual(moved);
    });

    it('keeps the names of a replaced entity to the ones it still has', async () => {
      const entity: MemoryEntity = {
        id: 'ent_1',
        scope: { agentId: 'agent1' },
        name: 'The Eiffel Tower',
        aliases: ['Tour  Eiffel'],
        firstSeenAt: at,
        lastSeenAt: at,
      };
      await adapter.putEntity(entity);
      await adapter.putEntity({ ...entity, aliases: [] });

      const [first, second] = replaced();
      expect(first?.names).toEqual(['eiffel tower', 'tour eiffel']);
      expect(second?.names).toEqual(['eiffel tower']);
      expect(second?.entity).toEqual({ ...entity, aliases: [] });
      expect(Object.keys(second?.entity ?? {})).not.toContain('type');
    });

    it('finds entities by a normalized name, first seen first', async () => {
      const entity = (id: string, firstSeenAt: Date): MemoryEntity => ({
        id,
        scope: { agentId: 'agent1' },
        name: 'Porto',
        aliases: [],
        firstSeenAt,
        lastSeenAt: firstSeenAt,
      });
      const late = entity('ent_a', new Date(at.getTime() + 1000));
      const early = entity('ent_b', at);
      mockCollection.find.mockReturnValueOnce(
        cursorOver([
          { _id: late.id, entity: late },
          { _id: early.id, entity: early },
        ] as WithId<StoredDoc>[])
      );

      const found = await adapter.findEntities({ agentId: 'agent1', names: ['porto'] });

      expect(found.success && found.data.map((e) => e.id)).toEqual(['ent_b', 'ent_a']);
      expect(mockCollection.find.mock.calls.at(-1)?.[0]).toEqual({
        $and: [{ agentId: { $eq: 'agent1' } }, { names: { $in: ['porto'] } }],
      });
    });

    it('finds items by every filter, oldest recorded first, without expired ones by default', async () => {
      const cursor = cursorOver([{ _id: 'mem_1', item } as WithId<StoredDoc>]);
      mockCollection.find.mockReturnValueOnce(cursor);

      const found = await adapter.findItems({
        agentId: 'agent1',
        ids: ['mem_1'],
        slots: ['ent_1:home city'],
        entityIds: ['ent_1'],
        kinds: ['fact'],
        statuses: ['active'],
      });
      await adapter.findItems({ agentId: 'agent1', includeExpired: true });

      expect(found).toEqual({ success: true, data: [item] });
      expect(cursor.sort).toHaveBeenCalledWith({ recordedAt: 1, _id: 1 });
      expect(mockCollection.find.mock.calls.map(([filter]) => filter)).toEqual([
        {
          $and: [
            { agentId: { $eq: 'agent1' } },
            { _id: { $in: ['mem_1'] } },
            { slot: { $in: ['ent_1:home city'] } },
            { entityId: { $in: ['ent_1'] } },
            { kind: { $in: ['fact'] } },
            { status: { $in: ['active'] } },
            { $or: [{ expiredAt: { $exists: false } }, { expiredAt: { $gt: expect.any(Date) } }] },
          ],
        },
        { $and: [{ agentId: { $eq: 'agent1' } }] },
      ]);
    });

    it('shows a scope only its own items and those of no user, project or thread', async () => {
      const scope = { agentId: 'agent1', userId: 'u1' };
      await adapter.findItems({ agentId: 'agent1', includeExpired: true, visibleTo: scope });
      await adapter.findItems({ agentId: 'agent1', includeExpired: true, scope });

      const absent = { $exists: false };
      expect(mockCollection.find.mock.calls.map(([filter]) => filter)).toEqual([
        {
          $and: [
            { agentId: { $eq: 'agent1' } },
            { userId: { $in: ['u1', null] } },
            { projectId: absent },
            { threadId: absent },
          ],
        },
        {
          $and: [
            { agentId: { $eq: 'agent1' } },
            { userId: { $eq: 'u1' } },
            { projectId: absent },
            { threadId: absent },
          ],
        },
      ]);
    });

    it('counts an item asked for twice once', async () => {
      await adapter.countRetrieved(['a', 'b', 'a'], at);

      expect(mockCollection.updateMany).toHaveBeenCalledWith(
        { _id: { $in: ['a', 'b'] } },
        { $inc: { 'item.timesRetrieved': 1 }, $set: { 'item.lastRetrievedAt': at } }
      );
    });
  });

  describe('memory files', () => {
    const version = (id: string, fields: Partial<MemoryFileVersion> = {}): MemoryFileVersion => ({
      id,
      path: 'notes.md',
      content: 'x',
      sha256: 'hash',
      sequence: 1,
      scope: { agentId: 'agent1', userId: 'u1' },
      previousId: null,
      author: 'user',
      createdAt: new Date(0),
      ...fields,
    });

    it('fetches only batches with a version the scope sees, and drops the rest of them', async () => {
      const own = version('own');
      const others = version('others', { scope: { agentId: 'agent1', userId: 'u2' } });
      mockCollection.find.mockReturnValueOnce(
        cursorOver([{ _id: 'batch', versions: [others, own] }] as WithId<StoredDoc>[])
      );

      const found = await adapter.findFileVersions({
        agentId: 'agent1',
        visibleTo: { agentId: 'agent1', userId: 'u1' },
      });

      expect(found).toEqual({ success: true, data: [own] });
      expect(mockCollection.find.mock.calls[0]?.[0]).toEqual({
        agentIds: 'agent1',
        versions: {
          $elemMatch: {
            'scope.agentId': 'agent1',
            'scope.userId': { $in: [null, 'u1'] },
            'scope.projectId': { $exists: false },
            'scope.threadId': { $exists: false },
          },
        },
      });
    });

    it('takes a path prefix as it is, not as a pattern', async () => {
      await adapter.findFileVersions({ agentId: 'agent1', prefix: 'a.b/(c)+[d]$' });

      expect(mockCollection.find.mock.calls[0]?.[0]).toEqual({
        agentIds: 'agent1',
        paths: { $regex: '^a\\.b/\\(c\\)\\+\\[d\\]\\$' },
      });
    });

    it('lets go of the places it took when a later one is taken, and adds nothing', async () => {
      const taken = Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      mockCollection.insertOne
        .mockResolvedValueOnce({ acknowledged: true, insertedId: 'place' })
        .mockRejectedValueOnce(taken);
      mockCollection.findOne.mockResolvedValue({ _id: 'place', at: new Date() });

      const put = await adapter.putFileVersions([
        version('v1'),
        version('v2', { path: 'other.md' }),
      ]);

      expect(put).toEqual({ success: false, error: MEMORY_FILE_CONFLICT });
      expect(mockCollection.insertOne).toHaveBeenCalledTimes(2);
      const [first] = mockCollection.insertOne.mock.calls[0] ?? [];
      expect(mockCollection.deleteMany.mock.calls).toEqual([
        [{ _id: { $in: [first?._id] }, batchId: 'batch_v1' }],
      ]);
    });

    describe('when the connection is lost right after the versions were added', () => {
      const lost = new Error('connection reset');

      beforeEach(() => {
        mockCollection.countDocuments.mockResolvedValueOnce(1).mockRejectedValueOnce(lost);
      });

      it('takes them back, then lets go of their places', async () => {
        const put = await adapter.putFileVersions([version('v1')]);

        expect(put).toEqual({ success: false, error: 'connection reset' });
        expect(mockCollection.deleteOne.mock.calls).toEqual([[{ _id: 'batch_v1' }]]);
        expect(mockCollection.deleteMany).toHaveBeenCalledTimes(1);
      });

      it('keeps the places when it cannot take the versions back', async () => {
        mockCollection.deleteOne.mockRejectedValueOnce(lost);

        const put = await adapter.putFileVersions([version('v1')]);

        expect(put).toEqual({ success: false, error: 'connection reset' });
        expect(mockCollection.deleteMany).not.toHaveBeenCalled();
      });
    });

    it('refuses two versions for one place before it writes anything', async () => {
      const put = await adapter.putFileVersions([version('v1'), version('v2')]);

      expect(put).toEqual({ success: false, error: MEMORY_FILE_CONFLICT });
      expect(mockCollection.insertOne).not.toHaveBeenCalled();
    });
  });

  describe('failures', () => {
    const at = new Date(0);
    const entry = {
      threadId: 't',
      message: { role: 'user', content: 'x' },
      tokenCount: 1,
    } as const;
    const operations: [string, () => Promise<{ success: boolean }>][] = [
      ['healthCheck', () => adapter.healthCheck()],
      ['createThread', () => adapter.createThread('agent1')],
      ['getThread', () => adapter.getThread('t')],
      ['listThreads', () => adapter.listThreads()],
      ['updateThread', () => adapter.updateThread('t', {})],
      ['deleteThread', () => adapter.deleteThread('t')],
      ['addEntry', () => adapter.addEntry(entry)],
      ['getEntries', () => adapter.getEntries({ threadId: 't' })],
      ['getEntry', () => adapter.getEntry('e')],
      ['getPath', () => adapter.getPath({ threadId: 't', leafId: 'e' })],
      ['checkout', () => adapter.checkout('t', 'e')],
      ['deleteEntry', () => adapter.deleteEntry('e')],
      ['clearThread', () => adapter.clearThread('t')],
      ['getItem', () => adapter.getItem('i')],
      ['findItems', () => adapter.findItems({ agentId: 'agent1' })],
      ['deleteItems', () => adapter.deleteItems(['i'])],
      ['countRetrieved', () => adapter.countRetrieved(['i'], at)],
      ['findEntities', () => adapter.findEntities({ agentId: 'agent1' })],
      ['deleteEntities', () => adapter.deleteEntities(['e'])],
      ['findFileVersions', () => adapter.findFileVersions({ agentId: 'agent1' })],
      ['findFileHeads', () => adapter.findFileHeads({ agentId: 'agent1' })],
      ['withdrawFileVersions', () => adapter.withdrawFileVersions(['v'], at)],
      [
        'redactFileVersions',
        () => adapter.redactFileVersions(['v'], { content: '', sha256: '', at }),
      ],
      ['deleteFileVersions', () => adapter.deleteFileVersions(['v'])],
    ];

    it.each(operations)('%s says why it failed instead of throwing', async (_name, call) => {
      const lost = new Error('connection lost');
      mockDb.collection.mockReturnValue(
        new Proxy(mockCollection, {
          get: (_target, method) => () => {
            if (method === 'find') return failingCursor(lost);
            return Promise.reject(lost);
          },
        })
      );
      mockDb.command.mockRejectedValueOnce(lost);
      try {
        expect(await call()).toEqual({ success: false, error: 'connection lost' });
      } finally {
        mockDb.collection.mockReturnValue(mockCollection);
      }

      await adapter.disconnect();
      expect(await call()).toEqual({ success: false, error: 'Not connected' });
    });

    it('asks nothing of the database for no ids', async () => {
      const before = mockDb.collection.mock.calls.length;

      for (const result of [
        await adapter.deleteItems([]),
        await adapter.countRetrieved([], at),
        await adapter.deleteEntities([]),
        await adapter.putFileVersions([]),
        await adapter.withdrawFileVersions([], at),
        await adapter.redactFileVersions([], { content: '', sha256: '', at }),
        await adapter.deleteFileVersions([]),
      ]) {
        expect(result.success).toBe(true);
      }
      expect(mockDb.collection.mock.calls.length).toBe(before);
    });

    it('gives up on a thread another writer never lets go of', async () => {
      let clock = 0;
      const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 3000));
      mockCollection.findOneAndUpdate.mockResolvedValue(null);
      mockCollection.findOne.mockResolvedValue({ _id: 't' });

      const added = await adapter.addEntry(entry);
      now.mockRestore();

      expect(added).toEqual({
        success: false,
        error: 'Thread t stayed leased by another writer for 10000 ms',
      });
      expect(mockCollection.insertOne).not.toHaveBeenCalled();
    });
  });
});
