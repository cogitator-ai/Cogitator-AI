import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { CoreFactsStore } from '../core-facts';
import { sqliteMemoryItems } from '../adapters/sqlite-memory-items';

const tableNames = (db: BetterSqlite3.Database) =>
  (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[])
    .map((row) => row.name)
    .sort();

describe('CoreFactsStore', () => {
  let store: CoreFactsStore;

  beforeEach(async () => {
    store = new CoreFactsStore({ path: ':memory:' });
    await store.initialize();
  });

  afterEach(async () => {
    await store.close();
  });

  it('writes the facts for a prompt by key, nothing when there are none', async () => {
    expect(await store.formatForPrompt()).toBe('');
    await store.set('timezone', 'Europe/Lisbon');
    await store.set('name', 'El');

    expect(await store.formatForPrompt()).toBe('name: El\ntimezone: Europe/Lisbon');
    expect(await store.get('missing')).toBeNull();
    expect(await store.getHistory('missing')).toEqual([]);
  });

  it('supersedes a value set in the same millisecond', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-01T10:00:00Z') });
    try {
      await store.set('city', 'Moscow');
      await store.set('city', 'Porto');
      await store.set('city', 'Lisbon');

      expect(await store.get('city')).toBe('Lisbon');
      const history = await store.getHistory('city');
      expect(history.map((entry) => entry.value)).toEqual(['Moscow', 'Porto', 'Lisbon']);
      expect(history.every((entry) => entry.setAt.getTime() === Date.now())).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not record the same value twice', async () => {
    await store.set('lang', 'Russian');
    await store.set('lang', 'Russian');
    expect((await store.getHistory('lang')).map((entry) => entry.value)).toEqual(['Russian']);
  });

  it('takes a value that differs only in case as a new one', async () => {
    await store.set('city', 'moscow');
    await store.set('city', 'Moscow');
    expect(await store.get('city')).toBe('Moscow');
    expect((await store.getHistory('city')).map((entry) => entry.value)).toEqual([
      'moscow',
      'Moscow',
    ]);
  });

  it('keeps the history of a deleted key and starts it again on a new set', async () => {
    await store.set('city', 'Moscow');
    await store.set('city', 'Lisbon');
    await store.delete('city');

    expect(await store.get('city')).toBeNull();
    expect(await store.getAll()).toEqual({});
    expect((await store.getHistory('city')).map((entry) => entry.value)).toEqual([
      'Moscow',
      'Lisbon',
    ]);

    await store.set('city', 'Lisbon');
    expect(await store.get('city')).toBe('Lisbon');
    expect((await store.getHistory('city')).map((entry) => entry.value)).toEqual([
      'Moscow',
      'Lisbon',
      'Lisbon',
    ]);
  });

  it('serializes concurrent sets of a key', async () => {
    await Promise.all(['a', 'b', 'c', 'd'].map((value) => store.set('letter', value)));
    expect(await store.get('letter')).toBe('d');
    expect((await store.getHistory('letter')).map((entry) => entry.value)).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
  });
});

describe('CoreFactsStore in a file', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'core-facts-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds its facts again after a restart, in a directory it made', async () => {
    const path = join(dir, 'data', 'nested', 'facts.db');
    const store = new CoreFactsStore({ path });
    await store.initialize();
    const written = store.set('city', 'Lisbon');
    await store.close();
    await written;
    await expect(store.get('city')).rejects.toThrow('Not initialized');

    await store.initialize();
    expect(await store.get('city')).toBe('Lisbon');
    await store.close();
  });

  it('can be opened again after it failed to open', async () => {
    const path = join(dir, 'facts.db');
    const taken = new BetterSqlite3(path);
    taken.exec('CREATE TABLE memory_items (id TEXT)');
    const store = new CoreFactsStore({ path });
    await expect(store.initialize()).rejects.toThrow();

    taken.exec('DROP TABLE memory_items');
    taken.close();
    await store.initialize();
    await store.set('city', 'Lisbon');
    expect(await store.get('city')).toBe('Lisbon');
    await store.close();
  });
});

