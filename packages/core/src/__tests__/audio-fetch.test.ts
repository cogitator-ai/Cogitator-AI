import { getEventListeners } from 'node:events';
import type { AudioFormat } from '@cogitator-ai/types';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  audioInputToBuffer,
  fetchAudioAsBuffer,
  getAudioMimeType,
  isValidAudioFormat,
} from '../utils/audio-fetch';

const MB = 1024 * 1024;
const LIMIT = 25 * MB;

/** Answers every request with `body`, sent as `type` */
const serving = (body: BodyInit, headers: Record<string, string> = {}, status = 200) => ({
  fetch: async () => new Response(body, { headers, status }),
});
const typed = (type: string) => serving(new Uint8Array([1, 2]), { 'content-type': type });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('fetchAudioAsBuffer', () => {
  it.each([
    ['its type', 'https://a.test/a.mp3', 'Audio/X-WAV ; rate=16000', 'wav'],
    ['its name when the type says nothing', 'https://a.test/a.OGG?v=1.mp4', 'text/plain', 'ogg'],
    ['neither, as MP3', 'https://a.test/audio.php', 'application/octet-stream', 'mp3'],
  ])('tells the format by %s', async (_by, url, type, format) => {
    expect(await fetchAudioAsBuffer(url, typed(type))).toEqual({
      buffer: Buffer.from([1, 2]),
      format,
      filename: `audio.${format}`,
    });
  });

  it('needs nothing but the URL', async () => {
    vi.stubGlobal('fetch', typed('audio/ogg').fetch);
    expect(await fetchAudioAsBuffer('https://a.test/a')).toMatchObject({ format: 'ogg' });
  });

  it('knows the type of every format it takes', async () => {
    const formats: AudioFormat[] = ['mp3', 'mp4', 'm4a', 'wav', 'webm', 'ogg', 'flac'];
    for (const format of formats) {
      expect(isValidAudioFormat(format)).toBe(true);
      const fetched = await fetchAudioAsBuffer('https://a.test/a', typed(getAudioMimeType(format)));
      expect(fetched.format).toBe(format);
    }
    expect(isValidAudioFormat('aac')).toBe(false);
  });

  it('takes 25 MB and not a byte more, whatever the server declared', async () => {
    const full = await fetchAudioAsBuffer(
      'https://a.test/a',
      serving(new Uint8Array(LIMIT), { 'content-length': String(LIMIT) })
    );
    expect(full.buffer).toHaveLength(LIMIT);
    await expect(
      fetchAudioAsBuffer('https://a.test/a', serving(new Uint8Array(LIMIT + MB)))
    ).rejects.toThrow('Audio file exceeds 25MB limit');
  });

  it('refuses a file declared too large before it reads the body', async () => {
    const response = new Response('x', { headers: { 'content-length': String(30 * MB) } });
    await expect(
      fetchAudioAsBuffer('https://a.test/a', { fetch: async () => response })
    ).rejects.toThrow('Audio file exceeds 25MB limit (got 30.0MB)');
    expect(response.bodyUsed).toBe(false);
  });

  it('fails with the status of the server or the error of the network', async () => {
    await expect(fetchAudioAsBuffer('https://a.test/a', serving('', {}, 404))).rejects.toThrow(
      'Failed to fetch audio: HTTP 404'
    );
    const fetch = () => Promise.reject(new TypeError('fetch failed'));
    await expect(fetchAudioAsBuffer('https://a.test/a', { fetch })).rejects.toThrow('fetch failed');
  });

  it('gives up when the time is over, also in the middle of the body', async () => {
    vi.useFakeTimers();
    const fetch = async (_url: unknown, init?: RequestInit) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1]));
            init?.signal?.addEventListener('abort', () =>
              controller.error(new DOMException('Aborted', 'AbortError'))
            );
          },
        })
      );
    for (const [timeout, ms] of [
      [50, 50],
      [undefined, 60_000],
    ]) {
      const failed = expect(fetchAudioAsBuffer('https://a.test/a', { fetch, timeout })).rejects;
      const thrown = failed.toThrow(`Audio fetch timed out after ${ms}ms`);
      await vi.advanceTimersByTimeAsync(ms!);
      await thrown;
    }
  });

  it('stops with the run, and leaves nothing on its signal', async () => {
    const controller = new AbortController();
    const { signal } = controller;
    await fetchAudioAsBuffer('https://a.test/a', { ...serving('x'), signal });
    expect(getEventListeners(signal, 'abort')).toEqual([]);

    const fetch = async (_url: unknown, init?: RequestInit) => {
      controller.abort();
      init?.signal?.throwIfAborted();
      return new Response('x');
    };
    await expect(fetchAudioAsBuffer('https://a.test/a', { fetch, signal })).rejects.toThrow(
      'Audio fetch aborted'
    );
  });
});

describe('audioInputToBuffer', () => {
  const unreachable = {
    fetch: async () => {
      throw new Error('nothing to fetch');
    },
  };

  it('reads base64 and data URLs without a request', async () => {
    const data = Buffer.from('test audio').toString('base64');
    for (const [input, format] of [
      [{ data, format: 'flac' as const }, 'flac'],
      [`data:audio/wav;base64,${data}`, 'wav'],
      [`data:audio/mpeg;base64,${data}`, 'mp3'],
      [`data:audio/x-wav;base64,${data}`, 'wav'],
      [`data:audio/webm;codecs=opus;base64,${data}`, 'webm'],
    ] as const) {
      expect(await audioInputToBuffer(input, unreachable)).toEqual({
        buffer: Buffer.from('test audio'),
        format,
        filename: `audio.${format}`,
      });
    }
  });

  it('fetches any other text as a URL', async () => {
    const urls: string[] = [];
    const fetch = async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response('x', { headers: { 'content-type': 'audio/ogg' } });
    };
    expect(await audioInputToBuffer('https://a.test/a', { fetch })).toMatchObject({
      format: 'ogg',
    });
    expect(urls).toEqual(['https://a.test/a']);
  });

  it('takes 25 MB and not a byte more', async () => {
    const full = Buffer.alloc(LIMIT).toString('base64');
    const over = Buffer.alloc(LIMIT + 1).toString('base64');
    expect((await audioInputToBuffer({ data: full, format: 'mp3' })).buffer).toHaveLength(LIMIT);
    for (const input of [{ data: over, format: 'mp3' as const }, `data:audio/wav;base64,${over}`]) {
      await expect(audioInputToBuffer(input, unreachable)).rejects.toThrow(
        'Audio file exceeds 25MB limit'
      );
    }
  });
});
