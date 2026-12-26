import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  WorkflowTracer,
  getGlobalTracer,
  WorkflowMetricsCollector,
  getGlobalMetrics,
  ConsoleSpanExporter,
  OTLPSpanExporter,
  ZipkinSpanExporter,
  CompositeSpanExporter,
  createSpanExporter,
} from '../index';
import {
  workflowSpanAttributes,
  nodeSpanAttributes,
  llmSpanAttributes,
  toolSpanAttributes,
  errorSpanAttributes,
  retrySpanAttributes,
} from '../observability/span-attributes';
import type { SpanExporterInstance } from '../index';
import type { TracingConfig, WorkflowSpan } from '@cogitator-ai/types';

const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);

const span = (overrides: Partial<WorkflowSpan> = {}): WorkflowSpan => ({
  traceId: TRACE,
  spanId: SPAN,
  name: 'step',
  kind: 'internal',
  startTime: 1000,
  endTime: 2000,
  attributes: {},
  events: [],
  links: [],
  status: 'ok',
  ...overrides,
});

type Fetch = (url: string, init: RequestInit) => Promise<Pick<Response, 'ok'>>;
const fetchMock = vi.fn<Fetch>();
const sent = (call = 0): unknown => JSON.parse(String(fetchMock.mock.calls[call][1].body));

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('WorkflowTracer', () => {
  /** Exports to `fetch` in the Zipkin format, which keeps names, parents and tags as they are. */
  const tracing = (config: Partial<TracingConfig> = {}) =>
    new WorkflowTracer({ exporter: 'zipkin', ...config });
  const exported = async (tracer: WorkflowTracer) => {
    await tracer.flush();
    return fetchMock.mock.calls.flatMap(
      (_call, i) => sent(i) as { id: string; name: string; tags: Record<string, string> }[]
    );
  };

  it('nests the spans of a run and names them after what they cover', async () => {
    const tracer = tracing({ serviceName: 'shop', attributes: { region: 'eu' } });
    const run = tracer.startWorkflowSpan('orders', 'wf-1', 'run-1', { tier: 'gold' });
    const node = tracer.startNodeSpan('charge', 'function', { attempt: 1 });
    const tool = tracer.startToolSpan('stripe', { mode: 'test' });
    const custom = tracer.startSpan('parse', 'server', { size: 2 });
    const inner = tracer.startSpan('inner');
    for (const scope of [inner, custom, tool, node, run]) scope.end();

    expect(inner.span.parentSpanId).toBe(custom.span.spanId);
    expect(run.span).toMatchObject({
      name: 'workflow:orders',
      parentSpanId: undefined,
      attributes: {
        'service.name': 'shop',
        'service.version': '1.0.0',
        'workflow.name': 'orders',
        'workflow.id': 'wf-1',
        'workflow.run.id': 'run-1',
        region: 'eu',
        tier: 'gold',
      },
    });
    expect(node.span).toMatchObject({
      name: 'node:charge',
      kind: 'internal',
      parentSpanId: run.span.spanId,
      attributes: { 'node.name': 'charge', 'node.type': 'function', attempt: 1 },
    });
    expect(tool.span).toMatchObject({
      name: 'tool:stripe',
      kind: 'client',
      parentSpanId: node.span.spanId,
      attributes: { 'tool.name': 'stripe', mode: 'test' },
    });
    expect(custom.span).toMatchObject({
      name: 'parse',
      kind: 'server',
      parentSpanId: tool.span.spanId,
      attributes: { size: 2 },
    });
    expect(run.span.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(run.span.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set([node, tool, custom].map((scope) => scope.span.traceId))).toEqual(
      new Set([run.span.traceId])
    );
    expect(tracer.getCurrentSpan()).toBeUndefined();
    expect((await exported(tracer)).map((s) => s.name)).toEqual([
      'inner',
      'parse',
      'tool:stripe',
      'node:charge',
      'workflow:orders',
    ]);
  });

  it('records what a span is told: attributes, events, links, its end', () => {
    const tracer = tracing();
    const scope = tracer.startSpan('s', 'internal', { existing: true });
    const link = { traceId: TRACE, spanId: SPAN, attributes: { rel: 'caused-by' } };
    scope.setAttribute('a', 1);
    scope.setAttributes({ b: 2 });
    scope.addEvent('checkpoint', { step: 3 });
    tracer.addLink(scope.span, link);
    expect(scope.span.endTime).toBeUndefined();
    scope.end('ok', 'done');

    expect(scope.span).toMatchObject({
      attributes: { existing: true, a: 1, b: 2 },
      events: [{ name: 'checkpoint', attributes: { step: 3 }, timestamp: expect.any(Number) }],
      links: [link],
      status: 'ok',
      statusMessage: 'done',
      endTime: expect.any(Number),
    });
  });

  it('trace() ends its span either way and passes the result or the error on', async () => {
    const tracer = tracing();
    await expect(tracer.trace('good', async () => 42)).resolves.toBe(42);
    await expect(
      tracer.trace('bad', async () => {
        throw new TypeError('boom');
      })
    ).rejects.toThrow('boom');

    expect(tracer.getCurrentSpan()).toBeUndefined();
    const [good, bad] = await exported(tracer);
    expect(good.tags).toEqual({});
    expect(bad).toMatchObject({
      name: 'bad',
      tags: { error: 'true', 'error.message': 'boom' },
      annotations: [{ value: 'exception' }],
    });
  });

  it('keeps branches that run at once under the span they started from', async () => {
    const tracer = tracing();
    const run = tracer.startWorkflowSpan('wf', 'id', 'run');
    const branch = (name: string) =>
      tracer.runInContext(async () => {
        const node = tracer.startNodeSpan(name, 'function');
        await Promise.resolve();
        const tool = tracer.startToolSpan(name);
        await Promise.resolve();
        tool.end();
        node.end();
        return { node: node.span, tool: tool.span };
      });

    for (const { node, tool } of await Promise.all([branch('a'), branch('b')])) {
      expect(node.parentSpanId).toBe(run.span.spanId);
      expect(tool.parentSpanId).toBe(node.spanId);
    }
  });

  describe('trace context headers', () => {
    it('continues the trace of the caller and passes it on', () => {
      const tracer = tracing();
      const incoming = { traceparent: `00-${TRACE}-${SPAN}-01`, tracestate: 'vendor=value' };
      tracer.setContextFromHeaders(incoming);
      tracer.setContextFromHeaders({});
      expect(tracer.getContextHeaders()).toEqual(incoming);

      const run = tracer.startWorkflowSpan('wf', 'id', 'run');
      expect(run.span).toMatchObject({ traceId: TRACE, parentSpanId: SPAN });
      expect(tracer.getContextHeaders()).toEqual({
        traceparent: `00-${TRACE}-${run.span.spanId}-01`,
        tracestate: 'vendor=value',
      });
    });

    it('records nothing of a trace its caller did not sample, and says so', async () => {
      const tracer = tracing();
      tracer.setContextFromHeaders({ traceparent: `00-${TRACE}-${SPAN}-00` });
      const run = tracer.startWorkflowSpan('wf', 'id', 'run');
      const node = tracer.startNodeSpan('n', 'function');
      expect(tracer.getContextHeaders().traceparent).toBe(`00-${TRACE}-${node.span.spanId}-00`);
      node.end();
      run.end();

      expect(await exported(tracer)).toEqual([]);
    });

    it.each([
      'invalid',
      `ff-${TRACE}-${SPAN}-01`,
      `0-${TRACE}-${SPAN}-01`,
      `00-${'0'.repeat(32)}-${SPAN}-01`,
      `00-${TRACE}-${'0'.repeat(16)}-01`,
      `00-${TRACE.slice(1)}-${SPAN}-01`,
      `00-${TRACE}-${SPAN.slice(1)}-01`,
      `00-${TRACE.toUpperCase()}-${SPAN}-01`,
      `00-${TRACE}-${'x'.repeat(16)}-01`,
      `00-${TRACE}-${SPAN}-01-more`,
    ])('ignores the traceparent %s', (traceparent) => {
      const tracer = tracing();
      tracer.setContextFromHeaders({ traceparent, tracestate: 'k=v' });
      expect(tracer.getTraceContext()).toBeNull();
      expect(tracer.getContextHeaders()).toEqual({});
    });

    it('carries baggage in and out, encoded, next to its own', () => {
      const tracer = tracing({ propagateContext: false });
      tracer.setContextFromHeaders({
        traceparent: `00-${TRACE}-${SPAN}-01`,
        baggage: 'user = J%C3%BCrgen%2C%20K, broken, empty=, a=b=c, bad=100%',
      });
      tracer.setBaggage('tenant', 'x,y');

      expect(tracer.getBaggage('user')).toBe('Jürgen, K');
      expect(tracer.getBaggage('a')).toBe('b=c');
      expect(tracer.getBaggage('bad')).toBe('100%');
      expect(tracer.getContextHeaders()).toEqual({
        baggage: 'user=J%C3%BCrgen%2C%20K,a=b%3Dc,bad=100%25,tenant=x%2Cy',
      });
    });
  });

  it.each([
    ['disabled', { enabled: false }, false],
    ['with a rate of 0', { sampleRate: 0 }, false],
    ['by default', {}, true],
  ])('samples runs when %s', async (_name, config, sampled) => {
    const tracer = tracing(config);
    const run = tracer.startWorkflowSpan('wf', 'id', 'run');
    run.end();

    expect(tracer.isSampled()).toBe(sampled);
    expect(await exported(tracer)).toHaveLength(sampled ? 1 : 0);
  });

  it('samples the share of runs its rate asks for', () => {
    const tracer = tracing({ sampleRate: 0.25 });
    const random = vi.spyOn(Math, 'random');
    const sampled = (value: number) => {
      random.mockReturnValueOnce(value);
      const scope = tracer.startWorkflowSpan('wf', 'id', 'run');
      scope.end();
      return scope.sampled;
    };
    expect([0.24, 0.25].map(sampled)).toEqual([true, false]);
  });

  it('exports a span once, also when it shuts down', async () => {
    const tracer = tracing({ exporter: 'otlp', exporterEndpoint: 'http://otel/v1/traces' });
    tracer.startSpan('s').end();
    await tracer.flush();
    expect(fetchMock).not.toHaveBeenCalled();
    await tracer.shutdown();
    await tracer.shutdown();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('http://otel/v1/traces');
  });
});

describe('WorkflowMetricsCollector', () => {
  let metrics: WorkflowMetricsCollector;

  beforeEach(() => {
    metrics = new WorkflowMetricsCollector({ prefix: 'test' });
  });

  it('sums up the runs of a workflow by outcome and duration', () => {
    const run = (duration: number, status: 'success' | 'failure' | 'cancelled') => {
      metrics.recordWorkflowStart('wf');
      metrics.recordWorkflowComplete('wf', duration, status);
    };
    for (let i = 1; i <= 97; i++) run(i, 'success');
    run(98, 'failure');
    run(99, 'failure');
    run(200, 'cancelled');
    metrics.recordWorkflowStart('other');
    metrics.recordWorkflowComplete('other', 5000, 'failure');

    expect(metrics.getWorkflowMetrics('wf')).toMatchObject({
      workflowName: 'wf',
      executionCount: 100,
      successCount: 97,
      failureCount: 2,
      cancelledCount: 1,
      latency: { avg: 51.5, p50: 50, p90: 90, p99: 99, min: 1, max: 200 },
    });
    expect(metrics.getWorkflowNames()).toEqual(['wf', 'other']);
  });

  it('keeps percentiles over the last 1000 runs and nodes', () => {
    for (let i = 0; i < 1001; i++) {
      metrics.recordNodeExecution('wf', 'n', 'function', i === 0 ? 9999 : 1, true);
      metrics.recordWorkflowComplete('wf', i === 0 ? 9999 : 1, 'success');
    }
    const summary = metrics.getWorkflowMetrics('wf');
    expect(summary?.latency.max).toBe(1);
    expect(summary?.nodeMetrics.get('n')).toMatchObject({ executionCount: 1001, maxDuration: 1 });
  });

  it('sums up nodes, tokens and cost', () => {
    metrics.recordNodeExecution('wf', 'parse', 'function', 70, true, 1);
    metrics.recordNodeExecution('wf', 'parse', 'function', 50, true);
    metrics.recordNodeExecution('wf', 'parse', 'function', 0, false, 2);
    metrics.recordTokenUsage('wf', 100, 50);
    metrics.recordTokenUsage('wf', 200, 100);
    metrics.recordCost('wf', 0.5);
    metrics.recordCost('wf', 0.25);
    expect(metrics.getWorkflowMetrics('wf')).toBeNull();
    metrics.recordWorkflowComplete('wf', 120, 'success');

    const summary = metrics.getWorkflowMetrics('wf');
    expect(summary?.nodeMetrics.get('parse')).toEqual({
      executionCount: 3,
      successCount: 2,
      failureCount: 1,
      retryCount: 3,
      avgDuration: 40,
      p50Duration: 50,
      p95Duration: 70,
      p99Duration: 70,
      minDuration: 0,
      maxDuration: 70,
    });
    expect(summary?.tokenUsage).toEqual({ input: 300, output: 150, total: 450 });
    expect(summary?.totalCost).toBe(0.75);
  });

  it('writes the Prometheus text format, buckets cumulative and labels escaped', () => {
    metrics = new WorkflowMetricsCollector({
      prefix: 'test',
      labels: { env: 'a"b\\c\nd' },
      latencyBuckets: [10, 100],
      tokenBuckets: [1000],
      costBuckets: [1],
    });
    metrics.recordWorkflowStart('wf');
    metrics.recordWorkflowStart('wf', { tenant: 'x' });
    metrics.recordWorkflowStart('busy');
    metrics.recordWorkflowComplete('wf', 5, 'success');
    metrics.recordWorkflowComplete('wf', 100, 'success');
    metrics.recordWorkflowComplete('wf', 101, 'success');
    metrics.recordTokenUsage('wf', 900, 101);
    metrics.recordCost('wf', 0.5);

    const env = 'env="a\\"b\\\\c\\nd"';
    expect(metrics.toPrometheusFormat().split('\n')).toEqual([
      '# TYPE test_executions_total counter',
      `test_executions_total{${env},workflow="wf"} 1`,
      `test_executions_total{${env},workflow="wf",tenant="x"} 1`,
      `test_executions_total{${env},workflow="busy"} 1`,
      '# TYPE test_executions_success_total counter',
      `test_executions_success_total{${env},workflow="wf"} 3`,
      '# TYPE test_active_workflows gauge',
      `test_active_workflows{${env},workflow="wf"} 0`,
      `test_active_workflows{${env},workflow="busy"} 1`,
      '# TYPE test_execution_duration_ms histogram',
      `test_execution_duration_ms_bucket{${env},workflow="wf",le="10"} 1`,
      `test_execution_duration_ms_bucket{${env},workflow="wf",le="100"} 2`,
      `test_execution_duration_ms_bucket{${env},workflow="wf",le="+Inf"} 3`,
      `test_execution_duration_ms_sum{${env},workflow="wf"} 206`,
      `test_execution_duration_ms_count{${env},workflow="wf"} 3`,
      '# TYPE test_tokens_total histogram',
      `test_tokens_total_bucket{${env},workflow="wf",le="1000"} 0`,
      `test_tokens_total_bucket{${env},workflow="wf",le="+Inf"} 1`,
      `test_tokens_total_sum{${env},workflow="wf"} 1001`,
      `test_tokens_total_count{${env},workflow="wf"} 1`,
      '# TYPE test_cost_usd histogram',
      `test_cost_usd_bucket{${env},workflow="wf",le="1"} 1`,
      `test_cost_usd_bucket{${env},workflow="wf",le="+Inf"} 1`,
      `test_cost_usd_sum{${env},workflow="wf"} 0.5`,
      `test_cost_usd_count{${env},workflow="wf"} 1`,
    ]);
  });

  it('counts a run whatever labels it has, and keeps commas and colons in their values', () => {
    metrics.recordWorkflowStart('sync: a,b=c');
    metrics.recordWorkflowStart('sync: a,b=c', { tenant: 'x' });
    metrics.recordWorkflowComplete('sync: a,b=c', 5, 'success', { tenant: 'x' });

    expect(metrics.getWorkflowMetrics('sync: a,b=c')).toMatchObject({
      executionCount: 2,
      successCount: 1,
    });
    expect(metrics.getWorkflowNames()).toEqual(['sync: a,b=c']);
    expect(metrics.toPrometheusFormat().split('\n')).toContain(
      'test_execution_duration_ms_count{workflow="sync: a,b=c"} 1'
    );
  });

  it.each(['disabled', 'reset'])('holds nothing when it is %s', (how) => {
    metrics = new WorkflowMetricsCollector({ enabled: how !== 'disabled' });
    metrics.recordWorkflowStart('wf');
    metrics.recordNodeExecution('wf', 'n', 'function', 1, true);
    metrics.recordTokenUsage('wf', 1, 1);
    metrics.recordCost('wf', 1);
    metrics.recordWorkflowComplete('wf', 1, 'success');
    if (how === 'reset') metrics.reset();

    expect(metrics.toPrometheusFormat()).toBe('');
    expect(metrics.getWorkflowNames()).toEqual([]);
    expect(metrics.getWorkflowMetrics('wf')).toBeNull();
  });
});

describe('OTLPSpanExporter', () => {
  const exporters: SpanExporterInstance[] = [];
  const otlp = (config: ConstructorParameters<typeof OTLPSpanExporter>[0] = {}) => {
    const exporter = new OTLPSpanExporter({ batchSize: 1, flushInterval: 5000, ...config });
    exporters.push(exporter);
    return exporter;
  };
  const names = (call: number) =>
    (
      sent(call) as { resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[] }
    ).resourceSpans[0].scopeSpans[0].spans.map((s) => s.name);

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    for (const exporter of exporters.splice(0)) await exporter.shutdown();
    vi.useRealTimers();
  });

  it('sends the status of a span as its OTLP code', async () => {
    const statuses = ['unset', 'ok', 'error'] as const;
    await otlp({ endpoint: 'http://test/', batchSize: 3 }).export(
      statuses.map((status) => span({ status }))
    );
    expect(sent()).toMatchObject({
      resourceSpans: [
        {
          scopeSpans: [
            { spans: [{ status: { code: 0 } }, { status: { code: 1 } }, { status: { code: 2 } }] },
          ],
        },
      ],
    });
  });

  it('sends spans as OTLP JSON with its headers', async () => {
    await otlp({
      endpoint: 'http://test/v1/traces',
      headers: { Authorization: 'Bearer t' },
    }).export([
      span({
        kind: 'client',
        parentSpanId: 'c'.repeat(16),
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_000_005,
        attributes: { str: 'x', int: 42, float: 0.5, flag: true, list: [1, 'a'], obj: { a: 1 } },
        events: [
          { name: 'ev', timestamp: 1_700_000_000_001, attributes: { n: 1 } },
          { name: 'bare', timestamp: 1_700_000_000_002 },
        ],
        links: [
          { traceId: TRACE, spanId: SPAN, attributes: { r: 'l' } },
          { traceId: TRACE, spanId: SPAN },
        ],
        status: 'error',
        statusMessage: 'broken',
      }),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://test/v1/traces');
    expect(init).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
    });
    expect(sent()).toEqual({
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              scope: { name: '@cogitator-ai/workflows', version: '1.0.0' },
              spans: [
                {
                  traceId: TRACE,
                  spanId: SPAN,
                  parentSpanId: 'c'.repeat(16),
                  name: 'step',
                  kind: 3,
                  startTimeUnixNano: '1700000000000000000',
                  endTimeUnixNano: '1700000000005000000',
                  attributes: [
                    { key: 'str', value: { stringValue: 'x' } },
                    { key: 'int', value: { intValue: '42' } },
                    { key: 'float', value: { doubleValue: 0.5 } },
                    { key: 'flag', value: { boolValue: true } },
                    {
                      key: 'list',
                      value: { arrayValue: { values: [{ intValue: '1' }, { stringValue: 'a' }] } },
                    },
                    { key: 'obj', value: { stringValue: '{"a":1}' } },
                  ],
                  events: [
                    {
                      name: 'ev',
                      timeUnixNano: '1700000000001000000',
                      attributes: [{ key: 'n', value: { intValue: '1' } }],
                    },
                    { name: 'bare', timeUnixNano: '1700000000002000000', attributes: [] },
                  ],
                  links: [
                    {
                      traceId: TRACE,
                      spanId: SPAN,
                      attributes: [{ key: 'r', value: { stringValue: 'l' } }],
                    },
                    { traceId: TRACE, spanId: SPAN, attributes: [] },
                  ],
                  status: { code: 2, message: 'broken' },
                },
              ],
            },
          ],
        },
      ],
    });
  });

  it('collects spans until a batch is full, its interval passes or it shuts down', async () => {
    const exporter = otlp({ batchSize: 2 });
    await exporter.export([span({ name: 'a' })]);
    expect(fetchMock).not.toHaveBeenCalled();
    await exporter.export([span({ name: 'b' }), span({ name: 'c' })]);
    expect(names(0)).toEqual(['a', 'b']);

    await vi.advanceTimersByTimeAsync(5000);
    expect(names(1)).toEqual(['c']);

    await exporter.export([span({ name: 'd' })]);
    await exporter.shutdown();
    expect(names(2)).toEqual(['d']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['the network fails', () => Promise.reject(new Error('network'))],
    ['the collector refuses them', () => Promise.resolve({ ok: false })],
  ])(
    'sends spans again, first in line, when %s, and drops them in the end',
    async (_name, fail) => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      fetchMock.mockImplementation(fail);
      const exporter = otlp({ maxRetries: 2, batchSize: 2 });
      await exporter.export([span({ name: 'a' }), span({ name: 'b' })]);
      await exporter.export([span({ name: 'c' })]);
      await vi.advanceTimersByTimeAsync(5000);

      expect([0, 1, 2].map(names)).toEqual([
        ['a', 'b'],
        ['a', 'b'],
        ['a', 'b'],
      ]);
      expect(errors.mock.calls.at(-1)?.[0]).toContain('dropping 2 span(s)');

      fetchMock.mockResolvedValue({ ok: true });
      await vi.advanceTimersByTimeAsync(5000);
      expect(names(3)).toEqual(['c']);
    }
  );

  it('starts the count of failures over after a success', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exporter = otlp({ maxRetries: 1 });
    for (const name of ['a', 'b']) {
      fetchMock.mockRejectedValueOnce(new Error('network'));
      await exporter.export([span({ name })]);
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect([0, 1, 2, 3].map(names)).toEqual([['a'], ['a'], ['b'], ['b']]);
  });
});

