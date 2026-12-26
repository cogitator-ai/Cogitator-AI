import { nanoid } from 'nanoid';
import {
  CONVERSATION_ENTRY_TYPES,
  type MemoryAdapter,
  type MemoryEntry,
  type NewMemoryEntry,
  type Thread,
  type MemoryResult,
  type MemoryProvider,
  type MemoryQueryOptions,
  type ListThreadsOptions,
  type ThreadPage,
} from '@cogitator-ai/types';

const ENTRY_ID = /^[A-Za-z0-9_-]{1,128}$/;
const METADATA_KEY = /^[A-Za-z0-9_.-]{1,128}$/;

/** A copy as a store would keep it: what cannot be cloned goes through JSON, functions left out */
function copy<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

function stored<T>(value: T, what: string): MemoryResult<T> {
  try {
    return { success: true, data: copy(value) };
  } catch (error) {
    return {
      success: false,
      error: `Cannot store the ${what}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

const typeOf = (entry: MemoryEntry) =>
  entry.type ?? (entry.message.role === 'tool' ? 'tool_result' : 'message');

/**
 * A `MemoryAdapter` in memory that records its calls. It keeps the contract of the built-in
 * adapters (`memoryAdapterConformanceCases`) without the optional branches of a thread
 */
export class MockMemoryAdapter implements MemoryAdapter {
  readonly provider: MemoryProvider = 'memory';

  private threads = new Map<string, Thread>();
  private entries = new Map<string, MemoryEntry[]>();
  private _connected = false;
  private _calls: Array<{ method: string; args: unknown[] }> = [];

  async connect(): Promise<MemoryResult<void>> {
    this._calls.push({ method: 'connect', args: [] });
    this._connected = true;
    return { success: true, data: undefined };
  }

  async disconnect(): Promise<MemoryResult<void>> {
    this._calls.push({ method: 'disconnect', args: [] });
    this._connected = false;
    return { success: true, data: undefined };
  }

  isConnected(): boolean {
    return this._connected;
  }

  async createThread(
    agentId: string,
    metadata?: Record<string, unknown>,
    threadId?: string
  ): Promise<MemoryResult<Thread>> {
    this._calls.push({ method: 'createThread', args: [agentId, metadata, threadId] });
    if (threadId === '') {
      return { success: false, error: 'createThread threadId must be a non-empty string' };
    }

    const kept = stored(metadata ?? {}, 'thread metadata');
    if (!kept.success) return kept;

    const id = threadId ?? `thread_${nanoid(8)}`;
    const now = new Date();
    const thread: Thread = {
      id,
      agentId,
      createdAt: this.threads.get(id)?.createdAt ?? now,
      updatedAt: now,
      metadata: kept.data,
    };

    this.threads.set(id, thread);
    if (!this.entries.has(id)) this.entries.set(id, []);

    return { success: true, data: copy(thread) };
  }

  async getThread(threadId: string): Promise<MemoryResult<Thread | null>> {
    this._calls.push({ method: 'getThread', args: [threadId] });
    return { success: true, data: copy(this.threads.get(threadId) ?? null) };
  }

  async updateThread(
    threadId: string,
    metadata: Record<string, unknown>
  ): Promise<MemoryResult<Thread>> {
    this._calls.push({ method: 'updateThread', args: [threadId, metadata] });

    const thread = this.threads.get(threadId);
    if (!thread) {
      return { success: false, error: `Thread ${threadId} not found` };
    }

    const changes = stored(metadata, 'thread metadata');
    if (!changes.success) return changes;

    thread.metadata = { ...thread.metadata, ...changes.data };
    thread.updatedAt = new Date();

    return { success: true, data: copy(thread) };
  }

  async deleteThread(threadId: string): Promise<MemoryResult<void>> {
    this._calls.push({ method: 'deleteThread', args: [threadId] });
    this.threads.delete(threadId);
    this.entries.delete(threadId);
    return { success: true, data: undefined };
  }

  async listThreads(options: ListThreadsOptions = {}): Promise<MemoryResult<ThreadPage>> {
    this._calls.push({ method: 'listThreads', args: [options] });
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      return { success: false, error: `listThreads limit must be from 1 to 500, got ${limit}` };
    }
    const start = options.cursor === undefined ? 0 : Number(options.cursor);
    if (!Number.isInteger(start) || start < 0) {
      return { success: false, error: 'listThreads cursor is not valid' };
    }
    for (const [key, value] of Object.entries(options.metadata ?? {})) {
      if (!METADATA_KEY.test(key)) {
        return { success: false, error: `listThreads metadata key is not valid: ${key}` };
      }
      if (!['string', 'number', 'boolean'].includes(typeof value)) {
        return {
          success: false,
          error: `listThreads metadata value of ${key} must be a string, number or boolean`,
        };
      }
    }
    if (options.updatedAfter && Number.isNaN(options.updatedAfter.getTime())) {
      return { success: false, error: 'listThreads updatedAfter is not a valid date' };
    }
    const sign = options.order === 'asc' ? 1 : -1;
    const matching = [...this.threads.values()]
      .filter(
        (thread) =>
          (options.agentId === undefined || thread.agentId === options.agentId) &&
          (!options.updatedAfter || thread.updatedAt >= options.updatedAfter) &&
          Object.entries(options.metadata ?? {}).every(
            ([key, value]) => thread.metadata[key] === value
          )
      )
      .sort(
        (a, b) => sign * (a.updatedAt.getTime() - b.updatedAt.getTime() || a.id.localeCompare(b.id))
      );
    const threads = matching.slice(start, start + limit).map(copy);
    return {
      success: true,
      data: {
        threads,
        ...(start + limit < matching.length && { nextCursor: String(start + limit) }),
      },
    };
  }

  async addEntry(entry: NewMemoryEntry): Promise<MemoryResult<MemoryEntry>> {
    this._calls.push({ method: 'addEntry', args: [entry] });

    const threadEntries = this.entries.get(entry.threadId);
    if (!threadEntries) {
      return { success: false, error: `Thread not found: ${entry.threadId}` };
    }
    const id = entry.id ?? `entry_${nanoid(8)}`;
    if (!ENTRY_ID.test(id)) {
      return { success: false, error: `Invalid entry id ${JSON.stringify(id)}` };
    }
    if (this.find(id)) return { success: false, error: `Entry ${id} already exists` };

    const { activate: _activate, parentId: _parentId, ...fields } = entry;
    const kept = stored(fields, 'entry');
    if (!kept.success) return kept;

    const memoryEntry: MemoryEntry = {
      ...kept.data,
      id,
      tokenCount: entry.tokenCount ?? 0,
      createdAt: entry.createdAt ? new Date(entry.createdAt) : new Date(),
    };
    threadEntries.push(memoryEntry);

    return { success: true, data: copy(memoryEntry) };
  }

  private find(entryId: string): MemoryEntry | undefined {
    for (const threadEntries of this.entries.values()) {
      const entry = threadEntries.find((e) => e.id === entryId);
      if (entry) return entry;
    }
    return undefined;
  }

  async getEntries(options: MemoryQueryOptions): Promise<MemoryResult<MemoryEntry[]>> {
    this._calls.push({ method: 'getEntries', args: [options] });

    const { before, after, limit = 0, types = CONVERSATION_ENTRY_TYPES } = options;
    if (!Number.isInteger(limit) || limit < 0) {
      return {
        success: false,
        error: `getEntries limit must be a whole number of 0 or more, got ${limit}`,
      };
    }

    const entries = (this.entries.get(options.threadId) ?? [])
      .filter(
        (e) =>
          (!before || e.createdAt < before) &&
          (!after || e.createdAt > after) &&
          (types === 'all' || types.includes(typeOf(e)))
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(-limit)
      .map((entry) => {
        const { toolCalls, toolResults, ...rest } = copy(entry);
        if (!options.includeToolCalls) return rest;
        return { ...rest, ...(toolCalls && { toolCalls }), ...(toolResults && { toolResults }) };
      });

    return { success: true, data: entries };
  }

  async getEntry(entryId: string): Promise<MemoryResult<MemoryEntry | null>> {
    this._calls.push({ method: 'getEntry', args: [entryId] });
    return { success: true, data: copy(this.find(entryId) ?? null) };
  }

  async deleteEntry(entryId: string): Promise<MemoryResult<void>> {
    this._calls.push({ method: 'deleteEntry', args: [entryId] });

    for (const threadEntries of this.entries.values()) {
      const index = threadEntries.findIndex((e) => e.id === entryId);
      if (index !== -1) threadEntries.splice(index, 1);
    }

    return { success: true, data: undefined };
  }

  async clearThread(threadId: string): Promise<MemoryResult<void>> {
    this._calls.push({ method: 'clearThread', args: [threadId] });
    if (this.threads.has(threadId)) this.entries.set(threadId, []);
    return { success: true, data: undefined };
  }

  getCalls(): Array<{ method: string; args: unknown[] }> {
    return [...this._calls];
  }

  getCallsFor(method: string): Array<{ method: string; args: unknown[] }> {
    return this._calls.filter((c) => c.method === method);
  }

  reset(): void {
    this.threads.clear();
    this.entries.clear();
    this._calls = [];
    this._connected = false;
  }
}

export function createMockMemoryAdapter(): MockMemoryAdapter {
  return new MockMemoryAdapter();
}
