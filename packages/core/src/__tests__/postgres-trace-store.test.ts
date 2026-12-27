import { afterEach, describe, expect, it } from 'vitest';
import type { ABTest, CapturedPrompt, InstructionVersion } from '@cogitator-ai/types';
import { PostgresTraceStore } from '../learning/postgres-trace-store';
import { traceOf } from './helpers/causal';
import { startFakePostgres, type Statement } from './helpers/fake-postgres';

type Rows = Record<string, unknown>[];
type Answer = Rows | { error: string };

const closing: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

/** A connected store on a server that answers statements with `answer`, and what it sent since */
async function connected(answer: (statement: Statement) => Answer = () => [], schema?: string) {
  const server = await startFakePostgres((statement) =>
    /^\s*(CREATE|ALTER)/.test(statement.text) ? [] : answer(statement)
  );
  const store = new PostgresTraceStore({ connectionString: server.url, schema });
  closing.push(async () => {
    await store.disconnect();
    await server.close();
  });
  await store.connect();
  const setup = server.statements.splice(0);
  return { store, server, setup, sent: server.statements };
}

const plain = (statement: Statement) => statement.text.replace(/\s+/g, ' ').trim();

/** The values of an INSERT by the names of their columns */
function inserted(statement: Statement): Record<string, string | null> {
  const columns = /\(([^()]+)\)\s+VALUES/.exec(statement.text)![1].split(',');
  return Object.fromEntries(columns.map((name, i) => [name.trim(), statement.values![i]]));
}

describe('PostgresTraceStore', () => {
  it.each(['public; DROP TABLE users--', 'my schema', '123abc', 'schema$name', 'a"b', ''])(
    'refuses the schema name %j',
    (schema) => {
      expect(() => new PostgresTraceStore({ connectionString: 'postgres://x', schema })).toThrow(
        'Invalid schema name'
      );
    }
  );

  it('sets its tables up in its schema and adds the columns older versions lack', async () => {
    const { setup } = await connected(() => [], '_my_Schema2');

    const statements = setup.map(plain);
    expect(statements[0]).toBe('CREATE SCHEMA IF NOT EXISTS _my_Schema2');
    for (const table of ['traces', 'prompts', 'ab_tests', 'instruction_versions']) {
      expect(statements).toContainEqual(
        expect.stringContaining(`CREATE TABLE IF NOT EXISTS _my_Schema2.${table} (`)
      );
    }
    for (const column of ['prompt JSONB', 'trace_id TEXT']) {
      expect(statements).toContain(
        `ALTER TABLE _my_Schema2.traces ADD COLUMN IF NOT EXISTS ${column}`
      );
    }
    expect(statements.join()).not.toContain('cogitator.');
  });

  it('closes its connections and refuses to work without one', async () => {
    const { store, server, sent } = await connected();
    await store.disconnect();
    await server.allClosed();

    await expect(store.storeTrace(traceOf([]))).rejects.toThrow('Not connected');
    await expect(store.traces().getAll('a1')).rejects.toThrow('Not connected');
    await expect(store.abTests().list()).rejects.toThrow('Not connected');
    await expect(store.instructionVersions().getCurrent('a1')).rejects.toThrow('Not connected');
    expect(sent).toEqual([]);
  });

  const hostile = "x'; SELECT 1 --";
  it.each<[string, (store: PostgresTraceStore) => Promise<unknown>]>([
    ['a trace id', (s) => s.getTrace(hostile)],
    ['a run id', (s) => s.getTraceByRunId(hostile)],
    ['an agent', (s) => s.getAllTraces(hostile)],
    ['a trace query', (s) => s.queryTraces({ agentId: hostile })],
    ['a label', (s) => s.queryTraces({ labels: [hostile] })],
    ['the agent of demos', (s) => s.getDemos(hostile)],
    ['the demo to mark', (s) => s.markAsDemo(hostile)],
    ['the trace to delete', (s) => s.deleteTrace(hostile)],
    ['the agent to clear', (s) => s.clearTraces(hostile)],
    ['the run of prompts', (s) => s.getByRun(hostile)],
    ['the model of prompts', (s) => s.query({ model: hostile })],
    ['the agent of tests', (s) => s.list(hostile)],
    ['a test', (s) => s.getABTest(hostile)],
    ['a version', (s) => s.getVersion(hostile)],
    ['the version to retire', (s) => s.retire(hostile)],
    ['the version to measure', (s) => s.updateMetrics(hostile, { runCount: 1 })],
  ])('binds %s, it is never part of the SQL', async (_, use) => {
    const { store, sent } = await connected();

    await use(store);

    expect(sent).toHaveLength(1);
    expect(sent[0].text).not.toContain('SELECT 1');
    expect(sent[0].values?.join()).toContain(hostile);
  });
});