describe('ZipkinSpanExporter', () => {
  it('sends spans as Zipkin v2 JSON', async () => {
    await new ZipkinSpanExporter({
      endpoint: 'http://zipkin/api/v2/spans',
      headers: { 'X-Key': 'k' },
      serviceName: 'shop',
    }).export([
      span({
        kind: 'client',
        parentSpanId: 'c'.repeat(16),
        attributes: { n: 1 },
        events: [{ name: 'ev', timestamp: 1500 }],
        status: 'error',
        statusMessage: 'broken',
      }),
      span({ endTime: undefined }),
    ]);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://zipkin/api/v2/spans');
    expect(init).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Key': 'k' },
    });
    const common = { traceId: TRACE, id: SPAN, name: 'step', timestamp: 1_000_000 };
    expect(sent()).toEqual([
      {
        ...common,
        parentId: 'c'.repeat(16),
        kind: 'CLIENT',
        duration: 1_000_000,
        localEndpoint: { serviceName: 'shop' },
        tags: { n: '1', error: 'true', 'error.message': 'broken' },
        annotations: [{ timestamp: 1_500_000, value: 'ev' }],
      },
      { ...common, localEndpoint: { serviceName: 'shop' }, tags: {}, annotations: [] },
    ]);
  });

  it('does not fail the run when the collector cannot be reached', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchMock.mockRejectedValueOnce(new Error('network'));
    await new ZipkinSpanExporter({}).export([span()]);
    expect(errors).toHaveBeenCalledTimes(1);
  });
});

