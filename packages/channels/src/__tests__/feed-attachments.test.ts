import { describe, expect, it } from 'vitest';
import { attachmentBytes } from '../feeds/attachments';

const image = { type: 'image' as const, mimeType: 'image/png', url: 'https://cdn.example/a.png' };

function download(fetchImpl: () => Promise<Response>) {
  return attachmentBytes('bluesky', image, {
    maxBytes: 1_000,
    what: 'The image',
    fetch: fetchImpl as unknown as typeof fetch,
  });
}

describe('attachmentBytes', () => {
  const inChunks = (...sizes: number[]) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          sizes.forEach((size, i) => controller.enqueue(new Uint8Array(size).fill(i + 1)));
          controller.close();
        },
      })
    );

  it('downloads an image that comes in chunks, up to the limit', async () => {
    const bytes = await download(async () => inChunks(400, 600));
    expect(bytes).toEqual(new Uint8Array(1_000).fill(1, 0, 400).fill(2, 400));
  });

  it.each([
    ['says it is', () => new Response('x', { headers: { 'content-length': '1001' } })],
    ['turns out to be', () => inChunks(600, 401)],
  ])('refuses a download that %s over the limit, for good', async (_name, answer) => {
    await expect(download(async () => answer())).rejects.toMatchObject({
      code: 'invalid_post',
      retryable: false,
    });
  });

  it('takes the bytes of a buffer within the limit, and refuses one over it or an empty file', async () => {
    const read = (file: { buffer?: Uint8Array }) =>
      attachmentBytes(
        'bluesky',
        { type: 'image', mimeType: 'image/png', ...file },
        {
          maxBytes: 3,
          what: 'The image',
        }
      );
    const buffer = new Uint8Array([1, 2, 3]);
    expect(await read({ buffer })).toBe(buffer);
    await expect(read({ buffer: new Uint8Array(4) })).rejects.toMatchObject({
      code: 'invalid_post',
    });
    await expect(read({})).rejects.toMatchObject({ code: 'invalid_post' });
  });

  it.each([
    [404, 'invalid_post', false],
    [403, 'invalid_post', false],
    [408, 'unavailable', true],
    [503, 'unavailable', true],
    [429, 'rate_limited', true],
  ])('treats HTTP %i from the image host as %s', async (status, code, retryable) => {
    const error = await download(
      async () => new Response('nope', { status, headers: { 'retry-after': '7' } })
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code, retryable, status });
    if (status === 429) expect(error).toMatchObject({ retryAfter: 7_000 });
  });

  it('treats a host it cannot reach as unavailable, to be tried again', async () => {
    await expect(
      download(async () => {
        throw new TypeError('fetch failed');
      })
    ).rejects.toMatchObject({ code: 'unavailable', retryable: true });
  });
});
