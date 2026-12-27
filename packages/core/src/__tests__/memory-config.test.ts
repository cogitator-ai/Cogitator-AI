import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CogitatorConfig, MemoryResult } from '@cogitator-ai/types';
import type { ContextBuilderDeps } from '@cogitator-ai/memory';
import { initializeMemory, cleanupState, type InitializerState } from '../cogitator/initializers';
import { getLogger } from '../logger';

const created = vi.hoisted(
  () => [] as { kind: string; config: unknown; dimensions?: number; disconnected: boolean }[]
);
const captured = vi.hoisted(() => [] as ContextBuilderDeps[]);
const qdrant = vi.hoisted(() => ({ down: false }));

vi.mock('@cogitator-ai/memory', async (importOriginal) => {
  const original = await importOriginal<typeof import('@cogitator-ai/memory')>();
  const ok = async (): Promise<MemoryResult<void>> => ({ success: true, data: undefined });

  function fake(kind: string, base: typeof original.InMemoryAdapter) {
    return class extends base {
      record: (typeof created)[number];
      constructor(config: unknown) {
        super({ provider: 'memory' });
        this.record = { kind, config, disconnected: false };
        created.push(this.record);
      }
      override connect = ok;
      override disconnect = async (): Promise<MemoryResult<void>> => {
        this.record.disconnected = true;
        return ok();
      };
      setVectorDimensions(dimensions: number) {
        this.record.dimensions = dimensions;
      }
    };
  }

  class FakeQdrant {
    record: (typeof created)[number];
    constructor(config: unknown) {
      this.record = { kind: 'qdrant', config, disconnected: false };
      created.push(this.record);
    }
    connect = async (): Promise<MemoryResult<void>> =>
      qdrant.down ? { success: false, error: 'refused' } : ok();
    disconnect = async (): Promise<MemoryResult<void>> => {
      this.record.disconnected = true;
      return ok();
    };
    addEmbedding = vi.fn();
    search = vi.fn();
    deleteEmbedding = vi.fn();
    deleteBySource = vi.fn();
  }

  class CapturingContextBuilder extends original.ContextBuilder {
    constructor(...args: ConstructorParameters<typeof original.ContextBuilder>) {
      super(...args);
      captured.push(args[1]);
    }
  }

  return {
    ...original,
    RedisAdapter: fake('redis', original.InMemoryAdapter),
    PostgresAdapter: fake('postgres', original.InMemoryAdapter),
    SQLiteAdapter: fake('sqlite', original.InMemoryAdapter),
    MongoDBAdapter: fake('mongodb', original.InMemoryAdapter),
    QdrantAdapter: FakeQdrant,
    ContextBuilder: CapturingContextBuilder,
  };
});

const freshState = (): InitializerState => ({
  memoryInitialized: false,
  sandboxInitialized: false,
  reflectionInitialized: false,
  guardrailsInitialized: false,
  costRoutingInitialized: false,
  securityInitialized: false,
  contextManagerInitialized: false,
});

async function init(memory: CogitatorConfig['memory']) {
  const state = freshState();
  await initializeMemory({ memory }, state);
  return state;
}

beforeEach(() => {
  created.length = 0;
  captured.length = 0;
  qdrant.down = false;
});

