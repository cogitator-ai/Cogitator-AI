import { describe, it, expect } from 'vitest';
import {
  MemoryGraphAdapter,
  analyzeNLQuery,
  buildQueryFromAnalysis,
  executeNLQuery,
  extractJSON,
  generateClarifications,
  parseEntityExtractionResponse,
  parseNLQueryResponse,
} from '../knowledge-graph';
import { AGENT, companyGraph, graphOf } from './graph-fixture';

describe('analyzeNLQuery', () => {
  it.each([
    ['Does Alice know Bob?', 'check'],
    ['How many people work at Acme?', 'count'],
    ['Give me the count of people', 'count'],
    ['Tell me about Acme', 'describe'],
    ["Who's Alice?", 'describe'],
    ['What is the difference between Acme and Paris?', 'describe'],
    ['Please compare Acme and Paris', 'compare'],
    ['Which country is the whole team based in?', 'find'],
    ['Island nations in Europe', 'find'],
  ])('%s is a %s question', (question, intent) => {
    expect(analyzeNLQuery(question).intent).toBe(intent);
  });

  it.each([
    ['Who lives in "Paris"?', 'located_in'],
    ['Who is employed by "Acme"?', 'works_at'],
    ['Who is friends  with Bob?', 'knows'],
    ['What was built by Acme?', 'created_by'],
    ['Which team is Alice a member of?', 'part_of'],
  ])('%s asks for %s', (question, relation) => {
    expect(analyzeNLQuery(question).relations).toEqual([relation]);
  });

  it('collects names once and the words that ask', () => {
    expect(analyzeNLQuery('Who in "new york" knows Alice Smith, or knows of Alice Smith?')).toEqual(
      {
        intent: 'find',
        entities: ['new york', 'Alice Smith'],
        relations: ['knows'],
        constraints: [],
        variables: ['person'],
      }
    );
    expect(analyzeNLQuery('Which one of the whole lot?').variables).toEqual([]);
  });
});

describe('questions about a graph', () => {
  const ask = async (question: string, agentId = AGENT) => {
    const { adapter } = await companyGraph(new MemoryGraphAdapter());
    const result = await executeNLQuery(question, { adapter, agentId });
    return [result.naturalLanguageResponse, Math.round(result.confidence * 10) / 10];
  };

  it.each([
    ['Does "Alice" knows "Bob"?', 'Yes.', 1],
    ['Is "Alice" located in "Bob"?', 'No.', 0.9],
    ['How many things are located in "France"?', 'The count is 1.', 1],
    ['Who works at "Acme"?', 'X: Alice', 1],
    [
      'Tell me about Acme',
      'relation: engineer, related: Alice\nrelation: located_in, related: Paris',
      0.8,
    ],
    ['Which works at which?', 'X: Alice, Y: Acme', 0.8],
    [
      'Who works at "Nowhere"?',
      'I couldn\'t find any information to answer: "Who works at "Nowhere"?"',
      0.9,
    ],
  ])('%s', async (question, answer, confidence) => {
    expect(await ask(question)).toEqual([answer, confidence]);
  });

  it('answers from the graph of the agent only', async () => {
    expect(await ask('Does "Alice" knows "Bob"?', 'other')).toEqual(['No.', 0.9]);
  });

  it('shows five answers of many and trusts them less', async () => {
    const graph = graphOf(new MemoryGraphAdapter());
    await graph.node('Hub');
    for (let i = 0; i < 25; i++) {
      await graph.node(`n${i}`);
      await graph.edge(`n${i}`, 'Hub');
    }
    const result = await executeNLQuery('Who knows Hub?', {
      adapter: graph.adapter,
      agentId: AGENT,
    });
    expect(result.results.count).toBe(20);
    expect(result.naturalLanguageResponse.split('\n')).toHaveLength(6);
    expect(result.naturalLanguageResponse).toMatch(/\.\.\. and 15 more results\.$/);
    expect(result.confidence).toBeCloseTo(0.9);
  });

  it('asks for what is missing in a question', () => {
    const clarify = (question: string) =>
      generateClarifications(
        analyzeNLQuery(question),
        ['A', 'B', 'C', 'D', 'E', 'F'],
        ['knows']
      ).map(({ type, options }) => [type, options?.length]);
    expect(clarify('compare them')).toEqual([
      ['ambiguous_entity', 5],
      ['missing_relation', 1],
    ]);
    expect(clarify('Tell me about Acme')).toEqual([]);
    expect(buildQueryFromAnalysis(analyzeNLQuery('compare them')).patterns).toEqual([]);
  });
});

