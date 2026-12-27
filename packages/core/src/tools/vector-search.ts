import { trimTrailingSlashes } from '../utils/url';
import { z } from 'zod';
import { tool } from '../tool';
import { createLinkedAbortController, getAbortErrorMessage } from '../utils/abort';
import { readEnv } from '../utils/env';
import { withPostgres } from '../utils/postgres';

const EMBEDDING_TIMEOUT_MS = 30_000;

const vectorSearchParams = z.object({
  query: z.string().min(1).describe('Search query (will be converted to embedding)'),
  collection: z.string().optional().describe('Collection/table name (default: "documents")'),
  topK: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('Number of results to return (default: 5)'),
  threshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('Minimum similarity threshold 0-1 (default: 0.7)'),
  filter: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Metadata filter as key-value pairs'),
  embeddingProvider: z
    .enum(['openai', 'ollama', 'google'])
    .optional()
    .describe('Embedding provider (auto-detects from API keys)'),
  embeddingModel: z.string().optional().describe('Embedding model (defaults vary by provider)'),
  connectionString: z
    .string()
    .optional()
    .describe('PostgreSQL connection string with pgvector. Defaults to DATABASE_URL env var.'),
});

export interface VectorSearchResult {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
  similarity: number;
}

export interface VectorSearchResponse {
  query: string;
  results: VectorSearchResult[];
  provider: string;
  model: string;
}

