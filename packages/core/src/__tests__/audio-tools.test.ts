import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createTranscribeAudioTool, type TranscribeAudioConfig } from '../tools/audio-transcribe';
import { createGenerateSpeechTool } from '../tools/audio-generate';
import { createToolContext } from './helpers/tool-context';

let requests: { url: string; headers: unknown; body: unknown }[];

function answer(respond: (init: RequestInit) => Response) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, headers: init.headers, body: init.body });
    return respond(init);
  });
}

beforeEach(() => {
  requests = [];
  vi.stubEnv('OPENAI_API_KEY', undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('transcribeAudio', () => {
  type Args = Parameters<ReturnType<typeof createTranscribeAudioTool>['execute']>[0];
  const audio = { data: Buffer.from('recording').toString('base64'), format: 'mp3' as const };
  const words = [{ word: 'Hello', start: 0, end: 0.4 }];

  const transcribe = (
    args: Partial<Args> = {},
    config: TranscribeAudioConfig = { apiKey: 'key' },
    signal?: AbortSignal
  ) =>
    createTranscribeAudioTool(config).execute(
      { audio, ...args },
      createToolContext(signal && { signal })
    );

  /** The fields of the last request, a file by its name and text */
  async function sentForm() {
    const fields: Record<string, string> = {};
    for (const [name, value] of requests.at(-1)?.body as FormData) {
      fields[name] = typeof value === 'string' ? value : `${value.name}: ${await value.text()}`;
    }
    return fields;
  }

  it('sends the recording to gpt-transcribe, which takes a list of languages', async () => {
    answer(() => Response.json({ text: 'Bonjour', languages: [{ code: 'fr' }] }));

    expect(await transcribe({ language: 'fr' })).toEqual({
      text: 'Bonjour',
      language: 'fr',
      duration: undefined,
      words: undefined,
    });
    expect(requests).toMatchObject([
      {
        url: 'https://api.openai.com/v1/audio/transcriptions',
        headers: { Authorization: 'Bearer key' },
      },
    ]);
    expect(await sentForm()).toEqual({
      file: 'audio.mp3: recording',
      model: 'gpt-transcribe',
      'languages[]': 'fr',
    });
  });

  it('asks whisper-1 for word timestamps when no model is named', async () => {
    answer(() => Response.json({ text: 'Hello', language: 'english', duration: 0.5, words }));

    expect(await transcribe({ timestamps: true, language: 'en' })).toEqual({
      text: 'Hello',
      language: 'english',
      duration: 0.5,
      words,
    });
    expect(await sentForm()).toEqual({
      file: 'audio.mp3: recording',
      model: 'whisper-1',
      language: 'en',
      response_format: 'verbose_json',
      'timestamp_granularities[]': 'word',
    });
  });

  it('takes the model and the language of the config, the key of the environment', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'env-key');
    answer(() => Response.json({ text: 'Hallo' }));

    const config = { defaultModel: 'gpt-4o-transcribe', defaultLanguage: 'de' };
    expect(await transcribe({}, config)).toMatchObject({ text: 'Hallo', language: undefined });
    expect(requests[0]?.headers).toEqual({ Authorization: 'Bearer env-key' });
    expect(await sentForm()).toMatchObject({ model: 'gpt-4o-transcribe', language: 'de' });
  });

  it.each([
    ['the agent', {}, { model: 'gpt-transcribe' as const }],
    ['the config', { defaultModel: 'gpt-4o-transcribe' as const }, {}],
  ])(
    'refuses timestamps of a model without them set by %s before any request',
    async (_by, config, args) => {
      answer(() => Response.json({ text: 'Hello' }));
      await expect(
        transcribe(
          { audio: 'https://example.com/a.mp3', timestamps: true, ...args },
          { apiKey: 'key', ...config }
        )
      ).rejects.toThrow(/transcribe returns no word timestamps.*baseUrl.*DeepgramSTT/);
      expect(requests).toEqual([]);
    }
  );

  it('uses another server with the same API, and never sends it the key of OpenAI', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'openai-key');
    answer(() => Response.json({ text: 'Hello', words }));
    const config = {
      baseUrl: 'https://api.groq.com/openai/v1//',
      defaultModel: 'whisper-large-v3',
    };

    expect(await transcribe({ timestamps: true }, config)).toMatchObject({ words });
    expect(await sentForm()).toMatchObject({ model: 'whisper-large-v3' });
    await transcribe({}, { ...config, apiKey: 'groq-key' });
    expect(requests).toMatchObject([
      { url: 'https://api.groq.com/openai/v1/audio/transcriptions', headers: {} },
      { headers: { Authorization: 'Bearer groq-key' } },
    ]);
    expect(requests[0]?.headers).toEqual({});
  });

  it('does not offer the models of OpenAI for another server', () => {
    const offered = (baseUrl?: string) =>
      createTranscribeAudioTool({ baseUrl }).toJSON().parameters.properties;

    expect(offered()).toHaveProperty('model');
    expect(offered('http://localhost:8000/v1')).not.toHaveProperty('model');
  });

  it('fetches a recording from a private address only when told to', async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? '');
      res.setHeader('content-type', 'audio/wav').end('internal');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a`;
    answer(() => Response.json({ text: 'Hello' }));
    try {
      await expect(transcribe({ audio: url })).rejects.toThrow('Refused to reach');
      expect(hits).toEqual([]);
      expect(requests).toEqual([]);

      await transcribe({ audio: url }, { apiKey: 'key', allowPrivateNetwork: true });
      expect(await sentForm()).toMatchObject({ file: 'audio.wav: internal' });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('fetches a recording with the fetch of the config, not with the one of the API', async () => {
    answer(() => Response.json({ text: 'Hello' }));
    const fetched: string[] = [];
    const fetch = async (url: string | URL | Request) => {
      fetched.push(String(url));
      return new Response('mine', { headers: { 'content-type': 'audio/flac' } });
    };
    await transcribe({ audio: 'https://a.test/a' }, { apiKey: 'key', fetch });
    expect(fetched).toEqual(['https://a.test/a']);
    expect(requests).toHaveLength(1);
    expect(await sentForm()).toMatchObject({ file: 'audio.flac: mine' });
  });

  it.each([
    ['2027-02-25T23:59:59.999Z', { timestamps: true }, /^Transcription failed: No such model$/],
    ['2027-02-26T00:00:00Z', { timestamps: true }, /model\. OpenAI set 2027.*whisper-1.*Deepgram/],
    [
      '2027-02-26T00:00:00Z',
      { model: 'gpt-4o-transcribe' as const },
      /model\. OpenAI set 2027-02-26.*gpt-4o-transcribe.*Use gpt-transcribe/,
    ],
    ['2027-02-26T00:00:00Z', {}, /^Transcription failed: No such model$/],
  ])('explains on %s why the model of %j fails', async (now, args, message) => {
    vi.useFakeTimers({ now: new Date(now), toFake: ['Date'] });
    answer(() => Response.json({ error: { message: 'No such model' } }, { status: 404 }));
    await expect(transcribe(args)).rejects.toThrow(message);
  });

  it('needs a key', async () => {
    await expect(transcribe({}, {})).rejects.toThrow('OpenAI API key required');
  });

  it('fails with what the server or the network said, or because the run stopped', async () => {
    answer(() => new Response('<html>', { status: 502, statusText: 'Bad Gateway' }));
    await expect(transcribe()).rejects.toThrow('Transcription failed: Bad Gateway');
    answer(() => Response.json({}, { status: 500 }));
    await expect(transcribe()).rejects.toThrow('Transcription failed: Unknown error');
    answer(() => {
      throw new TypeError('fetch failed');
    });
    await expect(transcribe()).rejects.toThrow('fetch failed');

    const controller = new AbortController();
    answer((init) => {
      controller.abort();
      init.signal?.throwIfAborted();
      return Response.json({ text: 'too late' });
    });
    await expect(transcribe({}, undefined, controller.signal)).rejects.toThrow(
      'Transcription request aborted'
    );
  });
});

describe('generateSpeech over the Speech API', () => {
  const config = { apiKey: 'key', defaultModel: 'gpt-4o-mini-tts' as const };
  const sound = () => new Response('sound');

  it('returns the audio in base64, MP3 by default', async () => {
    answer(sound);
    const result = await createGenerateSpeechTool(config).execute(
      { text: 'Hello, world!' },
      createToolContext()
    );
    expect(result).toEqual({
      audioBase64: Buffer.from('sound').toString('base64'),
      format: 'mp3',
      voice: 'alloy',
      model: 'gpt-4o-mini-tts',
      textLength: 13,
    });
    expect(requests).toEqual([
      {
        url: 'https://api.openai.com/v1/audio/speech',
        headers: { Authorization: 'Bearer key', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4o-mini-tts',
          input: 'Hello, world!',
          voice: 'alloy',
          speed: 1,
          response_format: 'mp3',
        }),
      },
    ]);
  });

  it('takes what the agent chose before the defaults of the config', async () => {
    answer(sound);
    const tool = createGenerateSpeechTool({
      ...config,
      defaultVoice: 'marin',
      defaultFormat: 'opus',
      defaultSpeed: 0.8,
    });
    const chosen = { voice: 'nova', model: 'tts-1-hd', speed: 1.5, format: 'wav' } as const;
    const byDefault = await tool.execute({ text: 'Hello' }, createToolContext());
    const byChoice = await tool.execute({ text: 'Hello', ...chosen }, createToolContext());

    expect(byDefault).toMatchObject({ voice: 'marin', format: 'opus', model: 'gpt-4o-mini-tts' });
    expect(byChoice).toMatchObject({ voice: 'nova', format: 'wav', model: 'tts-1-hd' });
    expect(requests.map(({ body }) => JSON.parse(String(body)))).toMatchObject([
      { voice: 'marin', response_format: 'opus', speed: 0.8 },
      { voice: 'nova', response_format: 'wav', speed: 1.5, model: 'tts-1-hd' },
    ]);
  });

  it('needs a key', async () => {
    await expect(
      createGenerateSpeechTool().execute({ text: 'Hello' }, createToolContext())
    ).rejects.toThrow('OpenAI API key required');
  });

  it('fails with what the server or the network said, or because the run stopped', async () => {
    const speak = (signal?: AbortSignal) =>
      createGenerateSpeechTool(config).execute(
        { text: 'Hello' },
        createToolContext(signal && { signal })
      );
    answer(() => Response.json({ error: { message: 'Text too long' } }, { status: 400 }));
    await expect(speak()).rejects.toThrow('Speech generation failed: Text too long');
    answer(() => new Response('<html>', { status: 502, statusText: 'Bad Gateway' }));
    await expect(speak()).rejects.toThrow('Speech generation failed: Bad Gateway');
    answer(() => {
      throw new TypeError('fetch failed');
    });
    await expect(speak()).rejects.toThrow('fetch failed');

    const controller = new AbortController();
    answer((init) => {
      controller.abort();
      init.signal?.throwIfAborted();
      return sound();
    });
    await expect(speak(controller.signal)).rejects.toThrow('Speech generation request aborted');
  });
});
