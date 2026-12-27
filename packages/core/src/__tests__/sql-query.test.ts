import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { sqlQuery } from '../tools/sql-query';
import { startFakePostgres } from './helpers/fake-postgres';
import { createToolContext } from './helpers/tool-context';

type Args = Parameters<typeof sqlQuery.execute>[0];
const run = (args: Args) => sqlQuery.execute(args, createToolContext());

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('sql_query without a connection string', () => {
  it('says which variable to set', async () => {
    vi.stubEnv('DATABASE_URL', undefined);
    expect(await run({ query: 'SELECT 1' })).toEqual({
      error: expect.stringContaining('DATABASE_URL'),
    });
  });

  it('says the same where reading the environment is forbidden', async () => {
    const env = process.env;
    process.env = new Proxy({} as NodeJS.ProcessEnv, {
      get() {
        throw new Error('Requires env access');
      },
    });
    try {
      expect(await run({ query: 'SELECT 1' })).toEqual({
        error: expect.stringContaining('No connection string'),
      });
    } finally {
      process.env = env;
    }
  });
});

describe('sql_query on PostgreSQL', () => {
  let postgres: Awaited<ReturnType<typeof startFakePostgres>>;
  let answer: Parameters<typeof startFakePostgres>[0];

  beforeEach(async () => {
    answer = () => [{ id: 1 }];
    postgres = await startFakePostgres((statement) => answer!(statement));
    vi.stubEnv('DATABASE_URL', postgres.url);
  });

  afterEach(async () => {
    await postgres.close();
  });

  const sent = () => postgres.statements.map((statement) => statement.text);

  it('runs a read inside a READ ONLY transaction it rolls back, and closes the connection', async () => {
    answer = ({ text }) =>
      text.startsWith('SELECT')
        ? [
            { id: 1, name: 'Alice', tags: ['a'] },
            { id: 2, name: null, tags: [] },
          ]
        : [];

    const result = await run({
      query: 'SELECT * FROM users WHERE team = $1 AND age > $2',
      params: ['core', 30],
    });

    expect(result).toEqual({
      rows: [
        { id: 1, name: 'Alice', tags: ['a'] },
        { id: 2, name: null, tags: [] },
      ],
      rowCount: 2,
      truncated: false,
      database: 'postgres',
      executionTime: expect.any(Number),
    });
    expect(postgres.statements).toEqual([
      { text: 'BEGIN TRANSACTION READ ONLY' },
      {
        text: 'SELECT * FROM users WHERE team = $1 AND age > $2\nLIMIT 101',
        values: ['core', '30'],
      },
      { text: 'ROLLBACK' },
    ]);
    await postgres.allClosed();
  });

  it('hands the error of the database to the model, rolls back and closes the connection', async () => {
    answer = ({ text }) =>
      text.startsWith('SELECT')
        ? { error: 'cannot execute nextval() in a read-only transaction' }
        : [];

    expect(await run({ query: "SELECT nextval('seq')" })).toEqual({
      error: 'cannot execute nextval() in a read-only transaction',
      database: 'postgres',
    });
    expect(sent().at(-1)).toBe('ROLLBACK');
    await postgres.allClosed();
  });

  it('answers with an error when the server cannot be reached', async () => {
    await postgres.close();
    expect(await run({ query: 'SELECT 1' })).toEqual({
      error: expect.stringContaining('ECONNREFUSED'),
      database: 'postgres',
    });
  });

  it.each([
    ['a write', 'DELETE FROM users'],
    ['a write in small letters', "insert into users (name) values ('x')"],
    ['a write behind a line comment', '-- SELECT\nDELETE FROM users'],
    ['a write behind a block comment', '/* SELECT 1 */ DROP TABLE users'],
    ['a second statement', 'SELECT 1; DROP TABLE users'],
    ['a second statement that reads', 'SELECT 1; SELECT 2'],
    ['a second statement after a doubled quote', "SELECT 'it''s'; COMMIT"],
    ['a second statement after a quoted name', 'SELECT 1 AS "a""b;"; COMMIT'],
    ['a second statement after a dollar-quoted text', 'SELECT $t$ $$ $t$; COMMIT'],
    ['a second statement after a comment that ends', 'SELECT 1 /* ; */; COMMIT'],
    ['a second statement on the line after a comment', 'SELECT 1 -- ;\n; COMMIT'],
    ['a CTE that writes', 'WITH gone AS (DELETE FROM users RETURNING *) SELECT * FROM gone'],
    ['an EXPLAIN that runs a write', 'EXPLAIN ANALYZE UPDATE users SET admin = true'],
    ['a call of a procedure', 'CALL purge()'],
    ['a copy into a program', "COPY users TO PROGRAM 'sh'"],
    ['a lock for update', 'SELECT * FROM users FOR UPDATE'],
    ['a lock for update of no key', 'SELECT * FROM users FOR NO  KEY UPDATE'],
    ['a shared lock', 'SELECT * FROM users FOR SHARE'],
    ['a shared lock of the key', 'SELECT * FROM users FOR KEY SHARE'],
    ['nothing but a comment', '-- SELECT 1'],
  ])('refuses %s in read-only mode before it connects', async (_name, query) => {
    expect(await run({ query })).toEqual({
      error: expect.stringContaining('Only SELECT queries are allowed'),
    });
    expect(sent()).toEqual([]);
  });

  it.each([
    ['a string', "SELECT * FROM songs WHERE title = 'DROP TABLE beats; it''s LIMIT'"],
    ['a quoted name', 'SELECT "delete", "a""; LIMIT" FROM log'],
    ['a line comment', 'SELECT 1 -- DROP; LIMIT'],
    ['a block comment', 'SELECT 1 /* DROP; * LIMIT */ + 1'],
    ['a dollar-quoted text', 'SELECT $$DROP; LIMIT$$, $tag$DELETE; $$ LIMIT$tag$'],
    ['part of a longer name', 'SELECT updated_at, rate_limit, limit_1 FROM created_users'],
    ['a subquery', 'SELECT * FROM (SELECT id FROM users LIMIT 5) AS u'],
  ])('reads no keyword in %s, and still limits the rows', async (_name, query) => {
    expect(await run({ query, maxRows: 7 })).not.toHaveProperty('error');
    expect(sent()[1]).toBe(`${query}\nLIMIT 8`);
  });

  it.each([
    ['LIMIT', 'WITH u AS (SELECT 1 AS id) SELECT * FROM u limit 5'],
    ['FETCH', 'SELECT * FROM users FETCH FIRST 5 ROWS ONLY'],
    ['no rows to limit', 'SHOW server_version'],
    ['a plan', 'EXPLAIN SELECT * FROM users'],
  ])('sends a query with %s as it is', async (_name, query) => {
    await run({ query });
    expect(sent()[1]).toBe(query);
  });

  it.each([
    ['SELECT 1 ;  ', 'SELECT 1\nLIMIT 101'],
    ['SELECT * FROM users; -- all', 'SELECT * FROM users -- all\nLIMIT 101'],
  ])('puts the limit where the semicolon of %j was', async (query, limited) => {
    await run({ query });
    expect(sent()[1]).toBe(limited);
  });

  it('cuts the rows at maxRows even when the query asks for more', async () => {
    answer = () => Array.from({ length: 12 }, (_, id) => ({ id }));

    const result = await run({ query: 'SELECT id FROM big LIMIT 12', maxRows: 10 });

    expect(result).toMatchObject({ rowCount: 10, truncated: true });
    expect((result as { rows: unknown[] }).rows).toHaveLength(10);
    expect(await run({ query: 'SELECT id FROM big LIMIT 12', maxRows: 12 })).toMatchObject({
      rowCount: 12,
      truncated: false,
    });
  });

  it('sends a write as it is, outside a transaction, when readOnly is false', async () => {
    const query = 'DELETE FROM users WHERE id = $1';
    expect(await run({ query, params: [7], readOnly: false })).not.toHaveProperty('error');
    expect(postgres.statements).toEqual([{ text: query, values: ['7'] }]);
  });

  it('takes postgresql:// for the same database', async () => {
    const connectionString = postgres.url.replace('postgres://', 'postgresql://');
    vi.stubEnv('DATABASE_URL', 'postgres://127.0.0.1:1/other');
    expect(await run({ query: 'SELECT 1', connectionString })).toMatchObject({ rowCount: 1 });
  });
});