async function getEmbedding(
  text: string,
  provider: 'openai' | 'ollama' | 'google',
  model: string | undefined,
  signal: AbortSignal
): Promise<number[]> {
  const abort = createLinkedAbortController(signal, EMBEDDING_TIMEOUT_MS);

  const fetchEmbedding = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await fetch(url, { ...init, signal: abort.signal });
    } catch (err) {
      const error = err as Error;
      if (error.name === 'AbortError') {
        throw new Error(
          getAbortErrorMessage(`${provider} embedding request`, abort, EMBEDDING_TIMEOUT_MS),
          { cause: err }
        );
      }
      throw err;
    }
  };

  try {
    switch (provider) {
      case 'openai': {
        const apiKey = readEnv('OPENAI_API_KEY');
        if (!apiKey) throw new Error('OPENAI_API_KEY not set');

        const response = await fetchEmbedding('https://api.openai.com/v1/embeddings', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            input: text,
            model: model ?? 'text-embedding-3-small',
          }),
        });

        if (!response.ok) {
          const err = await response.text();
          throw new Error(`OpenAI embedding error: ${err}`);
        }

        const data = (await response.json()) as { data: Array<{ embedding: number[] }> };
        return data.data[0].embedding;
      }

      case 'ollama': {
        const baseUrl = resolveOllamaBaseUrl();
        const response = await fetchEmbedding(`${baseUrl}/api/embeddings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: model ?? 'nomic-embed-text',
            prompt: text,
          }),
        });

        if (!response.ok) {
          const err = await response.text();
          throw new Error(`Ollama embedding error: ${err}`);
        }

        const data = (await response.json()) as { embedding: number[] };
        return data.embedding;
      }

      case 'google': {
        const apiKey = readEnv('GOOGLE_API_KEY');
        if (!apiKey) throw new Error('GOOGLE_API_KEY not set');

        const modelId = model ?? DEFAULT_GOOGLE_EMBEDDING_MODEL;
        const response = await fetchEmbedding(
          `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:embedContent`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            body: JSON.stringify({
              model: `models/${modelId}`,
              content: { parts: [{ text }] },
            }),
          }
        );

        if (!response.ok) {
          const err = await response.text();
          throw new Error(`Google embedding error: ${err}`);
        }

        const data = (await response.json()) as { embedding: { values: number[] } };
        return data.embedding.values;
      }
    }
  } finally {
    abort.cleanup();
  }
}

const DEFAULT_GOOGLE_EMBEDDING_MODEL = 'gemini-embedding-001';

const OLLAMA_URL_ENV_VARS = ['OLLAMA_BASE_URL', 'OLLAMA_URL', 'OLLAMA_HOST'] as const;

function configuredOllamaUrl(): string | undefined {
  for (const name of OLLAMA_URL_ENV_VARS) {
    const value = readEnv(name)?.trim();
    if (value) return value;
  }
  return undefined;
}

/** The URL of Ollama, a value without a scheme read as Ollama reads `OLLAMA_HOST`: port 11434 */
function resolveOllamaBaseUrl(): string {
  const configured = configuredOllamaUrl();
  if (!configured) return 'http://localhost:11434';
  if (/^https?:\/\//i.test(configured)) return trimTrailingSlashes(configured);
  const [authority, ...path] = trimTrailingSlashes(configured).split('/');
  const port = /:(\d+)$/.exec(authority)?.[1];
  const host = port === undefined ? authority : authority.slice(0, -port.length - 1);
  const reachable = ['', '0.0.0.0', '[::]'].includes(host) ? 'localhost' : host;
  return [`http://${reachable}:${port ?? '11434'}`, ...path].join('/');
}

function detectEmbeddingProvider(): 'openai' | 'ollama' | 'google' | null {
  if (readEnv('OPENAI_API_KEY')) return 'openai';
  if (configuredOllamaUrl()) return 'ollama';
  if (readEnv('GOOGLE_API_KEY')) return 'google';
  return null;
}

const VALID_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;

async function searchPgVector(
  connectionString: string,
  embedding: number[],
  collection: string,
  topK: number,
  threshold: number,
  filter: Record<string, unknown> | undefined,
  signal: AbortSignal
): Promise<VectorSearchResult[]> {
  if (!VALID_IDENTIFIER.test(collection)) {
    throw new Error(
      `Invalid collection name: "${collection}". Must match /^[a-zA-Z_][a-zA-Z0-9_.]*$/`
    );
  }

  return withPostgres(connectionString, signal, async (client) => {
    const vectorStr = `[${embedding.join(',')}]`;

    let filterClause = '';
    const params: unknown[] = [vectorStr, topK, threshold];

    if (filter && Object.keys(filter).length > 0) {
      const conditions = Object.entries(filter).map(([key, value], idx) => {
        params.push(JSON.stringify({ [key]: value }));
        return `metadata @> $${idx + 4}::jsonb`;
      });
      filterClause = `AND ${conditions.join(' AND ')}`;
    }

    const query = `
      SELECT
        id,
        content,
        metadata,
        1 - (embedding <=> $1::vector) as similarity
      FROM ${collection}
      WHERE 1 - (embedding <=> $1::vector) >= $3
      ${filterClause}
      ORDER BY embedding <=> $1::vector
      LIMIT $2
    `;

    const result = await client.query(query, params);

    return result.rows.map((row) => ({
      id: String(row.id),
      content: String(row.content ?? ''),
      metadata: (row.metadata as Record<string, unknown>) ?? {},
      similarity: Number(row.similarity),
    }));
  });
}

export const vectorSearch = tool({
  name: 'vector_search',
  description:
    'Perform semantic search using vector embeddings. Searches a PostgreSQL database with pgvector extension. Converts query to embedding and finds similar documents.',
  parameters: vectorSearchParams,
  category: 'database',
  tags: ['search', 'vector', 'embedding', 'semantic', 'similarity'],
  execute: async (
    {
      query,
      collection = 'documents',
      topK = 5,
      threshold = 0.7,
      filter,
      embeddingProvider,
      embeddingModel,
      connectionString,
    },
    context
  ) => {
    const provider = embeddingProvider ?? detectEmbeddingProvider();
    if (!provider) {
      return {
        error:
          'No embedding provider detected. Set OPENAI_API_KEY, GOOGLE_API_KEY, or OLLAMA_BASE_URL (or OLLAMA_URL / OLLAMA_HOST).',
      };
    }

    const connStr = connectionString ?? readEnv('DATABASE_URL');
    if (!connStr) {
      return {
        error:
          'No database connection string. Set DATABASE_URL or pass connectionString parameter.',
      };
    }

    const signal = context?.signal ?? new AbortController().signal;
    try {
      const embedding = await getEmbedding(query, provider, embeddingModel, signal);

      const results = await searchPgVector(
        connStr,
        embedding,
        collection,
        topK,
        threshold,
        filter,
        signal
      );

      const response: VectorSearchResponse = {
        query,
        results,
        provider,
        model: embeddingModel ?? getDefaultModel(provider),
      };

      return response;
    } catch (err) {
      return { error: (err as Error).message, query };
    }
  },
});

function getDefaultModel(provider: 'openai' | 'ollama' | 'google'): string {
  switch (provider) {
    case 'openai':
      return 'text-embedding-3-small';
    case 'ollama':
      return 'nomic-embed-text';
    case 'google':
      return DEFAULT_GOOGLE_EMBEDDING_MODEL;
  }
}