describe('traces in Postgres', () => {
  const row = {
    id: 't1',
    run_id: 'r1',
    trace_id: 'tr',
    agent_id: 'a1',
    thread_id: 'th1',
    input: 'in',
    output: 'out',
    context: { task: 'x' },
    steps: [{ index: 0 }],
    tool_calls: [{ id: 'c1' }],
    reflections: [],
    metrics: { success: true },
    score: 0.5,
    model: 'm',
    duration: 10,
    usage: { inputTokens: 1, outputTokens: 2, cost: 0.5 },
    expected: null,
    prompt: { key: 'a1' },
    created_at: '2026-01-02T03:04:05.000Z',
  };

  it('reads a trace back', async () => {
    const { store } = await connected(() => [row]);

    expect(await store.traces().get('t1')).toMatchObject({
      id: 't1',
      runId: 'r1',
      traceId: 'tr',
      agentId: 'a1',
      threadId: 'th1',
      input: 'in',
      output: 'out',
      context: { task: 'x' },
      steps: [{ index: 0 }],
      toolCalls: [{ id: 'c1' }],
      reflections: [],
      metrics: { success: true },
      score: 0.5,
      model: 'm',
      duration: 10,
      usage: { inputTokens: 1, outputTokens: 2, cost: 0.5 },
      prompt: { key: 'a1' },
      createdAt: new Date('2026-01-02T03:04:05.000Z'),
    });
  });

  it('sends every JSON column as JSON, lists and plain text too', async () => {
    const { store, sent } = await connected();
    const step = { index: 0, type: 'llm_call' as const, timestamp: 0, duration: 1 };
    const trace = traceOf([step], {
      toolCalls: [{ id: 'c1', name: 'search', arguments: {} }],
      reflections: [],
      expected: 'Paris',
    });

    await store.storeTrace(trace);
    await store.storeTraceMany([{ ...trace, expected: undefined }]);

    const [one, many] = sent.filter((statement) => statement.text.includes('INSERT')).map(inserted);
    expect(JSON.parse(one.steps!)).toEqual([step]);
    expect(JSON.parse(one.tool_calls!)).toEqual(trace.toolCalls);
    expect(JSON.parse(one.reflections!)).toEqual([]);
    expect(JSON.parse(one.metrics!)).toEqual(trace.metrics);
    expect(JSON.parse(one.expected!)).toBe('Paris');
    expect(JSON.parse(many.steps!)).toEqual([step]);
    expect(many.expected).toBeNull();
  });

  it('has no trace, prompt, test or version it does not find', async () => {
    const { store } = await connected();

    expect(await store.traces().get('gone')).toBeNull();
    expect(await store.traces().getByRunId('gone')).toBeNull();
    expect(await store.getPrompt('gone')).toBeNull();
    expect(await store.abTests().get('gone')).toBeNull();
    expect(await store.abTests().getActive('a1')).toBeNull();
    expect(await store.instructionVersions().get('gone')).toBeNull();
    expect(await store.instructionVersions().getCurrent('a1')).toBeNull();
  });

  it('stores a trace as the only one of its run', async () => {
    const { store, sent } = await connected();
    const createdAt = new Date('2026-01-02T03:04:05.000Z');

    await store.traces().store({
      ...traceOf([]),
      traceId: 'tr',
      context: { task: 'x' },
      labels: ['a', 'b'],
      prompt: { key: 'a1' },
      score: 0.5,
      createdAt,
    });

    expect(sent).toHaveLength(1);
    const text = plain(sent[0]);
    expect(text).toContain('DELETE FROM cogitator.traces WHERE run_id = $2 AND id <> $1');
    expect(text).toContain('ON CONFLICT (id) DO UPDATE SET run_id = EXCLUDED.run_id');
    expect(text).toContain('output = EXCLUDED.output');
    const values = inserted(sent[0]);
    expect(values).toMatchObject({
      id: 't1',
      run_id: 'r1',
      trace_id: 'tr',
      agent_id: 'a1',
      thread_id: 'th1',
      input: 'in',
      output: 'out',
      score: '0.5',
      model: 'm',
      duration: '1',
      labels: '{"a","b"}',
      is_demo: 'false',
      expected: null,
      context: '{"task":"x"}',
      prompt: '{"key":"a1"}',
    });
    expect(JSON.parse(values.usage!)).toEqual({ inputTokens: 0, outputTokens: 0, cost: 0 });
    expect(new Date(values.created_at!)).toEqual(createdAt);
  });

  it('stores many traces together or none of them', async () => {
    const { store, sent } = await connected((statement) =>
      statement.values?.[0] === 'bad' ? { error: 'too big' } : []
    );

    await store.traces().storeMany([]);
    expect(sent).toEqual([]);

    await store.traces().storeMany([traceOf([], { id: 'a' }), traceOf([], { id: 'b' })]);
    expect(sent.map((s) => s.values?.[0] ?? s.text)).toEqual(['BEGIN', 'a', 'b', 'COMMIT']);

    sent.length = 0;
    await expect(
      store.traces().storeMany([traceOf([], { id: 'a' }), traceOf([], { id: 'bad' })])
    ).rejects.toThrow('too big');
    expect(sent.map((s) => s.values?.[0] ?? s.text)).toEqual(['BEGIN', 'a', 'bad', 'ROLLBACK']);
  });

  it('asks for traces by everything a query names', async () => {
    const { store, sent } = await connected(() => [row]);

    const found = await store.traces().query({
      agentId: 'a1',
      traceId: 'tr',
      minScore: 0,
      isDemo: false,
      labels: ['x'],
      fromDate: new Date(0),
      toDate: new Date(1),
      limit: 5,
    });
    await store.traces().query({});

    expect(found.map((trace) => trace.id)).toEqual(['t1']);
    expect(plain(sent[0])).toBe(
      'SELECT * FROM cogitator.traces WHERE 1=1 AND agent_id = $1 AND trace_id = $2 ' +
        'AND score >= $3 AND is_demo = $4 AND labels && $5 AND created_at >= $6 ' +
        'AND created_at <= $7 ORDER BY created_at DESC LIMIT $8'
    );
    expect(sent[0].values).toHaveLength(8);
    expect(sent[0].values?.slice(0, 5)).toEqual(['a1', 'tr', '0', 'false', '{"x"}']);
    expect(sent[0].values?.[7]).toBe('5');
    expect(plain(sent[1])).toBe(
      'SELECT * FROM cogitator.traces WHERE 1=1 ORDER BY created_at DESC'
    );
  });

  it('deletes the oldest traces past a number and no demos', async () => {
    const { store, sent } = await connected(() => [{ id: 'a' }, { id: 'b' }]);

    expect(await store.traces().prune('a1', 100)).toBe(2);

    expect(plain(sent[0])).toBe(
      'DELETE FROM cogitator.traces WHERE id IN ( SELECT id FROM cogitator.traces ' +
        'WHERE agent_id = $1 AND is_demo = FALSE ORDER BY created_at DESC OFFSET $2 )'
    );
    expect(sent[0].values).toEqual(['a1', '100']);
  });

  it('says whether it deleted anything', async () => {
    const { store } = await connected((statement) =>
      statement.values?.[0] === 'there' ? [{ id: 'there' }] : []
    );

    expect(await store.traces().delete('there')).toBe(true);
    expect(await store.traces().delete('gone')).toBe(false);
    expect(await store.deletePrompt('there')).toBe(true);
    expect(await store.deletePrompt('gone')).toBe(false);
    expect(await store.abTests().delete('there')).toBe(true);
    expect(await store.abTests().delete('gone')).toBe(false);
  });

  it('marks demos, reads the best of them and the latest trace of a run', async () => {
    const { store, sent } = await connected(() => [row]);
    const traces = store.traces();

    await traces.markAsDemo('t1');
    await traces.unmarkAsDemo('t1');
    expect((await traces.getDemos('a1')).map((trace) => trace.id)).toEqual(['t1']);
    expect((await traces.getByRunId('r1'))?.id).toBe('t1');
    expect((await store.getAllTraces('a1')).map((trace) => trace.id)).toEqual(['t1']);

    expect(sent.map(plain)).toEqual([
      'UPDATE cogitator.traces SET is_demo = TRUE WHERE id = $1',
      'UPDATE cogitator.traces SET is_demo = FALSE WHERE id = $1',
      'SELECT * FROM cogitator.traces WHERE agent_id = $1 AND is_demo = TRUE ORDER BY score DESC LIMIT $2',
      'SELECT * FROM cogitator.traces WHERE run_id = $1 ORDER BY created_at DESC LIMIT 1',
      'SELECT * FROM cogitator.traces WHERE agent_id = $1 ORDER BY created_at DESC',
    ]);
    expect(sent[2].values).toEqual(['a1', '10']);
  });

  it.each([
    [{ total: '12', demos: '3', avg_score: '0.75' }, 12, 3, 0.75],
    [{ total: '0', demos: '0', avg_score: null }, 0, 0, 0],
  ])('counts traces from %j', async (counts, totalTraces, demoCount, averageScore) => {
    const { store } = await connected(() => [counts]);

    expect(await store.traces().getStats('a1')).toMatchObject({
      totalTraces,
      demoCount,
      averageScore,
    });
  });
});

