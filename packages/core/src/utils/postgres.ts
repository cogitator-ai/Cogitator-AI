import { Socket } from 'node:net';
import type { Client } from 'pg';

/** Milliseconds to wait for a server to take a connection */
const CONNECT_TIMEOUT_MS = 30_000;

/**
 * Connects to PostgreSQL, runs `run` and closes the connection. An aborted `signal` ends the wait
 * at once and drops the connection
 */
export async function withPostgres<T>(
  connectionString: string,
  signal: AbortSignal | undefined,
  run: (client: Client) => Promise<T>
): Promise<T> {
  let pg: typeof import('pg');
  try {
    pg = await import('pg');
  } catch {
    throw new Error('pg package not installed. Run: pnpm add pg');
  }
  if (signal?.aborted) throw new Error('Database query aborted');

  const socket = new Socket();
  const client = new pg.default.Client({
    connectionString,
    stream: () => socket,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  client.on('error', () => undefined);

  let abort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(new Error('Database query aborted'));
  });
  signal?.addEventListener('abort', abort, { once: true });
  const work = async () => {
    await client.connect();
    return run(client);
  };

  try {
    return await Promise.race([work(), aborted]);
  } finally {
    signal?.removeEventListener('abort', abort);
    if (signal?.aborted) socket.destroy();
    else await client.end();
  }
}
