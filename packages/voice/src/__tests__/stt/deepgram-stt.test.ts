import type { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, type Mock } from 'vitest';

interface MockWS extends EventEmitter {
  url: string;
  options: { headers: Record<string, string> };
  send: Mock<(data: string | Buffer) => void>;
  close: Mock;
  terminate: Mock;
  readyState: number;
}

const { sockets } = vi.hoisted(() => ({ sockets: [] as unknown[] }));

vi.mock('ws', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class WebSocket extends Emitter {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    readyState = 0;
    send = vi.fn();
    close = vi.fn(() => this.end(1000));
    terminate = vi.fn(() => this.end(1006));

    constructor(
      readonly url: string,
      readonly options: unknown
    ) {
      super();
      this.on('open', () => {
        this.readyState = 1;
      });
      sockets.push(this);
    }

    private end(code: number) {
      this.readyState = 3;
      this.emit('close', code, Buffer.from(''));
    }
  }
  return { WebSocket };
});

import { DeepgramSTT } from '../../stt/deepgram-stt.js';
import { pcmToWav } from '../../audio.js';

const CLOSE_STREAM = JSON.stringify({ type: 'CloseStream' });
const mockFetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

function lastSocket(): MockWS {
  return sockets.at(-1) as MockWS;
}

function query(url: string): Record<string, string> {
  return Object.fromEntries(new URL(url).searchParams);
}

function results(transcript: string, fields: Record<string, unknown> = {}, words?: unknown[]) {
  return JSON.stringify({
    type: 'Results',
    channel: { alternatives: [{ transcript, confidence: 0.9, ...(words && { words }) }] },
    ...fields,
  });
}

function answerCloseStream(ws: MockWS) {
  ws.send.mockImplementation((data) => {
    if (data === CLOSE_STREAM) ws.close();
  });
}

