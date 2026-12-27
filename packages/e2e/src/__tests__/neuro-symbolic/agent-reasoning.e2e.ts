import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { Agent, Cogitator } from '@cogitator-ai/core';
import {
  PostgresGraphAdapter,
  createNLToFactsPrompt,
  createNeuroSymbolic,
  createNeuroSymbolicTools,
  parseLLMFactsResponse,
  parseQueryString,
  type ReasoningResult,
} from '@cogitator-ai/neuro-symbolic';
import type { GraphNode, RelationType } from '@cogitator-ai/types';
import { startFakeOllama } from '../../helpers/fake-ollama';

describe('Neuro-Symbolic: tools of an agent', () => {
  it('answer from the rules of the loaded program', async () => {
    const tools = createNeuroSymbolicTools();
    tools.instance.loadLogicProgram(`
      parent(tom, bob). parent(bob, ann). parent(bob, pat). parent(pat, jim).
      grandparent(X, Z) :- parent(X, Y), parent(Y, Z).
    `);
    const fake = await startFakeOllama(
      (messages) => {
        const last = messages.at(-1)!;
        return last.role === 'tool'
          ? { content: last.content }
          : { toolCalls: [{ name: 'query_logic', arguments: { query: 'grandparent(tom, X)' } }] };
      },
      ['qwen2.5:0.5b']
    );
    const cogitator = new Cogitator({ llm: { providers: { ollama: { baseUrl: fake.url } } } });
    try {
      const result = await cogitator.run(
        new Agent({
          name: 'genealogist',
          model: 'ollama/qwen2.5:0.5b',
          instructions: 'Query the program.',
          tools: tools.all,
        }),
        { input: 'Who are the grandchildren of tom?' }
      );

      expect(fake.requests[0]!.tools).toEqual(tools.all.map((entry) => entry.name));
      expect(result.output).toContain('ann');
      expect(result.output).toContain('pat');
      expect(result.output).not.toContain('jim');
    } finally {
      await cogitator.close();
      await fake.close();
    }
  });
});

const postgresUrl = process.env.TEST_POSTGRES_URL;

describe.skipIf(!postgresUrl)('Neuro-Symbolic: a knowledge graph in Postgres', () => {
  it('answers joined queries, questions and paths for its own agent only', async () => {
    const schema = `ns_graph_${randomUUID().slice(0, 8)}`;
    const graph = new PostgresGraphAdapter({
      connectionString: postgresUrl!,
      schema,
      vectorDimensions: 3,
      poolSize: 2,
    });
    const connected = await graph.connect();
    if (!connected.success) throw new Error(connected.error);

    const add = async (agentId: string, name: string, type: GraphNode['type']) => {
      const added = await graph.addNode({
        agentId,
        name,
        type,
        aliases: [],
        properties: {},
        confidence: 1,
        source: 'user',
      });
      if (!added.success) throw new Error(added.error);
      return added.data.id;
    };
    const link = async (agentId: string, from: string, to: string, type: RelationType) => {
      const added = await graph.addEdge({
        agentId,
        sourceNodeId: from,
        targetNodeId: to,
        type,
        weight: 1,
        bidirectional: type === 'knows',
        properties: {},
        confidence: 1,
        source: 'user',
      });
      if (!added.success) throw new Error(added.error);
    };

    try {
      const alice = await add('kg', 'Alice', 'person');
      const bob = await add('kg', 'Bob', 'person');
      const acme = await add('kg', 'Acme', 'organization');
      const berlin = await add('kg', 'Berlin', 'location');
      await link('kg', alice, acme, 'works_at');
      await link('kg', bob, acme, 'works_at');
      await link('kg', acme, berlin, 'located_in');
      await link('kg', alice, bob, 'knows');
      const mallory = await add('other', 'Mallory', 'person');
      const theirAcme = await add('other', 'Acme', 'organization');
      await link('other', mallory, theirAcme, 'works_at');

      const ns = createNeuroSymbolic({ graphAdapter: graph, agentId: 'kg' });
      const people = await ns.queryGraph(
        parseQueryString(
          'SELECT ?p WHERE { ?p works_at ?c . ?c located_in Berlin } ORDER BY ?p.name DESC'
        )
      );
      expect(people.data?.bindings.map((row) => (row.p as GraphNode).name)).toEqual([
        'Bob',
        'Alice',
      ]);

      const answer = (await ns.askGraph('Who works at "Acme"?')).data?.naturalLanguageResponse;
      expect(answer).toContain('Alice');
      expect(answer).toContain('Bob');
      expect(answer).not.toContain('Mallory');

      const path = await ns.findPath(bob, berlin);
      expect((path.data as ReasoningResult).steps.map((step) => step.description)).toEqual([
        'Bob --[works_at]--> Acme',
        'Acme --[located_in]--> Berlin',
      ]);
      expect((await ns.findPath(acme, alice)).success).toBe(false);
    } finally {
      await graph.disconnect();
      const client = new pg.Client({ connectionString: postgresUrl });
      await client.connect();
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    }
  });
});

const googleKey = process.env.GOOGLE_API_KEY;

describe.skipIf(!googleKey)('Neuro-Symbolic: a real model (Gemini)', () => {
  it('turns natural language into facts the program can reason on', async () => {
    const cogitator = new Cogitator({
      llm: { providers: { google: { apiKey: googleKey ?? '' } } },
    });
    const extractor = new Agent({
      name: 'fact-extractor',
      model: 'google/gemini-3.5-flash-lite',
      instructions: 'Output only Prolog facts, one per line, no markdown fences, no commentary.',
    });
    const { output } = await cogitator.run(extractor, {
      input: createNLToFactsPrompt({
        naturalLanguageText: 'Alice manages Bob. Bob manages Carol. Carol manages Dave.',
        existingPredicates: ['manages/2'],
      }),
    });
    await cogitator.close();

    const ns = createNeuroSymbolic();
    const loaded = ns.loadLogicProgram(parseLLMFactsResponse(output).facts!.join('\n'));
    expect(loaded.errors).toEqual([]);
    ns.loadLogicProgram('chain(X, Y) :- manages(X, Y). chain(X, Z) :- manages(X, Y), chain(Y, Z).');
    expect(ns.proveLogic('chain(alice, dave)').data).toBe(true);
  });
});
