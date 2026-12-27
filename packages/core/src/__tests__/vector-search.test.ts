import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { vectorSearch, type VectorSearchResponse } from '../tools/vector-search';
import { startFakePostgres } from './helpers/fake-postgres';
import { createToolContext } from './helpers/tool-context';

type Args = Parameters<typeof vectorSearch.execute>[0];

const OPENAI = { data: [{ embedding: [0.5, -1] }] };
const OLLAMA = { embedding: [0.5, -1] };
const GOOGLE = { embedding: { values: [0.5, -1] } };

describe('vector_search', () => {
  let postgres: Awaited<ReturnType<typeof startFakePostgres>>;
  let answer: Parameters<typeof startFakePostgres>[0];
  let requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[];

  beforeEach(async () => {
    answer = () => [];
    requests = [];
    postgres = await startFakePostgres((statement) => answer!(statement));
    vi.stubEnv('DATABASE_URL', postgres.url);
    for (const name of [
      'OPENAI_API_KEY',
      'GOOGLE_API_KEY',
      'OLLAMA_BASE_URL',
      'OLLAMA_URL',
      'OLLAMA_HOST',
    ]) {
      vi.stubEnv(name, undefined);
    }
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await postgres.close();
  });

  function embeddings(body: unknown, init?: ResponseInit) {
    vi.stubGlobal('fetch', async (url: string, request: RequestInit) => {
      requests.push({
        url,
        headers: request.headers as Record<string, string>,
        body: JSON.parse(String(request.body)),
      });
      return typeof body === 'string' ? new Response(body, init) : Response.json(body, init);
    });
  }

  const search = (args: Partial<Args> = {}, signal?: AbortSignal) =>
    vectorSearch.execute({ query: 'cats', ...args }, createToolContext(signal && { signal }));

  describe('embedding providers', () => {
    it('asks OpenAI first, with its key and default model', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'openai-key');
      vi.stubEnv('GOOGLE_API_KEY', 'google-key');
      vi.stubEnv('OLLAMA_BASE_URL', 'http://127.0.0.1:11434');
      embeddings(OPENAI);

      expect(await search()).toEqual({
        query: 'cats',
        results: [],
        provider: 'openai',
        model: 'text-embedding-3-small',
      });
      expect(requests).toEqual([
        {
          url: 'https://api.openai.com/v1/embeddings',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer openai-key' },
          body: { input: 'cats', model: 'text-embedding-3-small' },
        },
      ]);
    });

    it('asks Google with the key in a header, not in the URL', async () => {
      vi.stubEnv('GOOGLE_API_KEY', 'google-key');
      embeddings(GOOGLE);

      expect(await search()).toMatchObject({ provider: 'google', model: 'gemini-embedding-001' });
      expect(requests).toEqual([
        {
          url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': 'google-key' },
          body: {
            model: 'models/gemini-embedding-001',
            content: { parts: [{ text: 'cats' }] },
          },
        },
      ]);
    });

    it('asks Ollama before Google when its address is set', async () => {
      vi.stubEnv('GOOGLE_API_KEY', 'google-key');
      vi.stubEnv('OLLAMA_BASE_URL', 'http://127.0.0.1:11434');
      embeddings(OLLAMA);

      expect(await search()).toMatchObject({ provider: 'ollama', model: 'nomic-embed-text' });
      expect(requests[0]).toMatchObject({
        url: 'http://127.0.0.1:11434/api/embeddings',
        body: { model: 'nomic-embed-text', prompt: 'cats' },
      });
    });

    it.each([
      [{ OLLAMA_HOST: 'gpu-box:11434' }, 'http://gpu-box:11434'],
      [
        { OLLAMA_URL: 'https://ollama.example.com/', OLLAMA_HOST: 'ignored:1' },
        'https://ollama.example.com',
      ],
      [{ OLLAMA_BASE_URL: '  ', OLLAMA_URL: 'http://b' }, 'http://b'],
      [{ OLLAMA_HOST: 'gpu-box' }, 'http://gpu-box:11434'],
      [{ OLLAMA_HOST: '0.0.0.0' }, 'http://localhost:11434'],
      [{ OLLAMA_HOST: ':8080' }, 'http://localhost:8080'],
      [{ OLLAMA_HOST: 'gpu-box/ollama/' }, 'http://gpu-box:11434/ollama'],
      [{}, 'http://localhost:11434'],
    ])('finds Ollama by %j', async (env, base) => {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      embeddings(OLLAMA);
      await search({ embeddingProvider: 'ollama' });
      expect(requests[0]?.url).toBe(`${base}/api/embeddings`);
    });

    it('takes the provider and the model of the call', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'openai-key');
      vi.stubEnv('GOOGLE_API_KEY', 'google-key');
      embeddings(GOOGLE);

      const args = { embeddingProvider: 'google', embeddingModel: 'text-embedding-005' } as const;
      expect(await search(args)).toMatchObject({ provider: 'google', model: 'text-embedding-005' });
      expect(requests[0]?.url).toContain('/models/text-embedding-005:embedContent');
    });

    it.each([
      ['openai', 'OpenAI'],
      ['google', 'Google'],
      ['ollama', 'Ollama'],
    ] as const)(
      'says why %s refused and leaves the database alone',
      async (embeddingProvider, name) => {
        vi.stubEnv('OPENAI_API_KEY', 'k');
        vi.stubEnv('GOOGLE_API_KEY', 'k');
        embeddings('model not found', { status: 404 });

        expect(await search({ embeddingProvider })).toEqual({
          error: `${name} embedding error: model not found`,
          query: 'cats',
        });
        expect(postgres.statements).toEqual([]);
      }
    );

    it.each([
      ['openai', 'OPENAI_API_KEY not set'],
      ['google', 'GOOGLE_API_KEY not set'],
      [undefined, 'No embedding provider detected'],
    ] as const)(
      'asks nobody without the key of provider %s',
      async (embeddingProvider, message) => {
        embeddings(OPENAI);
        expect(await search({ embeddingProvider })).toMatchObject({
          error: expect.stringContaining(message),
        });
        expect(requests).toEqual([]);
      }
    );

    it('stops with the run', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'k');
      const controller = new AbortController();
      vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => {
        controller.abort();
        signal?.throwIfAborted();
      });

      expect(await search({}, controller.signal)).toEqual({
        error: 'openai embedding request aborted',
        query: 'cats',
      });
    });
  });

  describe('the search in pgvector', () => {
    beforeEach(() => {
      vi.stubEnv('OPENAI_API_KEY', 'k');
      embeddings(OPENAI);
    });

    const sent = () => {
      const [statement] = postgres.statements;
      return { ...statement, text: statement?.text.replace(/\s+/g, ' ').trim() };
    };

    it('binds the vector, the limit and the threshold', async () => {
      await search();
      expect(sent()).toEqual({
        text: 'SELECT id, content, metadata, 1 - (embedding <=> $1::vector) as similarity FROM documents WHERE 1 - (embedding <=> $1::vector) >= $3 ORDER BY embedding <=> $1::vector LIMIT $2',
        values: ['[0.5,-1]', '5', '0.7'],
      });
      await postgres.allClosed();
    });

    it('binds the filter too, names and values alike', async () => {
      await search({
        collection: 'app.notes_2',
        topK: 10,
        threshold: 0,
        filter: { "a' OR 1=1 --": "x'; DROP TABLE notes", year: 2026 },
      });
      expect(sent().text).toContain(
        'FROM app.notes_2 WHERE 1 - (embedding <=> $1::vector) >= $3 AND metadata @> $4::jsonb AND metadata @> $5::jsonb ORDER BY'
      );
      expect(sent().values).toEqual([
        '[0.5,-1]',
        '10',
        '0',
        '{"a\' OR 1=1 --":"x\'; DROP TABLE notes"}',
        '{"year":2026}',
      ]);
    });

    it('gives rows as text, metadata and a number, whatever the table holds', async () => {
      answer = () => [
        { id: 7, content: 'A cat', metadata: { source: 'web' }, similarity: '0.95' },
        { id: 8, content: null, metadata: null, similarity: '0.8' },
      ];
      expect(((await search()) as VectorSearchResponse).results).toEqual([
        { id: '7', content: 'A cat', metadata: { source: 'web' }, similarity: 0.95 },
        { id: '8', content: '', metadata: {}, similarity: 0.8 },
      ]);
    });

    it.each(['users; DROP TABLE--', '2024_notes', 'my table', 'users()', '"users"', ''])(
      'refuses the collection name %j before it connects',
      async (collection) => {
        expect(await search({ collection })).toMatchObject({
          error: expect.stringContaining('Invalid collection name'),
        });
        expect(postgres.statements).toEqual([]);
      }
    );

    it('hands the error of the database to the model and closes the connection', async () => {
      answer = () => ({ error: 'relation "documents" does not exist' });
      expect(await search()).toEqual({
        error: 'relation "documents" does not exist',
        query: 'cats',
      });
      await postgres.allClosed();
    });

    it('prefers the connection string of the call, and asks for one when there is none', async () => {
      const connectionString = postgres.url;
      vi.stubEnv('DATABASE_URL', 'postgres://127.0.0.1:1/other');
      expect(await search({ connectionString })).toHaveProperty('results', []);

      vi.stubEnv('DATABASE_URL', undefined);
      requests = [];
      expect(await search()).toMatchObject({ error: expect.stringContaining('DATABASE_URL') });
      expect(requests).toEqual([]);
    });
  });
});
