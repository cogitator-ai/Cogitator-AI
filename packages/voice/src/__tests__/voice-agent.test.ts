import { EventEmitter, once } from 'node:events';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import type { STTProvider, STTStream, TTSProvider, VADEvent, VoiceAgentConfig } from '../types';
import { VoiceAgent } from '../voice-agent';
import { until } from './helpers';

function fakeSTT() {
  const streams: Array<EventEmitter & STTStream> = [];
  const stt: STTProvider = {
    name: 'fake',
    transcribe: vi.fn(),
    createStream: () => {
      const stream = Object.assign(new EventEmitter(), {
        write: () => undefined,
        close: async () => ({ text: 'hello' }),
      });
      streams.push(stream);
      return stream;
    },
  };
  return { stt, streams };
}

function fakeTTS() {
  return {
    name: 'fake',
    synthesize: vi.fn(),
    streamSynthesize: vi.fn<TTSProvider['streamSynthesize']>(async function* () {
      yield Buffer.from('audio');
    }),
  } satisfies TTSProvider;
}

const runner = { run: async () => ({ content: 'response' }) };

describe('VoiceAgent', () => {
  const agents: VoiceAgent[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
  });

  async function serve(config: Partial<VoiceAgentConfig> = {}) {
    const agent = new VoiceAgent({
      agent: runner,
      mode: 'pipeline',
      stt: fakeSTT().stt,
      tts: fakeTTS(),
      ...config,
    });
    agents.push(agent);
    await agent.listen(0);
    return agent;
  }

  async function connect(agent: VoiceAgent, path = '/voice') {
    const ws = new WebSocket(`ws://localhost:${agent.port}${path}`);
    sockets.push(ws);
    const messages: unknown[] = [];
    ws.on('message', (data: Buffer, isBinary: boolean) =>
      messages.push(isBinary ? data.toString() : JSON.parse(data.toString()))
    );
    await once(ws, 'open');
    return { ws, messages };
  }

  it.each([
    ['stt', { mode: 'pipeline', tts: fakeTTS() }],
    ['tts', { mode: 'pipeline', stt: fakeSTT().stt }],
    ['realtimeProvider', { mode: 'realtime', realtimeApiKey: 'key' }],
    ['realtimeApiKey', { mode: 'realtime', realtimeProvider: 'openai' }],
  ] as const)('refuses a config without %s', (field, config) => {
    expect(() => new VoiceAgent({ agent: runner, ...config })).toThrow(`${field} is required`);
  });

  it('sends the client every event of a spoken turn in order', async () => {
    const { stt, streams } = fakeSTT();
    const tts = fakeTTS();
    const events: VADEvent[] = [{ type: 'speech_start' }, { type: 'speech_end', duration: 10 }];
    const agent = await serve({
      stt,
      tts,
      vad: () => ({
        name: 'scripted',
        process: () => events.shift() ?? { type: 'silence' },
        reset: () => undefined,
      }),
      ttsOptions: { format: 'pcm16' },
    });
    const { ws, messages } = await connect(agent);

    ws.send(Buffer.alloc(320));
    await until(() => expect(streams).toHaveLength(1));
    streams[0]!.emit('partial', 'hel');
    streams[0]!.emit('final', { text: 'hello' });
    ws.send(Buffer.alloc(320));

    await until(() => expect(messages.at(-1)).toEqual({ type: 'turn_end' }));
    expect(messages).toEqual([
      { type: 'speech_start' },
      { type: 'transcript', text: 'hel', isFinal: false },
      { type: 'transcript', text: 'hello', isFinal: true },
      { type: 'speech_end' },
      { type: 'agent_response', text: 'response' },
      'audio',
      { type: 'turn_end' },
    ]);
    expect(tts.streamSynthesize).toHaveBeenCalledWith('response', { format: 'pcm16' });
  });

  it('reports a failing turn, and keeps the client for the next one', async () => {
    const run = vi
      .fn(async () => ({ content: 'response' }))
      .mockRejectedValueOnce(new Error('model down'));
    const agent = await serve({ agent: { run } });
    const errors: string[] = [];
    agent.on('error', (error) => errors.push(error.message));
    const { ws, messages } = await connect(agent);
    ws.send(JSON.stringify({ type: 'text', text: 'first' }));
    await until(() => expect(errors).toEqual(['model down']));
    ws.send(JSON.stringify({ type: 'text', text: 'second' }));
    await until(() => expect(messages.at(-1)).toEqual({ type: 'turn_end' }));
    expect(messages).toContain('audio');
  });

  it('stops the turn in progress when its client leaves', async () => {
    const signals: AbortSignal[] = [];
    const agent = await serve({
      agent: {
        run: (_input, context) => {
          signals.push(context!.signal!);
          return new Promise(() => undefined);
        },
      },
    });
    const { ws } = await connect(agent);
    ws.send(JSON.stringify({ type: 'text', text: 'a long story' }));
    await until(() => expect(signals).toHaveLength(1));
    expect(signals[0]!.aborted).toBe(false);
    ws.close();
    await until(() => expect(signals[0]!.aborted).toBe(true));
  });

  it('counts the sessions, and starts and ends each once under its own id', async () => {
    const agent = await serve();
    const log: string[] = [];
    agent.on('session_start', (id) => log.push(`start ${id}`));
    agent.on('session_end', (id) => log.push(`end ${id}`));

    const first = await connect(agent);
    await until(() => expect(agent.activeSessions).toBe(1));
    await connect(agent);
    await until(() => expect(agent.activeSessions).toBe(2));
    first.ws.close();
    await until(() => expect(agent.activeSessions).toBe(1));
    await agent.close();

    const [a, b] = log.map((entry) => entry.split(' ')[1]);
    expect(a).not.toBe(b);
    expect(log).toEqual([`start ${a}`, `start ${b}`, `end ${a}`, `end ${b}`]);
    expect(agent.activeSessions).toBe(0);
  });

  it('close() disconnects the clients and frees the port, for another listen', async () => {
    const agent = await serve();
    const { ws } = await connect(agent);
    const closed = once(ws, 'close');
    await agent.close();
    expect((await closed)[0]).toBe(1001);
    expect(agent.port).toBeUndefined();

    await agent.listen(0);
    await connect(agent);
  });

  it('can listen again after the port was taken', async () => {
    const other = await serve();
    const agent = new VoiceAgent({
      agent: runner,
      mode: 'pipeline',
      stt: fakeSTT().stt,
      tts: fakeTTS(),
    });
    agents.push(agent);
    await expect(agent.listen(other.port!)).rejects.toThrow('EADDRINUSE');
    await agent.listen(0);
    await connect(agent);
  });

  it('serves the path of the transport config', async () => {
    const agent = await serve({ transport: { path: '/custom' } });
    await expect(connect(agent, '/voice')).rejects.toThrow('404');
    await connect(agent, '/custom');
  });
});