describe('prompts in Postgres', () => {
  const prompt: CapturedPrompt = {
    id: 'p1',
    runId: 'r1',
    agentId: 'a1',
    threadId: 'th1',
    model: 'm',
    provider: 'openai',
    timestamp: new Date('2026-01-02T03:04:05.000Z'),
    systemPrompt: 'Be brief.',
    messages: [],
    injectedDemos: 'demo',
    injectedInsights: 'insight',
    temperature: 0.5,
    topP: 0.25,
    maxTokens: 9,
    promptTokens: 7,
    response: { content: 'hello', completionTokens: 3, finishReason: 'stop', latencyMs: 40 },
    metadata: { error: 'none' },
  };
  const row = {
    id: 'p1',
    run_id: 'r1',
    agent_id: 'a1',
    thread_id: 'th1',
    model: 'm',
    provider: 'openai',
    system_prompt: 'Be brief.',
    messages: [],
    injected_demos: 'demo',
    injected_insights: 'insight',
    temperature: 0.5,
    top_p: 0.25,
    max_tokens: 9,
    prompt_tokens: 7,
    response_content: 'hello',
    completion_tokens: 3,
    finish_reason: 'stop',
    latency_ms: 40,
    metadata: { error: 'none' },
    created_at: '2026-01-02T03:04:05.000Z',
  };

  it('stores a prompt under the columns it is read back from', async () => {
    const { store, sent } = await connected(() => [row]);

    await store.capture(prompt);
    const [read] = await store.getByRun('r1');

    const { messages, metadata, created_at, ...texts } = inserted(sent[0]);
    const stored = Object.fromEntries(Object.entries(texts).filter(([, value]) => value !== null));
    const { messages: _, metadata: __, created_at: ___, ...expected } = row;
    expect(stored).toEqual(
      Object.fromEntries(Object.entries(expected).map(([name, value]) => [name, String(value)]))
    );
    expect(messages).toBeDefined();
    expect(JSON.parse(metadata!)).toEqual({ error: 'none' });
    expect(new Date(created_at!)).toEqual(prompt.timestamp);
    expect(read).toEqual({
      ...prompt,
      tools: undefined,
      response: { ...prompt.response, toolCalls: undefined },
    });
  });

  it('keeps messages, tools and an answer that only calls tools', async () => {
    const toolCalls = [{ id: 'c1', name: 'search', arguments: { q: 'x' } }];
    const { store, sent } = await connected(() => [
      { ...row, response_content: '', response_tool_calls: toolCalls, finish_reason: 'tool_calls' },
      { ...row, response_content: null, finish_reason: null },
    ]);

    await store.capture({
      ...prompt,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      response: { ...prompt.response!, toolCalls },
    });
    const [answered, pending] = await store.getByRun('r1');

    const stored = inserted(sent[0]);
    expect(JSON.parse(stored.messages!)).toEqual([{ role: 'user', content: 'hi' }]);
    expect(JSON.parse(stored.tools!)).toEqual([]);
    expect(JSON.parse(stored.response_tool_calls!)).toEqual(toolCalls);
    expect(answered.response).toMatchObject({ content: '', toolCalls, finishReason: 'tool_calls' });
    expect(pending.response).toBeUndefined();
  });

  it('asks for prompts by everything a query names', async () => {
    const { store, sent } = await connected(() => [row]);

    const found = await store.query({
      agentId: 'a1',
      model: 'm',
      fromDate: new Date(0),
      toDate: new Date(1),
      minLatency: 0,
      maxLatency: 9,
      limit: 5,
      offset: 10,
    });
    await store.query({});

    expect(found.map((each) => each.id)).toEqual(['p1']);
    expect(plain(sent[0])).toBe(
      'SELECT * FROM cogitator.prompts WHERE 1=1 AND agent_id = $1 AND model = $2 ' +
        'AND created_at >= $3 AND created_at <= $4 AND latency_ms >= $5 AND latency_ms <= $6 ' +
        'ORDER BY created_at DESC LIMIT $7 OFFSET $8'
    );
    expect(sent[0].values?.slice(4)).toEqual(['0', '9', '5', '10']);
    expect(plain(sent[1])).toBe(
      'SELECT * FROM cogitator.prompts WHERE 1=1 ORDER BY created_at DESC'
    );
  });

  it('deletes the prompts from before a date', async () => {
    const { store, sent } = await connected(() => [{ id: 'a' }]);

    expect(await store.prune(new Date('2026-01-01T00:00:00.000Z'))).toBe(1);

    expect(plain(sent[0])).toBe('DELETE FROM cogitator.prompts WHERE created_at < $1');
    expect(new Date(sent[0].values![0]!)).toEqual(new Date('2026-01-01T00:00:00.000Z'));
  });
});

