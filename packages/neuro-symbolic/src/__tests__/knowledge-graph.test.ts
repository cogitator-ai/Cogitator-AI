import { describe, it, expect, beforeAll } from 'vitest';
import type { GraphAdapter, QueryBinding, QueryOperator } from '@cogitator-ai/types';
import {
  GraphQueryBuilder,
  MemoryGraphAdapter,
  cosineSimilarity,
  executeQuery,
  formatQueryResult,
  parseQueryString,
  variable,
} from '../knowledge-graph';
import { AGENT, companyGraph, graphOf } from './graph-fixture';

const select = () => GraphQueryBuilder.select();
const [a, b, r, t] = ['a', 'b', 'r', 't'].map((name) => variable(name));

/** Nodes by name, edges by type, everything else as it is. */
function plain(bindings: QueryBinding[]): Array<Record<string, unknown>> {
  return bindings.map((binding) =>
    Object.fromEntries(
      Object.entries(binding).map(([key, value]) => {
        if (typeof value !== 'object' || value === null) return [key, value];
        return [key, 'name' in value ? value.name : (value as { type: string }).type];
      })
    )
  );
}

describe('executeQuery', () => {
  let adapter: GraphAdapter;

  beforeAll(async () => {
    const graph = await companyGraph(new MemoryGraphAdapter());
    adapter = graph.adapter;
    await graph.node('Spy', { agentId: 'other' });
    await graph.edge('Spy', 'Acme', { agentId: 'other', type: 'works_at' });
  });

  const ask = async (query: GraphQueryBuilder | string, agentId = AGENT) => {
    const built = typeof query === 'string' ? parseQueryString(query) : query.build();
    const result = await executeQuery(built, { adapter, agentId, variables: new Map() });
    expect(result.count).toBe(result.bindings.length);
    return plain(result.bindings);
  };

  it('joins patterns on shared variables', async () => {
    expect(await ask(select().where(a, 'works_at', b).where(b, 'located_in', t))).toEqual([
      { a: 'Alice', b: 'Acme', t: 'Paris' },
    ]);
    expect(await ask(select().where(a, 'located_in', 'Nowhere').where(a, 'knows', b))).toEqual([]);
    expect(await ask(select().where(a, 'located_in', a))).toEqual([]);
    expect(await ask(select().where(a, r, b).where(b, r, t))).toEqual([
      { a: 'Alice', b: 'Bob', r: 'knows', t: 'Alice' },
      { a: 'Bob', b: 'Alice', r: 'knows', t: 'Bob' },
    ]);
  });

  it('matches a node by name or alias and an edge by type or label', async () => {
    const acme = [{ b: 'Acme' }];
    expect(await ask(select().where('Alice', 'works_at', b))).toEqual(acme);
    expect(await ask(select().where('Ali', 'engineer', b))).toEqual(acme);
    expect(await ask(select().where('Alice', 'manager', b))).toEqual([]);
  });

  it('follows an edge backwards only when it goes both ways, or in a description', async () => {
    expect(await ask(select().where(a, 'knows', 'Alice'))).toEqual([{ a: 'Bob' }]);
    expect(await ask(select().where('Acme', 'works_at', b))).toEqual([]);
    expect(await ask(GraphQueryBuilder.describe().where('Acme', r, b))).toEqual([
      { r: 'works_at', b: 'Alice' },
      { r: 'located_in', b: 'Paris' },
    ]);
  });

  it('matches the type of a node', async () => {
    const people = [{ a: 'Alice' }, { a: 'Bob' }];
    for (const predicate of ['a', 'type', 'rdf:type']) {
      expect(await ask(select().where(a, predicate, 'Person'))).toEqual(people);
    }
    expect(await ask(select().where('Paris', 'a', t).where(b, 'a', t))).toEqual([
      { b: 'Paris', t: 'location' },
      { b: 'France', t: 'location' },
    ]);
  });

  it('sees nothing of another agent', async () => {
    expect(await ask(select().where(a, 'works_at', b))).toEqual([{ a: 'Alice', b: 'Acme' }]);
    expect(await ask(select().where(a, r, b), 'other')).toEqual([]);
    expect(await ask(select().where(a, 'a', t), 'other')).toEqual([{ a: 'Spy', t: 'person' }]);
  });

  it.each<[string, QueryOperator, unknown, string[]]>([
    ['a.name', 'eq', 'Bob', ['Bob']],
    ['a', 'eq', 'Bob', ['Bob']],
    ['a.name', 'neq', 'Bob', ['Alice', 'Acme', 'Paris', 'France']],
    ['a.name', 'contains', 'c', ['Alice', 'Acme', 'France']],
    ['a.name', 'startsWith', 'A', ['Alice', 'Acme']],
    ['a.name', 'endsWith', 'e', ['Alice', 'Acme', 'France']],
    ['a.name', 'regex', '^[AB]', ['Alice', 'Bob', 'Acme']],
    ['a.name', 'regex', '(', []],
    ['a.name', 'regex', `Bob|${'x'.repeat(200)}`, []],
    ['a.name', 'in', ['Bob', 'Paris'], ['Bob', 'Paris']],
    ['a.name', 'in', 'Bob', []],
    ['a.name', 'notIn', ['Bob', 'Paris'], ['Alice', 'Acme', 'France']],
    ['a.type', 'eq', 'organization', ['Acme']],
    ['a.confidence', 'lt', 1, ['Acme']],
    ['a.confidence', 'lte', 0.6, ['Acme']],
    ['a.properties.profile.level', 'gt', 1, ['Alice']],
    ['a.properties.profile.level', 'gte', 1, ['Alice', 'Bob']],
    ...(['gt', 'gte', 'lt', 'lte'] as const).flatMap(
      (operator): Array<[string, QueryOperator, unknown, string[]]> => [
        ['a.properties.profile.level', operator, '2', []],
        ['a.name', operator, 'B', []],
        ['a.name', operator, 2, []],
      ]
    ),
    ...(['contains', 'startsWith', 'endsWith', 'regex'] as const).flatMap(
      (operator): Array<[string, QueryOperator, unknown, string[]]> => [
        ['a.confidence', operator, '1', []],
        ['a.name', operator, 1, []],
      ]
    ),
    ['a.source', 'eq', 'user', ['Alice', 'Bob', 'Acme', 'Paris', 'France']],
    ['a.description', 'neq', undefined, []],
    ['a.properties.profile.level.deep', 'neq', undefined, []],
    ['a.secret', 'neq', undefined, []],
    ['ghost.name', 'neq', 'x', []],
  ])('filters %s %s %j', async (field, operator, value, found) => {
    const rows = await ask(select().where(a, 'a', t).filter(field, operator, value));
    expect(rows.map((row) => row.a)).toEqual(found);
  });

  it('filters by the fields of an edge and by a plain value', async () => {
    const edges = (field: string, operator: QueryOperator, value: unknown) =>
      ask(select().where(a, r, b).filter(field, operator, value).filter('a.name', 'neq', 'Bob'));
    expect(await edges('r.weight', 'gt', 2)).toEqual([
      { a: 'Paris', r: 'located_in', b: 'France' },
    ]);
    expect(await edges('r.label', 'eq', 'engineer')).toHaveLength(1);
    expect(await ask(select().where(a, 'a', t).filter('t', 'eq', 'organization'))).toHaveLength(1);
  });

  it('checks the conditions of a pattern on its own parts', async () => {
    const located = (field: string, operator: QueryOperator, value: unknown) =>
      ask(
        select().pattern({
          subject: a,
          predicate: 'located_in',
          object: b,
          conditions: [{ field, operator, value }],
        })
      );
    expect(await located('subject.name', 'eq', 'Paris')).toEqual([{ a: 'Paris', b: 'France' }]);
    expect(await located('object.name', 'eq', 'Paris')).toEqual([{ a: 'Acme', b: 'Paris' }]);
    expect(await located('predicate.weight', 'gte', 3)).toEqual([{ a: 'Paris', b: 'France' }]);
    expect(
      await ask(
        select().pattern({
          subject: a,
          predicate: 'a',
          conditions: [{ field: 'object.type', operator: 'eq', value: 'organization' }],
        })
      )
    ).toEqual([{ a: 'Acme' }]);
  });

  it('orders by several fields, unknown values last', async () => {
    const order = async (...by: Array<[string, 'asc' | 'desc']>) => {
      const query = select().where(a, 'a', t);
      by.forEach(([field, direction]) => query.orderBy(field, direction));
      return (await ask(query)).map((row) => row.a).join(' ');
    };
    expect(await order(['a', 'asc'])).toBe('Acme Alice Bob France Paris');
    expect(await order(['t', 'desc'], ['a.name', 'desc'])).toBe('Bob Alice Acme Paris France');
    expect(await order(['a.confidence', 'asc'], ['a.name', 'asc'])).toBe(
      'Acme Alice Bob France Paris'
    );
    expect(await order(['a.properties.profile.level', 'asc'])).toBe('Bob Alice Acme Paris France');
    const mixed = graphOf(new MemoryGraphAdapter());
    for (const [name, size] of Object.entries({ x: 10, none: null, y: 9, z: undefined, w: 100 })) {
      await mixed.node(name, { properties: { size } });
    }
    const sorted = await select()
      .where(a, 'a', t)
      .orderBy('a.properties.size')
      .orderBy('a.name')
      .execute({ adapter: mixed.adapter, agentId: AGENT, variables: new Map() });
    expect(plain(sorted.bindings).map((row) => row.a)).toEqual(['y', 'x', 'w', 'none', 'z']);
  });

  it('pages after ordering', async () => {
    const page = (limit: number, offset: number) =>
      ask(select().where(a, 'a', t).orderBy('a').limit(limit).offset(offset));
    expect((await page(2, 0)).map((row) => row.a)).toEqual(['Acme', 'Alice']);
    expect((await page(2, 3)).map((row) => row.a)).toEqual(['France', 'Paris']);
    expect(await page(0, 0)).toEqual([]);
  });

  it('aggregates everything, or each group', async () => {
    const edges = () => select().where(a, r, b);
    expect(
      await ask(
        edges()
          .count('*', 'rows')
          .count('r', 'edges')
          .sum('r.weight', 'sum')
          .avg('r.weight', 'avg')
          .min('r.weight', 'min')
          .max('r.weight', 'max')
          .max('r.label', 'none')
          .avg('r.label', 'zero')
      )
    ).toEqual([{ rows: 5, edges: 5, sum: 8, avg: 1.6, min: 1, max: 3, none: null, zero: 0 }]);
    expect(
      await ask(select().where(a, 'a', t).groupBy('t').count('a', 'n').sum('a', 'sure'))
    ).toEqual([
      { t: 'person', n: 2, sure: 2 },
      { t: 'organization', n: 1, sure: 0.6 },
      { t: 'location', n: 2, sure: 2 },
    ]);
    expect(await ask(edges().groupBy('a').count('*', 'n'))).toEqual([
      { a: 'Alice', n: 2 },
      { a: 'Acme', n: 1 },
      { a: 'Paris', n: 1 },
      { a: 'Bob', n: 1 },
    ]);
  });

  it.each([
    ['count', 5],
    ['sum', 8],
    ['avg', 1.6],
    ['min', 1],
    ['max', 3],
  ] as const)('gives the %s on its own', async (name, value) => {
    expect(await ask(select().where(a, r, b)[name]('r.weight', 'n'))).toEqual([{ n: value }]);
  });

  it('counts only the rows that have the variable', async () => {
    const counted = select().where(a, r, b).count('ghost', 'none').count('*', 'all');
    expect(await ask(counted)).toEqual([{ none: 0, all: 5 }]);
    const nothing = select().where(a, 'causes', b).count('*', 'n').max('r.weight', 'max');
    expect(await ask(nothing)).toEqual([{ n: 0, max: null }]);
  });

  it('runs a query written as text', async () => {
    expect(
      await ask(
        'SELECT ?p WHERE { ?p works_at ?c . ?c located_in Paris } FILTER(?p.name contains "Al")'
      )
    ).toEqual([{ p: 'Alice', c: 'Acme' }]);
  });

  it('looks at every node of a large graph', async () => {
    const large = graphOf(new MemoryGraphAdapter());
    for (let i = 0; i < 1005; i++) await large.node(`n${i}`);
    await large.edge('n1004', 'n0');
    const result = await select()
      .where(a, 'knows', 'n0')
      .execute({ adapter: large.adapter, agentId: AGENT, variables: new Map() });
    expect(plain(result.bindings)).toEqual([{ a: 'n1004' }]);
  });

  it('fails when the graph cannot be loaded', async () => {
    const broken = (over: Partial<GraphAdapter>) =>
      executeQuery(select().where(a, r, b).build(), {
        adapter: Object.assign(new MemoryGraphAdapter(), over),
        agentId: AGENT,
        variables: new Map(),
      });
    const down = async () => ({ success: false as const, error: 'down' });
    await expect(broken({ queryNodes: down })).rejects.toThrow('Failed to load graph nodes: down');
    await expect(broken({ queryEdges: down })).rejects.toThrow('Failed to load graph edges: down');
  });
});

