import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { download } from '../kit/download.js';
import { CodedError } from '../kit/errors.js';

const URL_ = 'https://raw.githubusercontent.com/acme/templates/v1/index.ts';

async function text(response: Response): Promise<string> {
  if (!response.ok) throw new CodedError(`HTTP_${response.status}`, `HTTP ${response.status}`);
  return response.text();
}

/** Answers with `steps` in order and repeats the last one. */
function answers(...steps: (() => Response)[]) {
  let call = 0;
  return vi.fn<typeof fetch>(async () => steps[Math.min(call++, steps.length - 1)]());
}

const status = (code: number) => () => new Response('no', { status: code });
const ok = () => new Response('content');
const refused = () => {
  throw new TypeError('fetch failed', {
    cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
  });
};
const cutShort = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('con'));
        controller.error(new TypeError('terminated'));
      },
    })
  );

describe('download', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Settles the download with its waits skipped. */
  async function settle(fetcher: typeof fetch, read = text) {
    const result = download(URL_, read, { fetch: fetcher, timeoutMs: 30_000 }).then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );
    await vi.runAllTimersAsync();
    return result;
  }

  it.each([
    ['a 503', status(503)],
    ['a connection that fails', refused],
    ['a body that is cut short', cutShort],
  ])('tries again after %s', async (_name, failure) => {
    const fetcher = answers(failure, ok);
    expect(await settle(fetcher)).toEqual({ value: 'content' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('gives up after two retries with the error of the last attempt', async () => {
    const unavailable = answers(refused, status(502), status(503));
    expect(await settle(unavailable)).toMatchObject({ error: { code: 'HTTP_503' } });
    expect(unavailable).toHaveBeenCalledTimes(3);

    const offline = answers(refused);
    expect(await settle(offline)).toMatchObject({ error: { cause: { code: 'ECONNRESET' } } });
    expect(offline).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403, 404, 429])('does not repeat a request answered with %d', async (code) => {
    const fetcher = answers(status(code));
    expect(await settle(fetcher)).toMatchObject({ error: { code: `HTTP_${code}` } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not repeat a download the reader refused', async () => {
    const fetcher = answers(ok);
    const refuse = async () => {
      throw new CodedError('TEMPLATE_TOO_LARGE', 'too large');
    };
    expect(await settle(fetcher, refuse)).toMatchObject({ error: { code: 'TEMPLATE_TOO_LARGE' } });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('closes the answer it is not going to read', async () => {
    const cancel = vi.fn();
    const unavailable = () => new Response(new ReadableStream({ cancel }), { status: 503 });
    expect(await settle(answers(unavailable, ok))).toEqual({ value: 'content' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('shares one time limit between the attempts', async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.signal).toBe(limit.signal);
      limit.abort(new DOMException('The operation timed out', 'TimeoutError'));
      throw limit.signal.reason;
    });
    expect(await settle(fetcher)).toMatchObject({ error: { name: 'TimeoutError' } });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
  });

  it('sends the headers with every attempt', async () => {
    const fetcher = answers(status(500), ok);
    const result = download(URL_, text, {
      fetch: fetcher,
      headers: { authorization: 'Bearer x' },
      timeoutMs: 30_000,
    });
    await vi.runAllTimersAsync();
    expect(await result).toBe('content');
    for (const [, init] of fetcher.mock.calls) {
      expect(init?.headers).toEqual({ authorization: 'Bearer x' });
    }
  });
});