describe('answers of a model', () => {
  it('turns a query answer into a query and drops what it does not know', () => {
    expect(
      parseNLQueryResponse(
        `Here: ${JSON.stringify({
          type: 'COUNT',
          patterns: [{ subject: '?x', predicate: ' knows ', object: 5 }, 'junk', null],
          filters: [
            { field: '?x.name', operator: 'drop table', value: 1 },
            { field: '?x.name', operator: 'eq', value: 'Bob' },
            { operator: 'eq', value: 1 },
          ],
          orderBy: [{ field: '?x.name', direction: 'desc' }, { field: 'x.type' }, {}],
          limit: -3,
        })}`
      )
    ).toEqual({
      type: 'select',
      patterns: [{ subject: { name: 'x' }, predicate: 'knows', object: undefined }],
      filters: [{ field: 'x.name', operator: 'eq', value: 'Bob' }],
      orderBy: [
        { field: 'x.name', direction: 'desc' },
        { field: 'x.type', direction: 'asc' },
      ],
      aggregates: [{ function: 'count', field: '*', alias: 'count' }],
    });
    expect(parseNLQueryResponse('{"type": "ask", "limit": 7}')).toEqual({
      type: 'ask',
      patterns: [],
      limit: 7,
    });
    expect(
      parseNLQueryResponse(
        '{"type": 1, "patterns": {}, "filters": [], "orderBy": [], "limit": 1.5}'
      )
    ).toEqual({ type: 'select', patterns: [] });
  });

  it('normalizes extracted entities and relations', () => {
    expect(
      parseEntityExtractionResponse(
        JSON.stringify({
          entities: [
            { name: ' Alice ', type: 'Person', confidence: 7, description: 'x' },
            { name: 'Thing', type: 'gizmo', confidence: -1, description: 5 },
            { name: '', type: 'event' },
            { type: 'event' },
            null,
          ],
          relations: [
            { source: 'Alice', target: ' Acme', type: 'works at', confidence: 0.3 },
            { source: 'Alice', target: 'Thing', type: 'owns' },
            { source: 'x' },
          ],
        })
      )
    ).toEqual({
      entities: [
        { name: 'Alice', type: 'person', description: 'x', confidence: 1 },
        { name: 'Thing', type: 'custom', description: undefined, confidence: 0 },
      ],
      relations: [
        { source: 'Alice', target: 'Acme', type: 'works_at', confidence: 0.3 },
        { source: 'Alice', target: 'Thing', type: 'related_to', confidence: 0.5 },
      ],
    });
    expect(parseEntityExtractionResponse('{"entities": "none"}')).toEqual({
      entities: [],
      relations: [],
    });
  });

  it.each(['no json', '{broken'])('gives null for %j', (answer) => {
    expect(parseNLQueryResponse(answer)).toBeNull();
    expect(parseEntityExtractionResponse(answer)).toBeNull();
  });

  it.each([
    ['Use {x} then {"a": 1}', '{"a": 1}'],
    ['```json\n{"a": {"b": "}"}}\n``` done {"c": 2}', '{"a": {"b": "}"}}'],
    ['{"a": "quote \\" and }"} tail', '{"a": "quote \\" and }"}'],
    ['no json here', null],
  ])('extractJSON finds the object in %j', (text, json) => {
    expect(extractJSON(text)).toBe(json);
  });
});