describe('A/B tests in Postgres', () => {
  const empty = {
    sampleSize: 0,
    successRate: 0,
    avgScore: 0,
    avgLatency: 0,
    totalCost: 0,
    scores: [],
  };
  const test: Omit<ABTest, 'id' | 'createdAt'> = {
    agentId: 'a1',
    name: 'shorter',
    status: 'draft',
    controlInstructions: 'old',
    treatmentInstructions: 'new',
    treatmentAllocation: 0.25,
    minSampleSize: 100,
    maxDuration: 604_800_000,
    confidenceLevel: 0.95,
    metricToOptimize: 'score',
    controlResults: empty,
    treatmentResults: empty,
  };
  const row = {
    id: 'ab1',
    agent_id: 'a1',
    name: 'shorter',
    status: 'running',
    control_instructions: 'old',
    treatment_instructions: 'new',
    treatment_allocation: 0.25,
    min_sample_size: 100,
    max_duration: '604800000',
    confidence_level: 0.95,
    metric_to_optimize: 'score',
    control_results: { ...empty, sampleSize: 1, avgScore: 0.4, avgLatency: 100, scores: [0.4] },
    treatment_results: empty,
    created_at: '2026-01-02T03:04:05.000Z',
    started_at: '2026-01-03T00:00:00.000Z',
    completed_at: null,
  };

  it('stores a new test and reads one back', async () => {
    const { store, sent } = await connected(() => [row]);

    const created = await store.abTests().create(test);
    const read = await store.abTests().getActive('a1');

    expect(inserted(sent[0])).toMatchObject({
      id: created.id,
      agent_id: 'a1',
      status: 'draft',
      control_instructions: 'old',
      treatment_instructions: 'new',
      treatment_allocation: '0.25',
      min_sample_size: '100',
      max_duration: '604800000',
      confidence_level: '0.95',
      control_results: JSON.stringify(empty),
      started_at: null,
      completed_at: null,
    });
    expect(plain(sent[1])).toContain("agent_id = $1 AND status = 'running'");
    expect(read).toMatchObject({
      id: 'ab1',
      treatmentAllocation: 0.25,
      maxDuration: 604_800_000,
      startedAt: new Date('2026-01-03T00:00:00.000Z'),
      createdAt: new Date('2026-01-02T03:04:05.000Z'),
    });
    expect(read?.completedAt).toBeUndefined();
  });

  it('adds a result to its variant under a lock on the test', async () => {
    const { store, sent } = await connected((s) => (s.text.startsWith('SELECT') ? [row] : []));

    await store.abTests().recordResult('ab1', 'control', 0.6, 300, 0.5);

    expect(sent.map(plain)).toEqual([
      'BEGIN',
      'SELECT * FROM cogitator.ab_tests WHERE id = $1 FOR UPDATE',
      'UPDATE cogitator.ab_tests SET control_results = $1 WHERE id = $2',
      'COMMIT',
    ]);
    expect(sent[2].values?.[1]).toBe('ab1');
    expect(JSON.parse(sent[2].values![0]!)).toEqual({
      sampleSize: 2,
      successRate: 0.5,
      avgScore: 0.5,
      avgLatency: 200,
      totalCost: 0.5,
      scores: [0.4, 0.6],
    });

    sent.length = 0;
    await store.abTests().recordResult('ab1', 'treatment', 0.4, 300, 0.5);
    expect(plain(sent[2])).toContain('SET treatment_results = $1');
    expect(JSON.parse(sent[2].values![0]!)).toMatchObject({ sampleSize: 1, successRate: 0 });
  });

  it('gives the lock back when the test is gone or the update fails', async () => {
    const { store, sent } = await connected((statement) => {
      if (statement.values?.[0] === 'gone') return [];
      return statement.text.startsWith('UPDATE') ? { error: 'disk full' } : [row];
    });

    await store.abTests().recordResult('gone', 'control', 1, 1, 1);
    expect(sent.map((s) => s.text).at(-1)).toBe('ROLLBACK');
    expect(sent).toHaveLength(3);

    await expect(store.abTests().recordResult('ab1', 'control', 1, 1, 1)).rejects.toThrow(
      'disk full'
    );
    expect(sent.map((s) => s.text).at(-1)).toBe('ROLLBACK');
  });

  it('changes only what an update names', async () => {
    const { store, sent } = await connected(() => [row]);

    expect((await store.abTests().update('ab1', { status: 'paused' })).id).toBe('ab1');
    await store.abTests().update('ab1', {
      status: 'completed',
      startedAt: new Date(0),
      completedAt: new Date(1),
      controlResults: empty,
      treatmentResults: empty,
    });
    await store.abTests().update('ab1', {});

    expect(sent.map(plain)).toEqual([
      'UPDATE cogitator.ab_tests SET status = $1 WHERE id = $2 RETURNING *',
      'UPDATE cogitator.ab_tests SET status = $1, started_at = $2, completed_at = $3, ' +
        'control_results = $4, treatment_results = $5 WHERE id = $6 RETURNING *',
      'SELECT * FROM cogitator.ab_tests WHERE id = $1',
    ]);
    expect(sent[0].values).toEqual(['paused', 'ab1']);
    const [status, startedAt, completedAt, ...results] = sent[1].values!;
    expect(status).toBe('completed');
    expect([new Date(startedAt!), new Date(completedAt!)]).toEqual([new Date(0), new Date(1)]);
    expect(results).toEqual([JSON.stringify(empty), JSON.stringify(empty), 'ab1']);
  });

  it('lists tests by agent and status', async () => {
    const { store, sent } = await connected(() => [row]);

    expect((await store.abTests().list('a1', 'running')).map((each) => each.id)).toEqual(['ab1']);
    await store.abTests().list(undefined, 'draft');

    expect(sent.map((s) => [plain(s), s.values])).toEqual([
      [
        'SELECT * FROM cogitator.ab_tests WHERE 1=1 AND agent_id = $1 AND status = $2 ORDER BY created_at DESC',
        ['a1', 'running'],
      ],
      [
        'SELECT * FROM cogitator.ab_tests WHERE 1=1 AND status = $1 ORDER BY created_at DESC',
        ['draft'],
      ],
    ]);
  });
});