describe('CoreFactsStore over memory items', () => {
  let db: BetterSqlite3.Database;

  beforeEach(() => {
    db = new BetterSqlite3(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('stores each key as system facts of its slot in the store scope', async () => {
    const store = new CoreFactsStore({ db });
    await store.initialize();
    await store.set('city', 'Moscow');
    await store.set('city', 'Lisbon');

    const items = await sqliteMemoryItems(db).findItems({ agentId: 'core', slots: ['core:city'] });
    expect(items.success && items.data).toMatchObject([
      {
        kind: 'fact',
        attribute: 'city',
        value: 'Moscow',
        content: 'city: Moscow',
        trust: 'system',
        confidence: 1,
        status: 'superseded',
        scope: { agentId: 'core' },
        evidence: [],
      },
      { value: 'Lisbon', content: 'city: Lisbon', status: 'active' },
    ]);
  });

  it('keeps facts of different scopes apart', async () => {
    const shared = new CoreFactsStore({ db });
    const ana = new CoreFactsStore({ db, scope: { agentId: 'assistant', userId: 'ana' } });
    const bob = new CoreFactsStore({ db, scope: { agentId: 'assistant', userId: 'bob' } });
    for (const store of [shared, ana, bob]) await store.initialize();

    await shared.set('city', 'Porto');
    await ana.set('city', 'Lisbon');
    await bob.set('city', 'Moscow');
    await bob.set('lang', 'Russian');

    expect(await shared.getAll()).toEqual({ city: 'Porto' });
    expect(await ana.getAll()).toEqual({ city: 'Lisbon' });
    expect(await bob.getAll()).toEqual({ city: 'Moscow', lang: 'Russian' });
    expect((await ana.getHistory('city')).map((entry) => entry.value)).toEqual(['Lisbon']);

    const items = await sqliteMemoryItems(db).findItems({ agentId: 'assistant' });
    expect(items.success && items.data.map((item) => item.scope.userId).sort()).toEqual([
      'ana',
      'bob',
      'bob',
    ]);
  });

  it('migrates the tables of an earlier version once, history kept', async () => {
    db.exec(`
      CREATE TABLE core_facts (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE core_facts_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        set_at TEXT NOT NULL
      );
    `);
    const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
    const history = db.prepare(
      'INSERT INTO core_facts_history (key, value, set_at) VALUES (?, ?, ?)'
    );
    history.run('city', 'Moscow', at(1));
    history.run('name', 'El', at(1));
    history.run('city', 'Saint Petersburg', at(2));
    history.run('name', 'El', at(3));
    history.run('temp', 'gone', at(4));
    const facts = db.prepare('INSERT INTO core_facts (key, value, updated_at) VALUES (?, ?, ?)');
    facts.run('city', 'Saint Petersburg', at(2));
    facts.run('name', 'El', at(3));
    facts.run('lang', 'Russian', at(5));

    const store = new CoreFactsStore({ db });
    await store.initialize();

    expect(await store.getAll()).toEqual({
      city: 'Saint Petersburg',
      lang: 'Russian',
      name: 'El',
    });
    expect(await store.get('temp')).toBeNull();
    expect(await store.getHistory('city')).toEqual([
      { value: 'Moscow', setAt: new Date(at(1)) },
      { value: 'Saint Petersburg', setAt: new Date(at(2)) },
    ]);
    expect(await store.getHistory('name')).toEqual([{ value: 'El', setAt: new Date(at(1)) }]);
    expect(await store.getHistory('temp')).toEqual([{ value: 'gone', setAt: new Date(at(4)) }]);
    expect(await store.getHistory('lang')).toEqual([{ value: 'Russian', setAt: new Date(at(5)) }]);

    const tables = tableNames(db);
    expect(tables).toContain('core_facts_legacy');
    expect(tables).toContain('core_facts_history_legacy');
    expect(tables).not.toContain('core_facts');
    expect(tables).not.toContain('core_facts_history');
    expect(db.prepare('SELECT COUNT(*) AS n FROM core_facts_history_legacy').get()).toEqual({
      n: 5,
    });

    await store.set('city', 'Lisbon');
    const again = new CoreFactsStore({ db });
    await again.initialize();
    expect((await again.getHistory('city')).map((entry) => entry.value)).toEqual([
      'Moscow',
      'Saint Petersburg',
      'Lisbon',
    ]);
  });

  it('leaves nothing of a write that failed half way, and goes on', async () => {
    const store = new CoreFactsStore({ db });
    await store.initialize();
    await store.set('city', 'Moscow');
    db.exec(`
      CREATE TRIGGER refuse BEFORE UPDATE ON memory_items
      BEGIN SELECT RAISE(ABORT, 'disk is full'); END;
    `);

    await expect(store.set('city', 'Lisbon')).rejects.toThrow('disk is full');
    expect((await store.getHistory('city')).map((entry) => entry.value)).toEqual(['Moscow']);

    db.exec('DROP TRIGGER refuse');
    await store.set('city', 'Lisbon');
    expect(await store.get('city')).toBe('Lisbon');
    await store.close();
    expect(db.open).toBe(true);
  });

  it('migrates facts kept without a history, past names already taken', async () => {
    db.exec(`
      CREATE TABLE core_facts (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE core_facts_legacy (key TEXT);
      CREATE TABLE core_facts_legacy_2 (key TEXT);
      INSERT INTO core_facts VALUES ('city', 'Moscow', '2026-01-01T00:00:00.000Z');
    `);

    const store = new CoreFactsStore({ db });
    await store.initialize();

    expect(await store.getAll()).toEqual({ city: 'Moscow' });
    expect(tableNames(db)).toContain('core_facts_legacy_3');
    expect(tableNames(db)).not.toContain('core_facts');
  });

  it('leaves the old tables alone when the scope has facts already', async () => {
    const store = new CoreFactsStore({ db });
    await store.initialize();
    await store.set('city', 'Lisbon');
    db.exec(`
      CREATE TABLE core_facts (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO core_facts VALUES ('city', 'Moscow', '2026-01-01T00:00:00.000Z');
    `);

    const again = new CoreFactsStore({ db });
    await again.initialize();
    expect(await again.get('city')).toBe('Lisbon');
    expect(tableNames(db)).toContain('core_facts');
  });
});
