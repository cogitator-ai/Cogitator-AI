import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Agent, Cogitator } from '@cogitator-ai/core';
import {
  GoogleEmbeddingService,
  InMemoryEmbeddingAdapter,
  PostgresAdapter,
  QdrantAdapter,
} from '@cogitator-ai/memory';
import {
  LLMReranker,
  MarkdownLoader,
  RAGPipelineBuilder,
  SemanticChunker,
  WebLoader,
} from '@cogitator-ai/rag';
import type { EmbeddingAdapter, EmbeddingService } from '@cogitator-ai/types';

const VOCABULARY = ['refund', 'invoice', 'password', 'login', 'vacation', 'station', 'orbit'];

/** Counts the words of a vocabulary, and the texts it was asked to embed */
function keywordEmbedding() {
  const embedded: string[] = [];
  const embed = (text: string) => {
    embedded.push(text);
    return VOCABULARY.map((term) => text.toLowerCase().split(term).length - 1 + 0.01);
  };
  const service: EmbeddingService = {
    model: 'keyword-test',
    dimensions: VOCABULARY.length,
    embed: async (text) => embed(text),
    embedBatch: async (texts) => texts.map(embed),
  };
  return { service, embedded };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cogitator-rag-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const postgresUrl = process.env.TEST_POSTGRES_URL;
const qdrantUrl = process.env.TEST_QDRANT_URL;
const tag = `rag_${randomUUID().slice(0, 8)}`;

type Store = EmbeddingAdapter &
  Pick<PostgresAdapter | QdrantAdapter, 'connect'> & { disconnect(): Promise<unknown> };

const stores = [
  {
    name: 'pgvector',
    url: postgresUrl,
    create: (): Store =>
      new PostgresAdapter({
        provider: 'postgres',
        connectionString: postgresUrl!,
        schema: tag,
        dimensions: VOCABULARY.length,
      }),
    async cleanUp() {
      const client = new pg.Client({ connectionString: postgresUrl });
      await client.connect();
      await client.query(`DROP SCHEMA IF EXISTS ${tag} CASCADE`);
      await client.end();
    },
  },
  {
    name: 'Qdrant',
    url: qdrantUrl,
    create: (): Store =>
      new QdrantAdapter({
        provider: 'qdrant',
        url: qdrantUrl!,
        collection: tag,
        dimensions: VOCABULARY.length,
      }),
    async cleanUp() {
      await fetch(`${qdrantUrl}/collections/${tag}`, { method: 'DELETE' });
    },
  },
];

for (const { name, url, create, cleanUp } of stores) {
  describe.skipIf(!url)(`RAG: a pipeline on ${name}`, () => {
    const connections: Store[] = [];

    afterAll(async () => {
      for (const store of connections) await store.disconnect();
      await cleanUp();
    });

    /** A pipeline on a connection of its own, as a new process would have */
    async function pipeline() {
      const store = create();
      const connected = await store.connect();
      if (!connected.success) throw new Error(connected.error);
      connections.push(store);
      const { service, embedded } = keywordEmbedding();
      const built = new RAGPipelineBuilder()
        .withLoader(new MarkdownLoader({ stripFrontmatter: true }))
        .withEmbeddingService(service)
        .withEmbeddingAdapter(store)
        .withConfig({
          chunking: { strategy: 'recursive', chunkSize: 80, chunkOverlap: 0 },
          retrieval: { strategy: 'similarity', topK: 5, threshold: 0.5 },
          namespace: 'handbook',
        })
        .build();
      return { store, embedded, pipeline: built };
    }

    it('keeps what is stored in step with the files across processes and apart from memory', async () => {
      const billing = join(dir, 'billing.md');
      const account = join(dir, 'account.md');
      writeFileSync(
        billing,
        '---\ntitle: Billing FAQ\nteam: finance\n---\nA refund is issued within 5 days after the invoice is cancelled.\n\nEvery invoice is emailed on the first day of the month, never on paper.'
      );
      writeFileSync(account, 'Reset your password from the login page.');

      const first = await pipeline();
      const secret = 'Alice asked for a refund in private';
      await first.store.addEmbedding({
        sourceId: randomUUID(),
        sourceType: 'fact',
        vector: VOCABULARY.map((term) => (term === 'refund' ? 1 : 0.01)),
        content: secret,
        metadata: { userId: 'alice' },
      });
      expect(await first.pipeline.ingest(dir)).toEqual({ documents: 2, chunks: 3, unchanged: 0 });

      const [top] = await first.pipeline.query('how long does a refund take');
      expect(top).toMatchObject({
        content: 'A refund is issued within 5 days after the invoice is cancelled.',
        source: billing,
        metadata: { title: 'Billing FAQ', team: 'finance' },
      });

      const second = await pipeline();
      expect(await second.pipeline.ingest(dir)).toMatchObject({ documents: 2, unchanged: 2 });
      expect(second.embedded).toEqual([]);

      writeFileSync(billing, 'A refund is issued within 9 days.');
      await second.pipeline.ingest(dir);
      expect(second.embedded).toEqual(['A refund is issued within 9 days.']);
      await second.pipeline.removeSource(account);

      const third = await pipeline();
      const contents = async (query: string) =>
        (await third.pipeline.query(query)).map((result) => result.content);
      expect(await contents('refund')).toEqual(['A refund is issued within 9 days.']);
      expect((await contents('invoice')).join()).not.toContain('emailed');
      expect(await contents('password login')).toEqual([]);
    });
  });
}

describe('RAG: a web page', () => {
  let server: http.Server;
  let page: string;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<html><head><title>Space</title><script>track()</script></head><body>' +
          '<nav>Home</nav><article><h1>ISS</h1><p>The space station keeps a low orbit around Earth.</p></article></body></html>'
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    page = `http://127.0.0.1:${(server.address() as AddressInfo).port}/iss`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('is ingested by its selected text, from a private host only when that is allowed', async () => {
    const pipeline = new RAGPipelineBuilder()
      .withLoader(new WebLoader({ allowPrivateNetwork: true, selector: 'article' }))
      .withEmbeddingService(keywordEmbedding().service)
      .withEmbeddingAdapter(new InMemoryEmbeddingAdapter())
      .withConfig({ chunking: { strategy: 'recursive', chunkSize: 200, chunkOverlap: 0 } })
      .build();

    await pipeline.ingest(page);

    expect(await pipeline.query('what orbit does the station keep')).toEqual([
      expect.objectContaining({
        content: 'ISS\n\nThe space station keeps a low orbit around Earth.',
        metadata: expect.objectContaining({ title: 'Space', url: page }),
      }),
    ]);
    await expect(new WebLoader().load(page)).rejects.toThrow(/blocked/);
  });
});

const googleKey = process.env.GOOGLE_API_KEY;

describe.skipIf(!googleKey)('RAG: real embeddings and a real reranker on Gemini', () => {
  it(
    'finds the passage that answers a question asked in other words',
    { timeout: 180_000 },
    async () => {
      writeFileSync(
        join(dir, 'handbook.md'),
        [
          'Our office opens at 9am and closes at 6pm. On Fridays the office closes at 3pm.',
          'Parking is available in the underground garage. Visitors must register at the front desk.',
          'The cafeteria serves vegetarian lunch every Wednesday. Coffee is free all day.',
          'Expense reports are due on the 5th of each month. Late reports are paid in the next cycle.',
        ].join('\n\n')
      );
      const cogitator = new Cogitator({
        llm: { providers: { google: { apiKey: googleKey ?? '' } } },
      });
      const helper = new Agent({
        name: 'rag-helper',
        model: 'google/gemini-3.5-flash-lite',
        instructions: '',
      });
      const generate = async (input: string) => (await cogitator.run(helper, { input })).output;
      const embeddingService = new GoogleEmbeddingService({ apiKey: googleKey ?? '' });
      const pipeline = new RAGPipelineBuilder()
        .withLoader(new MarkdownLoader())
        .withChunker(
          new SemanticChunker({ embeddingService, breakpointThreshold: 0.75, minChunkSize: 40 })
        )
        .withEmbeddingService(embeddingService)
        .withEmbeddingAdapter(new InMemoryEmbeddingAdapter())
        .withReranker(new LLMReranker({ generateFn: generate, strict: true }))
        .withQueryExpander(async (query) =>
          (
            await generate(
              `Rewrite this search query in 2 different ways. One per line, no numbering.\nQuery: ${query}`
            )
          ).split('\n')
        )
        .withConfig({
          chunking: { strategy: 'semantic', chunkSize: 400 },
          retrieval: { strategy: 'multi-query', multiQueryCount: 2, topK: 3 },
          reranking: { enabled: true, topN: 1 },
        })
        .build();

      const { chunks } = await pipeline.ingest(join(dir, 'handbook.md'));
      const results = await pipeline.query('When can I leave the building at the end of the week?');
      await cogitator.close();

      expect(chunks).toBeGreaterThanOrEqual(2);
      expect(results).toHaveLength(1);
      expect(results[0]!.content).toContain('Fridays');
      expect(results[0]!.score).toBeGreaterThan(0.5);
    }
  );
});
