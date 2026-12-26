import { describe, it, expect, vi } from 'vitest';
import { transcribeTool, speakTool, voiceTools } from '../tools';
import type { STTProvider, TTSProvider, VoiceAudioFormat } from '../types';

const speech = Buffer.from('audio-data');

function fakeSTT() {
  const transcribe = vi.fn<STTProvider['transcribe']>(async () => ({
    text: 'Hello world',
    language: 'en',
    duration: 1.5,
    words: [{ word: 'Hello', start: 0, end: 1, confidence: 1 }],
  }));
  return { name: 'fake', transcribe, createStream: vi.fn() } satisfies STTProvider;
}

function fakeTTS(formats?: readonly VoiceAudioFormat[]) {
  const synthesize = vi.fn<TTSProvider['synthesize']>(async () => speech);
  return {
    name: 'fake',
    synthesize,
    streamSynthesize: vi.fn(),
    ...(formats && { formats }),
  } satisfies TTSProvider;
}

describe('voice tools', () => {
  it('have the names the model calls them by', () => {
    const tools = voiceTools({ stt: fakeSTT(), tts: fakeTTS() });
    expect(tools.map((tool) => tool.name)).toEqual(['transcribe_audio', 'speak_text']);
  });

  it('transcribe_audio decodes the base64 audio and returns text, language and duration', async () => {
    const stt = fakeSTT();
    const audio = Buffer.from([0, 1, 254, 255]);
    const result = await transcribeTool(stt).execute({
      audioBase64: audio.toString('base64'),
      language: 'es',
    });
    expect(stt.transcribe).toHaveBeenCalledWith(audio, { language: 'es' });
    expect(result).toEqual({ text: 'Hello world', language: 'en', duration: 1.5 });
  });

  it('transcribe_audio refuses audio of more than 50 MB', () => {
    const { parameters } = transcribeTool(fakeSTT());
    const limit = Math.ceil(50 * 1024 * 1024 * 1.37);
    expect(parameters.safeParse({ audioBase64: 'A'.repeat(limit) }).success).toBe(true);
    expect(parameters.safeParse({ audioBase64: 'A'.repeat(limit + 1) }).success).toBe(false);
  });

  it('speak_text returns the audio as a file part the model only sees described', async () => {
    const tts = fakeTTS();
    const result = await speakTool(tts).execute({ text: 'Hello', voice: 'coral', format: 'wav' });

    expect(tts.synthesize).toHaveBeenCalledWith('Hello', { voice: 'coral', format: 'wav' });
    expect(result).toEqual({
      type: 'tool-content',
      content: [
        {
          type: 'text',
          text: 'Synthesized speech: 10 bytes of wav audio, delivered to the application.',
        },
        {
          type: 'file',
          data: speech.toString('base64'),
          mediaType: 'audio/wav',
          filename: 'speech.wav',
        },
      ],
    });
  });

  it.each([
    ['mp3 when the provider lists no formats', undefined, undefined, 'audio/mpeg', 'speech.mp3'],
    ['mp3 when it lists only μ-law', ['mulaw'], undefined, 'audio/mpeg', 'speech.mp3'],
    ['its first format but μ-law', ['mulaw', 'wav', 'mp3'], undefined, 'audio/wav', 'speech.wav'],
    ['PCM16 with the pcm extension', undefined, 'pcm16', 'audio/L16', 'speech.pcm'],
  ] as const)('speak_text names %s', async (_name, formats, format, mediaType, filename) => {
    const result = await speakTool(fakeTTS(formats)).execute({ text: 'Hello', format });
    expect(result).toMatchObject({
      content: [{ type: 'text' }, { type: 'file', mediaType, filename }],
    });
  });

  it('speak_text offers the model only the formats of the provider, never μ-law', () => {
    const { parameters } = speakTool(fakeTTS(['mulaw', 'wav']));
    const accepts = (format: string) => parameters.safeParse({ text: 'Hi', format }).success;
    expect([accepts('wav'), accepts('mp3'), accepts('mulaw')]).toEqual([true, false, false]);
  });
});