describe('memory from config', () => {
  it.each<[string, NonNullable<CogitatorConfig['memory']>, object]>([
    [
      'sqlite',
      { adapter: 'sqlite', sqlite: { path: ':memory:' } },
      { provider: 'sqlite', path: ':memory:' },
    ],
    [
      'mongodb',
      { adapter: 'mongodb', mongodb: { uri: 'mongodb://localhost:27017', database: 'agents' } },
      { provider: 'mongodb', uri: 'mongodb://localhost:27017', database: 'agents' },
    ],
    [
      'redis',
      { adapter: 'redis', redis: { url: 'redis://cache' } },
      { provider: 'redis', url: 'redis://cache' },
    ],
    [
      'redis',
      { adapter: 'redis', redis: { host: 'cache', port: 6380 } },
      { provider: 'redis', host: 'cache', port: 6380 },
    ],
    [
      'redis',
      { adapter: 'redis', redis: { cluster: { nodes: [{ host: 'n1', port: 7000 }] } } },
      { provider: 'redis', cluster: { nodes: [{ host: 'n1', port: 7000 }] } },
    ],
  ])('builds a %s store from %j', async (kind, memory, config) => {
    const state = await init(memory);

    expect(state.memoryAdapter).toBeDefined();
    expect(created).toEqual([{ kind, config, disconnected: false }]);
  });

  it.each<[NonNullable<CogitatorConfig['memory']>, string]>([
    [{ adapter: 'redis', redis: {} }, 'Redis adapter requires url, host or cluster'],
    [{ adapter: 'redis' }, 'Redis adapter requires url, host or cluster'],
    [{ adapter: 'postgres' }, 'Postgres adapter requires connectionString'],
    [{ adapter: 'sqlite' }, 'SQLite adapter requires path'],
    [{ adapter: 'mongodb' }, 'MongoDB adapter requires uri'],
    [{ adapter: 'paper' as 'memory' }, 'Unknown memory provider: paper'],
    [
      { adapter: 'qdrant', qdrant: { url: 'http://localhost:6333', dimensions: 768 } },
      'Qdrant stores embeddings, not threads',
    ],
  ])('leaves memory off with %j, saying what it needs', async (memory, why) => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);

    const state = await init(memory);

    expect(state.memoryAdapter).toBeUndefined();
    expect(state.memoryInitialized).toBe(false);
    expect(created).toEqual([]);
    expect(warn.mock.calls).toEqual([[expect.stringContaining(why)]]);
  });

  it('sizes the Postgres vector column for the embedding model before connecting', async () => {
    await init({
      adapter: 'postgres',
      postgres: { connectionString: 'postgres://localhost/db' },
      embedding: { provider: 'openai', apiKey: 'sk-test', model: 'text-embedding-3-large' },
    });

    expect(created[0]).toMatchObject({ kind: 'postgres', dimensions: 3072 });
  });

  it('warns about a vector size of the config the embedding model does not have', async () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const embedding = { provider: 'ollama' as const, model: 'nomic-embed-text' };

    for (const dimensions of [768, 3]) {
      await init({
        adapter: 'postgres',
        postgres: { connectionString: 'postgres://localhost/db', dimensions },
        qdrant: { url: 'http://localhost:6333', dimensions },
        contextBuilder: { strategy: 'recent' },
        embedding,
      });
    }

    expect(warn.mock.calls.filter(([message]) => message.includes('does not match'))).toEqual([
      [
        'memory.postgres.dimensions does not match the embedding model',
        { postgres: 3, embedding: 768, model: 'nomic-embed-text' },
      ],
      [
        'memory.qdrant.dimensions does not match the embedding model',
        { qdrant: 3, embedding: 768, model: 'nomic-embed-text' },
      ],
    ]);
  });

  it('goes on without semantic retrieval, and closes the client, when Qdrant is down', async () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    qdrant.down = true;

    const state = await init({
      adapter: 'memory',
      qdrant: { url: 'http://localhost:6333', dimensions: 768 },
      contextBuilder: { strategy: 'recent' },
    });

    expect(state.memoryInitialized).toBe(true);
    expect(state.embeddingStore).toBeUndefined();
    expect(captured[0]?.embeddingAdapter).toBeUndefined();
    expect(created).toEqual([expect.objectContaining({ kind: 'qdrant', disconnected: true })]);
    expect(warn).toHaveBeenCalledWith('Qdrant connection failed; semantic retrieval is off', {
      error: 'refused',
    });
  });

  it('says that memory.qdrant does nothing without a context builder', async () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);

    await init({ adapter: 'memory', qdrant: { url: 'http://localhost:6333', dimensions: 768 } });

    expect(created).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('which is not configured'));
  });

  it('says which parts of the context builder add nothing', async () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const said = () => warn.mock.calls.map(([message]) => message.split(/[ :]/)[0]);

    await init({ adapter: 'memory', contextBuilder: { includeFacts: true } });
    expect(said()).toEqual([]);

    await init({
      adapter: 'memory',
      contextBuilder: {
        includeSystemPrompt: false,
        includeSemanticContext: true,
        includeGraphContext: true,
      },
    });
    expect(said()).toEqual([
      'memory.contextBuilder.includeSystemPrompt',
      'memory.contextBuilder.includeSemanticContext',
      'memory.contextBuilder.includeGraphContext',
    ]);
  });

  it('uses memory.qdrant as the embedding store of the context builder, and closes it', async () => {
    const state = await init({
      adapter: 'memory',
      qdrant: { url: 'http://localhost:6333', collection: 'notes', dimensions: 768 },
      embedding: { provider: 'ollama', model: 'nomic-embed-text' },
      contextBuilder: { strategy: 'relevant' },
    });

    const store = created.find((c) => c.kind === 'qdrant');
    expect(store?.config).toEqual({
      provider: 'qdrant',
      url: 'http://localhost:6333',
      collection: 'notes',
      dimensions: 768,
    });
    expect(captured[0]?.embeddingAdapter).toBe(state.embeddingStore);

    await cleanupState(state);
    expect(store?.disconnected).toBe(true);
  });

  it('uses an embedding service of your own as it is', async () => {
    const service = {
      model: 'my-embedder',
      dimensions: 3,
      embed: vi.fn(async () => [1, 0, 0]),
      embedBatch: vi.fn(async (texts: string[]) => texts.map(() => [1, 0, 0])),
    };

    await init({ adapter: 'memory', embedding: service, contextBuilder: { strategy: 'relevant' } });

    expect(captured[0]?.embeddingService).toBe(service);
  });
});

it('closes the rest when a part of the runtime fails to close, and says what failed', async () => {
  const closed: string[] = [];
  const closing = (name: string, error?: string) => async () => {
    closed.push(name);
    if (error) throw new Error(error);
  };
  const state = {
    messageIndex: { close: closing('index', 'index is gone') },
    memoryAdapter: { disconnect: closing('memory', 'pool is gone') },
    embeddingStore: { disconnect: closing('embeddings') },
    sandboxManager: { shutdown: closing('sandbox') },
  } as unknown as InitializerState;

  await expect(cleanupState(state)).rejects.toThrow('index is gone');
  expect(closed).toEqual(['index', 'memory', 'embeddings', 'sandbox']);

  await cleanupState(state);
  expect(closed).toHaveLength(4);
});
