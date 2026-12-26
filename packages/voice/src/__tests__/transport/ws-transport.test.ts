import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { WebSocketTransport, type VoiceClient } from '../../transport/ws-transport';
import { until } from '../helpers';

describe('WebSocketTransport', () => {
  let transport: WebSocketTransport;
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await transport.close();
  });

  async function open(port: number): Promise<{ ws: WebSocket; client: VoiceClient }> {
    const accepted = new Promise<VoiceClient>((resolve) => transport.once('connection', resolve));
    const ws = new WebSocket(`ws://localhost:${port}/voice`);
    sockets.push(ws);
    await once(ws, 'open');
    return { ws, client: await accepted };
  }

  async function listen(config?: ConstructorParameters<typeof WebSocketTransport>[0]) {
    transport = new WebSocketTransport(config);
    await transport.listen(0);
    return open(transport.port!);
  }

  it('hears binary frames as audio and text frames as messages', async () => {
    const { ws, client } = await listen();
    const received: unknown[] = [];
    client.on('audio', (chunk) => received.push(chunk));
    client.on('message', (message) => received.push(message));
    client.on('error', (error) => received.push(error.message));
    ws.send(Buffer.from([1, 2, 3]));
    ws.send(JSON.stringify({ type: 'text', text: 'hi' }));
    ws.send('{oops');
    await until(() => expect(received).toHaveLength(3));
    expect(received).toEqual([
      Buffer.from([1, 2, 3]),
      { type: 'text', text: 'hi' },
      expect.stringContaining('Invalid JSON'),
    ]);
  });

  it('cuts off a client that sends a message over maxPayload', async () => {
    const { ws, client } = await listen({ maxPayload: 1000 });
    const received: number[] = [];
    const errors: string[] = [];
    client.on('audio', (chunk) => received.push(chunk.length));
    client.on('error', (error) => errors.push(error.message));
    ws.send(Buffer.alloc(1000));
    ws.send(Buffer.alloc(1001));
    expect((await once(ws, 'close'))[0]).toBe(1009);
    expect(received).toEqual([1000]);
    expect(errors).toEqual(['Max payload size exceeded']);
  });

  it('sends audio as binary and messages as JSON text, and nothing once closed', async () => {
    const { ws, client } = await listen();
    const received: unknown[] = [];
    ws.on('message', (data: Buffer, isBinary: boolean) =>
      received.push(isBinary ? data : JSON.parse(data.toString()))
    );
    client.sendAudio(Buffer.from([10, 20]));
    client.sendMessage({ type: 'turn_end' });
    client.close(1000, 'done');
    client.sendAudio(Buffer.from([30]));
    client.sendMessage({ type: 'late' });
    const [code, reason] = (await once(ws, 'close')) as [number, Buffer];
    expect([code, reason.toString()]).toEqual([1000, 'done']);
    expect(received).toEqual([Buffer.from([10, 20]), { type: 'turn_end' }]);
  });

  it('gives each client an id and says when it left, making room for the next', async () => {
    const first = await listen({ maxConnections: 1 });
    const left = once(first.client, 'close');
    first.ws.close();
    await left;
    const second = await open(transport.port!);
    expect(second.client.id).not.toBe(first.client.id);
  });

  it('close() tells the clients and stops listening', async () => {
    const { ws } = await listen();
    const port = transport.port!;
    const closed = once(ws, 'close');
    await transport.close();
    expect((await closed)[0]).toBe(1001);
    expect(transport.port).toBeUndefined();
    await expect(once(new WebSocket(`ws://localhost:${port}/voice`), 'open')).rejects.toMatchObject(
      { code: 'ECONNREFUSED' }
    );
  });

  it('frees itself for another listen when the port is taken', async () => {
    await listen();
    const taken = transport.port!;
    const other = new WebSocketTransport();
    await expect(other.listen(taken)).rejects.toThrow('EADDRINUSE');
    await expect(transport.listen(0)).rejects.toThrow('already listening');
  });

  it('serves an HTTP server of the caller, and leaves it running and clean on close', async () => {
    const server = http.createServer((_req, res) => res.end('still here'));
    server.listen(0);
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    try {
      transport = new WebSocketTransport();
      transport.attachToServer(server);
      expect(() => transport.attachToServer(server)).toThrow('already set up');
      await open(port);
      await transport.close();
      expect(server.listenerCount('upgrade')).toBe(0);
      expect(await (await fetch(`http://localhost:${port}`)).text()).toBe('still here');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
