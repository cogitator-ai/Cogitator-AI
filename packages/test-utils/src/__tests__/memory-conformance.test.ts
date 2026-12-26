import { AssertionError } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_ENTRY_TYPES,
  MEMORY_FILE_CONFLICT,
  type Embedding,
  type EmbeddingAdapter,
  type ListThreadsOptions,
  type MemoryAdapter,
  type MemoryChange,
  type MemoryChangeListener,
  type MemoryEntity,
  type MemoryEntry,
  type MemoryEntryType,
  type MemoryFileAdapter,
  type MemoryFileFilter,
  type MemoryFileVersion,
  type MemoryItem,
  type MemoryItemAdapter,
  type MemoryItemScope,
  type MemoryResult,
  type SemanticSearchOptions,
  type Thread,
  type ThreadPage,
} from '@cogitator-ai/types';
import {
  embeddingAdapterConformanceCases,
  memoryAdapterConformanceCases,
  memoryFileAdapterConformanceCases,
  memoryItemAdapterConformanceCases,
} from '../conformance';
import { MockMemoryAdapter } from '../mocks/mock-memory-adapter';

type Copy = <T>(value: T) => T;

interface ConformanceCase {
  name: string;
  skip?: string;
  run(): Promise<void>;
}

/**
 * The cases an adapter breaks, by name. A case that ends on anything but an `AssertionError` is
 * marked, so a case that crashes is not taken for one that found the fault.
 */
async function brokenCases(cases: readonly ConformanceCase[]): Promise<string[]> {
  const outcomes = await Promise.all(
    cases.map(async ({ name, run }) => {
      try {
        await run();
        return [];
      } catch (error) {
        return [error instanceof AssertionError ? name : `${name} crashed: ${String(error)}`];
      }
    })
  );
  return outcomes.flat();
}

/** `broken` of every faulty adapter by the name of its fault */
async function brokenByFault<F extends { broken: readonly string[] }>(
  faults: Record<string, F>,
  casesOf: (fault: F) => readonly ConformanceCase[]
): Promise<Record<string, string[]>> {
  const found = await Promise.all(
    Object.entries(faults).map(
      async ([name, fault]) => [name, (await brokenCases(casesOf(fault))).sort()] as const
    )
  );
  return Object.fromEntries(found);
}

/** What `brokenByFault` should find */
function expectedByFault(
  faults: Record<string, { broken: readonly string[] }>
): Record<string, readonly string[]> {
  return Object.fromEntries(
    Object.entries(faults).map(([name, { broken }]) => [name, [...broken].sort()])
  );
}

type Method<A extends unknown[], T> = (...args: A) => Promise<MemoryResult<T>>;

/** `method` with its data changed on the way out */
function changed<A extends unknown[], T>(
  method: Method<A, T>,
  change: (data: T, ...args: A) => T
): Method<A, T> {
  return async (...args) => {
    const result = await method(...args);
    return result.success ? { success: true, data: change(result.data, ...args) } : result;
  };
}

/** `method` that reports success with `data` where it should refuse */
function accepting<A extends unknown[], T>(
  method: Method<A, T>,
  data: (...args: A) => T
): Method<A, T> {
  return async (...args) => {
    const result = await method(...args);
    return result.success ? result : { success: true, data: data(...args) };
  };
}

/** A copy a store would keep: dates stay dates, functions and undefined fields are left out */
function stored<T>(value: T): T {
  if (value instanceof Date) return new Date(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => stored(item)) as T;
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, field]) => field !== undefined && typeof field !== 'function')
      .map(([key, field]) => [key, stored(field as unknown)])
  ) as T;
}

const done = <T>(data: T): MemoryResult<T> => ({ success: true, data });
const refuse = (error: string): { success: false; error: string } => ({
  success: false,
  error,
});

const without = <T extends object, K extends keyof T>(value: T, ...keys: K[]): Omit<T, K> =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key as K))) as Omit<
    T,
    K
  >;

const typeOf = (entry: MemoryEntry) => entry.type ?? 'message';

/**
 * A memory adapter that keeps the whole contract, the one faulty adapters are made from. `copy`
 * is how values go in and out.
 */
