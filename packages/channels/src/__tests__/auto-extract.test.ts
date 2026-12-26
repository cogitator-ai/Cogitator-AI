import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SQLiteGraphAdapter } from '@cogitator-ai/memory';
import { autoExtract } from '../middleware/auto-extract';
import type { AutoExtractConfig, ExtractedEntities } from '../middleware/auto-extract';
import { pass } from './access-helpers';

type Entity = ExtractedEntities['entities'][number];
type Relation = ExtractedEntities['relations'][number];

const ada: Entity = { name: 'Ada', type: 'Person', confidence: 0.9 };
const engine: Entity = { name: 'Engine', type: 'gadget', confidence: 0.8 };
const built: Relation = { from: 'ada', to: 'ENGINE', type: 'invented', confidence: 0.6 };

describe('AutoExtractMiddleware', () => {
  let graph: SQLiteGraphAdapter;

  beforeEach(async () => {
    graph = new SQLiteGraphAdapter({ path: ':memory:' });
    await graph.initialize();
  });

  afterEach(async () => {
    await graph.close();
  });

  async function read(found: Partial<ExtractedEntities>, config: Partial<AutoExtractConfig> = {}) {
    const extract = vi.fn(async () => ({ entities: [], relations: [], ...found }));
    const middleware = autoExtract({
      extractor: { extract },
      graphAdapter: graph,
      agentId: 'a1',
      ...config,
    });
    const say = async (text: string) => {
      await pass(middleware, { text });
      await new Promise((resolve) => setImmediate(resolve));
    };
    await say('Ada invented the engine');
    return { extract, say };
  }

  async function stored() {
    const nodes = await graph.queryNodes({ agentId: 'a1' });
    const edges = await graph.queryEdges({ agentId: 'a1' });
    if (!nodes.success || !edges.success) throw new Error('The graph cannot be read');
    return { nodes: nodes.data, edges: edges.data };
  }

  it('stores entities and relations, keeping the names of types the graph does not know', async () => {
    await read({ entities: [ada, { ...engine, description: 'Computes' }], relations: [built] });

    const { nodes, edges } = await stored();
    const byName = new Map(nodes.map((node) => [node.name, node]));
    expect(byName.get('Ada')).toMatchObject({ type: 'person', confidence: 0.9, properties: {} });
    expect(byName.get('Engine')).toMatchObject({
      type: 'custom',
      description: 'Computes',
      properties: { originalType: 'gadget' },
    });
    expect(edges).toEqual([
      expect.objectContaining({
        sourceNodeId: byName.get('Ada')?.id,
        targetNodeId: byName.get('Engine')?.id,
        type: 'custom',
        label: 'invented',
        confidence: 0.6,
      }),
    ]);
  });

  it('stores what it hears again once, with the confidence it is most sure of', async () => {
    await read({ entities: [ada, engine], relations: [built] });
    await read({
      entities: [
        { ...ada, confidence: 0.95, description: 'A mathematician' },
        { ...engine, confidence: 0.1, description: 'Not sure' },
      ],
      relations: [{ ...built, confidence: 0.7 }],
    });
    await read({ relations: [{ ...built, from: 'Ada', to: 'Engine', confidence: 0.2 }] });

    const { nodes, edges } = await stored();
    expect(
      nodes.map(({ name, confidence, description }) => [name, confidence, description]).sort()
    ).toEqual([
      ['Ada', 0.95, 'A mathematician'],
      ['Engine', 0.8, undefined],
    ]);
    expect(edges.map((edge) => edge.confidence)).toEqual([0.7]);
  });

  it('keeps relations of different types apart, also between entities of earlier messages', async () => {
    const relations = ['invented', 'sold', 'Works_At'].map((type) => ({
      ...built,
      from: 'Ada',
      to: 'Engine',
      type,
    }));
    await read({ entities: [ada, engine], relations: relations.slice(0, 1) });
    await read({ relations: relations.slice(1) });

    const { edges } = await stored();
    expect(edges.map((edge) => [edge.type, edge.label]).sort()).toEqual([
      ['custom', 'invented'],
      ['custom', 'sold'],
      ['works_at', undefined],
    ]);
  });

  it('leaves out a relation when it does not know one of its ends', async () => {
    await read({
      entities: [ada],
      relations: [built, { ...built, from: 'Engine', to: 'Ada' }],
    });
    expect((await stored()).edges).toEqual([]);
  });

  it('remembers core facts a message states', async () => {
    const facts: [string, string][] = [];
    const { say } = await read(
      {},
      {
        coreFacts: { set: async (key, value) => void facts.push([key, value]) },
        coreFactPatterns: { city: /I live in ([^.]+)/gi },
      }
    );
    await say('I live in  Berlin .');
    await say('I live in Paris');
    expect(facts).toEqual([
      ['city', 'Berlin'],
      ['city', 'Paris'],
    ]);
  });

  it('answers without waiting for the extraction, and reports one that fails', async () => {
    const onError = vi.fn();
    let fail = (_error: Error) => {};
    const extract = vi.fn(() => new Promise<never>((_resolve, reject) => (fail = reject)));
    const middleware = autoExtract({
      extractor: { extract },
      graphAdapter: graph,
      agentId: 'a1',
      onError,
    });

    expect((await pass(middleware, { text: 'hello' })).passed).toBe(true);
    expect(extract).toHaveBeenCalledTimes(1);
    fail(new Error('model down'));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(new Error('model down')));
  });

  it('reads nothing out of a message without text', async () => {
    const { extract, say } = await read({});
    extract.mockClear();
    await say('  \n');
    expect(extract).not.toHaveBeenCalled();
  });
});
