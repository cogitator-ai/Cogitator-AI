import http from 'node:http';
import net from 'node:net';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { WebSocket } from 'ws';
import { WebSocketTransport, type VoiceClient } from '../../transport/ws-transport';
import { until } from '../helpers';

function rawUpgrade(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, 'localhost', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: localhost:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'Sec-WebSocket-Version: 13\r\n\r\n'
      );
    });
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString();
    });
    socket.on('close', () => resolve(data));
    socket.on('error', reject);
  });
}

function open(port: number, path = '/voice'): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}${path}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

describe('WebSocketTransport hardening', () => {
  let transport: WebSocketTransport | undefined;
  let server: http.Server | undefined;

  afterEach(async () => {
    await transport?.close();
    transport = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((r) => server!.close(() => r()));
      server = undefined;
    }
  });

  it('supports async verifyClient', async () => {
    transport = new WebSocketTransport({
      verifyClient: async (req) => {
        await Promise.resolve();
        return req.headers['x-token'] === 'ok' ? true : { code: 401, message: 'Unauthorized' };
      },
    });
    await transport.listen(0);

    const response = await rawUpgrade(transport.port!, '/voice');
    expect(response).toMatch(/^HTTP\/1\.1 401 Unauthorized\r\n/);

    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const client = new WebSocket(`ws://localhost:${transport!.port}/voice`, {
        headers: { 'x-token': 'ok' },
      });
      client.on('open', () => resolve(client));
      client.on('error', reject);
    });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it('rejects with 401 when verifyClient returns false', async () => {
    transport = new WebSocketTransport({
      verifyClient: async (req) => req.headers['x-token'] === 'ok',
    });
    await transport.listen(0);

    const response = await rawUpgrade(transport.port!, '/voice');

    expect(response).toMatch(/^HTTP\/1\.1 401 Unauthorized\r\n/);
  });

  it('rejects with 500 when verifyClient throws', async () => {
    transport = new WebSocketTransport({
      verifyClient: () => {
        throw new Error('db down');
      },
    });
    await transport.listen(0);

    const response = await rawUpgrade(transport.port!, '/voice');
    expect(response).toMatch(/^HTTP\/1\.1 500 Internal Server Error\r\n/);
  });

  it('sanitizes the rejection status line (no header injection)', async () => {
    transport = new WebSocketTransport({
      verifyClient: () => ({ code: 403, message: 'Nope\r\nSet-Cookie: evil=1' }),
    });
    await transport.listen(0);

    const response = await rawUpgrade(transport.port!, '/voice');
    expect(response.split('\r\n')[0]).toBe('HTTP/1.1 403 Nope  Set-Cookie: evil=1');
    expect(response).not.toMatch(/^Set-Cookie/m);
  });

  it('falls back to 403 for an invalid status code', async () => {
    transport = new WebSocketTransport({
      verifyClient: () => ({ code: 200, message: 'OK' }),
    });
    await transport.listen(0);

    const response = await rawUpgrade(transport.port!, '/voice');
    expect(response).toMatch(/^HTTP\/1\.1 403 OK\r\n/);
  });

  it('leaves upgrades for other paths alone when attached to a foreign server', async () => {
    server = http.createServer();
    const otherHandler = vi.fn((_req: http.IncomingMessage, socket: net.Socket) => {
      socket.end('HTTP/1.1 418 Teapot\r\n\r\n');
    });
    server.on('upgrade', otherHandler);
    await new Promise<void>((r) => server!.listen(0, () => r()));
    const port = (server.address() as net.AddressInfo).port;

    transport = new WebSocketTransport();
    transport.attachToServer(server);

    const response = await rawUpgrade(port, '/other');
    expect(response).toMatch(/^HTTP\/1\.1 418 Teapot/);
    expect(otherHandler).toHaveBeenCalled();
  });

  it('answers 404 for unknown paths on its own server', async () => {
    transport = new WebSocketTransport();
    await transport.listen(0);

    const response = await rawUpgrade(transport.port!, '/nope');
    expect(response).toMatch(/^HTTP\/1\.1 404 Not Found\r\n/);
  });

  it('counts open connections and upgrades being checked against maxConnections', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const verifyClient = vi.fn(async () => {
      await gate;
      return true;
    });
    transport = new WebSocketTransport({ maxConnections: 1, verifyClient });
    await transport.listen(0);

    const first = open(transport.port!);
    await until(() => expect(verifyClient).toHaveBeenCalled());
    expect(await rawUpgrade(transport.port!, '/voice')).toMatch(/^HTTP\/1\.1 503 /);

    release();
    const ws = await first;
    expect(await rawUpgrade(transport.port!, '/voice')).toMatch(/^HTTP\/1\.1 503 /);
    expect(verifyClient).toHaveBeenCalledTimes(1);
    ws.close();
  });

  it('refuses an upgrade that was still being checked when the transport closed', async () => {
    let release!: () => void;
    const verifyClient = vi.fn(() => new Promise<boolean>((r) => (release = () => r(true))));
    server = http.createServer();
    await new Promise<void>((r) => server!.listen(0, () => r()));
    transport = new WebSocketTransport({ verifyClient });
    const connected = vi.fn();
    transport.on('connection', connected);
    transport.attachToServer(server);

    const response = rawUpgrade((server.address() as net.AddressInfo).port, '/voice');
    await until(() => expect(verifyClient).toHaveBeenCalled());
    await transport.close();
    release();
    expect(await response).toMatch(/^HTTP\/1\.1 503 /);
    expect(connected).not.toHaveBeenCalled();
  });

  it('pings clients every 30 s and terminates those that did not answer the last one', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      transport = new WebSocketTransport();
      await transport.listen(0);
      const connect = async (autoPong: boolean) => {
        const connected = new Promise<VoiceClient>((r) => transport!.once('connection', r));
        const ws = new WebSocket(`ws://localhost:${transport!.port}/voice`, { autoPong });
        return { ws, client: await connected };
      };
      const healthy = await connect(true);
      const stuck = await connect(false);
      const left = vi.fn();
      stuck.client.on('close', left);

      vi.advanceTimersByTime(30_000);
      expect(healthy.client.isAlive).toBe(false);
      await until(() => expect(healthy.client.isAlive).toBe(true));
      expect(left).not.toHaveBeenCalled();

      vi.advanceTimersByTime(30_000);
      await until(() => expect(left).toHaveBeenCalledOnce());
      expect(healthy.ws.readyState).toBe(WebSocket.OPEN);
      healthy.ws.terminate();
      stuck.ws.terminate();
      await transport.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