describe('instruction versions in Postgres', () => {
  const metrics = {
    runCount: 2,
    avgScore: 0.5,
    successRate: 0.25,
    avgLatency: 100.5,
    totalCost: 1.5,
  };
  const version: Omit<InstructionVersion, 'id'> = {
    agentId: 'a1',
    version: 3,
    instructions: 'Be brief.',
    source: 'rollback',
    sourceId: 'v1',
    deployedAt: new Date('2026-01-02T03:04:05.000Z'),
    metrics,
    parentVersionId: 'v2',
  };
  const row = {
    agent_id: 'a1',
    version: 3,
    instructions: 'Be brief.',
    source: 'rollback',
    source_id: 'v1',
    run_count: 2,
    avg_score: 0.5,
    success_rate: 0.25,
    avg_latency: 100.5,
    total_cost: 1.5,
    parent_version_id: 'v2',
  };

  it('stores a version under the columns it is read back from', async () => {
    const { store, sent } = await connected(() => [
      { ...row, id: 'v3', deployed_at: '2026-01-02T03:04:05.000Z', retired_at: null },
    ]);
    const versions = store.instructionVersions();

    const saved = await versions.save(version);
    const current = await versions.getCurrent('a1');

    const { id, deployed_at, retired_at, ...values } = inserted(sent[0]);
    expect(id).toBe(saved.id);
    expect(new Date(deployed_at!)).toEqual(version.deployedAt);
    expect(retired_at).toBeNull();
    expect(values).toEqual(
      Object.fromEntries(Object.entries(row).map(([name, value]) => [name, String(value)]))
    );
    expect(current).toEqual({ ...version, id: 'v3', retiredAt: undefined });
    expect(plain(sent[1])).toBe(
      'SELECT * FROM cogitator.instruction_versions WHERE agent_id = $1 AND retired_at IS NULL ' +
        'ORDER BY version DESC LIMIT 1'
    );
  });

  it('reads the latest versions and retires one', async () => {
    const { store, sent } = await connected(() => [{ ...row, id: 'v3' }]);

    const history = await store.instructionVersions().getHistory('a1');
    expect(history.map((each) => each.id)).toEqual(['v3']);
    await store.instructionVersions().retire('v3');

    expect(plain(sent[0])).toContain('WHERE agent_id = $1 ORDER BY version DESC LIMIT $2');
    expect(sent[0].values).toEqual(['a1', '10']);
    expect(plain(sent[1])).toBe(
      'UPDATE cogitator.instruction_versions SET retired_at = NOW() WHERE id = $1'
    );
  });

  it('changes only the metrics it is given', async () => {
    const { store, sent } = await connected();
    const versions = store.instructionVersions();

    await versions.updateMetrics('v3', {});
    expect(sent).toEqual([]);

    await versions.updateMetrics('v3', { runCount: 0 });
    await versions.updateMetrics('v3', metrics);

    expect(sent.map((s) => [plain(s), s.values])).toEqual([
      ['UPDATE cogitator.instruction_versions SET run_count = $1 WHERE id = $2', ['0', 'v3']],
      [
        'UPDATE cogitator.instruction_versions SET run_count = $1, avg_score = $2, ' +
          'success_rate = $3, avg_latency = $4, total_cost = $5 WHERE id = $6',
        ['2', '0.5', '0.25', '100.5', '1.5', 'v3'],
      ],
    ]);
  });
});
