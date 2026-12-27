import type { ImageBase64ContentPart } from '@cogitator-ai/types';
import { createLinkedAbortController, getAbortErrorMessage } from './abort';
import { readLimited } from './body';
import type { FetchFunction } from './public-network';

export type ImageMediaType = ImageBase64ContentPart['image_base64']['media_type'];

export interface FetchedImage {
  data: string;
  mediaType: ImageMediaType;
}

/** How an image is fetched from a URL. */
export interface ImageFetchOptions {
  timeout?: number;
  signal?: AbortSignal;
  /** Fetches the image instead of the global `fetch`, e.g. `fetchPublic` for URLs a model chose */
  fetch?: FetchFunction;
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const SUPPORTED_MEDIA_TYPES = new Set<ImageMediaType>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

function normalizeMediaType(contentType: string | null): ImageMediaType {
  if (!contentType) return 'image/jpeg';

  const mediaType = contentType.split(';')[0].trim().toLowerCase();

  if (SUPPORTED_MEDIA_TYPES.has(mediaType as ImageMediaType)) {
    return mediaType as ImageMediaType;
  }

  if (mediaType === 'image/jpg') return 'image/jpeg';

  return 'image/jpeg';
}

export async function fetchImageAsBase64(
  url: string,
  options?: ImageFetchOptions
): Promise<FetchedImage> {
  const timeout = options?.timeout ?? 30000;
  const abort = createLinkedAbortController(options?.signal, timeout);

  try {
    const response = await (options?.fetch ?? fetch)(url, {
      signal: abort.signal,
      headers: {
        Accept: 'image/*',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch image: HTTP ${response.status}`);
    }

    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
      throw new Error(`Image exceeds ${MAX_IMAGE_BYTES / 1024 / 1024}MB limit`);
    }

    const contentType = response.headers.get('content-type');
    const mediaType = normalizeMediaType(contentType);

    const { bytes, truncated } = await readLimited(response, MAX_IMAGE_BYTES);
    if (truncated) {
      throw new Error(`Image exceeds ${MAX_IMAGE_BYTES / 1024 / 1024}MB limit`);
    }
    const data = Buffer.from(bytes).toString('base64');

    return { data, mediaType };
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new Error(getAbortErrorMessage('Image fetch', abort, timeout), { cause: err });
    }
    throw err;
  } finally {
    abort.cleanup();
  }
}

export function isDataUrl(url: string): boolean {
  return url.startsWith('data:');
}

export function parseDataUrl(dataUrl: string): FetchedImage | null {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match) return null;

  const [, contentType, data] = match;
  const mediaType = normalizeMediaType(contentType);

  return { data, mediaType };
}

export async function resolveImage(
  imageSource: string | { data: string; mimeType: string },
  options?: ImageFetchOptions
): Promise<FetchedImage> {
  if (typeof imageSource !== 'string') {
    return {
      data: imageSource.data,
      mediaType: normalizeMediaType(imageSource.mimeType),
    };
  }

  if (isDataUrl(imageSource)) {
    const parsed = parseDataUrl(imageSource);
    if (parsed) return parsed;
    throw new Error('Invalid data URL format');
  }

  return fetchImageAsBase64(imageSource, options);
}
