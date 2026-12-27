import { getEventListeners } from 'node:events';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchImageAsBase64, parseDataUrl, resolveImage } from '../utils/image-fetch';

const LIMIT = 20 * 1024 * 1024;
const PNG = new Uint8Array([137, 80, 78, 71]);
const URL_OF_IMAGE = 'https://a.test/image';

const serving = (body: BodyInit, headers: Record<string, string> = {}, status = 200) => {
  const response = new Response(body, { headers, status });
  vi.stubGlobal('fetch', async () => response);
  return response;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('fetchImageAsBase64', () => {
  it.each([
    ['image/png', 'image/png'],
    ['Image/WebP ; charset=binary', 'image/webp'],
    ['image/jpg', 'image/jpeg'],
    ['', 'image/jpeg'],
  ])('reads an image sent as "%s" as %s', async (sent, mediaType) => {
    serving(PNG, sent ? { 'content-type': sent } : {});
    expect(await fetchImageAsBase64(URL_OF_IMAGE)).toEqual({ data: 'iVBORw==', mediaType });
  });

  it('takes 20 MB and not a byte more, whatever the server declared', async () => {
    serving(new Uint8Array(LIMIT), { 'content-length': String(LIMIT) });
    expect((await fetchImageAsBase64(URL_OF_IMAGE)).data).toHaveLength(Math.ceil(LIMIT / 3) * 4);
    serving(new Uint8Array(LIMIT + 1));
    await expect(fetchImageAsBase64(URL_OF_IMAGE)).rejects.toThrow('Image exceeds 20MB limit');
  });

  it('refuses an image declared too large before it reads the body', async () => {
    const response = serving('x', { 'content-length': String(LIMIT + 1) });
    await expect(fetchImageAsBase64(URL_OF_IMAGE)).rejects.toThrow('Image exceeds 20MB limit');
    expect(response.bodyUsed).toBe(false);
  });

  it('fails with the status of the server or the error of the network', async () => {
    serving('', {}, 404);
    await expect(fetchImageAsBase64(URL_OF_IMAGE)).rejects.toThrow(
      'Failed to fetch image: HTTP 404'
    );
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('fetch failed')));
    await expect(fetchImageAsBase64(URL_OF_IMAGE)).rejects.toThrow('fetch failed');
  });

  it('gives up when the time is over', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      (_url: string, { signal }: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason as Error));
        })
    );
    for (const [timeout, ms] of [
      [50, 50],
      [undefined, 30_000],
    ]) {
      const failed = expect(fetchImageAsBase64(URL_OF_IMAGE, { timeout })).rejects.toThrow(
        `Image fetch timed out after ${ms}ms`
      );
      await vi.advanceTimersByTimeAsync(ms!);
      await failed;
    }
  });

  it('stops with the run, and leaves nothing on its signal', async () => {
    const controller = new AbortController();
    const { signal } = controller;
    serving(PNG);
    await fetchImageAsBase64(URL_OF_IMAGE, { signal });
    expect(getEventListeners(signal, 'abort')).toEqual([]);

    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      controller.abort();
      init.signal?.throwIfAborted();
      return new Response(PNG);
    });
    await expect(fetchImageAsBase64(URL_OF_IMAGE, { signal })).rejects.toThrow(
      'Image fetch aborted'
    );
  });
});

describe('resolveImage', () => {
  it('reads base64 and data URLs without a request', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('nothing to fetch')));
    expect(await resolveImage({ data: 'iVBORw==', mimeType: 'image/png' })).toEqual({
      data: 'iVBORw==',
      mediaType: 'image/png',
    });
    expect(await resolveImage('data:image/gif;base64,R0lGODlh')).toEqual({
      data: 'R0lGODlh',
      mediaType: 'image/gif',
    });
    await expect(resolveImage('data:image/png,abc')).rejects.toThrow('Invalid data URL format');
  });

  it('fetches a URL', async () => {
    serving(PNG, { 'content-type': 'image/png' });
    expect(await resolveImage(URL_OF_IMAGE)).toEqual({ data: 'iVBORw==', mediaType: 'image/png' });
  });
});

describe('parseDataUrl', () => {
  it('is null for what is no data URL in base64', () => {
    expect(parseDataUrl('see data:image/png;base64,abc')).toBeNull();
    expect(parseDataUrl('data:image/png;base64,abc\nand more')).toBeNull();
  });
});
