import { describe, it, expect, vi, afterEach } from 'vitest';
import type { RealtimeSessionConfig } from '../../types';
import { FakeWebSocket } from './fake-ws';

vi.mock('ws', async () => (await import('./fake-ws')).fakeWsModule);

import { GeminiRealtimeAdapter } from '../../realtime/gemini-realtime';
import { OpenAIRealtimeAdapter } from '../../realtime/openai-realtime';

const providers = [
  {
    provider: 'openai',
    create: (config: RealtimeSessionConfig) => new OpenAIRealtimeAdapter(config),
    ready: (ws: FakeWebSocket) => ws.accept(),
  },
  {
    provider: 'gemini',
    create: (config: RealtimeSessionConfig) => new GeminiRealtimeAdapter(config),
    ready: (ws: FakeWebSocket) => {
      ws.accept();
      ws.receive({ setupComplete: {} });
    },
  },
] as const;

describe.each(providers)(
  'the connection of the $provider adapter',
  ({ provider, create, ready }) => {
    function setup() {
      const adapter = create({ provider, apiKey: 'key' });
      const log: unknown[] = [];
      adapter.on('connected', () => log.push('connected'));
      adapter.on('disconnected', (code, reason) => log.push(['disconnected', code, reason]));
      adapter.on('error', (error) => log.push(['error', error.message]));
      return { adapter, log };
    }

    async function connected() {
      const { adapter, log } = setup();
      const connecting = adapter.connect();
      const ws = FakeWebSocket.last;
      ready(ws);
      await connecting;
      ws.sent();
      log.length = 0;
      return { adapter, log, ws };
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it('connects once the server is ready', async () => {
      const { adapter, log } = setup();
      const connecting = adapter.connect();
      expect(adapter.isConnected).toBe(false);
      ready(FakeWebSocket.last);
      await connecting;
      expect(adapter.isConnected).toBe(true);
      expect(log).toEqual(['connected']);
    });

    it.each([
      ['fails', (ws: FakeWebSocket) => ws.emit('error', new Error('401')), '401'],
      ['is closed first', (ws: FakeWebSocket) => ws.drop(1008, 'bad key'), '(code 1008): bad key'],
    ])(
      'rejects connect() without an event when the connection %s',
      async (_case, fail, message) => {
        const { adapter, log } = setup();
        const connecting = adapter.connect();
        fail(FakeWebSocket.last);
        await expect(connecting).rejects.toThrow(message);
        expect(adapter.isConnected).toBe(false);
        expect(log).toEqual([]);
      }
    );

    it('gives up on a server that never answers, and can connect again', async () => {
      vi.useFakeTimers();
      const { adapter } = setup();
      const connecting = adapter.connect();
      const refused = expect(connecting).rejects.toThrow('timed out after 30000ms');
      const silent = FakeWebSocket.last;
      await vi.advanceTimersByTimeAsync(29_999);
      expect(silent.terminated).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await refused;
      expect(silent.terminated).toBe(true);
      expect(() => silent.emit('error', new Error('late'))).not.toThrow();

      const again = adapter.connect();
      ready(FakeWebSocket.last);
      await again;
      expect(vi.getTimerCount()).toBe(0);
    });

    it('refuses a second connect(), and connects anew after the server hung up', async () => {
      const { adapter, log, ws } = await connected();
      await expect(adapter.connect()).rejects.toThrow('Already connected');
      ws.drop(1006);
      expect(log).toEqual([['disconnected', 1006, 'connection closed']]);
      expect(adapter.isConnected).toBe(false);

      const again = adapter.connect();
      expect(FakeWebSocket.last).not.toBe(ws);
      ready(FakeWebSocket.last);
      await again;
      expect(adapter.isConnected).toBe(true);
    });

    it('reports errors of an open connection, and messages it cannot read', async () => {
      const { log, ws } = await connected();
      ws.emit('error', new Error('reset'));
      ws.emit('message', Buffer.from('{oops'));
      ws.receive(null);
      expect(log).toEqual([
        ['error', 'reset'],
        ['error', 'Failed to parse WebSocket message'],
      ]);
    });

    it('close() is silent: no events and nothing sent afterwards', async () => {
      const { adapter, log, ws } = await connected();
      adapter.close();
      adapter.close();
      expect(ws.closed).toBe(true);
      expect(adapter.isConnected).toBe(false);
      ws.emit('error', new Error('late'));
      ws.drop(1005);
      adapter.sendText('hello');
      adapter.pushAudio(Buffer.from([1, 2]));
      expect(log).toEqual([]);
      expect(ws.sent()).toEqual([]);
    });

    it('sends nothing into a socket that is closing', async () => {
      const { adapter, ws } = await connected();
      ws.readyState = 2;
      adapter.sendText('hello');
      expect(ws.sent()).toEqual([]);
    });
  }
);