describe('DeepgramSTT', () => {
  const stt = new DeepgramSTT({ apiKey: 'dg-test-key' });
  const words = [
    { word: 'hello', start: 0, end: 0.5, confidence: 0.99 },
    { word: 'world', start: 0.5, end: 1, confidence: 0.97 },
  ];

  beforeEach(() => {
    sockets.length = 0;
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockReset().mockImplementation(async () =>
      Response.json({
        results: {
          channels: [{ alternatives: [{ transcript: 'hello world', confidence: 0.98, words }] }],
        },
        metadata: { duration: 1 },
      })
    );
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('posts headerless audio as linear16 and reads text, duration and words', async () => {
    const audio = Buffer.alloc(64, 1);
    const result = await stt.transcribe(audio);

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url.split('?')[0]).toBe('https://api.deepgram.com/v1/listen');
    expect(query(url)).toEqual({
      model: 'nova-3',
      punctuate: 'true',
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
    });
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: 'Token dg-test-key',
      'Content-Type': 'application/octet-stream',
    });
    expect(Buffer.from(init.body as Uint8Array)).toEqual(audio);
    expect(result).toEqual({ text: 'hello world', duration: 1, words });
  });

  it('sends containerized audio with its mime type and no encoding params', async () => {
    await stt.transcribe(pcmToWav(Buffer.alloc(64), 16000));
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(query(url)).toEqual({ model: 'nova-3', punctuate: 'true' });
    expect(init.headers).toMatchObject({ 'Content-Type': 'audio/wav' });
  });

  it('takes model, language and rate from the config, the language of the call first', async () => {
    const custom = new DeepgramSTT({
      apiKey: 'key',
      model: 'nova-2',
      language: 'de',
      sampleRate: 8000,
    });
    await custom.transcribe(Buffer.alloc(64));
    await custom.transcribe(Buffer.alloc(64), { language: 'es' });
    const [first, second] = mockFetch.mock.calls.map(([url]) => query(url));
    expect(first).toMatchObject({ model: 'nova-2', language: 'de', sample_rate: '8000' });
    expect(second).toMatchObject({ language: 'es' });
  });

  it('gives an empty text for a response without alternatives', async () => {
    mockFetch.mockResolvedValue(Response.json({ results: { channels: [] } }));
    expect(await stt.transcribe(Buffer.alloc(64))).toEqual({ text: '' });
  });

  it('throws with the status and the body of a refused request', async () => {
    mockFetch.mockResolvedValue(new Response('Invalid credentials', { status: 401 }));
    await expect(stt.transcribe(Buffer.alloc(64))).rejects.toThrow(
      'Deepgram API error 401: Invalid credentials'
    );
  });

  describe('createStream()', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('opens the socket with the key and the format of the audio', () => {
      stt.createStream();
      const { url, options } = lastSocket();
      expect(url.split('?')[0]).toBe('wss://api.deepgram.com/v1/listen');
      expect(query(url)).toEqual({
        model: 'nova-3',
        punctuate: 'true',
        interim_results: 'true',
        encoding: 'linear16',
        sample_rate: '16000',
        channels: '1',
      });
      expect(options.headers).toEqual({ Authorization: 'Token dg-test-key' });
    });

    it.each([
      ['the configured rate', {}, { sample_rate: '24000', language: 'de' }],
      ['the rate of the stream', { sampleRate: 48000 }, { sample_rate: '48000' }],
      ['μ-law at 8 kHz', { encoding: 'mulaw' }, { encoding: 'mulaw', sample_rate: '8000' }],
      [
        'the options of the stream',
        { language: 'ja', endpointing: 300, interimResults: false },
        { language: 'ja', endpointing: '300', interim_results: 'false' },
      ],
    ] as const)('asks for %s', (_name, options, expected) => {
      const custom = new DeepgramSTT({ apiKey: 'k', sampleRate: 24000, language: 'de' });
      custom.createStream(options);
      expect(query(lastSocket().url)).toMatchObject(expected);
    });

    it('emits partial and final results, and nothing for silence or bad messages', () => {
      const stream = stt.createStream();
      const events: unknown[] = [];
      stream.on('partial', (text) => events.push(['partial', text]));
      stream.on('final', (result) => events.push(['final', result]));
      stream.on('error', (error) => events.push(['error', error]));
      const ws = lastSocket();
      ws.emit('open');
      for (const message of [
        results('hel', { is_final: false }),
        results('', { is_final: false }),
        results('hello world', { is_final: true, start: 0, duration: 1 }, words),
        results('', { is_final: true }),
        JSON.stringify({ type: 'UtteranceEnd', channel: { alternatives: [{ transcript: 'x' }] } }),
        JSON.stringify({ type: 'Results' }),
        'not valid json {{{',
      ]) {
        ws.emit('message', message);
      }
      expect(events).toEqual([
        ['partial', 'hel'],
        ['final', { text: 'hello world', duration: 1, words }],
      ]);
    });

    it('sends what was written before the socket opened, in order and once', () => {
      const stream = stt.createStream();
      const ws = lastSocket();
      const [a, b, c] = ['a', 'b', 'c'].map((text) => Buffer.from(text));
      stream.write(a!);
      stream.write(b!);
      expect(ws.send).not.toHaveBeenCalled();
      ws.emit('open');
      stream.write(c!);
      expect(ws.send.mock.calls).toEqual([[a], [b], [c]]);
    });

    it('close() asks for the rest and returns all final segments joined', async () => {
      const stream = stt.createStream();
      const ws = lastSocket();
      ws.emit('open');
      const turn = { word: 'turn', start: 0, end: 0.3, confidence: 0.9 };
      const lights = { word: 'lights', start: 1, end: 1.4, confidence: 0.8 };
      ws.emit('message', results('turn on', { is_final: true, start: 0, duration: 0.8 }, [turn]));
      ws.send.mockImplementation((data) => {
        if (data !== CLOSE_STREAM) return;
        ws.emit(
          'message',
          results('the lights', { is_final: true, start: 0.8, duration: 0.7 }, [lights])
        );
        ws.close();
      });

      const closing = stream.close();
      expect(stream.close()).toStrictEqual(closing);
      expect(await closing).toEqual({
        text: 'turn on the lights',
        duration: 1.5,
        words: [turn, lights],
      });
      expect(ws.send).toHaveBeenCalledTimes(1);
      expect(() => stream.write(Buffer.from('x'))).toThrow('cannot write after close');
    });

    it('sends the buffered audio before CloseStream when closed while connecting', async () => {
      const stream = stt.createStream();
      const ws = lastSocket();
      stream.write(Buffer.from('early'));
      const closing = stream.close();
      answerCloseStream(ws);
      ws.emit('open');
      await closing;
      expect(ws.send.mock.calls).toEqual([[Buffer.from('early')], [CLOSE_STREAM]]);
    });

    it('drops a connection nothing was written to', async () => {
      const stream = stt.createStream();
      expect(await stream.close()).toEqual({ text: '' });
      expect(lastSocket().terminate).toHaveBeenCalledOnce();
      expect(() => lastSocket().emit('error', new Error('closed before connect'))).not.toThrow();
    });

    it('returns what it has when the server does not close within 10 s', async () => {
      vi.useFakeTimers();
      const stream = stt.createStream();
      const ws = lastSocket();
      ws.emit('open');
      ws.emit('message', results('so far', { is_final: true }));
      let result: unknown;
      void stream.close().then((value) => (result = value));
      await vi.advanceTimersByTimeAsync(9_999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toEqual({ text: 'so far' });
      expect(ws.terminate).toHaveBeenCalledOnce();
    });

    it('reports an unexpected close with the audio it lost, and drops later writes', async () => {
      const stream = stt.createStream();
      const onError = vi.fn<(error: Error) => void>();
      stream.on('error', onError);
      const ws = lastSocket();
      stream.write(Buffer.from('never sent'));
      ws.readyState = 3;
      ws.emit('close', 1011, Buffer.from('NET-0001'));
      expect(onError.mock.calls.map(([error]) => error.message)).toEqual([
        expect.stringContaining('(code 1011: NET-0001), 1 chunk(s) dropped'),
      ]);

      stream.write(Buffer.from('late'));
      expect(ws.send).not.toHaveBeenCalled();
      expect(await stream.close()).toEqual({ text: '' });
    });

    it('passes socket errors on, and survives them without a listener', () => {
      const stream = stt.createStream();
      const error = new Error('ws failed');
      expect(() => lastSocket().emit('error', error)).not.toThrow();
      const onError = vi.fn();
      stream.on('error', onError);
      lastSocket().emit('error', error);
      expect(onError.mock.calls).toEqual([[error]]);
    });
  });
});
