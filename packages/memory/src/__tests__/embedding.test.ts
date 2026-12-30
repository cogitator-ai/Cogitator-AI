import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAIEmbeddingService } from '../embedding/openai';
import { OllamaEmbeddingService } from '../embedding/ollama';
import { GoogleEmbeddingService } from '../embedding/google';
import { createEmbeddingService } from '../embedding/factory';

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const answer = (body: unknown, init?: ResponseInit) =>
  fetchMock.mockResolvedValueOnce(
    new Response(typeof body === 'string' ? body : JSON.stringify(body), init)
  );

function sent(call = 0) {
  const [url, init] = fetchMock.mock.calls[call];
  return {
    url,
    method: init?.method,
    headers: Object.fromEntries(new Headers(init?.headers)),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  };
}

const vectorOf = (size: number) => Array.from({ length: size }, () => 0.01);

describe('OpenAIEmbeddingService', () => {
  const service = () => new OpenAIEmbeddingService({ apiKey: 'test-key' });

  it('embeds one text', async () => {
    answer({ data: [{ embedding: [0.1, 0.2] }] });

    expect(await service().embed('hello')).toEqual([0.1, 0.2]);
    expect(sent()).toEqual({
      url: 'https://api.openai.com/v1/embeddings',
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
      body: { model: 'text-embedding-3-small', input: 'hello' },
    });
  });

  it.each([
    ['more texts than one request takes', Array.from({ length: 5000 }, (_, i) => `text ${i}`), 3],
    [
      'more text than one request takes',
      Array.from({ length: 10 }, () => 'слово '.repeat(8000)),
      4,
    ],
    ['one text too long to share a request', ['a', 'b'.repeat(400_000), 'c'], 3],
  ])('splits a batch with %s and keeps the order', async (_name, texts, requests) => {
    let next = 0;
    fetchMock.mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      const data = input.map((_, index) => ({ embedding: [next + index], index }));
      next += input.length;
      return new Response(JSON.stringify({ data: data.reverse() }));
    });

    expect(await service().embedBatch(texts)).toEqual(texts.map((_, i) => [i]));

    const inputs = fetchMock.mock.calls.map((_, call) => sent(call).body.input as string[]);
    expect(inputs.flat()).toEqual(texts);
    expect(inputs).toHaveLength(requests);
    for (const input of inputs) {
      expect(input.length).toBeLessThanOrEqual(2048);
      if (input.length > 1) expect(Buffer.byteLength(input.join(''))).toBeLessThanOrEqual(300_000);
    }
  });

  it('returns a batch in the order of its texts, whatever order the answer has', async () => {
    answer({
      data: [
        { embedding: [2], index: 1 },
        { embedding: [1], index: 0 },
        { embedding: [3], index: 2 },
      ],
    });

    expect(await service().embedBatch(['one', 'two', 'three'])).toEqual([[1], [2], [3]]);
    expect(sent()).toMatchObject({
      method: 'POST',
      headers: { authorization: 'Bearer test-key' },
      body: { input: ['one', 'two', 'three'] },
    });
  });

  it.each([
    [undefined, undefined, 1536],
    ['text-embedding-3-large', undefined, 3072],
    ['openai/text-embedding-3-large', undefined, 3072],
    ['some-other-model', undefined, 1536],
    ['some-other-model', 768, 768],
  ])('reports the vector size of model %s with dimensions %s', (model, dimensions, expected) => {
    const { dimensions: reported } = new OpenAIEmbeddingService({ apiKey: 'k', model, dimensions });
    expect(reported).toBe(expected);
  });

  it('asks a text-embedding-3 model behind a gateway for shorter vectors', async () => {
    const gateway = new OpenAIEmbeddingService({
      apiKey: 'test-key',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'openai/text-embedding-3-small',
      dimensions: 512,
    });
    answer({ data: [{ embedding: vectorOf(512) }] });
    answer({ data: [{ embedding: vectorOf(512), index: 0 }] });

    await gateway.embed('one');
    await gateway.embedBatch(['one']);

    const body = { model: 'openai/text-embedding-3-small', dimensions: 512 };
    expect(sent(0)).toMatchObject({ url: 'https://openrouter.ai/api/v1/embeddings', body });
    expect(sent(1)).toMatchObject({ url: 'https://openrouter.ai/api/v1/embeddings', body });
  });

  it('fails instead of returning vectors of another size than it reports', async () => {
    const ada = new OpenAIEmbeddingService({
      apiKey: 'test-key',
      model: 'text-embedding-ada-002',
      dimensions: 512,
    });
    answer({ data: [{ embedding: vectorOf(1536) }] });
    await expect(ada.embed('wrong size')).rejects.toThrow(/returned 1536-dimensional vectors.*512/);
    expect(sent().body).not.toHaveProperty('dimensions');

    answer({ data: [{ embedding: vectorOf(512) }, { embedding: vectorOf(1536), index: 1 }] });
    await expect(ada.embedBatch(['a', 'b'])).rejects.toThrow(/returned 1536-dimensional/);
    expect(sent(1).body).not.toHaveProperty('dimensions');
  });
});

