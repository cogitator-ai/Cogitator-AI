import { createServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';

type Row = Record<string, unknown>;

/** What a statement answers: rows, or the message of the error it fails with */
type Answer = Row[] | { error: string };

export interface Statement {
  text: string;
  /** Values bound to the statement, undefined for the simple protocol, which runs several at once */
  values?: (string | null)[];
}

const INT4 = 23;
const FLOAT8 = 701;
const JSONB = 3802;
const TEXT = 25;

const typeOf = (value: unknown): number =>
  typeof value === 'number'
    ? Number.isInteger(value)
      ? INT4
      : FLOAT8
    : typeof value === 'object' && value !== null
      ? JSONB
      : TEXT;

const int16 = (value: number): Buffer => {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
};
const int32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};
const cstring = (value: string): Buffer => Buffer.from(`${value}\0`);
const message = (type: string, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
};

const failure = (text: string): Buffer =>
  message('E', cstring('SERROR'), cstring('C42000'), cstring(`M${text}`), Buffer.from([0]));

function rowsOf(rows: Row[]): Buffer {
  const columns = Object.keys(rows[0] ?? {});
  const description = message(
    'T',
    int16(columns.length),
    ...columns.map((name) => {
      const sample = rows.find((row) => row[name] !== null)?.[name];
      return Buffer.concat([
        cstring(name),
        int32(0),
        int16(0),
        int32(typeOf(sample)),
        int16(-1),
        int32(-1),
        int16(0),
      ]);
    })
  );
  const data = rows.map((row) =>
    message(
      'D',
      int16(columns.length),
      ...columns.map((name) => {
        const value = row[name];
        if (value === null || value === undefined) return int32(-1);
        const text = Buffer.from(typeof value === 'object' ? JSON.stringify(value) : String(value));
        return Buffer.concat([int32(text.length), text]);
      })
    )
  );
  return Buffer.concat([description, ...data, message('C', cstring(`SELECT ${rows.length}`))]);
}

function boundValues(body: Buffer): (string | null)[] {
  let at = body.indexOf(0) + 1;
  at = body.indexOf(0, at) + 1;
  at += 2 + body.readInt16BE(at) * 2;
  const values: (string | null)[] = [];
  const count = body.readInt16BE(at);
  at += 2;
  for (let i = 0; i < count; i++) {
    const length = body.readInt32BE(at);
    at += 4;
    values.push(length < 0 ? null : body.toString('utf8', at, at + length));
    at += Math.max(0, length);
  }
  return values;
}

/**
 * A server on 127.0.0.1 that speaks enough of the PostgreSQL protocol for the `pg` driver: it
 * keeps every statement it was sent as it was sent and answers with what `answer` says.
 */
export async function startFakePostgres(answer: (statement: Statement) => Answer = () => []) {
  const statements: Statement[] = [];
  const open = new Set<Socket>();
  const closed: Promise<void>[] = [];

  const run = (socket: Socket, statement: Statement) => {
    statements.push(statement);
    const answered = answer(statement);
    socket.write(Array.isArray(answered) ? rowsOf(answered) : failure(answered.error));
  };

  const server = createServer((socket) => {
    open.add(socket);
    closed.push(new Promise((resolve) => socket.once('close', () => resolve())));
    socket.once('close', () => open.delete(socket));
    socket.on('error', () => undefined);
    const ready = () => socket.write(message('Z', Buffer.from('I')));
    let buffer = Buffer.alloc(0);
    let started = false;
    let parsed = '';
    let values: (string | null)[] = [];

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const header = started ? 1 : 0;
        if (buffer.length < header + 4) return;
        const length = buffer.readInt32BE(header) + header;
        if (buffer.length < length) return;
        const type = started ? String.fromCharCode(buffer[0] ?? 0) : 'startup';
        const body = buffer.subarray(header + 4, length);
        buffer = buffer.subarray(length);
        switch (type) {
          case 'startup':
            started = true;
            socket.write(message('R', int32(0)));
            ready();
            break;
          case 'Q':
            run(socket, { text: body.toString('utf8', 0, body.length - 1) });
            ready();
            break;
          case 'P': {
            const textAt = body.indexOf(0) + 1;
            parsed = body.toString('utf8', textAt, body.indexOf(0, textAt));
            break;
          }
          case 'B':
            values = boundValues(body);
            break;
          case 'E':
            run(socket, { text: parsed, values });
            break;
          case 'S':
            ready();
            break;
          case 'X':
            socket.end();
            break;
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `postgres://user:pass@127.0.0.1:${port}/db`,
    statements,
    /** Resolves once every connection made so far was closed */
    allClosed: () => Promise.all(closed),
    close: () => {
      for (const socket of open) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
