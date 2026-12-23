import type { SpeechCreateParams } from 'openai/resources/audio/speech';
import {
  DEFAULT_REALTIME_SPEECH_MODEL,
  REALTIME_SPEECH_SAMPLE_RATES,
  isRealtimeSpeechModel,
  wavHeader,
} from '@cogitator-ai/types';
import type { RawAudioEncoding, TTSProvider, TTSOptions, VoiceAudioFormat } from '../types.js';
import { pcmToWav } from '../audio.js';
import { lazyOpenAIClient, type OpenAIClientFactory } from '../openai-client.js';
import { readAloud } from './realtime-speech.js';

export interface OpenAITTSConfig {
  apiKey: string;
  /**
   * `gpt-realtime-2.1-mini` by default. A `gpt-realtime` model speaks over the Realtime API, any
   * other over `POST /audio/speech`. OpenAI retires its models of that endpoint (`tts-1`,
   * `tts-1-hd`, `gpt-4o-mini-tts`) on 2027-01-06.
   */
  model?: string;
  voice?: string;
  /**
   * An OpenAI-compatible server. Such servers offer `/audio/speech`, so the default model is
   * `gpt-4o-mini-tts` with it.
   */
  baseURL?: string;
}

const DEFAULT_SPEECH_API_MODEL = 'gpt-4o-mini-tts';
const DEFAULT_VOICE = 'alloy';
const REALTIME_FORMATS: readonly VoiceAudioFormat[] = ['wav', 'pcm16', 'mulaw'];
const SPEECH_API_FORMATS: readonly VoiceAudioFormat[] = [
  'mp3',
  'opus',
  'aac',
  'flac',
  'wav',
  'pcm16',
];

function mapFormat(format: VoiceAudioFormat): string {
  if (format === 'pcm16') return 'pcm';
  if (format === 'mulaw') {
    throw new Error(
      'The OpenAI Speech API does not return μ-law. Use pcm16 (24 kHz) and transcode it, as a phone session does.'
    );
  }
  return format;
}

/**
 * OpenAI text to speech. The Realtime API returns `wav` (the default), `pcm16` and `mulaw`, the
 * Speech API of the other models `mp3` (the default), `opus`, `aac`, `flac`, `wav` and `pcm16`.
 */
export class OpenAITTS implements TTSProvider {
  readonly name = 'openai';
  readonly rawSampleRates: Readonly<Partial<Record<RawAudioEncoding, number>>>;
  readonly formats: readonly VoiceAudioFormat[];

  private readonly client: OpenAIClientFactory;
  private readonly model: string;
  private readonly voice: string;
  private readonly realtime: boolean;

  constructor(private readonly config: OpenAITTSConfig) {
    this.client = lazyOpenAIClient({
      apiKey: config.apiKey,
      ...(config.baseURL && { baseURL: config.baseURL }),
    });
    this.model =
      config.model ?? (config.baseURL ? DEFAULT_SPEECH_API_MODEL : DEFAULT_REALTIME_SPEECH_MODEL);
    this.voice = config.voice ?? DEFAULT_VOICE;
    this.realtime = isRealtimeSpeechModel(this.model);
    this.formats = this.realtime ? REALTIME_FORMATS : SPEECH_API_FORMATS;
    this.rawSampleRates = this.realtime ? REALTIME_SPEECH_SAMPLE_RATES : { pcm16: 24000 };
  }

  async synthesize(text: string, options?: TTSOptions): Promise<Buffer> {
    this.validateText(text);
    if (this.realtime) {
      const format = this.realtimeFormat(options?.format);
      const chunks: Buffer[] = [];
      for await (const chunk of this.speak(text, format, options)) chunks.push(chunk);
      const audio = Buffer.concat(chunks);
      return format === 'wav' ? pcmToWav(audio, REALTIME_SPEECH_SAMPLE_RATES.pcm16) : audio;
    }
    const client = await this.client();
    const response = await client.audio.speech.create(this.buildParams(text, options));
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  async *streamSynthesize(text: string, options?: TTSOptions): AsyncGenerator<Buffer> {
    this.validateText(text);
    if (this.realtime) {
      const format = this.realtimeFormat(options?.format);
      let header = format === 'wav' ? wavHeader(REALTIME_SPEECH_SAMPLE_RATES.pcm16) : undefined;
      for await (const chunk of this.speak(text, format, options)) {
        yield header ? Buffer.concat([header, chunk]) : chunk;
        header = undefined;
      }
      return;
    }
    const client = await this.client();
    const response = await client.audio.speech.create(this.buildParams(text, options));

    const body: unknown = response.body;
    if (!body) {
      throw new Error('OpenAI TTS returned empty response body');
    }

    if (typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
      const reader = (body as ReadableStream<Uint8Array>).getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          yield Buffer.from(value);
        }
      } finally {
        await reader.cancel();
        reader.releaseLock();
      }
    } else {
      const arrayBuffer = await response.arrayBuffer();
      yield Buffer.from(arrayBuffer);
    }
  }

  private realtimeFormat(format: VoiceAudioFormat = 'wav'): VoiceAudioFormat {
    if (this.formats.includes(format)) return format;
    throw new Error(
      `OpenAI TTS: ${this.model} returns ${this.formats.join(', ')}, not ${format}. Encode its audio yourself, or use ElevenLabsTTS for a compressed format.`
    );
  }

  private speak(
    text: string,
    format: VoiceAudioFormat,
    options: TTSOptions | undefined
  ): AsyncGenerator<Buffer> {
    return readAloud(
      {
        apiKey: this.config.apiKey,
        model: this.model,
        ...(this.config.baseURL && { baseURL: this.config.baseURL }),
      },
      {
        text,
        voice: options?.voice ?? this.voice,
        encoding: format === 'mulaw' ? 'mulaw' : 'pcm16',
        ...(options?.speed !== undefined && { speed: options.speed }),
        ...(options?.instructions && { instructions: options.instructions }),
      }
    );
  }

  private buildParams(text: string, options?: TTSOptions): SpeechCreateParams {
    return {
      model: this.model,
      voice: options?.voice ?? this.voice,
      input: text,
      ...(options?.speed !== undefined && { speed: options.speed }),
      ...(options?.format && {
        response_format: mapFormat(options.format) as SpeechCreateParams['response_format'],
      }),
      ...(options?.instructions && { instructions: options.instructions }),
    };
  }

  private validateText(text: string): void {
    if (!text || text.trim().length === 0) {
      throw new Error('OpenAI TTS: text must not be empty');
    }
  }
}
