import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { AppServerRunContext } from '../host/session-host';
import { createAppServer } from '../server/app-server';
import { OrderedLineWriter, serveStdio, type StdioOutput } from '../server/stdio';
import { answer, createTestHost, scriptedBackend, waitUntil } from './helpers';

function stdio() {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages: Array<Record<string, unknown>> = [];
  let buffered = '';
  output.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    let newline = buffered.indexOf('\n');
    while (newline !== -1) {
      messages.push(JSON.parse(buffered.slice(0, newline)) as Record<string, unknown>);
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf('\n');
    }
  });
  const send = (value: unknown) => input.write(`${JSON.stringify(value)}\n`);
  return { input, output, messages, send };
}

const initialize = {
  id: 1,
  method: 'initialize',
  params: { protocolVersion: 1, clientInfo: { name: 'stdio-test' } },
};

describe('serveStdio', () => {
  it('serves NDJSON, lenient about jsonrpc, and answers a broken line with a parse error', async () => {
    const { host } = createTestHost({ backend: scriptedBackend([answer('hi there')]).backend });
    const io = stdio();
    const served = serveStdio(createAppServer(host), { input: io.input, output: io.output });
    io.send(initialize);
    io.input.write('{not json\n');
    io.send({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'stdio-1' } });
    await waitUntil(() => io.messages.some((m) => m.id === 2));
    io.send({
      id: 3,
      method: 'turn/start',
      params: { threadId: 'stdio-1', input: [{ type: 'text', text: 'hello' }] },
    });
    await waitUntil(() => io.messages.some((m) => m.method === 'turn/completed'));
    io.input.end();
    await served;

    expect(io.messages.find((m) => m.id === 1)).toMatchObject({
      jsonrpc: '2.0',
      result: { protocolVersion: 1 },
    });
    expect(io.messages).toContainEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: expect.stringContaining('Line 2') },
    });
    const answerAt = io.messages.findIndex((m) => m.id === 3);
    const startedAt = io.messages.findIndex((m) => m.method === 'turn/started');
    expect(answerAt).toBeLessThan(startedAt);
    const done = io.messages.find((m) => m.method === 'turn/completed');
    expect(done).toMatchObject({ params: { turn: { status: 'completed', output: 'hi there' } } });
    await host.close();
  });

  it('answers a line over the limit with a parse error and serves the next one', async () => {
    const { host } = createTestHost({ backend: scriptedBackend([answer('x')]).backend });
    const io = stdio();
    const served = serveStdio(createAppServer(host), {
      input: io.input,
      output: io.output,
      maxLineBytes: 1000,
    });
    io.send({ id: 9, method: 'thread/start', params: { threadId: 'x'.repeat(5000) } });
    io.send(initialize);
    io.input.end();
    await served;
    expect(io.messages).toMatchObject([
      { id: null, error: { code: -32700 } },
      { id: 1, result: { protocolVersion: 1 } },
    ]);
    await host.close();
  });

  it('reports a client that reads no more, and still ends its turns', async () => {
    const scripted = scriptedBackend([{ hold: true }]);
    const { host, notifications } = createTestHost({ backend: scripted.backend });
    const errors: string[] = [];
    const input = new PassThrough();
    const output = new EventEmitter() as EventEmitter & StdioOutput;
    let gone = false;
    output.write = (_chunk, callback) => {
      queueMicrotask(() => callback?.(gone ? new Error('EPIPE') : undefined));
      return true;
    };
    const served = serveStdio(createAppServer(host), {
      input,
      output,
      onError: (error) => errors.push(error.message),
    });
    const thread = await host.startThread({});
    const start = { threadId: thread.id, input: [{ type: 'text', text: 'long job' }] };
    input.write(`${JSON.stringify(initialize)}\n`);
    input.write(`${JSON.stringify({ id: 2, method: 'turn/start', params: start })}\n`);
    await waitUntil(() => scripted.requests.length === 1);
    gone = true;
    input.end();
    await served;
    expect(errors).toContain('EPIPE');
    expect(notifications.at(-1)).toMatchObject({
      method: 'turn/completed',
      params: { turn: { status: 'interrupted' } },
    });
    await host.close();
  });

  it('interrupts the turns going on when the input ends, then resolves', async () => {
    const scripted = scriptedBackend([{ hold: true, first: 'thinking' }]);
    const { host } = createTestHost({ backend: scripted.backend });
    const io = stdio();
    const served = serveStdio(createAppServer(host), { input: io.input, output: io.output });
    io.send(initialize);
    io.send({ id: 2, method: 'thread/start', params: { threadId: 'eof' } });
    await waitUntil(() => io.messages.some((m) => m.id === 2));
    io.send({
      id: 3,
      method: 'turn/start',
      params: { threadId: 'eof', input: [{ type: 'text', text: 'long job' }] },
    });
    await waitUntil(() => scripted.requests.length === 1);
    io.input.end();
    await served;
    const done = io.messages.find((m) => m.method === 'turn/completed');
    expect(done).toMatchObject({ params: { turn: { status: 'interrupted' } } });
    await host.close();
  });

  it.each(['workflow', 'swarm'] as const)(
    'stops a %s going on when the input ends, and answers with what it ended in',
    async (kind) => {
      let running = false;
      const { host } = createTestHost({
        backend: scriptedBackend([answer('unused')]).backend,
        [`${kind}s`]: {
          list: () => [{ name: 'nightly' }],
          run: (_name: string, _input: unknown, { signal }: AppServerRunContext) => {
            running = true;
            return new Promise((resolve) =>
              signal.addEventListener('abort', () => resolve('stopped halfway'))
            );
          },
        },
      });
      const io = stdio();
      const served = serveStdio(createAppServer(host), { input: io.input, output: io.output });
      io.send(initialize);
      io.send({ id: 2, method: `_cogitator/${kind}/run`, params: { name: 'nightly' } });
      await waitUntil(() => running);
      io.input.end();
      await served;
      expect(io.messages.find((m) => m.id === 2)).toMatchObject({
        result: { result: 'stopped halfway' },
      });
      await host.close();
    }
  );
});

