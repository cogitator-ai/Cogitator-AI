import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { ElevenLabsTTS } from '../../tts/elevenlabs-tts.js';
import type { TTSOptions } from '../../types.js';

const mockFetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

function request() {
  const [url, init] = mockFetch.mock.calls[0]!;
  const { origin, pathname, searchParams } = new URL(url);
  return {
    endpoint: origin + pathname,
    format: searchParams.get('output_format'),
    init,
    body: JSON.parse(init.body as string) as Record<string, unknown>,
  };
}

describe('ElevenLabsTTS', () => {
  const tts = new ElevenLabsTTS({ apiKey: 'el-test-key' });

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockReset().mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('posts the text with the default voice and model and returns the audio', async () => {
    expect(await tts.synthesize('Hello world')).toEqual(Buffer.from([1, 2, 3]));

    const { endpoint, format, init, body } = request();
    expect(endpoint).toBe('https://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM');
    expect(format).toBe('mp3_44100_128');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'xi-api-key': 'el-test-key',
      'Content-Type': 'application/json',
    });
    expect(body).toEqual({
      text: 'Hello world',
      model_id: 'eleven_flash_v2_5',
      voice_settings: { stability: 0.5, similarity_boost: 0.75 },
    });
  });

  it('takes voice and model from the config, and voice and speed of the call first', async () => {
    const custom = new ElevenLabsTTS({ apiKey: 'k', voiceId: 'mine', model: 'eleven_v3' });
    await custom.synthesize('test');
    expect(request().endpoint).toMatch(/\/mine$/);
    expect(request().body.model_id).toBe('eleven_v3');

    mockFetch.mockClear();
    await custom.synthesize('test', { voice: 'a/b', speed: 1.1 });
    expect(request().endpoint).toMatch(/\/a%2Fb$/);
    expect(request().body.voice_settings).toMatchObject({ speed: 1.1 });
  });

  it.each([
    ['mp3', 'mp3_44100_128'],
    ['pcm16', 'pcm_24000'],
    ['mulaw', 'ulaw_8000'],
    ['opus', 'opus_48000_32'],
  ] as const)('asks for %s as %s', async (format, expected) => {
    await tts.synthesize('test', { format });
    expect(request().format).toBe(expected);
  });

  it('names the rates of its raw formats as it asks for them', () => {
    expect(tts.rawSampleRates).toEqual({ pcm16: 24000, mulaw: 8000 });
  });

  it.each([
    ['WAV', 'test', { format: 'wav' }, 'does not support WAV'],
    ['AAC', 'test', { format: 'aac' }, 'does not support AAC'],
    ['an empty text', ' \n', {}, 'text must not be empty'],
  ] as [string, string, TTSOptions, string][])(
    'refuses %s without a request',
    async (_name, text, options, message) => {
      await expect(tts.synthesize(text, options)).rejects.toThrow(message);
      await expect(tts.streamSynthesize(text, options).next()).rejects.toThrow(message);
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );

  it('gives up when no answer came within 60 s, but lets a slow body finish', async () => {
    vi.useFakeTimers();
    await tts.synthesize('test');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request().init.signal!.aborted).toBe(false);

    mockFetch.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason as Error));
        })
    );
    const assertion = expect(tts.synthesize('test')).rejects.toThrow('timed out after 60000ms');
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
  });

  it('throws with the status and the body of a refused request', async () => {
    mockFetch.mockImplementation(async () => new Response('Rate limited', { status: 429 }));
    const message = 'ElevenLabs API error 429: Rate limited';
    await expect(tts.synthesize('test')).rejects.toThrow(message);
    await expect(tts.streamSynthesize('test').next()).rejects.toThrow(message);
  });

  describe('streamSynthesize()', () => {
    it('yields the chunks of the /stream endpoint as they come', async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([10, 20]));
          controller.enqueue(new Uint8Array([30, 40]));
          controller.close();
        },
      });
      mockFetch.mockResolvedValue(new Response(body));
      const chunks: Buffer[] = [];
      for await (const chunk of tts.streamSynthesize('test')) chunks.push(chunk);
      expect(chunks).toEqual([Buffer.from([10, 20]), Buffer.from([30, 40])]);
      expect(request().endpoint).toMatch(/\/21m00Tcm4TlvDq8ikWAM\/stream$/);
    });

    it('cancels the download when the reader stops early', async () => {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => controller.enqueue(new Uint8Array([1])),
        cancel,
      });
      mockFetch.mockResolvedValue(new Response(body));
      for await (const chunk of tts.streamSynthesize('test')) {
        expect(chunk).toEqual(Buffer.from([1]));
        break;
      }
      expect(cancel).toHaveBeenCalledOnce();
    });

    it('fails for an answer without a body', async () => {
      mockFetch.mockResolvedValue(new Response(null));
      await expect(tts.streamSynthesize('test').next()).rejects.toThrow('empty response body');
    });
  });
});
