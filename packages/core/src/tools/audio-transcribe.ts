import { z } from 'zod';
import { tool } from '../tool';
import { audioInputToBuffer } from '../utils/audio-fetch';
import { createPublicFetch, type FetchFunction } from '../utils/public-network';
import { createLinkedAbortController, getAbortErrorMessage } from '../utils/abort';
import type { AudioInput } from '@cogitator-ai/types';
import { readEnv } from '../utils/env';

const TRANSCRIPTION_TIMEOUT_MS = 60_000;

/**
 * Transcription models of OpenAI. It turns all but `gpt-transcribe` off on 2027-02-26, and with
 * `whisper-1` the only one that returns word timestamps
 */
export type TranscriptionModel =
  'gpt-transcribe' | 'whisper-1' | 'gpt-4o-transcribe' | 'gpt-4o-mini-transcribe';

const TRANSCRIPTION_MODELS = [
  'gpt-transcribe',
  'whisper-1',
  'gpt-4o-transcribe',
  'gpt-4o-mini-transcribe',
] as const satisfies readonly TranscriptionModel[];

const DEFAULT_TRANSCRIPTION_MODEL: TranscriptionModel = 'gpt-transcribe';
const TIMESTAMP_TRANSCRIPTION_MODEL: TranscriptionModel = 'whisper-1';
const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const OLD_MODELS_OFF = '2027-02-26';
const TIMESTAMPS_ELSEWHERE =
  'For word timestamps set `baseUrl` to a server that runs Whisper, such as Groq, or use DeepgramSTT of @cogitator-ai/voice';

interface TranscriptionApiResponse {
  text: string;
  language?: string;
  languages?: Array<{ code?: string }>;
  duration?: number;
  words?: TranscriptionWord[];
}

export interface TranscribeAudioConfig {
  /** Falls back to `OPENAI_API_KEY`, unless `baseUrl` names another server */
  apiKey?: string;
  /**
   * A server with the transcription API of OpenAI, such as `https://api.groq.com/openai/v1`. Set
   * `defaultModel` to a model it runs: the agent is not offered the models of OpenAI then
   */
  baseUrl?: string;
  defaultModel?: TranscriptionModel | (string & {});
  defaultLanguage?: string;
  /**
   * Let the tool fetch audio from loopback, private and link-local hosts. Off by default: the
   * model chooses the URL
   */
  allowPrivateNetwork?: boolean;
  /** Fetches audio URLs instead of the built-in client; it should apply its own network policy */
  fetch?: FetchFunction;
}

export interface TranscriptionWord {
  word: string;
  start: number;
  end: number;
}

export interface TranscriptionResult {
  text: string;
  language?: string;
  duration?: number;
  words?: TranscriptionWord[];
}

const audioInputSchema = z.union([
  z.string().describe('URL of the audio file'),
  z.object({
    data: z.string().describe('Base64 encoded audio data'),
    format: z
      .enum(['mp3', 'mp4', 'mpeg', 'mpga', 'm4a', 'wav', 'webm', 'ogg', 'flac'])
      .describe('Audio format'),
  }),
]);

export interface TranscribeAudioOptions {
  apiKey?: string;
  /** A server with the transcription API of OpenAI, `https://api.openai.com/v1` by default */
  baseUrl?: string;
  model?: TranscriptionModel | (string & {});
  language?: string;
  timestamps?: boolean;
  signal?: AbortSignal;
  /** Fetches an audio URL instead of the global `fetch` */
  fetch?: FetchFunction;
}

/** What to add to an error of a model that OpenAI has turned off by now */
function turnedOffHint(model: string, timestamps?: boolean): string {
  if (model === DEFAULT_TRANSCRIPTION_MODEL || Date.now() < Date.parse(OLD_MODELS_OFF)) return '';
  const instead = timestamps ? TIMESTAMPS_ELSEWHERE : `Use ${DEFAULT_TRANSCRIPTION_MODEL}`;
  return ` OpenAI set ${OLD_MODELS_OFF} as the shutdown date of ${model}. ${instead}`;
}

/**
 * Transcribe a single audio input with the transcription API of OpenAI, or of a server that
 * speaks it (`baseUrl`). Defaults to `gpt-transcribe`. Word timestamps without an explicit model
 * use `whisper-1`, the only model of OpenAI that returns them, and fail with another one.
 */