describe('OllamaEmbeddingService', () => {
  it('embeds one text or a batch, with custom headers next to its own content type', async () => {
    const service = new OllamaEmbeddingService({
      headers: { 'X-Gateway-Key': 'secret', 'content-type': 'text/plain' },
    });
    const request = {
      url: 'http://localhost:11434/api/embed',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gateway-key': 'secret' },
    };
    answer({ embeddings: [[0.1, 0.2]] });
    answer({ embeddings: [[1], [2]] });

    expect(await service.embed('hello')).toEqual([0.1, 0.2]);
    expect(await service.embedBatch(['one', 'two'])).toEqual([[1], [2]]);
    expect(sent(0)).toEqual({ ...request, body: { model: 'nomic-embed-text', input: 'hello' } });
    expect(sent(1)).toEqual({
      ...request,
      body: { model: 'nomic-embed-text', input: ['one', 'two'] },
    });
  });

  it('rejects an invalid custom header name immediately', () => {
    expect(() => new OllamaEmbeddingService({ headers: { 'Bad Header': 'secret' } })).toThrow();
  });

  it.each([
    [{}, 768],
    [{ model: 'mxbai-embed-large' }, 1024],
    [{ model: 'unknown-model' }, 768],
    [{ model: 'mxbai-embed-large', dimensions: 256 }, 256],
  ])('reports the vector size for %j', (config, expected) => {
    expect(new OllamaEmbeddingService(config).dimensions).toBe(expected);
  });
});

describe('GoogleEmbeddingService', () => {
  const base = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001';
  const headers = { 'content-type': 'application/json', 'x-goog-api-key': 'test-key' };
  const requestFor = (text: string) => ({
    model: 'models/gemini-embedding-001',
    content: { parts: [{ text }] },
  });

  it('embeds one text at the native size', async () => {
    const service = new GoogleEmbeddingService({ apiKey: 'test-key' });
    answer({ embedding: { values: [0.1, 0.2] } });

    expect(await service.embed('hello')).toEqual([0.1, 0.2]);
    expect(service.dimensions).toBe(3072);
    expect(sent()).toEqual({
      url: `${base}:embedContent`,
      method: 'POST',
      headers,
      body: requestFor('hello'),
    });
  });

  it('splits a batch by the 100 texts the API takes and keeps their order', async () => {
    const service = new GoogleEmbeddingService({ apiKey: 'test-key', dimensions: 1 });
    const texts = Array.from({ length: 201 }, (_, i) => `text ${i}`);
    fetchMock.mockImplementation(async (_url, init) => {
      const { requests } = JSON.parse(String(init?.body)) as {
        requests: { content: { parts: { text: string }[] } }[];
      };
      const embeddings = requests.map((r) => ({
        values: [Number(r.content.parts[0].text.split(' ')[1])],
      }));
      return new Response(JSON.stringify({ embeddings }));
    });

    expect(await service.embedBatch(texts)).toEqual(texts.map((_, i) => [i]));

    const calls = fetchMock.mock.calls.map((_, i) => sent(i));
    expect(calls.map((c) => (c.body.requests as unknown[]).length)).toEqual([100, 100, 1]);
    expect(calls[2]).toEqual({
      url: `${base}:batchEmbedContents`,
      method: 'POST',
      headers,
      body: { requests: [{ ...requestFor('text 200'), outputDimensionality: 1 }] },
    });
  });

  it('asks for the configured size', async () => {
    const service = new GoogleEmbeddingService({ apiKey: 'test-key', dimensions: 768 });
    answer({ embedding: { values: [1] } });

    await service.embed('hello');

    expect(service.dimensions).toBe(768);
    expect(sent().body).toEqual({ ...requestFor('hello'), outputDimensionality: 768 });
  });

  it('fails when one vector of a batch is missing', async () => {
    const service = new GoogleEmbeddingService({ apiKey: 'test-key' });
    answer({ embeddings: [{ values: [1] }, {}] });

    await expect(service.embedBatch(['a', 'b'])).rejects.toThrow(/missing values/);
  });
});

