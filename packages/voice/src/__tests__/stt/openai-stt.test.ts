import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockCreate, clientConfigs } = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  clientConfigs: [] as unknown[],
}));

vi.mock('openai', () => ({
  default: class {
    audio = { transcriptions: { create: mockCreate } };
    constructor(config: unknown) {
      clientConfigs.push(config);
    }
  },
}));

import { OpenAISTT } from '../../stt/openai-stt';
import { pcmToWav } from '../../audio';
import { mulawToPcm16 } from '../../codec';

interface Upload {
  file: File;
  [param: string]: unknown;
}

function upload(call = 0): Upload {
  return mockCreate.mock.calls[call]![0] as Upload;
}

async function fileBytes(file: File): Promise<Buffer> {
  return Buffer.from(await file.arrayBuffer());
}

const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(32)]);
const PCM = Buffer.alloc(320, 1);

describe('OpenAISTT', () => {
  const stt = new OpenAISTT({ apiKey: 'test-key' });

  beforeEach(() => {
    mockCreate.mockReset().mockResolvedValue({ text: 'hello world' });
  });

  it('asks gpt-transcribe for plain json, with the language in a list', async () => {
    const result = await stt.transcribe(PCM, { language: 'de', prompt: 'technical terms' });
    const { file: _file, ...params } = upload();
    expect(params).toEqual({
      model: 'gpt-transcribe',
      prompt: 'technical terms',
      response_format: 'json',
      languages: ['de'],
    });
    expect(result).toEqual({ text: 'hello world', language: 'de' });
  });

  it('sends the single language field to gpt-4o transcribe models', async () => {
    const model = 'gpt-4o-mini-transcribe';
    await new OpenAISTT({ apiKey: 'k', model }).transcribe(PCM, { language: 'en' });
    const { file: _file, ...params } = upload();
    expect(params).toEqual({ model, response_format: 'json', language: 'en' });
  });

  it('reports the detected language over the requested one', async () => {
    mockCreate.mockResolvedValue({ text: 'Bonjour', languages: [{ code: 'fr' }] });
    expect(await stt.transcribe(PCM, { language: 'de' })).toEqual({
      text: 'Bonjour',
      language: 'fr',
    });
  });

  it('leaves out what a json response does not say', async () => {
    expect(await stt.transcribe(PCM)).toEqual({ text: 'hello world' });
  });

  it.each(['whisper-1', 'whisper-large-v3'])(
    'asks %s for word timestamps and returns them',
    async (model) => {
      mockCreate.mockResolvedValue({
        text: 'the fox',
        language: 'english',
        duration: 1.3,
        words: [
          { word: 'the', start: 0, end: 0.3 },
          { word: 'fox', start: 1, end: 1.3 },
        ],
      });
      const result = await new OpenAISTT({ apiKey: 'k', model }).transcribe(PCM, {
        language: 'en',
      });
      const { file: _file, ...params } = upload();
      expect(params).toEqual({
        model,
        language: 'en',
        response_format: 'verbose_json',
        timestamp_granularities: ['word'],
      });
      expect(result).toEqual({
        text: 'the fox',
        language: 'english',
        duration: 1.3,
        words: [
          { word: 'the', start: 0, end: 0.3, confidence: 1 },
          { word: 'fox', start: 1, end: 1.3, confidence: 1 },
        ],
      });
    }
  );

  it('keeps a duration of 0 and leaves out an empty list of words', async () => {
    mockCreate.mockResolvedValue({ text: '', duration: 0, words: [] });
    const result = await new OpenAISTT({ apiKey: 'k', model: 'whisper-1' }).transcribe(PCM);
    expect(result).toEqual({ text: '', duration: 0 });
  });

  it('wraps headerless raw PCM16 into a 16kHz WAV upload', async () => {
    await stt.transcribe(PCM);
    const { file } = upload();
    expect(file.name).toBe('audio.wav');
    expect(file.type).toBe('audio/wav');
    expect(await fileBytes(file)).toEqual(pcmToWav(PCM, 16000));
  });

  it.each([
    ['audio.mp3', 'audio/mpeg', MP3],
    ['audio.wav', 'audio/wav', pcmToWav(PCM, 8000)],
  ])('uploads %s as it is', async (name, type, audio) => {
    await stt.transcribe(audio);
    const { file } = upload();
    expect([file.name, file.type]).toEqual([name, type]);
    expect(await fileBytes(file)).toEqual(audio);
  });

  it('talks to the server of baseURL with the key', async () => {
    clientConfigs.length = 0;
    const custom = new OpenAISTT({ apiKey: 'key', baseURL: 'https://custom.api.com/v1' });
    await custom.transcribe(PCM);
    await custom.transcribe(PCM);
    expect(clientConfigs).toEqual([{ apiKey: 'key', baseURL: 'https://custom.api.com/v1' }]);
  });

  describe('createStream()', () => {
    it('uploads all chunks as one WAV on close, with the options of the stream', async () => {
      const stream = stt.createStream({ sampleRate: 24000, language: 'fr' });
      stream.write(Buffer.from([1, 0, 2, 0]));
      stream.write(Buffer.from([3, 0]));
      expect(mockCreate).not.toHaveBeenCalled();
      await stream.close();

      expect(mockCreate).toHaveBeenCalledOnce();
      expect(upload().languages).toEqual(['fr']);
      expect(await fileBytes(upload().file)).toEqual(
        pcmToWav(Buffer.from([1, 0, 2, 0, 3, 0]), 24000)
      );
    });

    it.each([
      [undefined, 8000],
      [16000, 16000],
    ])('decodes μ-law at the rate %s as %d Hz', async (sampleRate, expected) => {
      const mulaw = Buffer.from([0x00, 0x80, 0xce]);
      const stream = stt.createStream({ encoding: 'mulaw', sampleRate });
      stream.write(mulaw);
      await stream.close();
      expect(await fileBytes(upload().file)).toEqual(pcmToWav(mulawToPcm16(mulaw), expected));
    });

    it('takes a container for what it is, but not raw audio that looks like an mp3 frame', async () => {
      const quiet = Buffer.from([0xff, 0xff, 0xfe, 0xff]);
      for (const audio of [MP3, quiet]) {
        const stream = stt.createStream();
        stream.write(audio);
        await stream.close();
      }
      expect(upload(0).file.name).toBe('audio.mp3');
      expect(await fileBytes(upload(1).file)).toEqual(pcmToWav(quiet, 16000));
    });

    it('transcribes once, however often it is closed', async () => {
      const stream = stt.createStream();
      const onFinal = vi.fn();
      stream.on('final', onFinal);
      stream.write(PCM);

      const [a, b] = await Promise.all([stream.close(), stream.close()]);
      expect(a).toEqual({ text: 'hello world' });
      expect(b).toBe(a);
      expect(mockCreate).toHaveBeenCalledOnce();
      expect(onFinal.mock.calls).toEqual([[a]]);
      expect(() => stream.write(PCM)).toThrow('cannot write after close');
    });

    it('does not call the API for an empty stream', async () => {
      expect(await stt.createStream().close()).toEqual({ text: '' });
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it.each([
      ['an error', new Error('API error'), 'API error'],
      ['something else', 'string rejection', 'string rejection'],
    ])('gives %s of the API to the caller and to the listener', async (_name, thrown, message) => {
      mockCreate.mockRejectedValue(thrown);
      const stream = stt.createStream();
      const onError = vi.fn();
      stream.on('error', onError);
      stream.write(PCM);
      await expect(stream.close()).rejects.toThrow(message);
      expect(onError.mock.calls).toEqual([[expect.objectContaining({ message })]]);
    });

    it('rejects close without an error listener too', async () => {
      mockCreate.mockRejectedValue(new Error('API error'));
      const stream = stt.createStream();
      stream.write(PCM);
      await expect(stream.close()).rejects.toThrow('API error');
    });
  });
});
