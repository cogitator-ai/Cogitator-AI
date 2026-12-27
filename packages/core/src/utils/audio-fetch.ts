import type { AudioFormat, AudioInput } from '@cogitator-ai/types';
import { createLinkedAbortController, getAbortErrorMessage } from './abort';
import { readLimited } from './body';
import type { FetchFunction } from './public-network';

export interface FetchedAudio {
  buffer: Buffer;
  format: AudioFormat;
  filename: string;
}

const AUDIO_MIME_TYPES: Record<string, AudioFormat> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'mp4',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/wave': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
};

const VALID_EXTENSIONS: AudioFormat[] = [
  'mp3',
  'mp4',
  'mpeg',
  'mpga',
  'm4a',
  'wav',
  'webm',
  'ogg',
  'flac',
];

const MAX_FILE_SIZE = 25 * 1024 * 1024;

function detectAudioFormat(contentType: string | null, url: string): AudioFormat {
  if (contentType) {
    const normalized = contentType.toLowerCase().split(';')[0].trim();
    const format = AUDIO_MIME_TYPES[normalized];
    if (format) return format;
  }

  const urlPath = url.split('?')[0];
  const ext = urlPath.split('.').pop()?.toLowerCase();
  if (ext && VALID_EXTENSIONS.includes(ext as AudioFormat)) {
    return ext as AudioFormat;
  }

  return 'mp3';
}

/** How audio is fetched from a URL. */
export interface AudioFetchOptions {
  timeout?: number;
  signal?: AbortSignal;
  /** Fetches the audio instead of the global `fetch`, e.g. `fetchPublic` for URLs a model chose */
  fetch?: FetchFunction;
}

export async function fetchAudioAsBuffer(
  url: string,
  options?: AudioFetchOptions
): Promise<FetchedAudio> {
  const timeout = options?.timeout ?? 60000;
  const abort = createLinkedAbortController(options?.signal, timeout);

  try {
    const response = await (options?.fetch ?? fetch)(url, {
      signal: abort.signal,
      headers: { Accept: 'audio/*' },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch audio: HTTP ${response.status}`);
    }

    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_FILE_SIZE) {
      throw new Error(
        `Audio file exceeds 25MB limit (got ${(declaredLength / 1024 / 1024).toFixed(1)}MB)`
      );
    }

    const contentType = response.headers.get('content-type');
    const format = detectAudioFormat(contentType, url);
    const { bytes, truncated } = await readLimited(response, MAX_FILE_SIZE);
    if (truncated) throw new Error('Audio file exceeds 25MB limit');
    const buffer = Buffer.from(bytes);

    return { buffer, format, filename: `audio.${format}` };
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new Error(getAbortErrorMessage('Audio fetch', abort, timeout), { cause: err });
    }
    throw err;
  } finally {
    abort.cleanup();
  }
}

export async function audioInputToBuffer(
  input: AudioInput,
  options?: AudioFetchOptions
): Promise<{ buffer: Buffer; filename: string; format: AudioFormat }> {
  if (typeof input === 'string') {
    if (input.startsWith('data:audio/')) {
      const comma = input.indexOf(',');
      const [mimeType, ...parameters] = input.slice('data:'.length, comma).toLowerCase().split(';');
      if (comma !== -1 && parameters.at(-1) === 'base64') {
        const format =
          AUDIO_MIME_TYPES[mimeType] ?? (mimeType.slice('audio/'.length) as AudioFormat);
        const buffer = Buffer.from(input.slice(comma + 1), 'base64');
        if (buffer.length > MAX_FILE_SIZE) {
          throw new Error(`Audio file exceeds 25MB limit`);
        }
        return { buffer, format, filename: `audio.${format}` };
      }
    }
    return fetchAudioAsBuffer(input, options);
  }

  const buffer = Buffer.from(input.data, 'base64');
  if (buffer.length > MAX_FILE_SIZE) {
    throw new Error(`Audio file exceeds 25MB limit`);
  }
  return { buffer, format: input.format, filename: `audio.${input.format}` };
}

export function isValidAudioFormat(format: string): format is AudioFormat {
  return VALID_EXTENSIONS.includes(format as AudioFormat);
}

export function getAudioMimeType(format: AudioFormat): string {
  const mimeTypes: Record<AudioFormat, string> = {
    mp3: 'audio/mpeg',
    mp4: 'audio/mp4',
    mpeg: 'audio/mpeg',
    mpga: 'audio/mpeg',
    m4a: 'audio/m4a',
    wav: 'audio/wav',
    webm: 'audio/webm',
    ogg: 'audio/ogg',
    flac: 'audio/flac',
  };
  return mimeTypes[format] || 'audio/mpeg';
}