export async function transcribeAudio(
  audio: AudioInput,
  options: TranscribeAudioOptions
): Promise<TranscriptionResult> {
  const selectedModel =
    options.model ??
    (options.timestamps ? TIMESTAMP_TRANSCRIPTION_MODEL : DEFAULT_TRANSCRIPTION_MODEL);

  if (options.timestamps && !options.baseUrl && selectedModel !== TIMESTAMP_TRANSCRIPTION_MODEL) {
    throw new Error(
      `${selectedModel} returns no word timestamps, of the models of OpenAI only ${TIMESTAMP_TRANSCRIPTION_MODEL} does, until ${OLD_MODELS_OFF}. ${TIMESTAMPS_ELSEWHERE}`
    );
  }

  const { buffer, filename } = await audioInputToBuffer(audio, {
    signal: options.signal,
    timeout: TRANSCRIPTION_TIMEOUT_MS,
    ...(options.fetch && { fetch: options.fetch }),
  });

  const formData = new FormData();
  formData.append('file', new Blob([new Uint8Array(buffer)]), filename);
  formData.append('model', selectedModel);

  if (options.language) {
    if (selectedModel === DEFAULT_TRANSCRIPTION_MODEL) {
      formData.append('languages[]', options.language);
    } else {
      formData.append('language', options.language);
    }
  }

  if (options.timestamps) {
    formData.append('response_format', 'verbose_json');
    formData.append('timestamp_granularities[]', 'word');
  }

  const baseUrl = (options.baseUrl ?? OPENAI_BASE_URL).replace(/\/+$/, '');
  const abort = createLinkedAbortController(options.signal, TRANSCRIPTION_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {},
      body: formData,
      signal: abort.signal,
    });
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new Error(
        getAbortErrorMessage('Transcription request', abort, TRANSCRIPTION_TIMEOUT_MS),
        { cause: err }
      );
    }
    throw err;
  } finally {
    abort.cleanup();
  }

  if (!response.ok) {
    const errorData = (await response.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    const errorMessage = errorData.error?.message || response.statusText || 'Unknown error';
    const hint = options.baseUrl ? '' : turnedOffHint(selectedModel, options.timestamps);
    throw new Error(
      `Transcription failed: ${hint ? errorMessage.replace(/\.?$/, '.') : errorMessage}${hint}`
    );
  }

  const result = (await response.json()) as TranscriptionApiResponse;

  return {
    text: result.text,
    language: result.language ?? result.languages?.[0]?.code,
    duration: result.duration,
    words: result.words,
  };
}

export function createTranscribeAudioTool(config: TranscribeAudioConfig = {}) {
  const { baseUrl } = config;
  const getApiKey = () => config.apiKey || (baseUrl ? undefined : readEnv('OPENAI_API_KEY'));
  const fetchAudio =
    config.fetch ?? createPublicFetch({ allowPrivateNetwork: config.allowPrivateNetwork });

  const openaiModel = {
    model: z
      .enum(TRANSCRIPTION_MODELS)
      .optional()
      .describe(
        `Transcription model to use (default: gpt-transcribe). OpenAI turns the others off on ${OLD_MODELS_OFF}`
      ),
  };

  return tool({
    name: 'transcribeAudio',
    description:
      'Transcribe audio to text using speech-to-text models. Supports mp3, mp4, wav, webm, m4a, ogg, flac formats up to 25MB.',
    parameters: z.object({
      audio: audioInputSchema.describe('Audio file as URL or base64 data'),
      language: z
        .string()
        .optional()
        .describe('ISO-639-1 language code (e.g., "en", "es", "fr", "de", "ja")'),
      ...((baseUrl ? {} : openaiModel) as typeof openaiModel),
      timestamps: z
        .boolean()
        .optional()
        .describe(
          baseUrl
            ? 'Include word-level timestamps'
            : 'Include word-level timestamps. Only whisper-1 returns them, leave model unset to use it'
        ),
    }),
    execute: async (
      { audio, language, model, timestamps },
      context
    ): Promise<TranscriptionResult> => {
      const apiKey = getApiKey();
      if (!apiKey && !baseUrl) {
        throw new Error('OpenAI API key required for audio transcription');
      }

      return transcribeAudio(audio as AudioInput, {
        apiKey,
        baseUrl,
        model: model || config.defaultModel,
        language: language || config.defaultLanguage,
        timestamps,
        signal: context?.signal,
        fetch: fetchAudio,
      });
    },
  });
}
