import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { OpenAITTS } from '../../tts/openai-tts';
import { wavToPcm } from '../../audio';
import { speakTool } from '../../tools';

interface ClientEvent {
  type: string;
  session?: Record<string, unknown> & { audio: { output: Record<string, unknown> } };
  response?: { conversation: string; input: { content: { text: string }[] }[] };
}

type Answer = (socket: WebSocket, event: ClientEvent) => void;

const say = (socket: WebSocket, event: Record<string, unknown>) =>
  socket.send(JSON.stringify(event));

const speak: Answer = (socket, event) => {
  const text = event.response!.input[0]!.content[0]!.text;
  const audio = Buffer.from(text, 'utf16le');
  for (let at = 0; at < audio.length; at += 8) {
    say(socket, {
      type: 'response.output_audio.delta',
      delta: audio.subarray(at, at + 8).toString('base64'),
    });
  }
  say(socket, { type: 'response.done', response: { status: 'completed' } });
};

describe('OpenAITTS over the Realtime API', () => {
  let server: WebSocketServer;
  let baseURL: string;
  let requests: IncomingMessage[];
  let events: ClientEvent[];
  let closed: Promise<void>;
  let answer: Answer;

  beforeEach(async () => {
    requests = [];
    events = [];
    answer = speak;
    server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    closed = new Promise((resolve) => {
      server.on('connection', (socket, request) => {
        requests.push(request);
        socket.on('close', () => resolve());
        socket.on('message', (data) => {
          const event = JSON.parse(data.toString()) as ClientEvent;
          events.push(event);
          if (event.type === 'session.update') say(socket, { type: 'session.updated' });
          if (event.type === 'response.create') answer(socket, event);
        });
        say(socket, { type: 'session.created' });
      });
    });
    await new Promise((resolve) => server.once('listening', resolve));
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });

  afterEach(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
  });

  const provider = (voice?: string) =>
    new OpenAITTS({
      apiKey: 'test-key',
      model: 'gpt-realtime-2.1-mini',
      baseURL,
      ...(voice && { voice }),
    });

  const spoken = (pcm: Buffer) => pcm.toString('utf16le');

  it('is what OpenAITTS uses by default', () => {
    const tts = new OpenAITTS({ apiKey: 'test-key' });
    expect(tts.formats).toEqual(['wav', 'pcm16', 'mulaw']);
    expect(tts.rawSampleRates).toEqual({ pcm16: 24000, mulaw: 8000 });
  });

  it('reads the text aloud as PCM16 with the options of the call', async () => {
    const pcm = await provider().synthesize('Hello there', {
      format: 'pcm16',
      voice: 'marin',
      speed: 1.2,
      instructions: 'Whisper',
    });

    expect(spoken(pcm)).toBe('Hello there');
    expect(requests[0]!.url).toBe('/v1/realtime?model=gpt-realtime-2.1-mini');
    expect(requests[0]!.headers.authorization).toBe('Bearer test-key');
    const [update, create] = events;
    expect(update!.session).toMatchObject({
      type: 'realtime',
      output_modalities: ['audio'],
      instructions: expect.stringContaining('Whisper'),
      audio: {
        input: { turn_detection: null },
        output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'marin', speed: 1.2 },
      },
    });
    expect(create!.response).toMatchObject({
      conversation: 'none',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text' }] }],
    });
  });

  it('returns a WAV file when no format is set', async () => {
    const wav = await provider().synthesize('Hello');
    const { samples, sampleRate } = wavToPcm(wav);
    expect(sampleRate).toBe(24000);
    expect(samples).toHaveLength(5);
    expect(spoken(wav.subarray(44))).toBe('Hello');
  });

  it('asks for μ-law for a phone call', async () => {
    await provider().synthesize('Hello', { format: 'mulaw' });
    expect(events[0]!.session!.audio.output.format).toEqual({ type: 'audio/pcmu' });
  });

  it('streams the audio as it arrives, one WAV header first', async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of provider().streamSynthesize('Hello there')) chunks.push(chunk);
    expect(chunks.length).toBeGreaterThan(1);
    const wav = Buffer.concat(chunks);
    expect(wavToPcm(wav).samples).toHaveLength(11);
    expect(spoken(wav.subarray(44))).toBe('Hello there');
  });

  it('reads a long text in pieces over one connection', async () => {
    const sentence = 'The quick brown fox jumps over the lazy dog. ';
    const text = sentence.repeat(80).trim();
    const pcm = await provider().synthesize(text, { format: 'pcm16' });

    const pieces = events.filter((event) => event.type === 'response.create');
    expect(pieces.length).toBeGreaterThan(1);
    expect(requests).toHaveLength(1);
    expect(spoken(pcm).replace(/\s/g, '')).toBe(text.replace(/\s/g, ''));
  });

  it('reports the error of the server', async () => {
    answer = (socket) =>
      say(socket, { type: 'error', error: { message: 'You exceeded your current quota' } });
    await expect(provider().synthesize('Hello')).rejects.toThrow(
      'OpenAI TTS: You exceeded your current quota'
    );
    await closed;
  });

  it('fails when the response ends before the whole text was read', async () => {
    answer = (socket) =>
      say(socket, {
        type: 'response.done',
        response: { status: 'incomplete', status_details: { reason: 'max_output_tokens' } },
      });
    await expect(provider().synthesize('Hello')).rejects.toThrow('incomplete): max_output_tokens');
  });

  it('fails when the model returned no audio', async () => {
    answer = (socket) => say(socket, { type: 'response.done', response: { status: 'completed' } });
    await expect(provider().synthesize('Hello')).rejects.toThrow('no audio');
  });

  it('fails when the connection closes early', async () => {
    answer = (socket) => socket.close(1011, 'going away');
    await expect(provider().synthesize('Hello')).rejects.toThrow('closed early (1011 going away)');
  });

  it('gives up 30 s after the last event of the server, not 30 s after the start', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const delta = Buffer.alloc(8).toString('base64');
      let speaker: WebSocket | undefined;
      answer = (socket) => {
        speaker = socket;
        say(socket, { type: 'response.output_audio.delta', delta });
      };
      const speech = provider().streamSynthesize('Hello', { format: 'pcm16' });
      const chunks = speech[Symbol.asyncIterator]();
      expect((await chunks.next()).done).toBe(false);
      vi.advanceTimersByTime(29_999);
      say(speaker!, { type: 'response.output_audio.delta', delta });
      expect((await chunks.next()).done).toBe(false);
      vi.advanceTimersByTime(29_999);
      const next = expect(chunks.next()).rejects.toThrow('OpenAI TTS: no answer for 30000 ms');
      vi.advanceTimersByTime(1);
      await next;
      await closed;
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the connection when the reader stops early', async () => {
    answer = (socket) =>
      say(socket, {
        type: 'response.output_audio.delta',
        delta: Buffer.alloc(8).toString('base64'),
      });
    for await (const chunk of provider().streamSynthesize('Hello')) {
      expect(chunk.length).toBeGreaterThan(0);
      break;
    }
    await closed;
  });

  it('refuses what the Realtime API does not have before it connects', async () => {
    await expect(provider().synthesize('Hello', { format: 'mp3' })).rejects.toThrow(
      'returns wav, pcm16, mulaw, not mp3'
    );
    await expect(provider('nova').synthesize('Hello')).rejects.toThrow('no voice "nova"');
    await expect(provider().synthesize('Hello', { speed: 2 })).rejects.toThrow('0.25 to 1.5');
    expect(requests).toHaveLength(0);
  });

  it('offers the agent only the formats it returns, WAV first', async () => {
    const tool = speakTool(provider());
    expect(tool.parameters.safeParse({ text: 'Hi', format: 'mp3' }).success).toBe(false);
    expect(await tool.execute({ text: 'Hi' })).toMatchObject({
      content: [{ type: 'text' }, { type: 'file', mediaType: 'audio/wav', filename: 'speech.wav' }],
    });
  });
});
