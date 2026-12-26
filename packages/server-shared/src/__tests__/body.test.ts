import { describe, it, expect } from 'vitest';
import {
  isJsonMediaType,
  parseJsonBody,
  readJsonRequestBody,
  refuseNonJsonBody,
  UNSUPPORTED_MEDIA_TYPE,
} from '../index';

describe('isJsonMediaType', () => {
  it.each([
    ['application/json', true],
    ['Application/JSON ; charset=utf-8', true],
    ['application/merge-patch+json', true],
    ['text/plain', false],
    ['application/x-www-form-urlencoded', false],
    ['multipart/form-data; boundary=x', false],
    ['application/jsonp', false],
    ['application/merge-patch+jsonp', false],
    ['text/application/x+json', false],
    [undefined, false],
    ['', false],
  ])('%j is JSON: %s', (contentType, expected) => {
    expect(isJsonMediaType(contentType)).toBe(expected);
  });
});

describe('refuseNonJsonBody', () => {
  it('refuses a body a browser can send across origins without a preflight', () => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
      expect(refuseNonJsonBody('POST', { 'content-type': type, 'content-length': '12' })).toBe(
        UNSUPPORTED_MEDIA_TYPE
      );
    }
    expect(
      refuseNonJsonBody(
        'POST',
        new Headers({ 'content-type': 'text/plain', 'transfer-encoding': 'chunked' })
      )
    ).toBe(UNSUPPORTED_MEDIA_TYPE);
  });

  it('lets JSON bodies, requests without a body and reads through', () => {
    expect(
      refuseNonJsonBody('POST', { 'content-type': 'application/json', 'content-length': '2' })
    ).toBeUndefined();
    expect(refuseNonJsonBody('POST', { 'content-length': '0' })).toBeUndefined();
    expect(refuseNonJsonBody('POST', {})).toBeUndefined();
    expect(
      refuseNonJsonBody('GET', { 'content-type': 'text/plain', 'content-length': '3' })
    ).toBeUndefined();
  });
});

describe('parseJsonBody', () => {
  it('refuses JSON text that does not say it is JSON', () => {
    expect(parseJsonBody('text/plain', '{"input":"hi"}')).toEqual({
      ok: false,
      refusal: UNSUPPORTED_MEDIA_TYPE,
    });
  });

  it('reads an empty body as no body, and refuses broken JSON', () => {
    expect(parseJsonBody('text/plain', '  ')).toEqual({ ok: true, value: undefined });
    expect(parseJsonBody('application/json', '{')).toMatchObject({
      ok: false,
      refusal: { status: 400, code: 'INVALID_INPUT' },
    });
  });
});

describe('readJsonRequestBody', () => {
  const post = (body: string, type: string) =>
    new Request('http://x/run', { method: 'POST', body, headers: { 'content-type': type } });

  it('reads a JSON body', async () => {
    expect(await readJsonRequestBody(post('{"input":"hi"}', 'application/json'))).toEqual({
      ok: true,
      value: { input: 'hi' },
    });
  });

  it('refuses a text/plain body without parsing it', async () => {
    expect(await readJsonRequestBody(post('{"input":"hi"}', 'text/plain'))).toEqual({
      ok: false,
      refusal: UNSUPPORTED_MEDIA_TYPE,
    });
  });

  const streamed = (body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
    new Request('http://x/run', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', ...headers },
      duplex: 'half',
    } as RequestInit);

  function bodyOf(...parts: string[]) {
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const part = parts[sent++];
        if (part === undefined) controller.close();
        else controller.enqueue(new TextEncoder().encode(part));
      },
    });
    return { stream, sent: () => sent };
  }

  it('reads a body of several chunks up to the limit and stops at the first byte over it', async () => {
    const parts = ['{"input":', '"привет"', '}'];
    const size = new TextEncoder().encode(parts.join('')).byteLength;

    expect(await readJsonRequestBody(streamed(bodyOf(...parts).stream), size)).toEqual({
      ok: true,
      value: { input: 'привет' },
    });
    const long = bodyOf(...parts, ...Array.from({ length: 50 }, () => ' '.repeat(100)));
    expect(await readJsonRequestBody(streamed(long.stream), size)).toMatchObject({
      ok: false,
      refusal: { status: 413, code: 'PAYLOAD_TOO_LARGE' },
    });
    expect(long.sent()).toBeLessThan(10);
  });

  it.each([
    ['larger than the limit', { 'content-length': '6' }, 413],
    ['of another type', { 'content-length': '2', 'content-type': 'text/plain' }, 415],
  ])('refuses a body declared %s without reading it', async (_name, headers, status) => {
    const request = streamed(bodyOf('{}').stream, headers);
    expect(await readJsonRequestBody(request, 5)).toMatchObject({
      ok: false,
      refusal: { status },
    });
    expect(request.bodyUsed).toBe(status === 415);
  });

  it('answers a body that breaks off with 400', async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.error(new Error('ECONNRESET 10.0.0.5')),
    });
    expect(await readJsonRequestBody(streamed(broken))).toEqual({
      ok: false,
      refusal: { status: 400, code: 'INVALID_INPUT', message: 'Failed to read request body' },
    });
  });

  it('reads a request without a body as no body', async () => {
    expect(await readJsonRequestBody(new Request('http://x/run', { method: 'POST' }))).toEqual({
      ok: true,
      value: undefined,
    });
  });
});