describe('ConsoleSpanExporter', () => {
  it('prints a line per span, and its details when verbose', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await new ConsoleSpanExporter().export([
      span(),
      span({ name: 'child', parentSpanId: SPAN, status: 'error', endTime: undefined }),
    ]);
    expect(log.mock.calls.flat()).toEqual([
      '[aaaaaaaa] ✓ step (1000ms)',
      '  └─[aaaaaaaa] ✗ child (ongoing)',
    ]);

    log.mockClear();
    await new ConsoleSpanExporter(true).export([
      span({ statusMessage: 'oops', events: [{ name: 'evt', timestamp: 1500 }] }),
    ]);
    expect(log).toHaveBeenCalledWith('  Events:', 'evt');
    expect(log).toHaveBeenCalledWith('  Message:', 'oops');
  });
});

describe('CompositeSpanExporter', () => {
  it('reaches every exporter even when one fails', async () => {
    const failing: SpanExporterInstance = {
      export: () => Promise.reject(new Error('fail')),
      shutdown: () => Promise.reject(new Error('fail')),
    };
    const reached: string[] = [];
    const working: SpanExporterInstance = {
      export: async (spans) => void reached.push(...spans.map((s) => s.name)),
      shutdown: async () => void reached.push('shutdown'),
    };
    const composite = new CompositeSpanExporter([failing, working]);

    await composite.export([span()]);
    await composite.shutdown();
    expect(reached).toEqual(['step', 'shutdown']);
  });
});

