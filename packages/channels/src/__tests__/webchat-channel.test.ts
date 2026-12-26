import { afterEach, describe, it, expect } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:net';
import WebSocket from 'ws';
import type { ChannelMessage } from '@cogitator-ai/types';
import { WebChatChannel, type WebChatConfig } from '../channels/webchat';

type Frame = Record<string, unknown>;

async function freePort(): Promise<number> {
  const probe = createServer().listen(0);
  await once(probe, 'listening');
  const address = probe.address();
  probe.close();
  await once(probe, 'close');
  if (typeof address !== 'object' || !address) throw new Error('No port');
  return address.port;
}

describe('WebChatChannel', () => {
  const channels: WebChatChannel[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    for (const channel of channels.splice(0)) await channel.stop();
  });

  async function serve(config: Partial<WebChatConfig> = {}) {
    const port = await freePort();
    const channel = new WebChatChannel({ port, ...config });
    channels.push(channel);
    const received: ChannelMessage[] = [];
    channel.onMessage(async (msg) => void received.push(msg));
    await channel.start();

    const connect = async (path = '/ws') => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      sockets.push(socket);
      const frames: Frame[] = [];
      const waiting: ((frame: Frame) => void)[] = [];
      socket.on('message', (data) => {
        const frame = JSON.parse(String(data)) as Frame;
        const next = waiting.shift();
        if (next) next(frame);
        else frames.push(frame);
      });
      const closed = once(socket, 'close').then(([code]) => Number(code));
      closed.catch(() => {});
      const next = async () =>
        frames.shift() ?? new Promise<Frame>((resolve) => waiting.push(resolve));
      const hello = await next();
      return { socket, next, closed, hello, id: String(hello.clientId) };
    };
    /** Answers once everything the client sent before was read */
    const flushed = async (client: Awaited<ReturnType<typeof connect>>) => {
      client.socket.ping();
      await once(client.socket, 'pong');
    };
    return { port, channel, received, connect, flushed };
  }

  it('gives each client a chat of its own and answers only there', async () => {
    const { channel, received, connect, flushed } = await serve();
    const [ann, bob] = [await connect(), await connect()];
    ann.socket.send(JSON.stringify({ text: 'hello', id: 'c1' }));
    bob.socket.send(JSON.stringify({ text: 'hi' }));
    await flushed(ann);
    await flushed(bob);

    expect(ann.id).not.toBe(bob.id);
    expect(received).toHaveLength(2);
    expect(received.find((msg) => msg.channelId === ann.id)).toMatchObject({
      id: 'c1',
      channelType: 'webchat',
      userId: ann.id,
      text: 'hello',
    });
    expect(received.find((msg) => msg.channelId === bob.id)?.id).toMatch(/^in_/);

    const id = await channel.sendText(bob.id, 'reply', { replyTo: 'c1' });
    expect(await bob.next()).toEqual({ type: 'message', id, text: 'reply', replyTo: 'c1' });
    await channel.sendText(ann.id, 'for Ann');
    expect(await ann.next()).toMatchObject({ text: 'for Ann' });
  });

  it('skips frames that are no message', async () => {
    const { received, connect, flushed } = await serve();
    const client = await connect();
    for (const frame of ['not json', 'null', '"text"', '{"text":42}', '{"text":"  "}']) {
      client.socket.send(frame);
    }
    client.socket.send('{"text":"real","id":7}');
    await flushed(client);
    expect(received.map((msg) => msg.text)).toEqual(['real']);
    expect(received[0]?.id).toMatch(/^in_/);
  });

  it('closes a connection that sends more than maxPayload', async () => {
    const { received, connect } = await serve({ maxPayload: 100 });
    const client = await connect();
    client.socket.send(JSON.stringify({ text: 'x'.repeat(200) }));
    expect(await client.closed).toBe(1009);
    expect(received).toEqual([]);
  });

  it('sends edits, deletions, files and typing as frames', async () => {
    const { channel, connect } = await serve();
    const client = await connect();
    await channel.editText(client.id, 'm1', 'new');
    await channel.deleteMessage(client.id, 'm1');
    await channel.sendTyping(client.id);
    const file = { type: 'file', mimeType: 'text/plain', filename: 'a.txt' } as const;
    await channel.sendFile(client.id, { ...file, buffer: new Uint8Array([65]) });
    await channel.sendFile(client.id, { ...file, url: 'https://x.test/a.txt' });

    const frames: Frame[] = [];
    for (let i = 0; i < 5; i++) frames.push(await client.next());
    const named = { type: 'file', mimeType: 'text/plain', filename: 'a.txt' };
    expect(frames).toEqual([
      { type: 'edit', id: 'm1', text: 'new' },
      { type: 'delete', id: 'm1' },
      { type: 'typing' },
      { ...named, data: 'QQ==' },
      { ...named, url: 'https://x.test/a.txt' },
    ]);
    await expect(channel.sendFile(client.id, file)).rejects.toThrow('buffer or a url');
  });

  it('fails to send to a client that left', async () => {
    const { channel, connect, flushed } = await serve();
    const [client, other] = [await connect(), await connect()];
    client.socket.close();
    await client.closed;
    await flushed(other);
    await expect(channel.sendText(client.id, 'x')).rejects.toThrow('not connected');
  });

  it('takes messages only from clients with a token auth accepts', async () => {
    const { received, connect, flushed } = await serve({ auth: (token) => token === 'good' });
    for (const path of ['/ws', '/ws?token=bad']) {
      const refused = await connect(path);
      refused.socket.send('{"text":"let me in"}');
      expect(refused.hello).toEqual({ type: 'error', message: 'unauthorized' });
      expect(await refused.closed).toBe(1008);
    }
    const accepted = await connect('/ws?token=good');
    accepted.socket.send('{"text":"hello"}');
    await flushed(accepted);
    expect(received.map((msg) => msg.text)).toEqual(['hello']);
  });

  it('serves plain HTTP routes on its port next to the socket', async () => {
    const { port, connect } = await serve({
      path: '/chat',
      routes: { '/hook': (_req, res) => res.writeHead(200).end('hooked') },
    });
    const get = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`);
      return [response.status, await response.text()];
    };
    expect(await get('/hook?x=1')).toEqual([200, 'hooked']);
    expect(await get('/elsewhere')).toEqual([404, '']);
    expect(await get('/constructor')).toEqual([404, '']);
    expect((await connect('/chat')).hello.type).toBe('connected');
  });

  it.each<[string, Partial<WebChatConfig>]>([
    ['alone', {}],
    ['with routes', { routes: { '/hook': (_req, res) => void res.end() } }],
  ])('refuses to start %s on a port that is taken', async (_name, config) => {
    const { port } = await serve();
    await expect(new WebChatChannel({ port, ...config }).start()).rejects.toThrow('EADDRINUSE');
  });

  it.each<[string, Partial<WebChatConfig>]>([
    ['alone', {}],
    ['with routes', { routes: { '/hook': (_req, res) => void res.end() } }],
  ])('disconnects its clients on stop and can start again, %s', async (_name, config) => {
    const { channel, connect } = await serve(config);
    const client = await connect();
    await channel.stop();
    expect(await client.closed).toBe(1001);
    await expect(channel.sendText(client.id, 'x')).rejects.toThrow('not connected');

    await channel.start();
    expect((await connect()).hello.type).toBe('connected');
  });
});