function correctMemoryAdapter(copy: Copy = stored): Required<MemoryAdapter> {
  const threads = new Map<string, Thread>();
  let entries: MemoryEntry[] = [];
  let seq = 0;
  let named = 0;
  const newId = (kind: string) => `${kind}-${named++}`;
  const listeners = new Set<MemoryChangeListener>();

  const report = (change: MemoryChange) => {
    for (const listener of listeners) {
      try {
        listener(change);
      } catch {
        continue;
      }
    }
  };
  const find = (id: string | null | undefined) => entries.find((entry) => entry.id === id);
  const replace = (id: string, next: MemoryEntry) => {
    entries = entries.map((entry) => (entry.id === id ? next : entry));
  };
  const moveLeaf = (thread: Thread, leaf: string | null | undefined) => {
    const { activeLeafId: _, ...rest } = thread;
    const moved: Thread = { ...rest, ...(leaf && { activeLeafId: leaf }) };
    threads.set(thread.id, moved);
    return done(copy(moved));
  };
  const branch = (leaf: string | null | undefined): MemoryEntry[] => {
    const entry = find(leaf);
    return entry ? [...branch(entry.parentId), entry] : [];
  };
  const read = (
    from: readonly MemoryEntry[],
    options: {
      limit?: number;
      types?: readonly MemoryEntryType[] | 'all';
      includeToolCalls?: boolean;
    }
  ) => {
    const { limit = 0, types = CONVERSATION_ENTRY_TYPES, includeToolCalls } = options;
    if (!Number.isInteger(limit) || limit < 0) return refuse(`limit ${limit} is not valid`);
    return done(
      from
        .filter((entry) => types === 'all' || types.includes(typeOf(entry)))
        .slice(-limit)
        .map((entry) => {
          const { toolCalls, toolResults, ...plain } = copy(entry);
          return includeToolCalls ? { ...plain, toolCalls, toolResults } : plain;
        })
        .map((entry) => copy(entry))
    );
  };

  return {
    provider: 'memory',
    connect: async () => done(undefined),
    disconnect: async () => done(undefined),
    healthCheck: async () => done(undefined),

    async createThread(agentId, metadata = {}, threadId = newId('thread')) {
      if (threadId === '') return refuse('a thread needs an id');
      const now = new Date();
      const thread: Thread = {
        createdAt: now,
        ...threads.get(threadId),
        id: threadId,
        agentId,
        metadata,
        updatedAt: now,
      };
      threads.set(threadId, copy(thread));
      return done(copy(thread));
    },
    getThread: async (threadId) => done(copy(threads.get(threadId) ?? null)),
    async updateThread(threadId, metadata) {
      const thread = threads.get(threadId);
      if (!thread) return refuse('no such thread');
      const updated = {
        ...thread,
        metadata: { ...thread.metadata, ...metadata },
        updatedAt: new Date(),
      };
      threads.set(threadId, copy(updated));
      return done(copy(updated));
    },
    async deleteThread(threadId) {
      threads.delete(threadId);
      entries = entries.filter((entry) => entry.threadId !== threadId);
      report({ type: 'thread-deleted', threadId });
      return done(undefined);
    },
    async listThreads({ agentId, metadata = {}, updatedAfter, limit = 50, cursor, order } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) return refuse('bad limit');
      if (Object.keys(metadata).some((key) => !/^[\w.-]+$/.test(key))) return refuse('bad key');
      const start = Number(cursor ?? 0);
      if (!Number.isInteger(start)) return refuse('bad cursor');
      const sign = order === 'asc' ? 1 : -1;
      const matching = [...threads.values()]
        .filter(
          (thread) =>
            (agentId === undefined || thread.agentId === agentId) &&
            (!updatedAfter || thread.updatedAt >= updatedAfter) &&
            Object.entries(metadata).every(([key, value]) => thread.metadata[key] === value)
        )
        .sort((a, b) => sign * (+a.updatedAt - +b.updatedAt || a.id.localeCompare(b.id)));
      const end = start + limit;
      return done({
        threads: copy(matching.slice(start, end)),
        ...(end < matching.length && { nextCursor: String(end) }),
      });
    },

    async addEntry({ activate = true, ...entry }) {
      const id = entry.id ?? newId('entry');
      const thread = threads.get(entry.threadId);
      if (!thread) return refuse('no such thread');
      if (!/^[\w-]{1,128}$/.test(id) || find(id)) return refuse('the id cannot be used');
      const parentId = entry.parentId === undefined ? thread.activeLeafId : entry.parentId;
      if (parentId && find(parentId)?.threadId !== thread.id) return refuse('no such parent');
      const added: MemoryEntry = {
        createdAt: new Date(),
        type: entry.message.role === 'tool' ? 'tool_result' : 'message',
        ...entry,
        id,
        parentId: parentId ?? null,
        seq: seq++,
      };
      entries.push(copy(added));
      if (activate) moveLeaf(thread, id);
      report({ type: 'entry-added', entry: copy(added) });
      return done(copy(added));
    },
    getEntries: async ({ threadId, before, after, ...options }) =>
      read(
        entries
          .filter(
            (entry) =>
              entry.threadId === threadId &&
              (!before || entry.createdAt < before) &&
              (!after || entry.createdAt > after)
          )
          .sort((a, b) => +a.createdAt - +b.createdAt),
        options
      ),
    getEntry: async (entryId) => done(copy(find(entryId) ?? null)),
    async deleteEntry(entryId) {
      const gone = find(entryId);
      if (!gone) return done(undefined);
      entries = entries
        .filter((entry) => entry !== gone)
        .map((entry) =>
          entry.parentId === entryId ? { ...entry, parentId: gone.parentId } : entry
        );
      const thread = threads.get(gone.threadId);
      if (thread?.activeLeafId === entryId) moveLeaf(thread, gone.parentId);
      report({ type: 'entry-deleted', entryId, threadId: gone.threadId });
      return done(undefined);
    },
    async clearThread(threadId) {
      entries = entries.filter((entry) => entry.threadId !== threadId);
      const thread = threads.get(threadId);
      if (thread) moveLeaf(thread, null);
      report({ type: 'thread-cleared', threadId });
      return done(undefined);
    },

    async getPath({ threadId, leafId, before, ...options }) {
      const path = branch(leafId ?? threads.get(threadId)?.activeLeafId);
      const end = before === undefined ? path.length : path.findIndex(({ id }) => id === before);
      return read(path.slice(0, end), options);
    },
    async redactEntry(entryId, { at, reason }) {
      const entry = find(entryId);
      if (!entry) return done(null);
      if (!CONVERSATION_ENTRY_TYPES.includes(typeOf(entry)))
        return refuse('not a conversation entry');
      const redacted: MemoryEntry = {
        ...entry,
        message: { role: entry.message.role, content: '[redacted]' },
        toolCalls: entry.toolCalls?.map(({ id, name }) => ({ id, name, arguments: {} })),
        toolResults: entry.toolResults?.map(({ callId, name }) => ({
          callId,
          name,
          result: '[redacted]',
        })),
        metadata: { redacted: { at: at.toISOString(), reason } },
      };
      replace(entryId, copy(redacted));
      report({ type: 'entry-redacted', entryId, threadId: entry.threadId });
      return done(copy(redacted));
    },
    async rewind(threadId, toEntryId) {
      const thread = threads.get(threadId);
      const onBranch = branch(thread?.activeLeafId).some(({ id }) => id === toEntryId);
      return thread && onBranch ? moveLeaf(thread, toEntryId) : refuse('not on the active branch');
    },
    async checkout(threadId, entryId) {
      const thread = threads.get(threadId);
      return thread && find(entryId)?.threadId === threadId
        ? moveLeaf(thread, entryId)
        : refuse('not an entry of the thread');
    },
    async forkThread(threadId, atEntryId, newThreadId = newId('thread')) {
      const origin = threads.get(threadId);
      if (!origin || find(atEntryId)?.threadId !== threadId) return refuse('nothing to fork');
      const fork: Thread = {
        ...origin,
        id: newThreadId,
        metadata: { ...origin.metadata, forkedFrom: { threadId, entryId: atEntryId } },
      };
      let parentId: string | null = null;
      for (const entry of branch(atEntryId)) {
        const id = newId('entry');
        const metadata = { ...entry.metadata, forkOf: entry.id };
        entries.push(copy({ ...entry, id, threadId: newThreadId, parentId, metadata, seq: seq++ }));
        parentId = id;
      }
      return moveLeaf(fork, parentId);
    },
    onChange(listener) {
      const own: MemoryChangeListener = (change) => listener(change);
      listeners.add(own);
      return () => listeners.delete(own);
    },
  };
}

const inScope = (scope: MemoryItemScope, seenBy: MemoryItemScope, exactly: boolean) =>
  (['userId', 'projectId', 'threadId'] as const).every(
    (key) => scope[key] === seenBy[key] || (!exactly && scope[key] === undefined)
  );

const oneOf = <T>(allowed: readonly T[] | undefined, value: T | undefined) =>
  allowed === undefined || (value !== undefined && allowed.includes(value));

const scopeMatches = (
  scope: MemoryItemScope,
  filter: { agentId: string; visibleTo?: MemoryItemScope; scope?: MemoryItemScope }
) =>
  scope.agentId === filter.agentId &&
  (!filter.visibleTo || inScope(scope, filter.visibleTo, false)) &&
  (!filter.scope || inScope(scope, filter.scope, true));

const normalized = (name: string) =>
  name.toLowerCase().replace(/\s+/g, ' ').trim().replace(/^the /, '');

function correctItemAdapter(copy: Copy = stored): Required<MemoryItemAdapter> {
  const items = new Map<string, MemoryItem>();
  const entities = new Map<string, MemoryEntity>();
  return {
    async putItem(item) {
      items.set(item.id, copy(item));
      return done(copy(item));
    },
    getItem: async (id) => done(copy(items.get(id) ?? null)),
    findItems: async (filter) =>
      done(
        copy(
          [...items.values()]
            .filter(
              (item) =>
                scopeMatches(item.scope, filter) &&
                oneOf(filter.ids, item.id) &&
                oneOf(filter.slots, item.slot) &&
                oneOf(filter.entityIds, item.entityId) &&
                oneOf(filter.kinds, item.kind) &&
                oneOf(filter.statuses, item.status) &&
                (filter.includeExpired || !item.expiredAt || item.expiredAt > new Date())
            )
            .sort((a, b) => +a.recordedAt - +b.recordedAt || a.id.localeCompare(b.id))
        )
      ),
    async deleteItems(ids) {
      for (const id of ids) items.delete(id);
      return done(undefined);
    },
    async countRetrieved(ids, at) {
      for (const id of new Set(ids)) {
        const item = items.get(id);
        if (!item) continue;
        const timesRetrieved = (item.timesRetrieved ?? 0) + 1;
        items.set(id, { ...item, timesRetrieved, lastRetrievedAt: at });
      }
      return done(undefined);
    },
    async putEntity(entity) {
      entities.set(entity.id, copy(entity));
      return done(copy(entity));
    },
    findEntities: async ({ agentId, ids, names }) =>
      done(
        copy(
          [...entities.values()].filter(
            (entity) =>
              entity.scope.agentId === agentId &&
              oneOf(ids, entity.id) &&
              (!names ||
                [entity.name, ...entity.aliases].some((n) => names.includes(normalized(n))))
          )
        )
      ),
    async deleteEntities(ids) {
      for (const id of ids) entities.delete(id);
      return done(undefined);
    },
  };
}

