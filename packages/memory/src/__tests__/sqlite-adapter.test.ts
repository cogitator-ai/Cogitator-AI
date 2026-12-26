import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { MemoryResult, NewMemoryEntry } from '@cogitator-ai/types';
import { SQLiteAdapter } from '../adapters/sqlite';

function unwrap<T>(result: MemoryResult<T>): T {
  if (!result.success) throw new Error(result.error);
  return result.data;
}

const said = (content: string, fields: Partial<NewMemoryEntry> = {}): NewMemoryEntry => ({
  threadId: 't',
  message: { role: 'user', content },
  tokenCount: 1,
  ...fields,
});

describe('SQLiteAdapter on a database file', () => {
  let dir: string;
  let path: string;
  const open: { disconnect(): Promise<unknown> }[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cogitator-sqlite-'));
    path = join(dir, 'memory.db');
  });

  afterEach(async () => {
    for (const adapter of open.splice(0)) await adapter.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  async function connected(walMode?: boolean) {
    const adapter = new SQLiteAdapter({ provider: 'sqlite', path, walMode });
    open.push(adapter);
    unwrap(await adapter.connect());
    return adapter;
  }

  /** Runs `work` on the file as another process would */
  function outside<T>(work: (db: Database.Database) => T): T {
    const db = new Database(path);
    try {
      return work(db);
    } finally {
      db.close();
    }
  }

  it('gives back after a restart everything it was given', async () => {
    const first = await connected();
    const thread = unwrap(await first.createThread('agent', { topic: 'x' }, 't'));
    const added = unwrap(
      await first.addEntry(
        said('look it up', {
          message: { role: 'assistant', content: 'look it up' },
          tokenCount: 7,
          toolCalls: [{ id: 'c1', name: 'search', arguments: { q: 'x' } }],
          toolResults: [{ callId: 'c1', name: 'search', result: { hits: 1 } }],
          metadata: { source: 'web' },
        })
      )
    );
    expect(existsSync(`${path}-wal`)).toBe(true);
    unwrap(await first.disconnect());
    expect(existsSync(`${path}-wal`)).toBe(false);

    const second = await connected();
    expect(unwrap(await second.getEntry(added.id))).toEqual(added);
    const { toolCalls: _calls, toolResults: _results, ...bare } = added;
    expect(unwrap(await second.getPath({ threadId: 't', includeToolCalls: true }))).toEqual([
      added,
    ]);
    expect(unwrap(await second.getPath({ threadId: 't' }))).toEqual([bare]);
    expect(unwrap(await second.getThread('t'))).toEqual({ ...thread, activeLeafId: added.id });
    expect(unwrap(await second.addEntry(said('next'))).parentId).toBe(added.id);
  });

  it.each([
    [undefined, 'wal'],
    [false, 'delete'],
  ])('with walMode %s keeps its journal as %s', async (walMode, journal) => {
    await connected(walMode);

    expect(outside((db) => db.pragma('journal_mode', { simple: true }))).toBe(journal);
  });

  it('keeps one chain when two connections append in turns', async () => {
    const [one, two] = [await connected(), await connected()];
    unwrap(await one.createThread('agent', {}, 't'));

    await Promise.all(
      Array.from({ length: 10 }, (_, i) => (i % 2 ? one : two).addEntry(said(`m${i}`)))
    );

    const entries = unwrap(await two.getEntries({ threadId: 't' }));
    expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(unwrap(await one.getPath({ threadId: 't' }))).toHaveLength(10);
  });

  it('goes on writing after a write it refused', async () => {
    const adapter = await connected();
    unwrap(await adapter.createThread('agent', {}, 't'));
    unwrap(await adapter.createThread('agent', {}, 'other'));
    const foreign = unwrap(await adapter.addEntry(said('x', { threadId: 'other' })));

    for (const missing of [
      await adapter.updateThread('missing', { a: 1 }),
      await adapter.addEntry(said('x', { threadId: 'missing' })),
      await adapter.getPath({ threadId: 'missing' }),
    ]) {
      expect(missing).toEqual({ success: false, error: 'Thread not found: missing' });
    }
    for (const refused of [
      await adapter.addEntry(said('x', { parentId: foreign.id })),
      await adapter.addEntry(said('x', { id: foreign.id })),
    ]) {
      expect(refused.success).toBe(false);
    }

    unwrap(await adapter.addEntry(said('kept')));
    const entries = unwrap(await adapter.getEntries({ threadId: 't' }));
    expect(entries.map((entry) => entry.message.content)).toEqual(['kept']);
  });

  it('changes nothing when a write fails half way, and says why', async () => {
    const adapter = await connected();
    unwrap(await adapter.createThread('agent', {}, 't'));
    const entry = unwrap(await adapter.addEntry(said('kept')));
    const child = unwrap(await adapter.addEntry(said('child')));
    outside((db) =>
      db.exec(`CREATE TRIGGER broken BEFORE UPDATE OF active_leaf_id, metadata ON threads
               BEGIN SELECT RAISE(ABORT, 'disk is full'); END`)
    );

    const failed = { success: false, error: 'disk is full' };
    expect(await adapter.addEntry(said('lost'))).toEqual(failed);
    expect(await adapter.deleteEntry(child.id)).toEqual(failed);
    expect(await adapter.clearThread('t')).toEqual(failed);
    expect(await adapter.updateThread('t', { a: 1 })).toEqual(failed);
    expect(await adapter.checkout('t', entry.id)).toEqual(failed);

    outside((db) => db.exec('DROP TRIGGER broken'));
    expect(unwrap(await adapter.getPath({ threadId: 't' }))).toEqual([entry, child]);
    expect(unwrap(await adapter.updateThread('t', { b: 2 })).metadata).toEqual({ b: 2 });
  });

  it('fails instead of throwing when the database is damaged', async () => {
    const adapter = await connected();
    unwrap(await adapter.createThread('agent', {}, 't'));
    const entry = unwrap(await adapter.addEntry(said('x')));

    outside((db) => {
      db.prepare('UPDATE entries SET message = ?').run('{"role":');
      db.prepare('UPDATE threads SET metadata = ?').run('{');
    });
    expect((await adapter.getEntry(entry.id)).success).toBe(false);
    expect((await adapter.getEntries({ threadId: 't' })).success).toBe(false);
    expect((await adapter.getThread('t')).success).toBe(false);
    expect((await adapter.listThreads()).success).toBe(false);

    outside((db) => db.exec('DROP TABLE entries; DROP TABLE threads'));
    expect((await adapter.deleteThread('t')).success).toBe(false);
    expect((await adapter.createThread('agent')).success).toBe(false);
  });
});

describe('SQLiteAdapter that is not connected', () => {
  it('is not healthy once its database does not answer', async () => {
    const adapter = new SQLiteAdapter({ provider: 'sqlite', path: ':memory:' });
    unwrap(await adapter.connect());
    const prepare = vi.spyOn(Database.prototype, 'prepare').mockImplementationOnce(() => {
      throw new Error('The database connection is not open');
    });

    const result = await adapter.healthCheck();
    prepare.mockRestore();

    expect(result).toEqual({ success: false, error: 'The database connection is not open' });
    unwrap(await adapter.healthCheck());
    unwrap(await adapter.disconnect());
  });

  it('refuses every operation, also after a disconnect', async () => {
    const adapter = new SQLiteAdapter({ provider: 'sqlite', path: ':memory:' });
    unwrap(await adapter.connect());
    unwrap(await adapter.connect());
    unwrap(await adapter.healthCheck());
    unwrap(await adapter.disconnect());
    unwrap(await adapter.disconnect());

    const refused = await Promise.all([
      adapter.healthCheck(),
      adapter.createThread('agent'),
      adapter.getThread('t'),
      adapter.listThreads(),
      adapter.updateThread('t', {}),
      adapter.deleteThread('t'),
      adapter.addEntry(said('x')),
      adapter.getEntries({ threadId: 't' }),
      adapter.getEntry('e'),
      adapter.getPath({ threadId: 't' }),
      adapter.deleteEntry('e'),
      adapter.clearThread('t'),
      adapter.getItem('i'),
      adapter.findItems({ agentId: 'agent' }),
      adapter.deleteItems(['i']),
      adapter.countRetrieved(['i'], new Date()),
      adapter.findEntities({ agentId: 'agent' }),
      adapter.deleteEntities(['e']),
      adapter.putFileVersions([]),
      adapter.findFileVersions({ agentId: 'agent' }),
      adapter.findFileHeads({ agentId: 'agent' }),
      adapter.withdrawFileVersions(['v'], new Date()),
      adapter.deleteFileVersions(['v']),
    ]);

    for (const result of refused) {
      expect(result).toEqual({ success: false, error: 'Not connected' });
    }
  });
});
