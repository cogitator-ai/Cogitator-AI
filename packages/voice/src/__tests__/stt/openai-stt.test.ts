import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCreate = vi.fn();

vi.mock('openai', () => {
  return {
    default: class MockOpenAI {
      audio = {
        transcriptions: {
          create: mockCreate,
        },
      };
      constructor(public config: Record<string, unknown>) {
        MockOpenAI.lastConfig = config;
      }
      static lastConfig: Record<string, unknown> = {};
    },
  };
});

import { OpenAISTT } from '../../stt/openai-stt';
import { pcmToWav } from '../../audio';

async function fileBytes(file: File): Promise<Buffer> {
  return Buffer.from(await file.arrayBuffer());
}

describe('OpenAISTT', () => {
  let stt: OpenAISTT;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreate.mockResolvedValue({
      text: 'hello world',
    });
    stt = new OpenAISTT({ apiKey: 'test-key' });
  });

  it('has correct name', () => {
    expect(stt.name).toBe('openai');
  });

  it('transcribe() calls API with correct params', async () => {
    const audio = Buffer.from('fake-audio');
    await stt.transcribe(audio);

    expect(mockCreate).toHaveBeenCalledOnce();
    const args = mockCreate.mock.calls[0][0];
    expect(args.model).toBe('gpt-transcribe');
    expect(args.file).toBeInstanceOf(File);
  });

  it('uses gpt-transcribe by default', async () => {
    const audio = Buffer.from('fake-audio');
    await stt.transcribe(audio);

    const args = mockCreate.mock.calls[0][0];
    expect(args.model).toBe('gpt-transcribe');
  });

  it('passes the language as languages[] for gpt-transcribe', async () => {
    const audio = Buffer.from('fake-audio');
    await stt.transcribe(audio, { language: 'en' });

    const args = mockCreate.mock.calls[0][0];
    expect(args.languages).toEqual(['en']);
    expect(args.language).toBeUndefined();
  });

  it('passes the singular language field for gpt-4o transcribe models', async () => {
    const customStt = new OpenAISTT({ apiKey: 'test-key', model: 'gpt-4o-mini-transcribe' });
    await customStt.transcribe(Buffer.from('fake-audio'), { language: 'en' });

    const args = mockCreate.mock.calls[0][0];
    expect(args.language).toBe('en');
    expect(args.languages).toBeUndefined();
  });

  it('reports the detected language from gpt-transcribe responses', async () => {
    mockCreate.mockResolvedValue({ text: 'Bonjour', languages: [{ code: 'fr' }] });
    const result = await stt.transcribe(Buffer.from('fake-audio'));
    expect(result).toEqual({ text: 'Bonjour', language: 'fr' });
  });

  it('passes prompt option', async () => {
    const audio = Buffer.from('fake-audio');
    await stt.transcribe(audio, { prompt: 'technical terms' });

    const args = mockCreate.mock.calls[0][0];
    expect(args.prompt).toBe('technical terms');
  });

  it('allows custom model whisper-1', async () => {
    const customStt = new OpenAISTT({ apiKey: 'test-key', model: 'whisper-1' });
    const audio = Buffer.from('fake-audio');
    await customStt.transcribe(audio);

    const args = mockCreate.mock.calls[0][0];
    expect(args.model).toBe('whisper-1');
  });

  it('allows custom model gpt-4o-transcribe', async () => {
    const customStt = new OpenAISTT({ apiKey: 'test-key', model: 'gpt-4o-transcribe' });
    const audio = Buffer.from('fake-audio');
    await customStt.transcribe(audio);

    const args = mockCreate.mock.calls[0][0];
    expect(args.model).toBe('gpt-4o-transcribe');
  });

  it('returns TranscribeResult from API response', async () => {
    stt = new OpenAISTT({ apiKey: 'test-key', model: 'whisper-1' });
    mockCreate.mockResolvedValue({
      text: 'the quick brown fox',
      language: 'en',
      duration: 3.5,
      words: [
        { word: 'the', start: 0, end: 0.3 },
        { word: 'quick', start: 0.3, end: 0.7 },
        { word: 'brown', start: 0.7, end: 1.0 },
        { word: 'fox', start: 1.0, end: 1.3 },
      ],
    });

    const result = await stt.transcribe(Buffer.from('audio'));
    expect(result.text).toBe('the quick brown fox');
    expect(result.language).toBe('en');
    expect(result.duration).toBe(3.5);
    expect(result.words).toHaveLength(4);
    expect(result.words![0]).toEqual({ word: 'the', start: 0, end: 0.3, confidence: 1 });
  });

  it('handles plain text response without metadata', async () => {
    mockCreate.mockResolvedValue({
      text: 'just text',
    });

    const result = await stt.transcribe(Buffer.from('audio'));
    expect(result.text).toBe('just text');
    expect(result.language).toBeUndefined();
    expect(result.duration).toBeUndefined();
    expect(result.words).toBeUndefined();
  });

  it('omits words when response.words is empty array', async () => {
    mockCreate.mockResolvedValue({
      text: 'no words',
      words: [],
    });

    const result = await stt.transcribe(Buffer.from('audio'));
    expect(result.text).toBe('no words');
    expect(result.words).toBeUndefined();
  });

  it('includes duration when it is 0', async () => {
    stt = new OpenAISTT({ apiKey: 'test-key', model: 'whisper-1' });
    mockCreate.mockResolvedValue({
      text: 'zero duration',
      duration: 0,
    });

    const result = await stt.transcribe(Buffer.from('audio'));
    expect(result.duration).toBe(0);
  });

  it('requests verbose_json format with word timestamps for whisper models', async () => {
    stt = new OpenAISTT({ apiKey: 'test-key', model: 'whisper-1' });
    await stt.transcribe(Buffer.from('fake-audio'));

    const args = mockCreate.mock.calls[0][0];
    expect(args.response_format).toBe('verbose_json');
    expect(args.timestamp_granularities).toContain('word');
  });

  it('returns the words of a Whisper model on another server', async () => {
    mockCreate.mockResolvedValue({
      text: 'hello',
      language: 'English',
      duration: 0.5,
      words: [{ word: 'hello', start: 0, end: 0.4 }],
    });
    stt = new OpenAISTT({
      apiKey: 'groq-key',
      baseURL: 'https://api.groq.com/openai/v1',
      model: 'whisper-large-v3',
    });

    const result = await stt.transcribe(Buffer.from('fake-audio'));

    expect(mockCreate.mock.calls[0][0]).toMatchObject({
      model: 'whisper-large-v3',
      response_format: 'verbose_json',
      timestamp_granularities: ['word'],
    });
    expect(result.words).toEqual([{ word: 'hello', start: 0, end: 0.4, confidence: 1 }]);
  });

  it('requests plain json for gpt-transcribe (verbose_json is unsupported)', async () => {
    await stt.transcribe(Buffer.from('fake-audio'), { language: 'de' });

    const args = mockCreate.mock.calls[0][0];
    expect(args.response_format).toBe('json');
    expect(args.timestamp_granularities).toBeUndefined();
  });

  it('reports the requested language for json responses', async () => {
    mockCreate.mockResolvedValue({ text: 'hallo' });
    const result = await stt.transcribe(Buffer.from('fake-audio'), { language: 'de' });
    expect(result).toEqual({ text: 'hallo', language: 'de' });
  });

  it('wraps headerless raw PCM16 into a 16kHz WAV upload', async () => {
    const pcm = Buffer.alloc(320, 1);
    await stt.transcribe(pcm);

    const file: File = mockCreate.mock.calls[0][0].file;
    expect(file.name).toBe('audio.wav');
    expect(await fileBytes(file)).toEqual(pcmToWav(pcm, 16000));
  });

  it('uploads containerized audio as-is with a matching file name', async () => {
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(32)]);
    await stt.transcribe(mp3);

    const file: File = mockCreate.mock.calls[0][0].file;
    expect(file.name).toBe('audio.mp3');
    expect(file.type).toBe('audio/mpeg');
    expect(await fileBytes(file)).toEqual(mp3);

    const wav = pcmToWav(Buffer.alloc(64), 16000);
    await stt.transcribe(wav);
    const wavFile: File = mockCreate.mock.calls[1][0].file;
    expect(wavFile.name).toBe('audio.wav');
    expect(await fileBytes(wavFile)).toEqual(wav);
  });

  it('passes baseURL to OpenAI client', async () => {
    const { default: MockOpenAI } = await import('openai');
    const stt = new OpenAISTT({ apiKey: 'key', baseURL: 'https://custom.api.com/v1' });
    await stt.transcribe(Buffer.alloc(64));

    expect((MockOpenAI as unknown as { lastConfig: Record<string, unknown> }).lastConfig).toEqual(
      expect.objectContaining({ baseURL: 'https://custom.api.com/v1' })
    );
  });

  describe('createStream()', () => {
    it('returns an STTStream', () => {
      const stream = stt.createStream();
      expect(stream).toBeDefined();
      expect(typeof stream.write).toBe('function');
      expect(typeof stream.close).toBe('function');
      expect(typeof stream.on).toBe('function');
      expect(typeof stream.off).toBe('function');
      expect(typeof stream.removeAllListeners).toBe('function');
    });

    it('accumulates chunks and transcribes on close', async () => {
      const stream = stt.createStream();
      stream.write(Buffer.from('chunk1'));
      stream.write(Buffer.from('chunk2'));

      mockCreate.mockResolvedValue({ text: 'streamed result' });
      const result = await stream.close();

      expect(mockCreate).toHaveBeenCalledOnce();
      expect(result.text).toBe('streamed result');

      const args = mockCreate.mock.calls[0][0];
      const combined = await fileBytes(args.file);
      expect(combined).toEqual(
        pcmToWav(Buffer.concat([Buffer.from('chunk1'), Buffer.from('chunk2')]), 16000)
      );
    });

    it('uses the stream sampleRate for the WAV header', async () => {
      const stream = stt.createStream({ sampleRate: 24000 });
      stream.write(Buffer.alloc(48));
      await stream.close();

      const combined = await fileBytes(mockCreate.mock.calls[0][0].file);
      expect(combined).toEqual(pcmToWav(Buffer.alloc(48), 24000));
    });

    it('returns the same result when close() is called twice', async () => {
      const stream = stt.createStream();
      stream.write(Buffer.alloc(32));
      mockCreate.mockResolvedValue({ text: 'once' });

      const [a, b] = await Promise.all([stream.close(), stream.close()]);
      expect(a).toEqual({ text: 'once' });
      expect(b).toBe(a);
      expect(mockCreate).toHaveBeenCalledOnce();
    });

    it('does not call the API for an empty stream', async () => {
      const stream = stt.createStream();
      const result = await stream.close();
      expect(result).toEqual({ text: '' });
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('clears chunks after close', async () => {
      const stream = stt.createStream();
      stream.write(Buffer.from('first-batch'));
      mockCreate.mockResolvedValue({ text: 'first' });
      await stream.close();

      const stream2 = stt.createStream();
      stream2.write(Buffer.from('second-batch'));
      mockCreate.mockResolvedValue({ text: 'second' });
      const result = await stream2.close();

      expect(result.text).toBe('second');
      const secondArgs = mockCreate.mock.calls[1][0];
      expect(await fileBytes(secondArgs.file)).toEqual(
        pcmToWav(Buffer.from('second-batch'), 16000)
      );
    });

    it('emits final event on close', async () => {
      const stream = stt.createStream();
      const finalCb = vi.fn();
      stream.on('final', finalCb);

      stream.write(Buffer.from('audio'));
      mockCreate.mockResolvedValue({ text: 'done' });
      await stream.close();

      expect(finalCb).toHaveBeenCalledOnce();
      expect(finalCb).toHaveBeenCalledWith(expect.objectContaining({ text: 'done' }));
    });

    it('emits error event on failure', async () => {
      const stream = stt.createStream();
      const errorCb = vi.fn();
      stream.on('error', errorCb);

      stream.write(Buffer.from('audio'));
      mockCreate.mockRejectedValue(new Error('API error'));

      await expect(stream.close()).rejects.toThrow('API error');
      expect(errorCb).toHaveBeenCalledOnce();
      expect(errorCb.mock.calls[0][0]).toBeInstanceOf(Error);
    });

    it('wraps non-Error rejection into Error', async () => {
      const stream = stt.createStream();
      const errorCb = vi.fn();
      stream.on('error', errorCb);

      stream.write(Buffer.from('audio'));
      mockCreate.mockRejectedValue('string rejection');

      await expect(stream.close()).rejects.toThrow('string rejection');
      expect(errorCb).toHaveBeenCalledOnce();
      expect(errorCb.mock.calls[0][0]).toBeInstanceOf(Error);
      expect(errorCb.mock.calls[0][0].message).toBe('string rejection');
    });

    it('passes stream options to transcribe', async () => {
      const stream = stt.createStream({ language: 'fr' });
      stream.write(Buffer.from('audio'));

      mockCreate.mockResolvedValue({ text: 'bonjour' });
      await stream.close();

      const args = mockCreate.mock.calls[0][0];
      expect(args.languages).toEqual(['fr']);
    });

    it('off() removes listener', async () => {
      const stream = stt.createStream();
      const cb = vi.fn();
      stream.on('final', cb);
      stream.off('final', cb);

      stream.write(Buffer.from('audio'));
      mockCreate.mockResolvedValue({ text: 'test' });
      await stream.close();

      expect(cb).not.toHaveBeenCalled();
    });

    it('removeAllListeners() removes all listeners', async () => {
      const stream = stt.createStream();
      const cb = vi.fn();
      stream.on('final', cb);
      stream.removeAllListeners();

      stream.write(Buffer.from('audio'));
      mockCreate.mockResolvedValue({ text: 'test' });
      await stream.close();

      expect(cb).not.toHaveBeenCalled();
    });

    it('on() returns this for chaining', () => {
      const stream = stt.createStream();
      const result = stream.on('final', () => {});
      expect(result).toBe(stream);
    });
  });
});