function correctFileAdapter(copy: Copy = stored, checksPlaces = true): Required<MemoryFileAdapter> {
  let versions: MemoryFileVersion[] = [];
  const place = ({ scope, path, sequence }: MemoryFileVersion) =>
    JSON.stringify([scope.agentId, scope.userId, scope.projectId, scope.threadId, path, sequence]);
  const change = (ids: readonly string[], fields: Partial<MemoryFileVersion>) => {
    versions = versions.map((one) => (ids.includes(one.id) ? { ...one, ...fields } : one));
    return done(undefined);
  };
  const find = (filter: MemoryFileFilter) =>
    versions
      .filter(
        (one) =>
          scopeMatches(one.scope, filter) &&
          oneOf(filter.ids, one.id) &&
          oneOf(filter.paths, one.path) &&
          one.path.startsWith(filter.prefix ?? '')
      )
      .sort(
        (a, b) => +a.createdAt - +b.createdAt || a.sequence - b.sequence || a.id.localeCompare(b.id)
      );
  return {
    async putFileVersions(added) {
      const taken = new Set(versions.map(place));
      if (checksPlaces && added.some((one) => taken.has(place(one))))
        return refuse(MEMORY_FILE_CONFLICT);
      versions.push(...copy(added));
      return done(copy(added));
    },
    findFileVersions: async (filter) => done(copy(find(filter))),
    async findFileHeads({ place: at, ...filter }) {
      const seen = find(filter).filter(
        (one) =>
          !one.withdrawn &&
          (!at || one.place?.threadId !== at.threadId || at.pathIds.includes(one.place.entryId))
      );
      const newer = (one: MemoryFileVersion) => (other: MemoryFileVersion) =>
        other.sequence > one.sequence &&
        place({ ...other, sequence: 0 }) === place({ ...one, sequence: 0 });
      return done(copy(seen.filter((one) => !seen.some(newer(one)))));
    },
    redactFileVersions: async (ids, { content, sha256, ...redacted }) =>
      change(ids, { content, sha256, redacted }),
    withdrawFileVersions: async (ids, at) => change(ids, { withdrawn: { at } }),
    async deleteFileVersions(ids) {
      versions = versions.filter((one) => !ids.includes(one.id));
      return done(undefined);
    },
  };
}

function correctEmbeddingAdapter(): Required<EmbeddingAdapter> {
  let embeddings: Embedding[] = [];
  const cosine = (a: readonly number[], b: readonly number[]) =>
    a.reduce((sum, value, i) => sum + value * b[i], 0) / (Math.hypot(...a) * Math.hypot(...b));
  const matches = (
    { sourceType, metadata = {} }: Embedding,
    filter: NonNullable<SemanticSearchOptions['filter']>
  ) =>
    oneOf(filter.sourceType && [filter.sourceType], sourceType) &&
    oneOf(filter.sourceTypes, sourceType) &&
    (!filter.agentId || metadata.agentId === filter.agentId) &&
    (!filter.threadId || metadata.threadId === filter.threadId) &&
    (!filter.userId || [filter.userId, undefined].includes(metadata.userId as string)) &&
    Object.entries(filter.metadata ?? {}).every(([key, value]) => metadata[key] === value);
  const store = (embedding: Omit<Embedding, 'id' | 'createdAt'>) => {
    const added = { ...embedding, id: randomUUID(), createdAt: new Date() };
    embeddings.push(stored(added));
    return done(added);
  };
  return {
    addEmbedding: async (embedding) => store(embedding),
    search: async ({ vector = [], limit = 10, threshold = 0, filter = {} }) =>
      done(
        embeddings
          .filter((one) => matches(one, filter))
          .map((one) => ({ ...stored(one), score: cosine(one.vector, vector) }))
          .filter(({ score }) => score >= threshold)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit)
      ),
    async deleteEmbedding(id) {
      embeddings = embeddings.filter((one) => one.id !== id);
      return done(undefined);
    },
    async deleteBySource(sourceId) {
      embeddings = embeddings.filter((one) => one.sourceId !== sourceId);
      return done(undefined);
    },
    async deleteByFilter(filter) {
      if (Object.keys(filter).length === 0) return refuse('a filter needs a condition');
      embeddings = embeddings.filter((one) => !matches(one, filter));
      return done(undefined);
    },
    getBySources: async (ids) =>
      done(stored(embeddings.filter((one) => ids.includes(one.sourceId)))),
    async replaceBySource(embedding) {
      embeddings = embeddings.filter((one) => one.sourceId !== embedding.sourceId);
      return store(embedding);
    },
  };
}

interface Fault<A> {
  /** What the faulty adapter does differently, on top of a correct one */
  change: (good: Required<A>) => Partial<A>;
  /** The cases that must notice */
  broken: readonly string[];
}