describe.each([
  ['openai', { provider: 'openai', apiKey: 'k' }],
  ['ollama', { provider: 'ollama' }],
  ['google', { provider: 'google', apiKey: 'k' }],
] as const)('any embedding service: %s', (_name, config) => {
  const service = createEmbeddingService(config);

  it('refuses an empty text and sends nothing for an empty batch', async () => {
    await expect(service.embed('')).rejects.toThrow('must not be empty');
    expect(await service.embedBatch([])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails with the answer of the API, without a retry, when it refuses the request', async () => {
    answer('invalid key', { status: 401 });
    await expect(service.embed('a')).rejects.toThrow(/embedding failed: invalid key/);
    answer('invalid key', { status: 401 });
    await expect(service.embedBatch(['a'])).rejects.toThrow(/embedding failed: invalid key/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails when an answer holds no vectors', async () => {
    answer({});
    await expect(service.embed('a')).rejects.toThrow(/missing embedding/);
    answer({});
    await expect(service.embedBatch(['a'])).rejects.toThrow(/missing/);
  });
});

it('refuses an unknown provider', () => {
  expect(() => createEmbeddingService({ provider: 'unknown' as 'openai', apiKey: 'k' })).toThrow(
    'Unknown embedding provider'
  );
});

describe('retries of an embedding request', () => {
  const service = new OllamaEmbeddingService();
  const success = { embeddings: [[1]] };

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
  });

  async function attemptsAfter(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
    return fetchMock.mock.calls.length;
  }

  it('backs off after a busy server and a lost connection, then returns the answer', async () => {
    answer('busy', { status: 503 });
    fetchMock.mockRejectedValueOnce(new Error('connection reset'));
    answer(success);

    const vector = service.embed('a');

    expect(await attemptsAfter(999)).toBe(1);
    expect(await attemptsAfter(1)).toBe(2);
    expect(await attemptsAfter(1999)).toBe(2);
    expect(await attemptsAfter(1)).toBe(3);
    expect(await vector).toEqual([1]);
  });

  it.each([
    ['seconds', '5', 5000],
    ['a date', 'Thu, 01 Jan 2026 00:00:07 GMT', 7000],
    ['more than half a minute', '3600', 30_000],
    ['something unreadable', 'soon', 1000],
    ['a date in the past', 'Wed, 31 Dec 2025 23:00:00 GMT', 1000],
  ])('waits as Retry-After says when it holds %s', async (_name, header, wait) => {
    answer('slow down', { status: 429, headers: { 'retry-after': header } });
    answer(success);

    const vector = service.embed('a');

    expect(await attemptsAfter(wait - 1)).toBe(1);
    expect(await attemptsAfter(1)).toBe(2);
    expect(await vector).toEqual([1]);
  });

  it('gives up after four attempts with the last answer or the last error', async () => {
    fetchMock.mockImplementation(async () => new Response('still busy', { status: 503 }));
    const busy = expect(service.embed('a')).rejects.toThrow(/still busy/);
    expect(await attemptsAfter(60_000)).toBe(4);
    await busy;

    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('no route'));
    const offline = expect(service.embed('a')).rejects.toThrow(/after 4 attempts: no route/);
    expect(await attemptsAfter(60_000)).toBe(4);
    await offline;
  });
});
