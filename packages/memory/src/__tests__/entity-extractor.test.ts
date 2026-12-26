import { describe, it, expect, vi } from 'vitest';
import type { ChatRequest, ChatResponse, LLMBackend } from '@cogitator-ai/types';
import {
  LLMEntityExtractor,
  type LLMBackendMinimal,
  type LLMEntityExtractorConfig,
} from '../knowledge-graph/entity-extractor';

const entity = (name: string, confidence = 0.9) => ({ name, type: 'person', confidence });
const relation = (sourceEntity: string, targetEntity: string, confidence = 0.9) => ({
  sourceEntity,
  targetEntity,
  type: 'knows',
  confidence,
});

function answering(content: string | ((text: string) => string)) {
  const chat = vi.fn(async (request: Parameters<LLMBackendMinimal['chat']>[0]) => ({
    content: typeof content === 'string' ? content : content(request.messages.at(-1)!.content),
  }));
  return {
    chat,
    extractor: (config?: LLMEntityExtractorConfig) => new LLMEntityExtractor({ chat }, config),
  };
}

describe('LLMEntityExtractor', () => {
  it('runs on an LLMBackend with the configured model, and refuses one without', async () => {
    const chat = vi.fn(async (_request: ChatRequest): Promise<ChatResponse> => ({
      id: 'r1',
      content: JSON.stringify({ entities: [entity('Marie Curie')], relations: [] }),
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    }));
    const backend: LLMBackend = { provider: 'openai', chat, async *chatStream() {} };

    const result = await new LLMEntityExtractor(backend, { model: 'gpt-4o-mini' }).extract('text');

    expect(chat).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-4o-mini', responseFormat: { type: 'json_object' } })
    );
    expect(result.entities.map((e) => e.name)).toEqual(['Marie Curie']);
    expect(() => Reflect.construct(LLMEntityExtractor, [backend, {}])).toThrow(
      'needs a model when given an LLMBackend'
    );
  });

  it('gives a hand-written chat function the model only when one is configured', async () => {
    const { chat, extractor } = answering('{}');

    await extractor().extract('text');
    await extractor({ model: 'llama3.3' }).extract('text');

    expect(chat.mock.calls[0]![0]).not.toHaveProperty('model');
    expect(chat.mock.calls[1]![0].model).toBe('llama3.3');
  });

  it('tells the model the text, the names already known and the types to look for', async () => {
    const { chat, extractor } = answering('{}');

    await extractor().extract('Ana met Bob.', {
      agentId: 'agent1',
      existingEntities: ['Ana Lima', 'Bob'],
      entityTypeHints: ['person', 'event'],
      relationTypeHints: ['knows'],
    });

    const [system, user] = chat.mock.calls[0]![0].messages;
    expect(system!.content).toContain('Extract entities of these types: person, event\n');
    expect(system!.content).toContain('Extract relationships of these types: knows\n');
    expect(user!.content).toContain('Ana Lima, Bob');
    expect(user!.content).toContain('Ana met Bob.');
  });

  it('keeps what is sure enough, up to the limits, and relations between kept entities', async () => {
    const { extractor } = answering(
      JSON.stringify({
        entities: [
          entity('Ana', 0.7),
          entity('Unsure', 0.69),
          entity('Bob'),
          entity('Eve'),
          entity('Over the limit'),
        ],
        relations: [
          relation('ana', 'BOB', 0.7),
          relation('Ana', 'Bob', 0.69),
          relation('Ana', 'Unsure'),
          relation('Over the limit', 'Ana'),
          relation('Bob', 'Eve'),
          relation('Eve', 'Ana'),
        ],
      })
    );

    const result = await extractor({ maxEntitiesPerText: 3, maxRelationsPerText: 2 }).extract('t');

    expect(result.entities.map(({ name }) => name)).toEqual(['Ana', 'Bob', 'Eve']);
    expect(result.relations.map((r) => `${r.sourceEntity}-${r.targetEntity}`)).toEqual([
      'ana-BOB',
      'Bob-Eve',
    ]);
  });

  it.each<[string, string, string[], number]>([
    [
      'with parts that are not entities or relations',
      JSON.stringify({
        entities: [entity('Ana'), { name: 'Bob' }, entity('Eve'), null],
        relations: [{ type: 'knows' }, relation('Ana', 'Eve')],
      }),
      ['Ana', 'Eve'],
      1,
    ],
    ['with no relations', JSON.stringify({ entities: [entity('Ana')] }), ['Ana'], 0],
    ['with no list of entities', JSON.stringify({ entities: 'none' }), [], 0],
    ['that is not JSON', 'I found no entities.', [], 0],
    ['that is null', 'null', [], 0],
  ])('reads an answer %s', async (_name, content, names, relations) => {
    const result = await answering(content).extractor().extract('text');

    expect(result.entities.map(({ name }) => name)).toEqual(names);
    expect(result.relations).toHaveLength(relations);
  });

  it('extracts a batch four at a time and gives the results in the order of the texts', async () => {
    let running = 0;
    let most = 0;
    const chat = async (request: Parameters<LLMBackendMinimal['chat']>[0]) => {
      most = Math.max(most, ++running);
      const name = /person-\d/.exec(request.messages.at(-1)!.content)![0];
      for (let turn = 0; turn < 10 - Number(name.at(-1)); turn++) await Promise.resolve();
      running--;
      return { content: JSON.stringify({ entities: [entity(name)], relations: [] }) };
    };
    const texts = Array.from({ length: 6 }, (_, i) => `person-${i}`);

    const results = await new LLMEntityExtractor({ chat }).extractBatch(texts);

    expect(results.map(({ text }) => text)).toEqual(texts);
    expect(results.map(({ entities }) => entities[0]?.name)).toEqual(texts);
    expect(most).toBe(4);
  });
});