describe('parseQueryString', () => {
  it('reads braces, separators, filters, ordering and paging', () => {
    expect(
      parseQueryString(
        'SELECT ?p ?c WHERE { ?p works_at ?c . ?c located_in "San Francisco" } ' +
          'FILTER(?p.name contains "Al") ORDER BY DESC(?p.name) ?c.name asc, c.type desc LIMIT 5 OFFSET 1'
      )
    ).toEqual({
      type: 'select',
      patterns: [
        { subject: { name: 'p' }, predicate: 'works_at', object: { name: 'c' } },
        { subject: { name: 'c' }, predicate: 'located_in', object: 'San Francisco' },
      ],
      filters: [{ field: 'p.name', operator: 'contains', value: 'Al' }],
      orderBy: [
        { field: 'p.name', direction: 'desc' },
        { field: 'c.name', direction: 'asc' },
        { field: 'c.type', direction: 'desc' },
      ],
      limit: 5,
      offset: 1,
    });
  });

  it.each([
    ['ASK { Alice knows Bob }', 'ask'],
    ['construct ?x where ?x knows Bob', 'construct'],
    ['DESCRIBE ?x WHERE ?x knows Bob', 'describe'],
  ])('reads the kind of %s', (text, type) => {
    const query = parseQueryString(text);
    expect(query.type).toBe(type);
    expect(query.patterns).toHaveLength(1);
  });

  it('separates triples without braces, by lines, dots and commas', () => {
    const text = 'WHERE\n ?x knows Bob.\n ?x works_at "A.C. \\"M\\" E", ?y knows ?x ?y a person';
    expect(parseQueryString(text).patterns).toEqual([
      { subject: { name: 'x' }, predicate: 'knows', object: 'Bob' },
      { subject: { name: 'x' }, predicate: 'works_at', object: 'A.C. "M" E' },
      { subject: { name: 'y' }, predicate: 'knows', object: { name: 'x' } },
      { subject: { name: 'y' }, predicate: 'a', object: 'person' },
    ]);
  });

  it('drops an unfinished triple, filter or page', () => {
    expect(
      parseQueryString(
        'SELECT ?x WHERE { ?x knows } FILTER(?x.age ~ 3) FILTER(?x.age) LIMIT -1 OFFSET x'
      )
    ).toEqual({ type: 'select', patterns: [] });
    expect(parseQueryString('WHERE { "Al ice knows Bob }').patterns).toHaveLength(1);
  });

  it.each([
    ['(?x.name in ("Alice", "Carol"))', 'in', ['Alice', 'Carol']],
    [' ?x.name in ["Alice", "Carol"]', 'in', ['Alice', 'Carol']],
    ['(?x.age notIn (30, 40))', 'notIn', [30, 40]],
    ['(?x.type in (order, limit))', 'in', ['order', 'limit']],
    ['(?x.name in ())', 'in', []],
    ['(?x.name in "Alice")', 'in', ['Alice']],
    ['(?x.name = ("Alice"))', 'eq', 'Alice'],
    ['(?x.age >= 30)', 'gte', 30],
    ['(?x.age != "30")', 'neq', '30'],
    ["(?x.name startsWith 'A')", 'startsWith', 'A'],
    ['(?x.active == true)', 'eq', true],
    ['(?x.active = false)', 'eq', false],
    ['(?x.boss = null)', 'eq', null],
  ])('reads the value of FILTER%s', (filter, operator, value) => {
    const query = parseQueryString(`SELECT ?x WHERE { ?x knows Bob } FILTER${filter} LIMIT 3`);
    expect(query.filters).toEqual([
      { field: expect.stringMatching(/^x\./) as string, operator, value },
    ]);
    expect(query.limit).toBe(3);
  });

  it.each([
    ['FILTER ?x.age > 30 LIMIT 3', { value: 30, limit: 3 }],
    ['FILTER ?x.age > 30 ORDER BY ?x', { value: 30, orderBy: 'x' }],
    ['FILTER ((?x.age > 30)) LIMIT 3', { value: 30, limit: 3 }],
    ['FILTER(?x.age > 30', { value: 30 }],
    ['ORDER ?x LIMIT 3', { orderBy: 'x', limit: 3 }],
    ['ORDER BY', {}],
    ['ORDER BY ASC(?x', { orderBy: 'x' }],
    ['LIMIT 0 OFFSET 0', { limit: 0, offset: 0 }],
  ])('reads "%s" at the end', (end, expected) => {
    const { filters, orderBy, limit, offset, patterns } = parseQueryString(
      `SELECT ?x WHERE { ?x knows Bob } ${end}`
    );
    const found = { value: filters?.[0].value, orderBy: orderBy?.[0].field, limit, offset };
    expect(found).toEqual({
      value: undefined,
      orderBy: undefined,
      limit: undefined,
      offset: undefined,
      ...expected,
    });
    expect(patterns).toHaveLength(1);
  });

  it.each([
    ['SELECT ?x LIMIT 3', 0],
    ['SELECT ?x WHERE { ?x knows Bob LIMIT 3', 1],
  ])('reads the limit of "%s"', (text, patterns) => {
    const query = parseQueryString(text);
    expect([query.limit, query.patterns.length]).toEqual([3, patterns]);
  });

  it('starts anew at a word that cannot belong to a triple', () => {
    const query = parseQueryString('SELECT ?x WHERE { ?x knows FILTER ?x.age > 3 ?y knows Bob }');
    expect(query.patterns).toEqual([{ subject: { name: 'y' }, predicate: 'knows', object: 'Bob' }]);
    expect(query.filters).toHaveLength(1);
    expect(parseQueryString('WHERE { ?x a "limit" . ?y a \'}\' }').patterns).toHaveLength(2);
  });

  it('goes on after a filter inside the braces', () => {
    const query = parseQueryString(
      'SELECT ?x WHERE { ?x knows ?y FILTER(?x.name in ("Alice", "Carol")) ?y works_at Acme }'
    );
    expect(query.patterns).toHaveLength(2);
    expect(query.filters).toHaveLength(1);
  });
});