describe('sql_query on SQLite', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sql-query-'));
    path = join(dir, 'app.db');
    const db = new Database(path);
    db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, team TEXT);
      INSERT INTO users (name, team) VALUES ('Ada', 'core'), ('Bo', 'core'), ('Cy', 'web')`);
    db.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads with parameters and cuts the rows at maxRows', async () => {
    const query = 'SELECT name FROM users WHERE team = ? ORDER BY id';
    const args = { query, params: ['core'], connectionString: path };
    expect(await run({ ...args, maxRows: 2 })).toEqual({
      rows: [{ name: 'Ada' }, { name: 'Bo' }],
      rowCount: 2,
      truncated: false,
      database: 'sqlite',
      executionTime: expect.any(Number),
    });
    expect(await run({ ...args, maxRows: 1 })).toMatchObject({
      rows: [{ name: 'Ada' }],
      rowCount: 1,
      truncated: true,
    });
  });

  it('creates no database for a read of a file that does not exist', async () => {
    const missing = join(dir, 'missing.sqlite');
    expect(await run({ query: 'SELECT 1', connectionString: missing })).toMatchObject({
      error: expect.stringContaining('unable to open'),
      database: 'sqlite',
    });
    expect(existsSync(missing)).toBe(false);
  });

  it('counts the rows a write changed, and returns those it asks back', async () => {
    const write = { connectionString: path, readOnly: false };
    expect(
      await run({
        ...write,
        query: 'UPDATE users SET team = ? WHERE team = ?',
        params: ['db', 'core'],
      })
    ).toMatchObject({ rows: [], rowCount: 2, truncated: false });
    expect(
      await run({ ...write, query: "DELETE FROM users WHERE team = 'web' RETURNING name" })
    ).toMatchObject({ rows: [{ name: 'Cy' }], rowCount: 1 });
  });

  it('closes the file, whose log SQLite then clears away', async () => {
    const db = new Database(path);
    db.pragma('journal_mode = WAL');
    db.close();
    const write = { connectionString: path, readOnly: false };
    await run({ ...write, query: "INSERT INTO users (name) VALUES ('Di')" });
    await run({ ...write, query: 'INSERT INTO nowhere VALUES (1)' });
    expect(existsSync(`${path}-wal`)).toBe(false);
  });

  it.each(['new.sqlite', 'new.sqlite3', 'new.db'])('takes %s for SQLite', async (name) => {
    const connectionString = join(dir, name);
    await run({ query: 'CREATE TABLE t (n)', connectionString, readOnly: false });
    expect(existsSync(connectionString)).toBe(true);
  });

  it('takes :memory: for SQLite, and any path when told so', async () => {
    expect(await run({ query: 'SELECT 1 AS n', connectionString: ':memory:' })).toMatchObject({
      database: 'sqlite',
      error: expect.stringContaining('readonly'),
    });
    const connectionString = join(dir, 'data');
    const query = 'CREATE TABLE t (n)';
    await run({ query, connectionString, database: 'sqlite', readOnly: false });
    expect(existsSync(connectionString)).toBe(true);
  });
});
