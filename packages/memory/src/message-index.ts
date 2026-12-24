/**
 * Message index - each history entry is embedded once and its vector kept in an embedding store
 */

import type {
  Embedding,
  EmbeddingAdapter,
  EmbeddingService,
  MemoryAdapter,
  MemoryChange,
  MemoryEntry,
  MemoryResult,
} from '@cogitator-ai/types';

/** Entries embedded in one call by default */
const DEFAULT_BATCH_SIZE = 32;

/** Entries one `getBySources` call reads */
const LOOKUP_BATCH = 500;

/** Vectors kept in process, so a turn reads the store only for entries it has not seen */
const VECTOR_CACHE_SIZE = 4096;

/** Deleted entries and dropped threads remembered, so a vector written late is not kept */
const TOMBSTONES = 10_000;

/** Thread owners and backfilled threads remembered */
const THREADS_REMEMBERED = 10_000;

/** Vectors of recent texts kept, so a build's input saved right after is not embedded again */
const TEXTS_REMEMBERED = 256;

/** Marks the vectors this index writes, so it never reads or deletes vectors of others */
export const MESSAGE_INDEX_MARK = { index: 'messages' } as const;

export interface MessageIndexOptions {
  /** Where the vectors are kept */
  store: EmbeddingAdapter;
  embedding: EmbeddingService;
  /** Entries embedded in one call, 32 by default */
  batchSize?: number;
  /**
   * Called when indexing in the background fails. The entries it was indexing are embedded
   * again when a context needs them.
   */
  onError?: (error: Error) => void;
  /**
   * Vectors kept, about: past it the vectors of the threads used least lately are dropped, for a
   * store in process indexing a memory that lasts longer than the process holds. Every vector by
   * default. A dropped thread is indexed again when a build uses it.
   */
  vectorsKept?: number;
}

/** An entry as the index sees it: the text its vector is made of */
export interface IndexedText {
  entryId: string;
  threadId: string;
  role: 'user' | 'assistant';
  text: string;
}

interface Pending extends IndexedText {
  /** The index's clock when the entry was seen, to tell whether its thread was dropped since */
  seenAt: number;
}

/** Who a thread belongs to, kept with its vectors so a user filter leaves them out for others */
interface Owner {
  agentId?: string;
  userId?: string;
}

/**
 * The text an entry is indexed by: a user or assistant message with text, else undefined, also for
 * a message that brings the result of a background tool call
 */
export function indexedText(entry: MemoryEntry): IndexedText | undefined {
  const { role, content } = entry.message;
  if (role !== 'user' && role !== 'assistant') return undefined;
  if (entry.message.lateResult) return undefined;
  if (typeof content !== 'string' || content.trim().length === 0) return undefined;
  return { entryId: entry.id, threadId: entry.threadId, role, text: content };
}

