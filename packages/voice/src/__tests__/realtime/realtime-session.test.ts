import { describe, it, expect, vi, afterEach } from 'vitest';
import type { RealtimeSessionConfig } from '../../types';
import { FakeWebSocket } from './fake-ws';

vi.mock('ws', async () => (await import('./fake-ws')).fakeWsModule);

import { RealtimeSession } from '../../realtime/realtime-session';

describe('RealtimeSession', () => {
  let session: RealtimeSession;

  afterEach(() => {
    session.close();
  });

  function create(config: Partial<RealtimeSessionConfig> = {}) {
    session = new RealtimeSession({ provider: 'openai', apiKey: 'key', ...config });
    return session;
  }

  async function connect() {
    const connecting = session.connect();
    const ws = FakeWebSocket.last;
    ws.accept();
    if (session.provider === 'gemini') ws.receive({ setupComplete: {} });
    await connecting;
    ws.sent();
    return ws;
  }

  it.each([
    ['openai', 'api.openai.com'],
    ['gemini', 'generativelanguage.googleapis.com'],
  ] as const)('talks to %s', async (provider, host) => {
    create({ provider });
    const ws = await connect();
    expect(new URL(ws.url).host).toBe(host);
    expect(session.provider).toBe(provider);
    expect(session.isConnected).toBe(true);
  });

  it('refuses a provider it does not know', () => {
    expect(() => new RealtimeSession({ provider: 'other' as 'openai', apiKey: 'k' })).toThrow(
      'Unknown realtime provider: other'
    );
  });

  it('passes audio, text, interruptions and truncations on, and every event back', async () => {
    create();
    const log: unknown[] = [];
    const events = [
      'connected',
      'disconnected',
      'speech_start',
      'transcript',
      'audio',
      'tool_call',
      'turn_end',
      'error',
    ] as const;
    for (const event of events) {
      session.on(event, (...args: unknown[]) => log.push([event, ...args]));
    }
    const ws = await connect();

    ws.receive({ type: 'response.created' });
    ws.receive({ type: 'input_audio_buffer.speech_started' });
    ws.receive({ type: 'response.output_audio.delta', item_id: 'i', delta: 'AQID' });
    ws.receive({ type: 'response.output_audio_transcript.done', transcript: 'Hi' });
    session.interrupt();
    session.truncate(0);
    ws.receive({ type: 'response.done' });
    ws.receive({ type: 'error', error: { message: 'oops' } });
    session.pushAudio(Buffer.from([1]));
    session.sendText('hello');
    ws.receive({
      type: 'response.done',
      response: {
        status: 'completed',
        output: [{ type: 'function_call', name: 'x', call_id: 'c', arguments: '{}' }],
      },
    });
    ws.drop(1006, 'gone');

    expect(ws.sent().map((message) => message.type)).toEqual([
      'response.cancel',
      'conversation.item.truncate',
      'input_audio_buffer.append',
      'conversation.item.create',
      'response.create',
    ]);
    expect(log).toEqual([
      ['connected'],
      ['speech_start'],
      ['audio', Buffer.from([1, 2, 3])],
      ['transcript', 'Hi', 'assistant'],
      ['turn_end'],
      ['error', new Error('oops')],
      ['tool_call', 'x', {}],
      ['disconnected', 1006, 'gone'],
    ]);
  });

  describe('before the connection is up', () => {
    async function flushed() {
      const connecting = session.connect();
      const ws = FakeWebSocket.last;
      ws.accept();
      await connecting;
      return ws.sent().slice(1);
    }

    it('keeps audio and text, and sends them in order before anyone hears "connected"', async () => {
      create();
      session.pushAudio(Buffer.from([1]));
      session.sendText('early');
      session.pushAudio(Buffer.from([2]));
      session.on('connected', () => session.pushAudio(Buffer.from([3])));

      expect((await flushed()).map((message) => message.audio ?? message.type)).toEqual([
        'AQ==',
        'conversation.item.create',
        'response.create',
        'Ag==',
        'Aw==',
      ]);
    });

    it('keeps the newest 1 MB of audio, and every text', async () => {
      create();
      session.sendText('first');
      for (const value of [1, 2, 3, 4, 5]) session.pushAudio(Buffer.alloc(256 * 1024, value));

      const sent = await flushed();
      expect(sent[0]!.type).toBe('conversation.item.create');
      expect(sent.slice(2).map((m) => Buffer.from(m.audio as string, 'base64')[0])).toEqual([
        2, 3, 4, 5,
      ]);
    });
  });

  it('does nothing once closed: no events, nothing sent, no new connection', async () => {
    create();
    const ws = await connect();
    const heard = vi.fn();
    session.on('error', heard);
    session.on('disconnected', heard);
    session.close();
    expect(ws.closed).toBe(true);
    session.pushAudio(Buffer.from([1]));
    session.sendText('late');
    session.truncate(0);
    ws.receive({ type: 'error' });
    ws.drop(1000);
    expect(ws.sent()).toEqual([]);
    expect(heard).not.toHaveBeenCalled();
    await expect(session.connect()).rejects.toThrow('closed');
  });
});