const MEMORY_FAULTS: Record<string, Fault<MemoryAdapter>> = {
  'wipes the entries of a thread created again': {
    change: (good) => ({
      createThread: async (agentId, metadata, threadId) => {
        if (threadId) await good.clearThread(threadId);
        return good.createThread(agentId, metadata, threadId);
      },
    }),
    broken: ['thread-lifecycle', 'reports-changes'],
  },
  'keeps the metadata of a thread created again': {
    change: (good) => ({
      createThread: async (agentId, metadata, threadId) => {
        const known = threadId ? await good.getThread(threadId) : undefined;
        return known?.success && known.data
          ? done(known.data)
          : good.createThread(agentId, metadata, threadId);
      },
    }),
    broken: ['thread-lifecycle'],
  },
  'gives dates back as text': {
    change: (good) => ({
      createThread: changed(good.createThread, (thread) => ({
        ...thread,
        createdAt: thread.createdAt.toISOString() as unknown as Date,
      })),
    }),
    broken: ['thread-lifecycle'],
  },
  'updates a missing thread without a word': {
    change: (good) => ({
      updateThread: accepting(good.updateThread, (id, metadata) => ({
        id,
        agentId: '',
        metadata,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    }),
    broken: ['missing-thread'],
  },
  'replaces metadata on update': {
    change: (good) => ({
      updateThread: async (id, metadata) => {
        const known = await good.getThread(id);
        if (!known.success || !known.data) return refuse('no such thread');
        return good.createThread(known.data.agentId, metadata, id);
      },
    }),
    broken: ['update-merges-metadata', 'concurrent-updates'],
  },
  'leaves updatedAt alone on update': {
    change: (good) => ({
      updateThread: changed(good.updateThread, (thread) => ({
        ...thread,
        updatedAt: thread.createdAt,
      })),
    }),
    broken: ['update-merges-metadata'],
  },
  'loses one of two updates at once': {
    change: (good) => ({
      updateThread: async (id, metadata) => {
        const known = await good.getThread(id);
        if (!known.success || !known.data) return refuse('no such thread');
        await new Promise((resolve) => setImmediate(resolve));
        return good.createThread(known.data.agentId, { ...known.data.metadata, ...metadata }, id);
      },
    }),
    broken: ['concurrent-updates'],
  },
  'gives entries newest first': {
    change: (good) => ({
      getEntries: changed(good.getEntries, (entries) => entries.reverse()),
    }),
    broken: [
      'entry-order',
      'entry-order-ties',
      'entry-limit-cuts-ties',
      'entry-limit',
      'entry-limit-before',
      'entry-time-window',
      'redacts-an-entry-in-place',
      'tree-entry-types',
    ],
  },
  'sorts entries of one time by their text': {
    change: (good) => ({
      getEntries: changed(good.getEntries, (entries) =>
        entries.sort(
          (a, b) =>
            +a.createdAt - +b.createdAt ||
            String(a.message.content).localeCompare(String(b.message.content))
        )
      ),
    }),
    broken: ['entry-order-ties', 'entry-limit-cuts-ties'],
  },
  'limits to the oldest entries': {
    change: (good) => ({
      getEntries: async ({ limit, ...options }) => {
        const checked = await good.getEntries({ ...options, limit });
        return checked.success && limit
          ? changed(good.getEntries, (entries) => entries.slice(0, limit))(options)
          : checked;
      },
    }),
    broken: ['entry-limit-cuts-ties', 'entry-limit', 'entry-limit-before'],
  },
  'limits before it looks at the time': {
    change: (good) => ({
      getEntries: async ({ before, ...options }) =>
        changed(good.getEntries, (entries) =>
          entries.filter((entry) => !before || entry.createdAt < before)
        )(options),
    }),
    broken: ['entry-limit-before'],
  },
  'takes limit 0 for no entries': {
    change: (good) => ({
      getEntries: changed(good.getEntries, (entries, { limit }) => (limit === 0 ? [] : entries)),
    }),
    broken: ['entry-limit'],
  },
  'accepts a limit that is not a count': {
    change: (good) => ({
      getEntries: accepting(good.getEntries, () => []),
      getPath: accepting(good.getPath, () => []),
    }),
    broken: ['entry-limit', 'tree-path-pages'],
  },
  'counts the time after in': {
    change: (good) => ({
      getEntries: ({ after, ...options }) =>
        good.getEntries({ ...options, ...(after && { after: new Date(+after - 1) }) }),
    }),
    broken: ['entry-time-window'],
  },
  'counts the time before in': {
    change: (good) => ({
      getEntries: ({ before, ...options }) =>
        good.getEntries({ ...options, ...(before && { before: new Date(+before + 1) }) }),
    }),
    broken: ['entry-limit-before', 'entry-time-window'],
  },
  'always gives tool calls': {
    change: (good) => ({
      getEntries: (options) => good.getEntries({ ...options, includeToolCalls: true }),
    }),
    broken: ['tool-calls-on-request'],
  },
  'drops the results of tools': {
    change: (good) => ({
      addEntry: ({ toolResults: _, ...entry }) => good.addEntry(entry),
    }),
    broken: ['tool-calls-on-request', 'unserializable-values', 'redacts-an-entry-in-place'],
  },
  'gives null for a field never set': {
    change: (good) => ({
      getEntry: changed(
        good.getEntry,
        (entry) => entry && { ...entry, event: null as unknown as undefined }
      ),
    }),
    broken: ['missing-not-null'],
  },
  'adds entries to threads that do not exist': {
    change: (good) => ({
      addEntry: async (entry) => {
        const thread = await good.getThread(entry.threadId);
        if (thread.success && !thread.data) await good.createThread('', {}, entry.threadId);
        return good.addEntry(entry);
      },
    }),
    broken: ['entry-needs-thread', 'reports-changes'],
  },
  'gives an entry an id of its own': {
    change: (good) => ({ addEntry: ({ id: _, ...entry }) => good.addEntry(entry) }),
    broken: ['entry-named-id'],
  },
  'accepts an id that is taken': {
    change: (good) => ({
      addEntry: async (entry) => {
        const known = await good.getEntry(entry.id ?? '');
        return known.success && known.data ? done(known.data) : good.addEntry(entry);
      },
    }),
    broken: ['entry-named-id'],
  },
  'accepts an id that could be a path': {
    change: (good) => ({
      addEntry: ({ id, ...entry }) =>
        good.addEntry({ ...entry, ...(id && !id.includes('/') && { id }) }),
    }),
    broken: ['entry-named-id'],
  },
  'keeps deleted entries': {
    change: () => ({ deleteEntry: async () => done(undefined) }),
    broken: [
      'delete-entry',
      'redacts-an-entry-in-place',
      'reports-changes',
      'tree-delete-splices',
      'tree-delete-branch-point',
      'tree-checkout-of-deleted',
    ],
  },
  'fails to delete an entry twice': {
    change: (good) => ({
      deleteEntry: async (id) => {
        const known = await good.getEntry(id);
        return known.success && known.data ? good.deleteEntry(id) : refuse('no such entry');
      },
    }),
    broken: ['delete-entry'],
  },
  'clears the metadata with the entries': {
    change: (good) => ({
      clearThread: async (id) => {
        const known = await good.getThread(id);
        if (known.success && known.data) await good.createThread(known.data.agentId, {}, id);
        return good.clearThread(id);
      },
    }),
    broken: ['clear-thread'],
  },
  'leaves the entries of a deleted thread behind': {
    change: (good) => {
      const left = new Map<string, MemoryEntry[]>();
      return {
        deleteThread: async (id) => {
          const entries = await good.getEntries({ threadId: id });
          if (entries.success) left.set(id, entries.data);
          return good.deleteThread(id);
        },
        getEntries: changed(good.getEntries, (entries, { threadId }) => [
          ...(left.get(threadId) ?? []),
          ...entries,
        ]),
      };
    },
    broken: ['delete-thread-cascades'],
  },
  'finds an entry of a deleted thread by its id': {
    change: (good) => {
      const known = new Map<string, MemoryEntry>();
      return {
        addEntry: changed(good.addEntry, (entry) => {
          known.set(entry.id, entry);
          return entry;
        }),
        deleteEntry: async (id) => {
          known.delete(id);
          return good.deleteEntry(id);
        },
        getEntry: changed(good.getEntry, (entry, id) => entry ?? known.get(id) ?? null),
      };
    },
    broken: ['delete-thread-cascades'],
  },
  'hands out what it stores': {
    change: () => correctMemoryAdapter((value) => value),
    broken: ['returns-copies', 'unserializable-values'],
  },
  'ignores the metadata filter of a list': {
    change: (good) => ({
      listThreads: async (options = {}) => {
        const checked = await good.listThreads(options);
        return checked.success ? good.listThreads({ ...options, metadata: undefined }) : checked;
      },
    }),
    broken: ['list-threads-filters', 'list-threads-edges'],
  },
  'compares metadata as text': {
    change: (good) => ({
      listThreads: async ({ metadata = {}, ...options } = {}) => {
        const checked = await good.listThreads({ ...options, metadata });
        return checked.success
          ? changed<[ListThreadsOptions], ThreadPage>(good.listThreads, ({ threads }) => ({
              threads: threads.filter((thread) =>
                Object.entries(metadata).every(
                  ([key, value]) => String(thread.metadata[key]) === String(value)
                )
              ),
            }))({ ...options, cursor: undefined, limit: 500 })
          : checked;
      },
    }),
    broken: ['list-threads-filters', 'list-threads-pages', 'list-threads-edges'],
  },
  'ignores the order of a list': {
    change: (good) => ({
      listThreads: (options) => good.listThreads({ ...options, order: 'desc' }),
    }),
    broken: ['list-threads-filters'],
  },
  'leaves out a thread updated at updatedAfter': {
    change: (good) => ({
      listThreads: ({ updatedAfter, ...options } = {}) =>
        good.listThreads({
          ...options,
          ...(updatedAfter && { updatedAfter: new Date(+updatedAfter + 1) }),
        }),
    }),
    broken: ['list-threads-edges'],
  },
  'gives a cursor on the last page': {
    change: (good) => ({
      listThreads: changed(good.listThreads, (page, { limit = 50, cursor = '0' } = {}) => ({
        ...page,
        ...(page.threads.length === limit && { nextCursor: String(Number(cursor) + limit) }),
      })),
    }),
    broken: ['list-threads-pages', 'list-threads-edges'],
  },
  'gives no cursor': {
    change: (good) => ({
      listThreads: changed(good.listThreads, ({ threads }) => ({ threads })),
    }),
    broken: ['list-threads-pages', 'list-threads-edges'],
  },
  'repeats the last thread of a page on the next': {
    change: (good) => ({
      listThreads: changed(good.listThreads, ({ threads, nextCursor }) => ({
        threads,
        ...(nextCursor && { nextCursor: String(Number(nextCursor) - 1) }),
      })),
    }),
    broken: ['list-threads-pages', 'list-threads-edges'],
  },
  'reads a dotted key as a path': {
    change: (good) => ({
      listThreads: (options = {}) =>
        Object.keys(options.metadata ?? {}).some((key) => key.includes('.'))
          ? Promise.resolve(done({ threads: [] }))
          : good.listThreads(options),
    }),
    broken: ['list-threads-edges'],
  },
  'matches an array by one of its items': {
    change: (good) => ({
      listThreads: ({ metadata: { list: _, ...metadata } = {}, ...options } = {}) =>
        good.listThreads({ ...options, metadata }),
    }),
    broken: ['list-threads-edges'],
  },
  ...Object.fromEntries(
    (
      [
        ['a page of nothing', (options) => options.limit === 0],
        ['a page of any size', (options) => (options.limit ?? 0) > 500],
        ['any cursor', (options) => options.cursor === 'not a cursor'],
        ['any metadata key', (options) => "a'b" in (options.metadata ?? {})],
      ] satisfies [string, (options: ListThreadsOptions) => boolean][]
    ).map(([what, accepted]): [string, Fault<MemoryAdapter>] => [
      `lists threads with ${what}`,
      {
        change: (good) => ({
          listThreads: async (options = {}) =>
            accepted(options) ? done({ threads: [] }) : good.listThreads(options),
        }),
        broken: ['list-threads-refuses-bad-input'],
      },
    ])
  ),
  'throws on metadata it cannot store': {
    change: (good) => ({
      createThread: async (agentId, metadata, threadId) => {
        structuredClone(metadata);
        return good.createThread(agentId, metadata, threadId);
      },
    }),
    broken: ['unserializable-values'],
  },
  'stores a thread it refuses': {
    change: (good) => ({
      createThread: async (agentId, metadata, threadId) => {
        const created = await good.createThread(agentId, metadata, threadId);
        return typeof metadata?.run === 'function' ? refuse('not storable') : created;
      },
    }),
    broken: ['unserializable-values'],
  },
  'stores an entry it refuses': {
    change: (good) => ({
      addEntry: async (entry) => {
        const added = await good.addEntry(entry);
        const result = entry.toolResults?.[0]?.result as { fn?: unknown } | undefined;
        return typeof result?.fn === 'function' ? refuse('not storable') : added;
      },
    }),
    broken: ['unserializable-values'],
  },
  'keeps the arguments of a redacted call': {
    change: (good) => ({
      getEntry: changed(
        good.getEntry,
        (entry) =>
          entry && {
            ...entry,
            toolCalls: entry.toolCalls?.map((call) => ({ ...call, argumentsError: 'bad 4111' })),
          }
      ),
    }),
    broken: ['redacts-an-entry-in-place'],
  },
  'redacts by adding an entry': {
    change: (good) => ({
      redactEntry: async (id, redaction) => {
        const redacted = await good.redactEntry(id, redaction);
        if (!redacted.success || !redacted.data) return redacted;
        const { threadId, message, metadata, tokenCount } = redacted.data;
        await good.addEntry({ threadId, message, metadata, tokenCount });
        return redacted;
      },
    }),
    broken: ['redacts-an-entry-in-place'],
  },
  'redacts events too': {
    change: (good) => ({
      redactEntry: accepting(good.redactEntry, () => null),
    }),
    broken: ['redacts-an-entry-in-place'],
  },
  'redacts without a word to its listeners': {
    change: (good) => ({
      onChange: (listener) =>
        good.onChange((change) => {
          if (change.type !== 'entry-redacted') listener(change);
        }),
    }),
    broken: ['redacts-an-entry-in-place'],
  },
  'accepts an empty thread id': {
    change: (good) => ({
      createThread: (agentId, metadata, threadId) =>
        good.createThread(agentId, metadata, threadId === '' ? 'empty' : threadId),
    }),
    broken: ['refuses-empty-thread-id'],
  },
  'keeps calling a listener that stopped': {
    change: (good) => ({
      onChange: (listener) => {
        good.onChange(listener);
        return () => undefined;
      },
    }),
    broken: ['reports-changes'],
  },
  'fails a write when a listener throws': {
    change: (good) => {
      const listeners: MemoryChangeListener[] = [];
      return {
        onChange: (listener) => {
          listeners.push(listener);
          return good.onChange(listener);
        },
        addEntry: async (entry) => {
          const added = await good.addEntry(entry);
          if (!added.success) return added;
          try {
            for (const listener of listeners) listener({ type: 'entry-added', entry: added.data });
          } catch (error) {
            return refuse(String(error));
          }
          return added;
        },
      };
    },
    broken: ['reports-changes'],
  },
  'names the wrong entry in a change': {
    change: (good) => ({
      onChange: (listener) =>
        good.onChange((change) =>
          listener(change.type === 'entry-deleted' ? { ...change, entryId: 'other' } : change)
        ),
    }),
    broken: ['reports-changes'],
  },
  'is not healthy when connected': {
    change: () => ({ healthCheck: async () => refuse('down') }),
    broken: ['health-check'],
  },
  'does not link an entry to the one before it': {
    change: (good) => ({
      addEntry: ({ parentId = null, ...entry }) => good.addEntry({ ...entry, parentId }),
    }),
    broken: [
      'redacts-an-entry-in-place',
      'tree-appends-to-active-leaf',
      'tree-branches',
      'tree-path-pages',
      'tree-checkout-and-rewind',
      'tree-fork-thread',
      'tree-entry-types',
      'tree-delete-splices',
      'tree-delete-branch-point',
      'tree-checkout-of-deleted',
      'tree-concurrent-appends',
    ],
  },
  'moves the active leaf when told not to': {
    change: (good) => ({
      addEntry: ({ activate: _, ...entry }) => good.addEntry(entry),
    }),
    broken: ['tree-branches', 'tree-new-root'],
  },
  'follows an entry of another thread': {
    change: (good) => ({
      addEntry: async ({ parentId, ...entry }) => {
        const parent = await good.getEntry(parentId ?? '');
        const known = parent.success && parent.data?.threadId === entry.threadId;
        return good.addEntry({ ...entry, ...((known || parentId === null) && { parentId }) });
      },
    }),
    broken: ['tree-branches'],
  },
  'reads a null parent as none given': {
    change: (good) => ({
      addEntry: ({ parentId, ...entry }) =>
        good.addEntry({ ...entry, ...(parentId && { parentId }) }),
    }),
    broken: ['tree-new-root'],
  },
  'reads only the active branch': {
    change: (good) => ({ getPath: ({ leafId: _, ...options }) => good.getPath(options) }),
    broken: ['tree-branches', 'tree-delete-branch-point'],
  },
  'limits a path to its start': {
    change: (good) => ({
      getPath: async ({ limit, ...options }) => {
        const checked = await good.getPath({ ...options, limit });
        return checked.success && limit
          ? changed(good.getPath, (path) => path.slice(0, limit))(options)
          : checked;
      },
    }),
    broken: ['tree-path-pages'],
  },
  'rewinds to any entry': {
    change: (good) => ({ rewind: good.checkout }),
    broken: ['tree-checkout-and-rewind', 'tree-checkout-of-deleted'],
  },
  'checks out what it does not have': {
    change: (good) => ({
      checkout: accepting(good.checkout, (id) => ({
        id,
        agentId: '',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    }),
    broken: ['tree-checkout-and-rewind', 'tree-checkout-of-deleted'],
  },
  'forks the whole thread': {
    change: (good) => ({
      forkThread: async (threadId, _at, newThreadId) => {
        const path = await good.getPath({ threadId });
        const last = path.success ? path.data.at(-1) : undefined;
        return good.forkThread(threadId, last?.id ?? '', newThreadId);
      },
    }),
    broken: ['tree-fork-thread'],
  },
  'moves the entries into the fork': {
    change: (good) => ({
      forkThread: async (threadId, at, newThreadId) => {
        const fork = await good.forkThread(threadId, at, newThreadId);
        await good.clearThread(threadId);
        return fork;
      },
    }),
    broken: ['tree-fork-thread'],
  },
  'gives events with the conversation': {
    change: (good) => ({
      getEntries: ({ types = 'all', ...options }) => good.getEntries({ ...options, types }),
    }),
    broken: ['tree-entry-types'],
  },
  'takes every entry for a message': {
    change: (good) => ({
      addEntry: ({ type: _, ...entry }) => good.addEntry({ ...entry, type: 'message' }),
    }),
    broken: ['redacts-an-entry-in-place', 'tree-entry-types'],
  },
  'cuts the branch at a deleted entry': {
    change: (good) => {
      const deleted = new Set<string>();
      return {
        deleteEntry: async (id) => {
          deleted.add(id);
          return good.deleteEntry(id);
        },
        getEntry: changed(
          good.getEntry,
          (entry) => entry && { ...entry, ...(deleted.size > 0 && { parentId: 'gone' }) }
        ),
      };
    },
    broken: ['tree-delete-splices', 'tree-delete-branch-point'],
  },
  'puts appends made at once after one entry': {
    change: (good) => ({
      addEntry: async (entry) => {
        const thread = await good.getThread(entry.threadId);
        const leaf = thread.success ? thread.data?.activeLeafId : undefined;
        await new Promise((resolve) => setImmediate(resolve));
        return good.addEntry({ parentId: leaf ?? null, ...entry });
      },
    }),
    broken: ['tree-concurrent-appends'],
  },
};

const ITEM_FAULTS: Record<string, Fault<MemoryItemAdapter>> = {
  'loses a field': {
    change: (good) => ({ putItem: (item) => good.putItem(without(item, 'lastRetrievedAt')) }),
    broken: ['item-round-trip'],
  },
  'gives null for a field never set': {
    change: (good) => ({
      getItem: changed(
        good.getItem,
        (item) => item && { ...item, slot: item.slot ?? (null as unknown as undefined) }
      ),
    }),
    broken: ['item-without-optional-fields', 'count-retrieved'],
  },
  'keeps the first item of an id': {
    change: (good) => ({
      putItem: async (item) => {
        const known = await good.getItem(item.id);
        return known.success && known.data ? done(known.data) : good.putItem(item);
      },
    }),
    broken: ['item-replaced-by-id'],
  },
  'fails on an item it does not have': {
    change: (good) => ({
      getItem: async (id) => {
        const found = await good.getItem(id);
        return found.success && !found.data ? refuse('no such item') : found;
      },
    }),
    broken: ['missing-item-is-null', 'delete-items', 'count-retrieved'],
  },
  ...Object.fromEntries(
    (['ids', 'slots', 'entityIds', 'kinds', 'statuses'] as const).map(
      (key): [string, Fault<MemoryItemAdapter>] => [
        `ignores the filter ${key}`,
        {
          change: (good) => ({ findItems: (filter) => good.findItems(without(filter, key)) }),
          broken: key === 'statuses' ? ['find-filters', 'find-visible-to'] : ['find-filters'],
        },
      ]
    )
  ),
  'finds items of every scope': {
    change: (good) => ({ findItems: (filter) => good.findItems(without(filter, 'visibleTo')) }),
    broken: ['find-visible-to'],
  },
  'shows a user only their own items': {
    change: (good) => ({
      findItems: ({ visibleTo, ...filter }) =>
        good.findItems({ ...filter, ...(visibleTo && { scope: visibleTo }) }),
    }),
    broken: ['find-visible-to'],
  },
  ...Object.fromEntries(
    (['userId', 'projectId', 'threadId'] as const).map(
      (key): [string, Fault<MemoryItemAdapter>] => [
        `shows items of any ${key}`,
        {
          change: (good) => ({
            findItems: async ({ visibleTo, ...filter }) =>
              changed(good.findItems, (items) =>
                items.filter(
                  ({ scope }) => !visibleTo || inScope(without(scope, key), visibleTo, false)
                )
              )(filter),
          }),
          broken: ['find-visible-to'],
        },
      ]
    )
  ),
  'takes an exact scope for a visible one': {
    change: (good) => ({
      findItems: ({ scope, ...filter }) =>
        good.findItems({ ...filter, ...(scope && { visibleTo: scope }) }),
    }),
    broken: ['find-scope'],
  },
  ...Object.fromEntries(
    (
      [
        ['gives items in the order they were written', () => 0],
        [
          'gives items of one time in the order they were written',
          (a, b) => +a.recordedAt - +b.recordedAt,
        ],
      ] satisfies [string, (a: MemoryItem, b: MemoryItem) => number][]
    ).map(([name, byTime]): [string, Fault<MemoryItemAdapter>] => [
      name,
      {
        change: (good) => {
          const written: string[] = [];
          return {
            putItem: async (item) => {
              written.push(item.id);
              return good.putItem(item);
            },
            findItems: changed(good.findItems, (items) =>
              items.sort((a, b) => byTime(a, b) || written.indexOf(a.id) - written.indexOf(b.id))
            ),
          };
        },
        broken: ['find-order'],
      },
    ])
  ),
  'finds items it let go': {
    change: (good) => ({
      findItems: (filter) => good.findItems({ ...filter, includeExpired: true }),
    }),
    broken: ['find-expired'],
  },
  'leaves out items to be let go later': {
    change: (good) => ({
      findItems: changed(good.findItems, (items, { includeExpired }) =>
        items.filter((item) => includeExpired || !item.expiredAt)
      ),
    }),
    broken: ['find-expired'],
  },
  'keeps deleted items': {
    change: () => ({ deleteItems: async () => done(undefined) }),
    broken: ['delete-items', 'count-retrieved'],
  },
  'counts an item named twice as two': {
    change: (good) => ({
      countRetrieved: async (ids, at) => {
        for (const id of ids) await good.countRetrieved([id], at);
        return done(undefined);
      },
    }),
    broken: ['count-retrieved'],
  },
  'hands out what it stores': {
    change: () => correctItemAdapter((value) => value),
    broken: ['returns-copies'],
  },
  'keeps the first entity of an id': {
    change: (good) => ({
      putEntity: async (entity) => {
        const known = await good.findEntities({ agentId: entity.scope.agentId, ids: [entity.id] });
        return known.success && known.data[0] ? done(known.data[0]) : good.putEntity(entity);
      },
    }),
    broken: ['entity-round-trip'],
  },
  'gives null for a field of an entity never set': {
    change: (good) => ({
      findEntities: changed(good.findEntities, (entities) =>
        entities.map((one) => ({ ...one, type: one.type ?? (null as unknown as undefined) }))
      ),
    }),
    broken: ['entity-round-trip'],
  },
  'finds an entity by its name alone': {
    change: (good) => ({
      findEntities: ({ names, ...filter }) =>
        changed(good.findEntities, (entities) =>
          entities.filter((one) => !names || names.includes(normalized(one.name)))
        )(filter),
    }),
    broken: ['entity-names'],
  },
  'finds entities by names as they are written': {
    change: (good) => ({
      findEntities: ({ names, ...filter }) =>
        good.findEntities({ ...filter, ...(names && { names: names.map(normalized) }) }),
    }),
    broken: ['entity-names'],
  },
  'keeps deleted entities': {
    change: () => ({ deleteEntities: async () => done(undefined) }),
    broken: ['delete-entities'],
  },
};

const FILE_FAULTS: Record<string, Fault<MemoryFileAdapter>> = {
  'loses where a version was written': {
    change: (good) => ({
      findFileVersions: changed(good.findFileVersions, (found) =>
        found.map((one) => without(one, 'renamedFrom'))
      ),
    }),
    broken: ['file-round-trip'],
  },
  'keeps two versions in one place': {
    change: () => correctFileAdapter(stored, false),
    broken: ['file-place-taken', 'file-place-race', 'file-batch-whole-or-none', 'file-withdraw'],
  },
  'refuses a taken place with an error of its own': {
    change: (good) => ({
      putFileVersions: async (versions) => {
        const put = await good.putFileVersions(versions);
        return put.success ? put : refuse('duplicate key');
      },
    }),
    broken: ['file-place-taken', 'file-place-race', 'file-batch-whole-or-none', 'file-withdraw'],
  },
  'looks at the path alone for a taken place': {
    change: (good) => ({
      putFileVersions: async (versions) => {
        for (const { scope, path, sequence } of versions) {
          const known = await good.findFileVersions({ agentId: scope.agentId, paths: [path] });
          if (known.success && known.data.some((one) => one.sequence === sequence)) {
            return refuse(MEMORY_FILE_CONFLICT);
          }
        }
        return good.putFileVersions(versions);
      },
    }),
    broken: ['file-place-taken', 'file-find-heads'],
  },
  'checks a place before it writes, not while': {
    change: () => {
      const store = correctFileAdapter(stored, false);
      return {
        ...store,
        putFileVersions: async (versions) => {
          for (const { scope, path, sequence } of versions) {
            const known = await store.findFileVersions({
              agentId: scope.agentId,
              paths: [path],
              scope,
            });
            if (known.success && known.data.some((one) => one.sequence === sequence)) {
              return refuse(MEMORY_FILE_CONFLICT);
            }
          }
          return store.putFileVersions(versions);
        },
      };
    },
    broken: ['file-place-race'],
  },
  'keeps the part of a batch it could write': {
    change: (good) => ({
      putFileVersions: async (versions) => {
        for (const version of versions) {
          const put = await good.putFileVersions([version]);
          if (!put.success) return put;
        }
        return done(versions);
      },
    }),
    broken: ['file-batch-whole-or-none'],
  },
  ...Object.fromEntries(
    (['ids', 'paths', 'prefix', 'visibleTo', 'scope'] as const).map(
      (key): [string, Fault<MemoryFileAdapter>] => [
        `ignores the filter ${key}`,
        {
          change: (good) => ({
            findFileVersions: (filter) => good.findFileVersions(without(filter, key)),
          }),
          broken:
            key === 'visibleTo' || key === 'scope'
              ? ['file-find-visible-to']
              : ['file-find-filters'],
        },
      ]
    )
  ),
  'takes no ids for every id': {
    change: (good) => ({
      findFileVersions: ({ ids, ...filter }) =>
        good.findFileVersions({ ...filter, ...(ids && ids.length > 0 && { ids }) }),
    }),
    broken: ['file-find-filters'],
  },
  'measures a prefix in code points': {
    change: (good) => ({
      findFileVersions: ({ prefix = '', ...filter }) =>
        changed(good.findFileVersions, (found) =>
          found.filter((one) => one.path.slice(0, [...prefix].length) === prefix)
        )(filter),
    }),
    broken: ['file-find-filters'],
  },
  'gives the newest version first': {
    change: (good) => ({
      findFileVersions: changed(good.findFileVersions, (found) => found.reverse()),
    }),
    broken: ['file-round-trip', 'file-find-filters', 'file-withdraw'],
  },
  'gives every version for a head': {
    change: (good) => ({
      findFileHeads: ({ place: _, ...filter }) => good.findFileVersions(filter),
    }),
    broken: ['file-find-heads', 'file-withdraw'],
  },
  'reads heads from every branch': {
    change: (good) => ({ findFileHeads: ({ place: _, ...filter }) => good.findFileHeads(filter) }),
    broken: ['file-find-heads'],
  },
  'reads heads of the own thread only': {
    change: (good) => ({
      findFileHeads: ({ place, ...filter }) =>
        changed(good.findFileHeads, (heads) =>
          heads.filter((one) => !place || !one.place || one.place.threadId === place.threadId)
        )({ ...filter, ...(place && { place }) }),
    }),
    broken: ['file-find-heads'],
  },
  'deletes a withdrawn version': {
    change: (good) => ({ withdrawFileVersions: (ids) => good.deleteFileVersions(ids) }),
    broken: ['file-withdraw'],
  },
  'reads a withdrawn version as a head': {
    change: (good) => ({
      findFileHeads: async (filter) => {
        const found = await good.findFileVersions(filter);
        return found.success && found.data.some((one) => one.withdrawn)
          ? done(found.data.slice(-1))
          : good.findFileHeads(filter);
      },
    }),
    broken: ['file-withdraw'],
  },
  'keeps the hash of what it redacted': {
    change: (good) => ({
      redactFileVersions: (ids, redaction) =>
        good.redactFileVersions(ids, { ...redaction, sha256: 'a'.repeat(64) }),
    }),
    broken: ['file-redact'],
  },
  'keeps deleted versions': {
    change: () => ({ deleteFileVersions: async () => done(undefined) }),
    broken: ['file-find-heads', 'file-delete'],
  },
  'holds the place of a deleted version': {
    change: (good) => {
      const places = new Set<string>();
      return {
        deleteFileVersions: async (ids) => {
          places.add('/memories/notes.md');
          return good.deleteFileVersions(ids);
        },
        putFileVersions: async (versions) =>
          versions.some((one) => places.has(one.path))
            ? refuse(MEMORY_FILE_CONFLICT)
            : good.putFileVersions(versions),
      };
    },
    broken: ['file-delete'],
  },
  'hands out what it stores': {
    change: () => correctFileAdapter((value) => value),
    broken: ['file-returns-copies'],
  },
};

const EMBEDDING_FAULTS: Record<string, Fault<EmbeddingAdapter>> = {
  'gives the farthest first': {
    change: (good) => ({ search: changed(good.search, (found) => found.reverse()) }),
    broken: ['nearest-first', 'threshold-and-limit'],
  },
  'scores by distance': {
    change: (good) => ({
      search: changed(good.search, (found) =>
        found.map((one) => ({ ...one, score: 1 - one.score }))
      ),
    }),
    broken: ['nearest-first', 'threshold-and-limit'],
  },
  'ignores the threshold': {
    change: (good) => ({ search: ({ threshold: _, ...options }) => good.search(options) }),
    broken: ['threshold-and-limit'],
  },
  'ignores the limit': {
    change: (good) => ({ search: (options) => good.search({ ...options, limit: 100 }) }),
    broken: ['threshold-and-limit'],
  },
  ...Object.fromEntries(
    (['sourceType', 'sourceTypes', 'threadId', 'metadata'] as const).map(
      (key): [string, Fault<EmbeddingAdapter>] => [
        `ignores the filter ${key}`,
        {
          change: (good) => ({
            search: ({ filter = {}, ...options }) =>
              good.search({ ...options, filter: without(filter, key) }),
          }),
          broken: ['filters'],
        },
      ]
    )
  ),
  'finds embeddings of other users': {
    change: (good) => ({
      search: ({ filter = {}, ...options }) =>
        good.search({ ...options, filter: without(filter, 'userId') }),
    }),
    broken: ['user-scope'],
  },
  'hides embeddings of no user': {
    change: (good) => ({
      search: ({ filter: { userId, ...filter } = {}, ...options }) =>
        good.search({
          ...options,
          filter: { ...filter, metadata: { ...filter.metadata, ...(userId && { userId }) } },
        }),
    }),
    broken: ['user-scope'],
  },
  'keeps a deleted embedding': {
    change: () => ({ deleteEmbedding: async () => done(undefined) }),
    broken: ['delete-embedding'],
  },
  'deletes one embedding of a source': {
    change: (good) => ({
      deleteBySource: async (sourceId) => {
        const found = await good.getBySources([sourceId]);
        return good.deleteEmbedding(found.success ? (found.data[0]?.id ?? '') : '');
      },
    }),
    broken: ['delete-by-source'],
  },
  'deletes everything for an empty filter': {
    change: (good) => ({ deleteByFilter: accepting(good.deleteByFilter, () => undefined) }),
    broken: ['delete-by-filter'],
  },
  'deletes more than the filter matches': {
    change: (good) => ({
      deleteByFilter: ({ metadata: _, ...filter }) => good.deleteByFilter(filter),
    }),
    broken: ['delete-by-filter'],
  },
  'gives null for a field never set': {
    change: (good) => ({
      search: changed(good.search, (found) => found.map((one) => ({ ...one, chunk: null }))),
    }),
    broken: ['missing-not-null'],
  },
  'cuts vectors short': {
    change: (good) => ({
      getBySources: changed(good.getBySources, (found) =>
        found.map((one) => ({ ...one, vector: one.vector.slice(1) }))
      ),
    }),
    broken: ['get-by-sources'],
  },
  'gives other vectors than it stored': {
    change: (good) => ({
      getBySources: changed(good.getBySources, (found) =>
        found.map((one) => ({ ...one, vector: one.vector.map((value) => value / 2) }))
      ),
    }),
    broken: ['get-by-sources'],
  },
  'adds next to the embedding it should replace': {
    change: (good) => ({ replaceBySource: good.addEmbedding }),
    broken: ['replace-by-source'],
  },
};

const DIMENSIONS = 4;

describe('memoryAdapterConformanceCases', () => {
  const casesOf = (create: () => MemoryAdapter) =>
    memoryAdapterConformanceCases({ create: async () => create() });

  it('passes a correct adapter, with the optional parts of the contract and without', async () => {
    const plain = () =>
      without(
        correctMemoryAdapter(),
        'getPath',
        'redactEntry',
        'rewind',
        'checkout',
        'forkThread',
        'onChange',
        'healthCheck'
      );

    expect(await brokenCases(casesOf(correctMemoryAdapter))).toEqual([]);
    expect(await brokenCases(casesOf(plain))).toEqual([]);
  });

  it('finds each fault with the cases it breaks and no others', async () => {
    const found = await brokenByFault(MEMORY_FAULTS, ({ change }) =>
      casesOf(() => {
        const good = correctMemoryAdapter();
        return { ...good, ...change(good) };
      })
    );

    expect(found).toEqual(expectedByFault(MEMORY_FAULTS));
  });
});

describe('memoryItemAdapterConformanceCases', () => {
  const casesOf = (create: () => MemoryItemAdapter) =>
    memoryItemAdapterConformanceCases({ create: async () => create() });

  it('passes a correct adapter, with the optional parts of the contract and without', async () => {
    const plain = () => without(correctItemAdapter(), 'countRetrieved');

    expect(await brokenCases(casesOf(correctItemAdapter))).toEqual([]);
    expect(await brokenCases(casesOf(plain))).toEqual([]);
  });

  it('finds each fault with the cases it breaks and no others', async () => {
    const found = await brokenByFault(ITEM_FAULTS, ({ change }) =>
      casesOf(() => {
        const good = correctItemAdapter();
        return { ...good, ...change(good) };
      })
    );

    expect(found).toEqual(expectedByFault(ITEM_FAULTS));
  });
});

describe('memoryFileAdapterConformanceCases', () => {
  const casesOf = (create: () => MemoryFileAdapter) =>
    memoryFileAdapterConformanceCases({ create: async () => create() });

  it('passes a correct adapter, with the optional parts of the contract and without', async () => {
    const plain = () => without(correctFileAdapter(), 'findFileHeads', 'withdrawFileVersions');
    const withoutHeads = () => without(correctFileAdapter(), 'findFileHeads');

    expect(await brokenCases(casesOf(correctFileAdapter))).toEqual([]);
    expect(await brokenCases(casesOf(plain))).toEqual([]);
    expect(await brokenCases(casesOf(withoutHeads))).toEqual([]);
  });

  it('finds each fault with the cases it breaks and no others', async () => {
    const found = await brokenByFault(FILE_FAULTS, ({ change }) =>
      casesOf(() => {
        const good = correctFileAdapter();
        return { ...good, ...change(good) };
      })
    );

    expect(found).toEqual(expectedByFault(FILE_FAULTS));
  });
});

describe('embeddingAdapterConformanceCases', () => {
  const casesOf = (create: () => EmbeddingAdapter) =>
    embeddingAdapterConformanceCases({ create: async () => create(), dimensions: DIMENSIONS });

  it('passes a correct store, with the optional parts of the contract and without', async () => {
    const plain = () =>
      without(correctEmbeddingAdapter(), 'getBySources', 'replaceBySource', 'deleteByFilter');

    expect(await brokenCases(casesOf(correctEmbeddingAdapter))).toEqual([]);
    expect(await brokenCases(casesOf(plain))).toEqual([]);
  });

  it('finds each fault with the cases it breaks and no others', async () => {
    const found = await brokenByFault(EMBEDDING_FAULTS, ({ change }) =>
      casesOf(() => {
        const good = correctEmbeddingAdapter();
        return { ...good, ...change(good) };
      })
    );

    expect(found).toEqual(expectedByFault(EMBEDDING_FAULTS));
  });
});

describe('MockMemoryAdapter', () => {
  it('stores threads and entries the way an adapter does', async () => {
    const kept = [
      'missing-thread',
      'concurrent-updates',
      'entry-order',
      'entry-order-ties',
      'entry-limit-cuts-ties',
      'missing-not-null',
      'delete-entry',
      'clear-thread',
      'delete-thread-cascades',
      'list-threads-filters',
      'list-threads-pages',
      'list-threads-edges',
      'refuses-empty-thread-id',
    ];
    const cases = memoryAdapterConformanceCases({ create: async () => new MockMemoryAdapter() });

    expect(await brokenCases(cases.filter(({ name }) => kept.includes(name)))).toEqual([]);
  });

  it('records its calls until it is reset, with everything it stored', async () => {
    const memory = new MockMemoryAdapter();
    await memory.connect();
    await memory.createThread('agent', { topic: 'cats' }, 'thread');
    const entry = { threadId: 'thread', message: { role: 'user' as const, content: 'hi' } };
    await memory.addEntry({ ...entry, tokenCount: 1 });

    expect(memory.isConnected()).toBe(true);
    expect(memory.getCalls().map(({ method }) => method)).toEqual([
      'connect',
      'createThread',
      'addEntry',
    ]);
    expect(memory.getCallsFor('createThread')).toEqual([
      { method: 'createThread', args: ['agent', { topic: 'cats' }, 'thread'] },
    ]);

    memory.reset();

    expect(memory.getCalls()).toEqual([]);
    expect(memory.isConnected()).toBe(false);
    expect(await memory.getThread('thread')).toEqual(done(null));
    expect(await memory.getEntries({ threadId: 'thread' })).toEqual(done([]));
  });
});

describe('the cases of a store', () => {
  it.each([
    {
      kit: 'memory adapter',
      casesOf: (released: unknown[], skip?: string) =>
        memoryAdapterConformanceCases({
          create: async () => correctMemoryAdapter(),
          release: async (adapter) => void released.push(adapter),
          skip: { 'health-check': skip },
        }),
      skipped: 'health-check',
    },
    {
      kit: 'memory item adapter',
      casesOf: (released: unknown[], skip?: string) =>
        memoryItemAdapterConformanceCases({
          create: async () => correctItemAdapter(),
          release: async (adapter) => void released.push(adapter),
          skip: { 'find-order': skip },
        }),
      skipped: 'find-order',
    },
    {
      kit: 'memory file adapter',
      casesOf: (released: unknown[], skip?: string) =>
        memoryFileAdapterConformanceCases({
          create: async () => correctFileAdapter(),
          release: async (adapter) => void released.push(adapter),
          skip: { 'file-redact': skip },
        }),
      skipped: 'file-redact',
    },
    {
      kit: 'embedding store',
      casesOf: (released: unknown[], skip?: string) =>
        embeddingAdapterConformanceCases({
          dimensions: DIMENSIONS,
          create: async () => ({
            ...correctEmbeddingAdapter(),
            search: async () => refuse('down'),
          }),
          release: async (adapter) => void released.push(adapter),
          skip: { 'user-scope': skip },
        }),
      skipped: 'user-scope',
    },
  ])(
    'of the $kit kit release every store and say why one is skipped',
    async ({ casesOf, skipped }) => {
      const released: unknown[] = [];
      const cases = casesOf(released, 'not here');

      await brokenCases(cases);

      expect(new Set(released).size).toBe(cases.length);
      expect(cases.flatMap(({ name, skip }) => (skip ? [[name, skip]] : []))).toEqual([
        [skipped, 'not here'],
      ]);
    }
  );
});