function errorOf(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/** Adds `key` to a map kept to `limit` entries, dropping the oldest */
function remember<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/**
 * Keeps a vector for every user and assistant entry of a memory adapter in an embedding store,
 * `sourceType: 'message'`, so a context build embeds only its input. Attached to an adapter that
 * reports its changes (`onChange`), it embeds new entries in the background, in batches, and
 * deletes the vectors of entries and threads the adapter deletes. Entries it has not indexed yet
 * are embedded when a build asks for them, and kept then.
 *
 * Writes and deletes run one after another in the order of the changes, and an entry is checked
 * to still exist right before its vector is written, so the vector of an entry never outlives
 * it. Each vector carries the thread's `agentId` and `userId`, so a search filtered by user
 * leaves out the messages of other users.
 */
export class MessageIndex {
  private readonly store: EmbeddingAdapter;
  private readonly embedding: EmbeddingService;
  private readonly batchSize: number;
  private readonly onError: (error: Error) => void;
  private readonly waiting = new Map<string, Pending>();
  private readonly vectors = new Map<string, { vector: Float32Array; threadId: string }>();
  private readonly deletedEntries = new Map<string, true>();
  private readonly droppedThreads = new Map<string, number>();
  private readonly owners = new Map<string, Owner>();
  private readonly backfilled = new Map<string, true>();
  private readonly texts = new Map<string, Float32Array>();
  /** Vectors written per thread, the thread used least lately first */
  private readonly held = new Map<string, number>();
  private heldVectors = 0;
  private readonly vectorsKept: number;
  private readonly detachers: (() => void)[] = [];
  private memory?: MemoryAdapter;
  private queue: Promise<void> = Promise.resolve();
  private scheduled = false;
  private closed = false;
  private clock = 0;

  constructor(options: MessageIndexOptions) {
    if (options.batchSize !== undefined && !(options.batchSize >= 1)) {
      throw new Error(`MessageIndex batchSize must be 1 or more, got ${options.batchSize}`);
    }
    this.store = options.store;
    this.embedding = options.embedding;
    this.batchSize = Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE);
    if (options.vectorsKept !== undefined && !(options.vectorsKept >= 1)) {
      throw new Error(`MessageIndex vectorsKept must be 1 or more, got ${options.vectorsKept}`);
    }
    this.onError = options.onError ?? (() => undefined);
    this.vectorsKept = Math.floor(options.vectorsKept ?? Infinity);
  }

  /** The embedding model the vectors are made with */
  get model(): string {
    return this.embedding.model;
  }

  /**
   * Indexes what `memory` stores from now on. False when the adapter does not report its
   * changes: its entries are then indexed only when a context build needs them.
   */
  attach(memory: MemoryAdapter): boolean {
    this.memory = memory;
    if (!memory.onChange) return false;
    this.detachers.push(memory.onChange((change) => this.changed(change)));
    return true;
  }

  /**
   * The index's clock now. A build takes it before reading the entries it passes to
   * {@link vectorsOf}, so an entry deleted after that read is never written back.
   */
  mark(): number {
    return this.clock;
  }

  /** Takes in a change of the memory: a new entry to embed, or vectors to delete */
  changed(change: MemoryChange): void {
    switch (change.type) {
      case 'entry-added': {
        const text = indexedText(change.entry);
        if (!text) return;
        this.use(text.threadId);
        this.waiting.set(text.entryId, { ...text, seenAt: this.clock });
        this.schedule();
        return;
      }
      case 'entry-deleted':
      case 'entry-redacted':
        this.waiting.delete(change.entryId);
        this.vectors.delete(change.entryId);
        remember(this.deletedEntries, change.entryId, true, TOMBSTONES);
        this.run(() => this.unwrap(this.store.deleteBySource(change.entryId), 'deleteBySource'));
        return;
      case 'thread-cleared':
      case 'thread-deleted':
        this.release(change.threadId);
        this.dropThread(change.threadId);
        return;
    }
  }

  /**
   * Vectors of `entries` by entry id: kept ones from the store, the rest embedded now and kept.
   * An entry the store holds a vector of another model for is embedded again. `seenAt` is the
   * {@link mark} taken before the entries were read, now by default.
   */
  async vectorsOf(
    entries: readonly IndexedText[],
    seenAt = this.clock
  ): Promise<Map<string, Float32Array>> {
    return this.vectorsFor(entries, seenAt, false);
  }

  /**
   * Embeds and stores the vectors of `entries` the store has none of yet, and waits until they
   * are stored: unlike a build's {@link vectorsOf}, a write the store refuses fails the call
   */
  async index(entries: readonly IndexedText[], seenAt = this.clock): Promise<void> {
    await this.vectorsFor(entries, seenAt, true);
  }

  private async vectorsFor(
    entries: readonly IndexedText[],
    seenAt: number,
    strict: boolean
  ): Promise<Map<string, Float32Array>> {
    const found = new Map<string, Float32Array>();
    const unseen: IndexedText[] = [];
    for (const threadId of new Set(entries.map((entry) => entry.threadId))) this.use(threadId);
    for (const entry of entries) {
      const cached = this.vectors.get(entry.entryId);
      if (cached) {
        remember(this.vectors, entry.entryId, cached, VECTOR_CACHE_SIZE);
        found.set(entry.entryId, cached.vector);
      } else {
        unseen.push(entry);
      }
    }
    if (unseen.length === 0) return found;

    const stored = await this.storedVectors(unseen.map((entry) => entry.entryId));
    const missing: Pending[] = [];
    for (const entry of unseen) {
      const vector = stored.get(entry.entryId);
      if (vector) {
        this.keep(entry, vector);
        found.set(entry.entryId, vector);
      } else {
        this.waiting.delete(entry.entryId);
        missing.push({ ...entry, seenAt });
      }
    }

    for (let start = 0; start < missing.length; start += this.batchSize) {
      const batch = missing.slice(start, start + this.batchSize);
      const vectors = await this.embedBatch(batch);
      batch.forEach((entry, i) => found.set(entry.entryId, vectors[i]));
      if (this.closed) continue;
      if (strict) await this.serial(() => this.write(batch, vectors));
      else this.run(() => this.write(batch, vectors));
    }
    return found;
  }

  /**
   * Entries of `threadId` closest to `vector`, by entry id with their similarity, at most
   * `limit` and none below `minScore`
   */
  async search(
    threadId: string,
    vector: number[],
    limit: number,
    minScore: number
  ): Promise<Map<string, number>> {
    this.use(threadId);
    const found = await this.unwrap(
      this.store.search({
        vector,
        limit,
        threshold: minScore,
        filter: {
          sourceType: 'message',
          threadId,
          metadata: { ...MESSAGE_INDEX_MARK, model: this.model },
        },
      }),
      'search'
    );
    return new Map(found.map((result) => [result.sourceId, result.score]));
  }

  /**
   * Indexes in the background the `entries` of a thread the store has no vectors for, once per
   * thread: history written before the index, or entries a failed batch left out
   */
  backfill(threadId: string, entries: readonly IndexedText[], seenAt = this.clock): void {
    if (this.closed || entries.length === 0) return;
    this.use(threadId);
    if (this.backfilled.has(threadId)) return;
    remember(this.backfilled, threadId, true, THREADS_REMEMBERED);
    this.run(async () => {
      try {
        const unseen = entries.filter((entry) => !this.vectors.has(entry.entryId));
        const stored = new Set(
          (await this.storedVectors(unseen.map((entry) => entry.entryId))).keys()
        );
        for (const entry of unseen) {
          if (!stored.has(entry.entryId)) this.waiting.set(entry.entryId, { ...entry, seenAt });
        }
        this.schedule();
      } catch (error) {
        this.backfilled.delete(threadId);
        throw error;
      }
    });
  }

  /**
   * Keeps the vector a caller made of `text` with the index's model, such as a build's input, so
   * the entry that saves the same text is not embedded again
   */
  offer(text: string, vector: readonly number[]): void {
    remember(this.texts, text, Float32Array.from(vector), TEXTS_REMEMBERED);
  }

  /** Waits until every change taken in so far is written to the store */
  async flush(): Promise<void> {
    let settled: Promise<void>;
    do {
      settled = this.queue;
      await settled;
    } while (settled !== this.queue || this.scheduled);
  }

  /** Stops indexing the attached adapters and waits for the writes under way */
  async close(): Promise<void> {
    this.closed = true;
    for (const detach of this.detachers.splice(0)) detach();
    this.waiting.clear();
    await this.flush();
  }

  /** Marks `threadId` used now, the last the vectors of the threads used least lately leave */
  private use(threadId: string): void {
    if (!Number.isFinite(this.vectorsKept)) return;
    const count = this.held.get(threadId) ?? 0;
    this.held.delete(threadId);
    this.held.set(threadId, count);
  }

  /**
   * Counts a vector written for `threadId`, then drops threads used least lately past the limit,
   * each before the next write, so a write that follows is never undone by a drop queued earlier
   */
  private async wrote(threadId: string): Promise<void> {
    if (!Number.isFinite(this.vectorsKept)) return;
    this.held.set(threadId, (this.held.get(threadId) ?? 0) + 1);
    this.heldVectors++;
    for (const [oldest] of this.held) {
      if (this.heldVectors <= this.vectorsKept || oldest === threadId) break;
      this.release(oldest);
      await this.evict(oldest);
    }
  }

  /** Forgets the vectors counted for `threadId` */
  private release(threadId: string): void {
    this.heldVectors -= this.held.get(threadId) ?? 0;
    this.held.delete(threadId);
  }

  /**
   * Drops the vectors of a thread to make room, unlike {@link dropThread} without marking it
   * deleted: a vector written for it later is kept, and its backfill runs again when used
   */
  private async evict(threadId: string): Promise<void> {
    for (const [entryId, pending] of this.waiting) {
      if (pending.threadId === threadId) this.waiting.delete(entryId);
    }
    for (const [entryId, cached] of this.vectors) {
      if (cached.threadId === threadId) this.vectors.delete(entryId);
    }
    this.backfilled.delete(threadId);
    await this.deleteThreadVectors(threadId);
  }

  private dropThread(threadId: string): void {
    for (const [entryId, pending] of this.waiting) {
      if (pending.threadId === threadId) this.waiting.delete(entryId);
    }
    remember(this.droppedThreads, threadId, ++this.clock, TOMBSTONES);
    for (const [entryId, cached] of this.vectors) {
      if (cached.threadId === threadId) this.vectors.delete(entryId);
    }
    this.owners.delete(threadId);
    this.backfilled.delete(threadId);
    this.run(() => this.deleteThreadVectors(threadId));
  }

  private async deleteThreadVectors(threadId: string): Promise<void> {
    if (!this.store.deleteByFilter) return;
    await this.unwrap(
      this.store.deleteByFilter({
        sourceType: 'message',
        threadId,
        metadata: MESSAGE_INDEX_MARK,
      }),
      'deleteByFilter'
    );
  }

  /**
   * Embeds the waiting entries in batches once the current work is done. A batch that fails
   * lets the backfill of its threads run again, so entries it held are indexed later.
   */
  private schedule(): void {
    if (this.scheduled || this.closed) return;
    this.scheduled = true;
    this.run(async () => {
      this.scheduled = false;
      while (this.waiting.size > 0) {
        const batch = [...this.waiting.values()].slice(0, this.batchSize);
        for (const entry of batch) this.waiting.delete(entry.entryId);
        try {
          await this.write(batch, await this.embedBatch(batch));
        } catch (error) {
          for (const entry of batch) this.backfilled.delete(entry.threadId);
          this.onError(errorOf(error));
        }
      }
    });
  }

  /** Runs `work` after everything queued before it, its failure the caller's */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  /** Runs `work` after everything queued before it; a failure goes to `onError` */
  private run(work: () => Promise<unknown>): void {
    this.queue = this.queue.then(work).then(
      () => undefined,
      (error: unknown) => this.onError(errorOf(error))
    );
  }

  /** Vectors of the entries' texts: offered ones as they are, the rest from one embedding call */
  private async embedBatch(entries: readonly IndexedText[]): Promise<Float32Array[]> {
    const vectors: (Float32Array | undefined)[] = entries.map((entry) =>
      this.texts.get(entry.text)
    );
    const missing = entries.filter((_, i) => vectors[i] === undefined);
    if (missing.length > 0) {
      const made = await this.embedding.embedBatch(missing.map((entry) => entry.text));
      if (made.length !== missing.length) {
        throw new Error(`Embedding returned ${made.length} vectors for ${missing.length} entries`);
      }
      let next = 0;
      for (let i = 0; i < vectors.length; i++) {
        if (vectors[i] !== undefined) continue;
        const vector = Float32Array.from(made[next++]!);
        vectors[i] = vector;
        remember(this.texts, entries[i]!.text, vector, TEXTS_REMEMBERED);
      }
    }
    return vectors as Float32Array[];
  }

  /**
   * Keeps the vectors of entries still stored, each replacing what the store held for it. An
   * entry is checked to exist right before its write: a deletion after the check reaches the
   * queue after this write, and deletes the vector again.
   */
  private async write(entries: readonly Pending[], vectors: Float32Array[]): Promise<void> {
    const failures: Error[] = [];
    for (const [i, entry] of entries.entries()) {
      try {
        await this.writeOne(entry, vectors[i]!);
      } catch (error) {
        failures.push(errorOf(error));
      }
    }
    if (failures.length > 0) {
      throw new Error(
        `Message index could not keep ${failures.length} of ${entries.length} entries: ${failures[0]!.message}`
      );
    }
  }

  /**
   * Keeps one entry's vector, as the only one of the entry: atomically when the store can
   * replace by source, so indexes of several processes writing the same entry leave one. The
   * vector is cached once stored, so a failed write is tried again when a build needs it.
   */
  private async writeOne(entry: Pending, vector: Float32Array): Promise<void> {
    if (this.isGone(entry) || !(await this.stillStored(entry.entryId))) return;
    const owner = await this.ownerOf(entry.threadId);
    const embedding = {
      sourceId: entry.entryId,
      sourceType: 'message' as const,
      vector: Array.from(vector),
      content: entry.text,
      metadata: {
        ...MESSAGE_INDEX_MARK,
        threadId: entry.threadId,
        entryId: entry.entryId,
        role: entry.role,
        model: this.model,
        ...(owner.agentId !== undefined && { agentId: owner.agentId }),
        ...(owner.userId !== undefined && { userId: owner.userId }),
      },
    };
    if (this.store.replaceBySource) {
      await this.unwrap(this.store.replaceBySource(embedding), 'replaceBySource');
    } else {
      await this.unwrap(this.store.deleteBySource(entry.entryId), 'deleteBySource');
      await this.unwrap(this.store.addEmbedding(embedding), 'addEmbedding');
    }
    this.keep(entry, vector);
    await this.wrote(entry.threadId);
  }

  /** Whether the entry or its thread was deleted since the index saw it */
  private isGone(entry: Pending): boolean {
    if (this.deletedEntries.has(entry.entryId)) return true;
    const dropped = this.droppedThreads.get(entry.threadId);
    return dropped !== undefined && dropped > entry.seenAt;
  }

  /** Whether the attached adapter still stores the entry; true without one to ask */
  private async stillStored(entryId: string): Promise<boolean> {
    if (!this.memory) return true;
    const found = await this.unwrap(this.memory.getEntry(entryId), 'getEntry');
    return found !== null;
  }

  /** The agent and user a thread belongs to, from its metadata */
  private async ownerOf(threadId: string): Promise<Owner> {
    const known = this.owners.get(threadId);
    if (known) return known;
    const thread = this.memory
      ? await this.unwrap(this.memory.getThread(threadId), 'getThread')
      : null;
    const metadata = thread?.metadata ?? {};
    const agentId = typeof metadata.agentId === 'string' ? metadata.agentId : thread?.agentId;
    const owner: Owner = {
      ...(agentId !== undefined && { agentId }),
      ...(typeof metadata.userId === 'string' && { userId: metadata.userId }),
    };
    remember(this.owners, threadId, owner, THREADS_REMEMBERED);
    return owner;
  }

  private keep(entry: IndexedText, vector: Float32Array): void {
    remember(this.vectors, entry.entryId, { vector, threadId: entry.threadId }, VECTOR_CACHE_SIZE);
  }

  /** Vectors the store keeps for these entries, made by the index's model, read in batches */
  private async storedVectors(entryIds: string[]): Promise<Map<string, Float32Array>> {
    const found = new Map<string, Float32Array>();
    const getBySources = this.store.getBySources?.bind(this.store);
    if (!getBySources) return found;
    const stored: Embedding[] = [];
    for (let start = 0; start < entryIds.length; start += LOOKUP_BATCH) {
      stored.push(
        ...(await this.unwrap(
          getBySources(entryIds.slice(start, start + LOOKUP_BATCH)),
          'getBySources'
        ))
      );
    }
    const dimensions = this.embedding.dimensions;
    for (const embedding of stored) {
      const metadata = embedding.metadata;
      if (embedding.sourceType !== 'message' || metadata?.index !== MESSAGE_INDEX_MARK.index) {
        continue;
      }
      if (metadata.model !== this.model) continue;
      if (dimensions > 0 && embedding.vector.length !== dimensions) continue;
      found.set(embedding.sourceId, Float32Array.from(embedding.vector));
    }
    return found;
  }

  private async unwrap<T>(pending: Promise<MemoryResult<T>>, operation: string): Promise<T> {
    const result = await pending;
    if (!result.success) throw new Error(`Message index ${operation} failed: ${result.error}`);
    return result.data;
  }
}
