import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmbeddingService, GraphEdge, GraphNode, MemoryResult } from '@cogitator-ai/types';
import { GraphContextBuilder } from '../knowledge-graph/graph-context-builder';
import { SQLiteGraphAdapter } from '../knowledge-graph/sqlite-graph-adapter';

const agentId = 'agent1';

function ok<T>(result: MemoryResult<T>): T {
  if (!result.success) throw new Error(result.error);
  return result.data;
}

describe('GraphContextBuilder', () => {
  let graph: SQLiteGraphAdapter;

  beforeEach(() => {
    graph = new SQLiteGraphAdapter({ path: ':memory:' });
  });

  afterEach(async () => {
    await graph.close();
  });

  const node = async (name: string, fields: Partial<GraphNode> = {}) =>
    ok(
      await graph.addNode({
        agentId,
        type: 'person',
        name,
        aliases: [],
        properties: {},
        confidence: 1,
        source: 'user',
        ...fields,
      })
    );

  const edge = async (from: GraphNode, to: GraphNode, fields: Partial<GraphEdge> = {}) =>
    ok(
      await graph.addEdge({
        agentId,
        sourceNodeId: from.id,
        targetNodeId: to.id,
        type: 'works_at',
        weight: 1,
        bidirectional: false,
        properties: {},
        confidence: 1,
        source: 'user',
        ...fields,
      })
    );

  const names = (nodes: GraphNode[]) => nodes.map(({ name }) => name);

  it('writes what the input names and what is around it, with its size', async () => {
    const acme = await node('Acme', { type: 'organization', description: 'A rocket maker' });
    const alice = await node('Alice', { aliases: ['Al', 'Ali'] });
    const bob = await node('Bob');
    await node('Nobody asked');
    await edge(alice, acme);
    await edge(alice, bob, { type: 'knows', label: 'plays chess with', bidirectional: true });

    const context = await new GraphContextBuilder(graph, undefined, {
      tokensPerNode: 10,
      tokensPerEdge: 3,
    }).buildContext(agentId, 'What does Alice do?');

    expect(context.formattedContext.split('\n').sort()).toEqual(
      [
        '## Knowledge Graph Context',
        '',
        '### Entities',
        '- **Alice** (Person) [aka: Al, Ali]',
        '- **Acme** (Organization): A rocket maker',
        '- **Bob** (Person)',
        '',
        '### Relationships',
        '- Alice → works at → Acme',
        '- Alice ↔ plays chess with ↔ Bob',
      ].sort()
    );
    expect(names(context.nodes)[0]).toBe('Alice');
    expect(context.tokenCount).toBe(36);
  });

  it('says nothing when the input names nothing known', async () => {
    await node('The');
    await node('Al');

    expect(
      await new GraphContextBuilder(graph).buildContext(agentId, 'What is the al?')
    ).toMatchObject({ nodes: [], edges: [], formattedContext: '', tokenCount: 0 });
  });

  it('puts what the input names first, then aliases, words, reads and confidence', async () => {
    const hub = await node('Chess club', { type: 'organization', confidence: 0 });
    for (const [name, fields] of [
      ['Sure', { confidence: 1 }],
      ['Unsure', { confidence: 0.1 }],
      ['Described', { confidence: 0, description: 'Runs the chess club in Lisbon' }],
      ['Known as', { confidence: 0, aliases: ['Lisbon'] }],
    ] as const) {
      await edge(
        await node(name, { ...fields, aliases: [...('aliases' in fields ? fields.aliases : [])] }),
        hub
      );
    }

    const context = await new GraphContextBuilder(graph).buildContext(
      agentId,
      'Is the chess club in Lisbon?'
    );

    expect(names(context.nodes)).toEqual(['Chess club', 'Known as', 'Described', 'Sure', 'Unsure']);
  });

  it('keeps to the nodes, edges and depth it is allowed, and leaves out inferred edges', async () => {
    const chain = [await node('Start'), await node('Next'), await node('Far')];
    await edge(chain[0]!, chain[1]!);
    await edge(chain[1]!, chain[2]!);
    await edge(chain[0]!, chain[1]!, { source: 'inferred' });
    const builder = new GraphContextBuilder(graph, undefined, { maxDepth: 1 });
    const build = (options = {}) => builder.buildContext(agentId, 'start', options);

    expect(names((await build()).nodes)).toEqual(['Start', 'Next']);
    expect((await build()).edges).toHaveLength(2);
    expect((await build({ includeInferred: false })).edges).toHaveLength(1);
    expect((await build({ maxEdges: 1 })).edges).toHaveLength(1);
    expect(names((await build({ maxDepth: 2 })).nodes)).toHaveLength(3);
    const two = await build({ maxDepth: 2, maxNodes: 2 });
    expect(two.nodes).toHaveLength(2);
    expect(two.edges.every((e) => e.targetNodeId === chain[1]!.id)).toBe(true);
  });

  it('finds names in any script', async () => {
    await node('Алиса');
    await node('José');
    const found = async (input: string) =>
      names((await new GraphContextBuilder(graph).buildContext(agentId, input)).nodes);

    expect(await found('Что любит Алиса?')).toEqual(['Алиса']);
    expect(await found('Where is José?')).toEqual(['José']);
  });

  it('finds the nodes of a user behind those of many others', async () => {
    for (let i = 0; i < 20; i++) {
      await node(`Anna ${i}`, { embedding: [1, 0], metadata: { userId: `u${i}` } });
    }
    await node('Anna mine', { embedding: [2, 1], metadata: { userId: 'me' } });
    const embeddingService: EmbeddingService = {
      model: 'fake',
      dimensions: 2,
      embed: async () => [1, 0],
      embedBatch: async (texts) => texts.map(() => [1, 0]),
    };
    const found = async (builder: GraphContextBuilder, input: string) =>
      names((await builder.buildContext(agentId, input, { userId: 'me' })).nodes);

    expect(await found(new GraphContextBuilder(graph), 'anna?')).toEqual(['Anna mine']);
    expect(await found(new GraphContextBuilder(graph, embeddingService), 'who?')).toEqual([
      'Anna mine',
    ]);
  });

  it("finds nodes by meaning, but never another user's", async () => {
    await node('Hamster', { embedding: [1, 0], type: 'object' });
    await node('Dog', { embedding: [1, 0], type: 'object', metadata: { userId: 'u2' } });
    await node('Cat', { embedding: [1, 0], type: 'concept', metadata: { userId: 'u1' } });
    await node('Garden', { embedding: [0, 1] });
    const embeddingService: EmbeddingService = {
      model: 'fake',
      dimensions: 2,
      embed: async () => [1, 0],
      embedBatch: async (texts) => texts.map(() => [1, 0]),
    };
    const builder = new GraphContextBuilder(graph, embeddingService);
    const found = async (options = {}) =>
      names((await builder.buildContext(agentId, 'any pets?', options)).nodes).sort();

    expect(await found({ userId: 'u1' })).toEqual(['Cat', 'Hamster']);
    expect(await found()).toEqual(['Hamster']);
    expect(await found({ userId: 'u1', entityTypes: ['concept'] })).toEqual(['Cat']);
  });
});
