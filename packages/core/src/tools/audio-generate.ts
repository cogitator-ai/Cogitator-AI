import { z } from 'zod';
import {
  DEFAULT_REALTIME_SPEECH_MODEL,
  REALTIME_SPEECH_SAMPLE_RATES,
  isRealtimeSpeechModel,
  wavHeader,
} from '@cogitator-ai/types';
import { tool } from '../tool';
import { createLinkedAbortController, getAbortErrorMessage } from '../utils/abort';
import { readEnv } from '../utils/env';
import { synthesizeRealtimeSpeech } from './realtime-speech';

const SPEECH_GENERATION_TIMEOUT_MS = 60_000;

/**
 * `gpt-realtime` models speak over the Realtime API, the others over `POST /audio/speech`, where
 * OpenAI retires all three on 2027-01-06.
 */
export type TTSModel =
  'gpt-realtime-2.1-mini' | 'gpt-realtime-2.1' | 'tts-1' | 'tts-1-hd' | 'gpt-4o-mini-tts';

export type TTSVoice =
  | 'alloy'
  | 'ash'
  | 'ballad'
  | 'coral'
  | 'echo'
  | 'fable'
  | 'nova'
  | 'onyx'
  | 'sage'
  | 'shimmer'
  | 'verse'
  | 'marin'
  | 'cedar';

export type TTSFormat = 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';

export interface GenerateSpeechConfig {
  apiKey?: string;
  /**
   * `gpt-realtime-2.1-mini` by default. It also decides what the agent can choose from: the
   * models, voices, formats and speeds of the same API.
   */
  defaultModel?: TTSModel;
  defaultVoice?: TTSVoice;
  /** `wav` by default with a `gpt-realtime` model, `mp3` with the others */
  defaultFormat?: TTSFormat;
  defaultSpeed?: number;
}

export interface SpeechResult {
  audioBase64: string;
  /** `pcm` is 16-bit little-endian mono at 24 kHz */
  format: TTSFormat;
  voice: TTSVoice;
  model: TTSModel;
  textLength: number;
}

/** What one of the two speech APIs of OpenAI takes, the default format first */
interface SpeechApi {
  models: readonly TTSModel[];
  voices: readonly TTSVoice[];
  formats: readonly [TTSFormat, ...TTSFormat[]];
  maxSpeed: number;
}

const REALTIME_VOICES: readonly TTSVoice[] = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'sage',
  'shimmer',
  'verse',
  'marin',
  'cedar',
];

const REALTIME_API: SpeechApi = {
  models: ['gpt-realtime-2.1-mini', 'gpt-realtime-2.1'],
  voices: REALTIME_VOICES,
  formats: ['wav', 'pcm'],
  maxSpeed: 1.5,
};

const SPEECH_API: SpeechApi = {
  models: ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd'],
  voices: [...REALTIME_VOICES, 'fable', 'nova', 'onyx'],
  formats: ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'],
  maxSpeed: 4,
};

const MIN_SPEED = 0.25;

function checkDefaults(api: SpeechApi, model: TTSModel, config: GenerateSpeechConfig): void {
  const { defaultVoice: voice, defaultFormat: format, defaultSpeed: speed } = config;
  if (voice && !api.voices.includes(voice)) {
    throw new Error(`${model} has no voice "${voice}". Use one of ${api.voices.join(', ')}`);
  }
  if (format && !api.formats.includes(format)) {
    throw new Error(`${model} returns ${api.formats.join(' or ')}, not ${format}`);
  }
  if (speed !== undefined && !(speed >= MIN_SPEED && speed <= api.maxSpeed)) {
    throw new Error(`${model} speaks at a speed of ${MIN_SPEED} to ${api.maxSpeed}, not ${speed}`);
  }
}

interface SpeechCall {
  apiKey: string;
  text: string;
  model: TTSModel;
  voice: TTSVoice;
  format: TTSFormat;
  speed: number;
  signal?: AbortSignal;
}

async function speakRealtime(call: SpeechCall): Promise<Buffer> {
  const { text, voice, speed } = call;
  try {
    const pcm = await synthesizeRealtimeSpeech(call, { text, voice, speed, encoding: 'pcm16' });
    if (call.format === 'pcm') return pcm;
    return Buffer.concat([wavHeader(REALTIME_SPEECH_SAMPLE_RATES.pcm16, pcm.length), pcm]);
  } catch (err) {
    if (call.signal?.aborted) throw new Error('Speech generation request aborted', { cause: err });
    throw new Error(`Speech generation failed: ${err instanceof Error ? err.message : err}`, {
      cause: err,
    });
  }
}

async function requestSpeech(call: SpeechCall): Promise<Buffer> {
  const abort = createLinkedAbortController(call.signal, SPEECH_GENERATION_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${call.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: call.model,
        input: call.text,
        voice: call.voice,
        speed: call.speed,
        response_format: call.format,
      }),
      signal: abort.signal,
    });
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new Error(
        getAbortErrorMessage('Speech generation request', abort, SPEECH_GENERATION_TIMEOUT_MS),
        { cause: err }
      );
    }
    throw err;
  } finally {
    abort.cleanup();
  }

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const errorMessage = errorData.error?.message || response.statusText || 'Unknown error';
    throw new Error(`Speech generation failed: ${errorMessage}`);
  }

  return Buffer.from(await response.arrayBuffer());
}

export function createGenerateSpeechTool(config: GenerateSpeechConfig = {}) {
  const getApiKey = () => config.apiKey || readEnv('OPENAI_API_KEY');
  const defaultModel = config.defaultModel ?? DEFAULT_REALTIME_SPEECH_MODEL;
  const realtime = isRealtimeSpeechModel(defaultModel);
  const api = realtime ? REALTIME_API : SPEECH_API;
  checkDefaults(api, defaultModel, config);
  const defaultFormat = config.defaultFormat ?? api.formats[0];

  return tool({
    name: 'generateSpeech',
    description:
      'Convert text to natural-sounding speech using OpenAI TTS. Returns base64-encoded audio. Max input: 4096 characters.',
    parameters: z.object({
      text: z.string().max(4096).describe('Text to convert to speech (max 4096 characters)'),
      voice: z
        .enum(api.voices)
        .optional()
        .describe(`Voice to use. Options: ${api.voices.join(', ')}`),
      model: z.enum(api.models).optional().describe(`TTS model (default: ${defaultModel})`),
      speed: z
        .number()
        .min(MIN_SPEED)
        .max(api.maxSpeed)
        .optional()
        .describe(`Speech speed (${MIN_SPEED} to ${api.maxSpeed}, default 1)`),
      format: z
        .enum(api.formats)
        .optional()
        .describe(`Output audio format (default: ${defaultFormat})`),
    }),
    sideEffects: ['network', 'external'],
    execute: async ({ text, voice, model, speed, format }, context): Promise<SpeechResult> => {
      const apiKey = getApiKey();
      if (!apiKey) {
        throw new Error('OpenAI API key required for speech generation');
      }

      const call: SpeechCall = {
        apiKey,
        text,
        model: model ?? defaultModel,
        voice: voice ?? config.defaultVoice ?? 'alloy',
        format: format ?? defaultFormat,
        speed: speed ?? config.defaultSpeed ?? 1,
        ...(context?.signal && { signal: context.signal }),
      };
      const audio = await (realtime ? speakRealtime(call) : requestSpeech(call));

      return {
        audioBase64: audio.toString('base64'),
        format: call.format,
        voice: call.voice,
        model: call.model,
        textLength: text.length,
      };
    },
  });
}
