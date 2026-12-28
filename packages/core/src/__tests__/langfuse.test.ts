import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunResult, Span } from '@cogitator-ai/types';
import { LangfuseExporter, createLangfuseExporter } from '../observability/langfuse';

interface Recorded {
  id: string;
  type: string;
  [field: string]: unknown;
}

const requests: Array<{ url: string; authorization: string | null; batch: Recorded[] }> = [];

beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { batch } = JSON.parse(String(init.body)) as {
      batch: Array<{ type: string; body: Recorded }>;
    };
    requests.push({
      url,
      authorization: new Headers(init.headers).get('authorization'),
      batch: batch.map(({ type, body }) => ({ ...body, type: type.split('-')[0] })),
    });
    return new Response('{"successes":[],"errors":[]}', { status: 207 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function langfuse(options: { enabled?: boolean } = { enabled: true }) {
  const exporter = createLangfuseExporter({
    publicKey: 'pk-test',
    secretKey: 'sk-test',
    baseUrl: 'http://langfuse.test',
    ...options,
  });
  await exporter.init();
  return exporter;
}

/** What Langfuse has after it took every event: the last word on each object, by its name */
async function received(exporter: LangfuseExporter): Promise<Record<string, Recorded>> {
  await exporter.flush();
  const objects = new Map<string, Recorded>();
  for (const event of requests.flatMap(({ batch }) => batch)) {
    const known = objects.get(event.id);
    objects.set(event.id, {
      ...known,
      ...event,
      ...(known?.metadata !== undefined && {
        metadata: { ...(known.metadata as object), ...(event.metadata as object) },
      }),
    });
  }
  return Object.fromEntries(
    [...objects.values()].map((object) => [
      object.type === 'trace' ? `trace ${object.id}` : String(object.name),
      object,
    ])
  );
}

const start = (runId: string) => ({
  runId,
  agentId: 'agent-1',
  agentName: 'support',
  input: 'Where is my order?',
  threadId: 'thread-1',
  model: 'openai/gpt-5.4',
});

const usage = { inputTokens: 100, outputTokens: 50, totalTokens: 150, cost: 0.01, duration: 500 };

const completed = (runId: string): RunResult => ({
  runId,
  agentId: 'agent-1',
  threadId: 'thread-1',
  output: 'On its way',
  toolCalls: [{ id: 'call-1', name: 'track', arguments: {} }],
  usage,
  modelUsed: 'openai/gpt-5.4',
  messages: [],
  trace: { traceId: `trace-${runId}`, spans: [] },
});

const span = (id: string, overrides: Partial<Span> = {}): Span => ({
  id,
  traceId: 'trace-1',
  name: id,
  kind: 'internal',
  status: 'ok',
  startTime: 0,
  endTime: 100,
  duration: 100,
  attributes: {},
  ...overrides,
});

describe('LangfuseExporter', () => {
  it('sends a run as a trace, with its output and usage once it is done', async () => {
    const exporter = await langfuse();
    const observer = exporter.observer();

    observer.onRunStart?.(start('run-1'));
    observer.onSpan?.(span('lookup', { attributes: { output: 'found' } }), {
      runId: 'run-1',
    } as never);
    observer.onRunComplete?.(completed('run-1'));

    const objects = await received(exporter);
    expect(requests[0]).toMatchObject({
      url: 'http://langfuse.test/api/public/ingestion',
      authorization: `Basic ${Buffer.from('pk-test:sk-test').toString('base64')}`,
    });
    expect(objects['trace run-1']).toMatchObject({
      name: 'support',
      input: 'Where is my order?',
      output: 'On its way',
      sessionId: 'thread-1',
      metadata: { agentId: 'agent-1', model: 'openai/gpt-5.4', usage, toolCallCount: 1 },
      tags: ['cogitator', 'support'],
    });
    expect(objects.lookup).toMatchObject({
      type: 'span',
      traceId: 'run-1',
      metadata: { output: 'found' },
      output: 'found',
      endTime: expect.any(String),
    });
  });

  it('marks a failed run, with what it spent, and ends only its own open work as an error', async () => {
    const exporter = await langfuse();
    const observer = exporter.observer();
    for (const runId of ['run-1', 'run-2']) {
      observer.onRunStart?.(start(runId));
      exporter.onToolCall(runId, { id: `call ${runId}`, name: runId, arguments: { q: 1 } });
      exporter.onLLMCall({ runId, model: `model ${runId}`, messages: [] });
    }

    observer.onRunError?.(new TypeError('model unavailable'), 'run-1', usage);

    const objects = await received(exporter);
    const error = { name: 'TypeError', message: 'model unavailable' };
    expect(objects['trace run-1']).toMatchObject({
      output: { error },
      metadata: { status: 'error', error, usage },
    });
    const failed = { level: 'ERROR', statusMessage: 'model unavailable' };
    expect(objects['run-error']).toMatchObject({ ...failed, traceId: 'run-1' });
    expect(objects['tool:run-1']).toMatchObject({ ...failed, input: { q: 1 } });
    expect(objects['tool:run-2']).not.toHaveProperty('level');
    const generations = requests
      .flatMap(({ batch }) => batch)
      .filter((event) => event.type === 'generation' && event.level === 'ERROR');
    expect(generations.map((event) => event.traceId)).toEqual(['run-1']);
  });

  it.each<[string, (exporter: LangfuseExporter) => void]>([
    ['finished', (exporter) => exporter.onRunComplete(completed('run-1'))],
    ['failed', (exporter) => exporter.onRunError(new Error('model unavailable'), 'run-1')],
  ])('forgets a %s run: what comes late for it is not sent', async (_how, end) => {
    const exporter = await langfuse();
    exporter.onRunStart(start('run-1'));
    exporter.onSpanStart('run-1', span('open'));
    exporter.onToolCall('run-1', { id: 'call-1', name: 'track', arguments: {} });
    const generationId = exporter.onLLMCall({ runId: 'run-1', model: 'm', messages: [] });
    end(exporter);
    await exporter.flush();
    const sent = requests.length;

    exporter.onSpanEnd(span('open'));
    exporter.onSpanStart('run-1', span('late'));
    exporter.onToolResult('run-1', { callId: 'call-1', name: 'track', result: 1 });
    exporter.onToolCall('run-1', { id: 'call-2', name: 'track', arguments: {} });
    exporter.onLLMResponse({ generationId, output: 'late' });
    expect(exporter.onLLMCall({ runId: 'run-1', model: 'm', messages: [] })).toBe('');
    exporter.onRunComplete(completed('run-1'));
    exporter.onRunError(new Error('late'), 'run-1');
    await exporter.flush();

    expect(requests).toHaveLength(sent);
  });

  it('nests spans and model calls under the span they belong to while it is open', async () => {
    const exporter = await langfuse();
    exporter.onRunStart(start('run-1'));
    exporter.onSpanStart('run-1', span('parent'));
    exporter.onSpanStart('run-1', span('child', { parentId: 'parent' }));
    exporter.onLLMCall({ runId: 'run-1', spanId: 'parent', model: 'm', messages: [] });

    const { parent, child, 'llm-call': call } = await received(exporter);

    expect(child.parentObservationId).toBe(parent.id);
    expect(call.parentObservationId).toBe(parent.id);
  });

  it('sends finished spans with their own times, nested though children come first', async () => {
    const exporter = await langfuse();
    const observer = exporter.observer();
    observer.onRunStart?.(start('run-1'));
    const failed = { status: 'error', attributes: { 'tool.error': 'no such file' } } as const;
    for (const one of [
      span('read', { parentId: 'run', startTime: 1000, endTime: 4000, ...failed }),
      span('run', { name: 'agent.run', parentId: 'tool of another run' }),
    ]) {
      observer.onSpan?.(one, { runId: 'run-1' } as never);
    }

    const { read, 'agent.run': run } = await received(exporter);

    expect(read).toMatchObject({
      startTime: new Date(1000).toISOString(),
      endTime: new Date(4000).toISOString(),
      parentObservationId: run.id,
      level: 'ERROR',
      statusMessage: 'no such file',
    });
    expect(run).not.toHaveProperty('parentObservationId');
    expect(run).not.toHaveProperty('level');
  });

  it('says what kind of failure it was when the span carries no text of it', async () => {
    const exporter = await langfuse();
    const observer = exporter.observer();
    observer.onRunStart?.(start('run-1'));
    const attributes = { 'error.type': 'tool_error' };
    observer.onSpan?.(span('read', { status: 'error', attributes }), { runId: 'run-1' } as never);

    const { read } = await received(exporter);

    expect(read).toMatchObject({ level: 'ERROR', statusMessage: 'tool_error' });
  });

  it('sends a model call with its settings, its answer and the tokens it used', async () => {
    const exporter = await langfuse();
    exporter.onRunStart(start('run-1'));
    const messages = [{ role: 'user' as const, content: 'Hello' }];

    const generationId = exporter.onLLMCall({
      runId: 'run-1',
      model: 'gpt-5.4',
      messages,
      temperature: 0,
      maxTokens: 1000,
    });
    exporter.onLLMResponse({ generationId, output: 'Hi', inputTokens: 10, outputTokens: 20 });

    expect((await received(exporter))['llm-call']).toMatchObject({
      type: 'generation',
      model: 'gpt-5.4',
      input: messages,
      modelParameters: { temperature: 0, maxTokens: 1000 },
      output: 'Hi',
      usage: { input: 10, output: 20, total: 30 },
    });
  });

  it('sends a tool call with its arguments and its result', async () => {
    const exporter = await langfuse();
    exporter.onRunStart(start('run-1'));

    exporter.onToolCall('run-1', { id: 'call-1', name: 'track', arguments: { order: 7 } });
    exporter.onToolResult('run-1', { callId: 'call-1', name: 'track', result: { days: 2 } });

    expect((await received(exporter))['tool:track']).toMatchObject({
      input: { order: 7 },
      metadata: { toolCallId: 'call-1' },
      output: { days: 2 },
    });
  });

  it('has sent what is queued once the observer is closed', async () => {
    const observer = (await langfuse()).observer();
    observer.onRunStart?.(start('run-1'));
    expect(requests).toEqual([]);

    await observer.close?.();

    expect(requests.flatMap(({ batch }) => batch)).toHaveLength(1);
  });

  it.each([{}, { enabled: false }])('sends nothing unless enabled: %o', async (options) => {
    const exporter = await langfuse(options);
    exporter.onRunStart(start('run-1'));
    exporter.onRunComplete(completed('run-1'));

    await exporter.flush();
    await exporter.shutdown();

    expect(requests).toEqual([]);
  });
});