describe('formatQueryResult', () => {
  it('prints a table of names, relations and values', async () => {
    const { adapter } = await companyGraph(new MemoryGraphAdapter());
    const result = await executeQuery(select().where('Alice', r, b).build(), {
      adapter,
      agentId: AGENT,
      variables: new Map(),
    });
    const text = formatQueryResult({
      ...result,
      bindings: [...result.bindings, { b: 5 }],
      executionTime: 12,
    });
    expect(text.split('\n')).toEqual([
      'Query completed in 12ms',
      'Found 2 result(s)',
      '',
      'r\t|\tb',
      '-'.repeat(32),
      'engineer\t|\tAcme',
      expect.stringMatching(/\t\|\tBob$/),
      '-\t|\t5',
    ]);
    expect(formatQueryResult({ bindings: [], count: 0, executionTime: 1 })).toContain(
      'No results.'
    );
  });
});

describe('cosineSimilarity', () => {
  it.each([
    [[1, 0], [3, 0], 1],
    [[1, 0], [0, 2], 0],
    [[1, 0], [-1, 0], -1],
    [[3, 4], [4, 3], 0.96],
    [[1], [1, 0], 0],
    [[], [], 0],
    [[0, 0], [1, 0], 0],
  ])('of %j and %j is %d', (left, right, similarity) => {
    expect(cosineSimilarity(left, right)).toBeCloseTo(similarity);
  });
});