describe('createSpanExporter', () => {
  it.each([
    ['otlp', 'http://localhost:4318/v1/traces'],
    ['jaeger', 'http://localhost:4318/v1/traces'],
    ['zipkin', 'http://localhost:9411/api/v2/spans'],
  ] as const)('sends %s spans to %s unless told otherwise', async (type, url) => {
    for (const endpoint of [undefined, 'http://custom/']) {
      const exporter = createSpanExporter({ type, endpoint, headers: { 'X-Key': 'k' } });
      await exporter.export([span()]);
      await exporter.shutdown();
    }
    expect(fetchMock.mock.calls.map(([to]) => to)).toEqual([url, 'http://custom/']);
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ 'X-Key': 'k' });
  });

  it('prints console spans and drops noop spans', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await createSpanExporter({ type: 'noop' }).export([span()]);
    expect(log).not.toHaveBeenCalled();
    await createSpanExporter({ type: 'console' }).export([span()]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it('the global tracer and metrics record nothing until they are replaced', () => {
  expect(getGlobalTracer().isSampled()).toBe(false);
  expect(getGlobalMetrics().isEnabled()).toBe(false);
});

it('the attribute helpers use the published attribute names', () => {
  const extra = { custom: true };
  expect(workflowSpanAttributes('wf', 'id', 'run', extra)).toEqual({
    'workflow.name': 'wf',
    'workflow.id': 'id',
    'workflow.run.id': 'run',
    custom: true,
  });
  expect(nodeSpanAttributes('parser', 'function', 0)).toEqual({
    'node.name': 'parser',
    'node.type': 'function',
    'node.index': 0,
  });
  const llm = {
    'llm.system': 'openai',
    'llm.request.model': 'gpt',
    'llm.usage.input_tokens': 100,
    'llm.usage.output_tokens': 50,
    'llm.usage.total_tokens': 150,
  };
  expect(llmSpanAttributes('openai', 'gpt', 100, 50)).toStrictEqual(llm);
  expect(llmSpanAttributes('openai', 'gpt', 100, 50, 0)).toEqual({ ...llm, 'llm.usage.cost': 0 });
  expect(toolSpanAttributes('search', true, 250)).toEqual({
    'tool.name': 'search',
    'tool.success': true,
    'tool.duration_ms': 250,
  });
  const error = new TypeError('bad input');
  expect(errorSpanAttributes(error)).toEqual({
    'error.type': 'TypeError',
    'error.message': 'bad input',
    'error.stack': error.stack,
  });
  expect(retrySpanAttributes(2, 5, 1000)).toEqual({
    'retry.attempt': 2,
    'retry.max': 5,
    'retry.delay_ms': 1000,
  });
});
