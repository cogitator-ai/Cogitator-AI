import { describe, expect, it, vi } from 'vitest';
import { AppServerClient, type AppServerClientTransport } from '../client/generated';

describe('AppServerClient', () => {
  it('answers server requests it has no handler for with method not found', async () => {
    const sent: string[] = [];
    let deliver: (line: string) => void = () => undefined;
    const transport: AppServerClientTransport = {
      send: (line) => sent.push(line),
      onLine: (callback) => {
        deliver = callback;
      },
      close: () => undefined,
    };
    const client = new AppServerClient(transport);
    deliver('{"jsonrpc":"2.0","id":9,"method":"approval/request","params":{}}');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(JSON.parse(sent[0]!)).toMatchObject({ id: 9, error: { code: -32601 } });

    const pending = client.threadList();
    deliver('not json');
    deliver(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { threads: [] } }));
    await expect(pending).resolves.toEqual({ threads: [] });
    const failing = client.threadList();
    client.close();
    await expect(failing).rejects.toThrow('closed');
  });

  it('rejects waiting and later requests with the reason it was closed with', async () => {
    let closes = 0;
    const client = new AppServerClient({
      send: () => undefined,
      onLine: () => undefined,
      close: () => {
        closes++;
      },
    });
    const waiting = client.threadList();
    const reason = new Error('The server exited with code 1');
    client.close(reason);
    client.close(new Error('a second reason'));
    await expect(waiting).rejects.toBe(reason);
    await expect(client.threadList()).rejects.toBe(reason);
    expect(client.closed).toBe(true);
    expect(closes).toBe(1);
  });

  it('answers a server request whose handler throws, and stops telling who left', async () => {
    const sent: string[] = [];
    let deliver: (line: string) => void = () => undefined;
    const client = new AppServerClient({
      send: (line) => sent.push(line),
      onLine: (callback) => {
        deliver = callback;
      },
      close: () => undefined,
    });
    const forget = client.onRequest('approval/request', () => {
      throw new Error('no window');
    });
    const ask = (id: number) =>
      deliver(JSON.stringify({ jsonrpc: '2.0', id, method: 'approval/request', params: {} }));
    ask(1);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    forget();
    ask(2);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map((line) => JSON.parse(line) as unknown)).toEqual([
      { jsonrpc: '2.0', id: 1, error: expect.objectContaining({ message: 'no window' }) },
      { jsonrpc: '2.0', id: 2, error: expect.objectContaining({ code: -32601 }) },
    ]);

    const heard: string[] = [];
    const leave = client.on('thread/archived', ({ threadId }) => heard.push(threadId));
    const tell = (threadId: string) =>
      deliver(JSON.stringify({ jsonrpc: '2.0', method: 'thread/archived', params: { threadId } }));
    tell('a');
    leave();
    tell('b');
    expect(heard).toEqual(['a']);
  });
});