class SlowOutput extends EventEmitter implements StdioOutput {
  readonly written: string[] = [];
  private blocked = 0;

  write(chunk: string, callback?: (error?: Error | null) => void): boolean {
    this.written.push(chunk);
    this.blocked++;
    setTimeout(() => {
      this.blocked--;
      callback?.();
      this.emit('drain');
    }, 2);
    return false;
  }

  get pending(): number {
    return this.blocked;
  }
}

describe('OrderedLineWriter', () => {
  it('writes in order and waits for drain before the next line', async () => {
    const output = new SlowOutput();
    const writer = new OrderedLineWriter(output);
    const maxPending: number[] = [];
    const writes = ['a\n', 'b\n', 'c\n', 'd\n'].map((line) =>
      writer.write(line).then(() => maxPending.push(output.pending))
    );
    await Promise.all(writes);
    await writer.drained();
    expect(output.written).toEqual(['a\n', 'b\n', 'c\n', 'd\n']);
    expect(Math.max(...maxPending)).toBeLessThanOrEqual(1);
  });

  it('writes a line given while it finishes the lines before', async () => {
    const written: string[] = [];
    const output = new EventEmitter() as EventEmitter & StdioOutput;
    output.write = (chunk: string, callback?: (error?: Error | null) => void) => {
      written.push(chunk);
      queueMicrotask(() => callback?.());
      return true;
    };
    const writer = new OrderedLineWriter(output);
    const lines = Array.from({ length: 60 }, (_, i) => `${i}\n`);
    const writes: Promise<void>[] = [];
    for (const [i, line] of lines.entries()) {
      if (i % 3 === 0) await Promise.resolve();
      if (i % 7 === 0) await new Promise((resolve) => setImmediate(resolve));
      writes.push(writer.write(line));
      if (i % 5 === 0) await writes.at(-1);
    }
    await Promise.all(writes);
    await writer.drained();
    expect(written).toEqual(lines);
  });

  it('hears a write error the stream reports after it took the line', async () => {
    const output = new Writable({
      highWaterMark: 1024 * 1024,
      write(_chunk, _encoding, callback) {
        setImmediate(() => callback(new Error('EPIPE')));
      },
    });
    const writer = new OrderedLineWriter(output);
    await expect(writer.write('x\n')).rejects.toThrow('EPIPE');
    await expect(writer.write('y\n')).rejects.toThrow('EPIPE');
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('fails the lines after a write error', async () => {
    const output = new EventEmitter() as EventEmitter & StdioOutput;
    output.write = () => {
      queueMicrotask(() => output.emit('error', new Error('EPIPE')));
      return false;
    };
    const writer = new OrderedLineWriter(output);
    await expect(writer.write('x\n')).rejects.toThrow('EPIPE');
    await expect(writer.write('y\n')).rejects.toThrow('EPIPE');
  });
});
