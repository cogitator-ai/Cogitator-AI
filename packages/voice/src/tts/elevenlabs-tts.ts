import type { RawAudioEncoding, TTSProvider, TTSOptions, VoiceAudioFormat } from '../types.js';

export interface ElevenLabsTTSConfig {
  apiKey: string;
  voiceId?: string;
  model?: string;
}

const BASE_URL = 'https://api.elevenlabs.io';
const DEFAULT_VOICE_ID = '21m00Tcm4TlvDq8ikWAM';
const DEFAULT_MODEL = 'eleven_flash_v2_5';
const RESPONSE_TIMEOUT_MS = 60_000;

function mapFormat(format?: VoiceAudioFormat): string {
  switch (format) {
    case 'pcm16':
      return 'pcm_24000';
    case 'mulaw':
      return 'ulaw_8000';
    case 'opus':
      return 'opus_48000_32';
    case 'flac':
      return 'flac_22050';
    case 'wav':
      throw new Error(
        'ElevenLabs does not support WAV output. Use pcm16 for raw PCM or mp3 for a compressed format.'
      );
    case 'aac':
      throw new Error('ElevenLabs does not support AAC output. Use mp3 for a compressed format.');
    case 'mp3':
    default:
      return 'mp3_44100_128';
  }
}

export class ElevenLabsTTS implements TTSProvider {
  readonly name = 'elevenlabs';
  readonly rawSampleRates: Readonly<Partial<Record<RawAudioEncoding, number>>> = {
    pcm16: 24000,
    mulaw: 8000,
  };
  readonly formats: readonly VoiceAudioFormat[] = ['mp3', 'opus', 'flac', 'pcm16', 'mulaw'];

  private readonly apiKey: string;
  private readonly voiceId: string;
  private readonly model: string;

  constructor(config: ElevenLabsTTSConfig) {
    this.apiKey = config.apiKey;
    this.voiceId = config.voiceId ?? DEFAULT_VOICE_ID;
    this.model = config.model ?? DEFAULT_MODEL;
  }

  async synthesize(text: string, options?: TTSOptions): Promise<Buffer> {
    this.validateText(text);
    const response = await this.request(text, options);
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  async *streamSynthesize(text: string, options?: TTSOptions): AsyncGenerator<Buffer> {
    this.validateText(text);
    const response = await this.request(text, options, '/stream');

    if (!response.body) {
      throw new Error('ElevenLabs returned empty response body');
    }

    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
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
  }

  private async request(text: string, options?: TTSOptions, suffix = ''): Promise<Response> {
    const voiceId = encodeURIComponent(options?.voice ?? this.voiceId);
    const outputFormat = mapFormat(options?.format);
    const url = `${BASE_URL}/v1/text-to-speech/${voiceId}${suffix}?output_format=${outputFormat}`;

    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        controller.abort(new Error(`ElevenLabs request timed out after ${RESPONSE_TIMEOUT_MS}ms`)),
      RESPONSE_TIMEOUT_MS
    );

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'xi-api-key': this.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text,
          model_id: this.model,
          voice_settings: {
            stability: 0.5,
            similarity_boost: 0.75,
            ...(options?.speed !== undefined && { speed: options.speed }),
          },
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`ElevenLabs API error ${response.status}: ${body}`);
    }

    return response;
  }

  private validateText(text: string): void {
    if (!text || text.trim().length === 0) {
      throw new Error('ElevenLabs TTS: text must not be empty');
    }
  }
}
