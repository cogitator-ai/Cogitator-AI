import type { QueryConfig } from 'pg';
import { z } from 'zod';
import { tool } from '../tool';
import { readEnv } from '../utils/env';
import { withPostgres } from '../utils/postgres';

const sqlQueryParams = z.object({
  query: z.string().min(1).describe('SQL query to execute'),
  database: z
    .enum(['postgres', 'sqlite'])
    .optional()
    .describe('Database type (auto-detects from connection string if not specified)'),
  connectionString: z
    .string()
    .optional()
    .describe(
      'Connection string. For PostgreSQL: postgres://user:pass@host:port/db. For SQLite: file path. Defaults to DATABASE_URL env var.'
    ),
  params: z
    .array(z.unknown())
    .optional()
    .describe('Query parameters for parameterized queries (prevents SQL injection)'),
  maxRows: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe('Maximum rows to return (default: 100, max: 1000)'),
  readOnly: z.boolean().optional().describe('Only allow SELECT queries (default: true for safety)'),
});

export interface QueryResult {
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
  database: string;
  executionTime: number;
}

const SQL_WORD = /[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/y;
const SQL_DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;
const SQL_STRING = /'[^']*(?:''[^']*)*'?/y;
const SQL_ESCAPE_STRING = /'[^'\\]*(?:(?:\\[^]|'')[^'\\]*)*'?/y;
const SQL_QUOTED_NAME = /"[^"]*(?:""[^"]*)*"?/y;
const SQL_LINE_COMMENT = /--[^\r\n]*/y;

/** Where a block comment that starts at `index` ends. PostgreSQL nests them */
function endOfBlockComment(query: string, index: number): number {
  let depth = 0;
  for (let at = index; at < query.length; at++) {
    if (query[at] === '/' && query[at + 1] === '*') {
      depth++;
      at++;
    } else if (query[at] === '*' && query[at + 1] === '/') {
      depth--;
      at++;
      if (depth === 0) return at + 1;
    }
  }
  return query.length;
}

/** The query with strings, quoted names and comments blanked, as PostgreSQL reads them */
function stripSqlLiteralsAndComments(query: string): string {
  let output = '';
  let index = 0;

  const read = (pattern: RegExp): string => {
    pattern.lastIndex = index;
    return pattern.exec(query)?.[0] ?? '';
  };
  const blankTo = (end: number) => {
    output += ' '.repeat(end - index);
    index = end;
  };
  /** An `E'...'` string goes on in the next quoted part when only a line break is between them */
  const blankEscapeString = () => {
    for (;;) {
      blankTo(index + read(SQL_ESCAPE_STRING).length);
      let next = index;
      while (next < query.length && /\s/.test(query[next])) next++;
      if (query[next] !== "'" || !/[\r\n]/.test(query.slice(index, next))) return;
      blankTo(next);
    }
  };

  while (index < query.length) {
    const char = query[index];
    if (char === "'") {
      blankTo(index + read(SQL_STRING).length);
    } else if (char === '"') {
      blankTo(index + read(SQL_QUOTED_NAME).length);
    } else if (char === '-' && query[index + 1] === '-') {
      blankTo(index + read(SQL_LINE_COMMENT).length);
    } else if (char === '/' && query[index + 1] === '*') {
      blankTo(endOfBlockComment(query, index));
    } else if (char === '$') {
      const tag = read(SQL_DOLLAR_TAG);
      if (tag) {
        const end = query.indexOf(tag, index + tag.length);
        blankTo(end === -1 ? query.length : end + tag.length);
      } else {
        output += char;
        index++;
      }
    } else {
      const word = read(SQL_WORD) || char;
      output += word;
      index += word.length;
      if (word.toLowerCase() === 'e' && query[index] === "'") blankEscapeString();
    }
  }

  return output;
}

function firstSqlKeyword(query: string): string | undefined {
  return /^[A-Z]+/.exec(stripSqlLiteralsAndComments(query).trim().toUpperCase())?.[0];
}

function hasMultipleStatements(query: string): boolean {
  const statements = stripSqlLiteralsAndComments(query)
    .split(';')
    .filter((statement) => statement.trim().length > 0);
  return statements.length > 1;
}

function hasTopLevelKeyword(query: string, keyword: string): boolean {
  const normalized = stripSqlLiteralsAndComments(query).toUpperCase();
  let depth = 0;

  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index];

    if (char === '(') {
      depth++;
      continue;
    }

    if (char === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (
      depth === 0 &&
      normalized.startsWith(keyword, index) &&
      !/[A-Z0-9_]/.test(normalized[index - 1] ?? '') &&
      !/[A-Z0-9_]/.test(normalized[index + keyword.length] ?? '')
    ) {
      return true;
    }
  }

  return false;
}

function trimTrailingSqlTerminator(query: string): string {
  const stripped = stripSqlLiteralsAndComments(query);
  let index = stripped.length - 1;

  while (index >= 0 && /\s/.test(stripped[index])) {
    index--;
  }

  if (stripped[index] !== ';') {
    return query.replace(/\s*$/, '');
  }

  return `${query.slice(0, index)}${query.slice(index + 1)}`.replace(/\s*$/, '');
}

function isReadOnlyQuery(query: string): boolean {
  const normalized = stripSqlLiteralsAndComments(query).trim().toUpperCase();
  const firstKeyword = firstSqlKeyword(query);
  const allowedPrefixes = ['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'EXPLAIN'];
  if (!firstKeyword || !allowedPrefixes.includes(firstKeyword)) {
    return false;
  }
  const dangerousKeywords = [
    'INSERT',
    'UPDATE',
    'DELETE',
    'DROP',
    'ALTER',
    'CREATE',
    'TRUNCATE',
    'GRANT',
    'REVOKE',
    'EXEC',
    'EXECUTE',
    'CALL',
  ];
  if (hasMultipleStatements(query)) return false;
  for (const keyword of dangerousKeywords) {
    const regex = new RegExp(`\\b${keyword}\\b`);
    if (regex.test(normalized)) return false;
  }
  if (/\bFOR\s+(NO\s+KEY\s+)?UPDATE\b/.test(normalized)) return false;
  if (/\bFOR\s+(KEY\s+)?SHARE\b/.test(normalized)) return false;
  return true;
}

/** The query with a row limit, unless it has one or writes, where a limit would cut the write */
function withRowLimit(query: string, maxRows: number): string {
  const firstKeyword = firstSqlKeyword(query);
  if (firstKeyword !== 'SELECT' && firstKeyword !== 'WITH') {
    return query;
  }

  const unlimited = ['LIMIT', 'FETCH', 'INTO'];
  if (firstKeyword === 'WITH') unlimited.push('INSERT', 'UPDATE', 'DELETE', 'MERGE');
  if (unlimited.some((keyword) => hasTopLevelKeyword(query, keyword))) return query;

  return `${trimTrailingSqlTerminator(query)}\nLIMIT ${maxRows + 1}`;
}

async function queryPostgres(
  connectionString: string,
  query: string,
  params: unknown[],
  maxRows: number,
  readOnly: boolean,
  signal: AbortSignal | undefined
): Promise<QueryResult> {
  const start = Date.now();
  return withPostgres(connectionString, signal, async (client) => {
    const limitedQuery = withRowLimit(query, maxRows);

    let result: { rows: unknown[] };
    if (readOnly) {
      await client.query('BEGIN TRANSACTION READ ONLY');
      try {
        result = await client.query(oneStatement(limitedQuery, params));
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
      }
    } else {
      result = await client.query(limitedQuery, params);
    }
    const executionTime = Date.now() - start;

    const truncated = result.rows.length > maxRows;
    const rows = truncated ? result.rows.slice(0, maxRows) : result.rows;

    return {
      rows: rows as Record<string, unknown>[],
      rowCount: rows.length,
      truncated,
      database: 'postgres',
      executionTime,
    };
  });
}

/**
 * A query sent in the extended protocol, in which the server refuses more than one statement, so
 * none can leave the READ ONLY transaction whatever the check of the text missed
 */
function oneStatement(text: string, values: unknown[]): QueryConfig {
  return { text, values, queryMode: 'extended' } as QueryConfig;
}

async function querySqlite(
  filePath: string,
  query: string,
  params: unknown[],
  maxRows: number,
  readOnly = true
): Promise<QueryResult> {
  let Database: typeof import('better-sqlite3');

  try {
    const betterSqlite = await import('better-sqlite3');
    Database = betterSqlite.default;
  } catch {
    throw new Error('better-sqlite3 package not installed. Run: pnpm add better-sqlite3');
  }

  const db = new Database(filePath, { readonly: readOnly });
  const start = Date.now();

  try {
    const limitedQuery = withRowLimit(query, maxRows);

    const stmt = db.prepare(limitedQuery);
    if (!stmt.reader) {
      const info = stmt.run(...params);
      return {
        rows: [],
        rowCount: info.changes,
        truncated: false,
        database: 'sqlite',
        executionTime: Date.now() - start,
      };
    }

    const rows = stmt.all(...params) as Record<string, unknown>[];
    const executionTime = Date.now() - start;

    const truncated = rows.length > maxRows;
    const resultRows = truncated ? rows.slice(0, maxRows) : rows;

    return {
      rows: resultRows,
      rowCount: resultRows.length,
      truncated,
      database: 'sqlite',
      executionTime,
    };
  } finally {
    db.close();
  }
}

function detectDatabase(connectionString: string): 'postgres' | 'sqlite' {
  if (connectionString.startsWith('postgres://') || connectionString.startsWith('postgresql://')) {
    return 'postgres';
  }

  if (
    connectionString.endsWith('.db') ||
    connectionString.endsWith('.sqlite') ||
    connectionString.endsWith('.sqlite3') ||
    connectionString === ':memory:'
  ) {
    return 'sqlite';
  }

  return 'postgres';
}

export const sqlQuery = tool({
  name: 'sql_query',
  description:
    'Execute SQL queries against PostgreSQL or SQLite databases. Supports parameterized queries for safety. By default, only SELECT queries are allowed.',
  parameters: sqlQueryParams,
  category: 'database',
  tags: ['sql', 'database', 'postgres', 'sqlite', 'query'],
  execute: async (
    { query, database, connectionString, params = [], maxRows = 100, readOnly = true },
    context
  ) => {
    const connStr = connectionString ?? readEnv('DATABASE_URL');

    if (!connStr) {
      return {
        error:
          'No connection string provided. Set DATABASE_URL environment variable or pass connectionString parameter.',
      };
    }

    if (readOnly && !isReadOnlyQuery(query)) {
      return {
        error:
          'Only SELECT queries are allowed when readOnly=true. Set readOnly=false to allow mutations.',
      };
    }

    const db = database ?? detectDatabase(connStr);

    try {
      switch (db) {
        case 'postgres':
          return await queryPostgres(connStr, query, params, maxRows, readOnly, context?.signal);
        case 'sqlite':
          return await querySqlite(connStr, query, params, maxRows, readOnly);
        default:
          return { error: `Unsupported database type: ${db as string}` };
      }
    } catch (err) {
      return { error: (err as Error).message, database: db };
    }
  },
});
