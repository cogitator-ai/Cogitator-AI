import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Span } from '@cogitator-ai/types';
import { OTLPExporter, type OTLPExporterConfig } from '../observability/opentelemetry';

type Sent = Record<string, unknown> & {
  attributes: Array<{ key: string; value: unknown }>;
};

/** A collector: what it was sent, and what it does with the next request */
const collector = {
  requests: [] as Array<{ url: string; init: RequestInit; spans: Sent[] }>,
  respond: (): Response | Promise<Response> => new Response(null, { status: 200 }),
};
const errors: string[] = [];

beforeEach(() => {
  collector.requests = [];
  collector.respond = () => new Response(null, { status: 200 });
  errors.length = 0;
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    errors.push(args.map(String).join(' '));
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { resourceSpans } = JSON.parse(String(init.body)) as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: Sent[] }> }>;
    };
    collector.requests.push({ url, init, spans: resourceSpans[0].scopeSpans[0].spans });
    return collector.respond();
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const exporterOf = (config: Partial<OTLPExporterConfig> = {}) =>
  new OTLPExporter({ endpoint: 'http://collector/v1/traces', enabled: true, ...config });

function span(id: string, overrides: Partial<Span> = {}): Span {
  return {
    id,
    traceId: 'trace-1',
    name: `span-${id}`,
    kind: 'internal',
    status: 'ok',
    startTime: 1_700_000_000_123,
    endTime: 1_700_000_000_223,
    duration: 100,
    attributes: {},
    ...overrides,
  };
}

async function exported(...spans: Span[]): Promise<Sent[]> {
  const exporter = exporterOf();
  for (const one of spans) exporter.exportSpan('run-1', one);
  await exporter.flush();
  return collector.requests.flatMap((request) => request.spans);
}

const queue = (exporter: OTLPExporter, count: number, prefix: string) => {
  for (let i = 0; i < count; i++) exporter.exportSpan('run-1', span(`${prefix}${i}`));
};
const namesSent = () =>
  collector.requests.map(({ spans }) => spans.map((sent) => String(sent.name)));

describe('OTLPExporter', () => {
  it('sends OTLP hex ids and keeps parent links', async () => {
    const root = span('span_root123', { traceId: 'trace_AbC-xyz_12345678' });
    const child = span('span_child45', { traceId: root.traceId, parentId: root.id });

    const sent = await exported(root, child);

    expect(sent[0].traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(sent[0].spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(sent[1].traceId).toBe(sent[0].traceId);
    expect(sent[1].parentSpanId).toBe(sent[0].spanId);
    expect(sent[0]).not.toHaveProperty('parentSpanId');
  });

  it('keeps an id that is OTLP hex already, but not the all-zero one OTLP forbids', async () => {
    const [kept, zero] = await exported(
      span('0af7651916cd43dd', { traceId: '4bf92f3577b34da6a3ce929d0e0e4736' }),
      span('0'.repeat(16))
    );

    expect(kept).toMatchObject({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '0af7651916cd43dd',
    });
    expect(zero.spanId).toMatch(/^(?!0{16})[0-9a-f]{16}$/);
  });

  it('types attributes and keeps the Cogitator ids', async () => {
    const [sent] = await exported(
      span('span_1', {
        attributes: {
          tokens: 42,
          cost: 0.0125,
          cached: true,
          tool: 'search',
          args: { q: 'x' },
          tags: ['a', 1],
          none: null,
          missing: undefined,
        },
      })
    );

    expect(Object.fromEntries(sent.attributes.map(({ key, value }) => [key, value]))).toEqual({
      tokens: { intValue: '42' },
      cost: { doubleValue: 0.0125 },
      cached: { boolValue: true },
      tool: { stringValue: 'search' },
      args: { stringValue: '{"q":"x"}' },
      tags: { arrayValue: { values: [{ stringValue: 'a' }, { intValue: '1' }] } },
      'cogitator.run_id': { stringValue: 'run-1' },
      'cogitator.trace_id': { stringValue: 'trace-1' },
      'cogitator.span_id': { stringValue: 'span_1' },
      'cogitator.span_name': { stringValue: 'span-span_1' },
    });
    expect(sent).toMatchObject({
      startTimeUnixNano: '1700000000123000000',
      endTimeUnixNano: '1700000000223000000',
    });
  });

  it('uses the numbers OTLP has for kinds and statuses', async () => {
    const kinds = ['internal', 'server', 'client', 'producer', 'consumer'] as const;
    const statuses = ['unset', 'ok', 'error'] as const;

    const sent = await exported(
      ...kinds.map((kind) => span(kind, { kind })),
      ...statuses.map((status) => span(status, { status }))
    );

    expect(sent.slice(0, 5).map(({ kind }) => kind)).toEqual([1, 2, 3, 4, 5]);
    expect(sent.slice(5).map(({ status }) => status)).toEqual([
      { code: 0 },
      { code: 1 },
      { code: 2 },
    ]);
  });

  it('posts JSON with the headers and the service it was given', async () => {
    const exporter = exporterOf({
      headers: { authorization: 'Bearer collector' },
      serviceName: 'shop',
      serviceVersion: '3.1.0',
    });
    exporter.exportSpan('run-1', span('a'));
    await exporter.flush();

    const [{ url, init }] = collector.requests;
    expect(url).toBe('http://collector/v1/traces');
    expect(init).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: 'Bearer collector' },
    });
    expect(JSON.parse(String(init.body)).resourceSpans[0].resource.attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'shop' } },
      { key: 'service.version', value: { stringValue: '3.1.0' } },
    ]);
  });

  it.each([
    [200, false],
    [400, false],
    [401, false],
    [408, true],
    [429, true],
    [500, true],
    [503, true],
  ])('after a %i sends the batch again: %s', async (status, again) => {
    const exporter = exporterOf();
    collector.respond = () => new Response(null, { status });
    exporter.exportSpan('run-1', span('a'));
    await exporter.flush();
    expect(errors).toHaveLength(status === 200 ? 0 : 1);

    collector.respond = () => new Response(null, { status: 200 });
    await exporter.flush();
    await exporter.flush();

    expect(namesSent()).toEqual(again ? [['span-a'], ['span-a']] : [['span-a']]);
  });

  it('keeps the spans of a collector it cannot reach, without failing', async () => {
    const exporter = exporterOf();
    collector.respond = () => Promise.reject(new TypeError('fetch failed'));
    queue(exporter, 3, 'a');
    await exporter.flush();
    exporter.exportSpan('run-1', span('b'));

    collector.respond = () => new Response(null, { status: 200 });
    await exporter.flush();

    expect(namesSent()[1].sort()).toEqual(['span-a0', 'span-a1', 'span-a2', 'span-b']);
    expect(errors).toEqual(['OTLP export error: TypeError: fetch failed']);
  });

  it('holds 10 000 spans at most for a collector that stays away, dropping the oldest', async () => {
    const exporter = exporterOf();
    let refuse = () => {};
    collector.respond = () =>
      new Promise((_, reject) => {
        refuse = () => reject(new TypeError('fetch failed'));
      });
    queue(exporter, 99, 'old');
    const failing = exporter.flush();
    const refuseOld = refuse;
    queue(exporter, 9_950, 'new');
    refuseOld();
    await failing;

    collector.respond = () => new Response(null, { status: 200 });
    collector.requests = [];
    await exporter.flush();

    const [names] = namesSent();
    expect(names).toHaveLength(10_000);
    expect(names).not.toContain('span-old48');
    expect(names).toContain('span-old49');
    expect(names).toContain('span-new0');
  });

  it('sends every 5 seconds once started, and as soon as 100 spans wait', async () => {
    vi.useFakeTimers();
    const exporter = exporterOf();
    exporter.start();
    exporter.start();
    exporter.exportSpan('run-1', span('a'));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(namesSent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(namesSent()).toEqual([['span-a']]);

    queue(exporter, 99, 'b');
    expect(collector.requests).toHaveLength(1);
    exporter.exportSpan('run-1', span('last'));
    expect(collector.requests[1].spans).toHaveLength(100);

    exporter.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('asks a collector that failed again after 5 seconds, not with every span', async () => {
    vi.useFakeTimers();
    const exporter = exporterOf();
    collector.respond = () => new Response(null, { status: 503 });
    queue(exporter, 100, 'a');
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 50; i++) {
      queue(exporter, 1, `b${i}-`);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(collector.requests).toHaveLength(1);

    collector.respond = () => new Response(null, { status: 200 });
    await vi.advanceTimersByTimeAsync(5_000);
    queue(exporter, 1, 'c');
    expect(collector.requests).toHaveLength(2);
    expect(collector.requests[1].spans).toHaveLength(151);
  });

  it('gives a collector 10 seconds to answer', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await exported(span('a'));

    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(collector.requests[0].init.signal).toBe(timeout.mock.results[0].value);
  });

  it('exports an attribute JSON cannot hold', async () => {
    const loop: Record<string, unknown> = { n: 1n };
    loop.self = loop;

    const [sent] = await exported(span('a', { attributes: { loop, big: 2n } }));

    expect(sent.attributes.slice(0, 2)).toEqual([
      { key: 'loop', value: { stringValue: '{"n":"1","self":"[Circular]"}' } },
      { key: 'big', value: { stringValue: '2' } },
    ]);
  });

  it('closes once the batch under way and what came after it are sent', async () => {
    const exporter = exporterOf();
    let answerFirst = () => {};
    collector.respond = () =>
      new Promise((resolve) => {
        answerFirst = () => resolve(new Response(null, { status: 200 }));
      });
    queue(exporter, 100, 'a');
    queue(exporter, 1, 'b');
    let closed = false;
    const closing = Promise.resolve(exporter.observer().close?.()).then(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    expect(collector.requests).toHaveLength(1);

    collector.respond = () => new Response(null, { status: 200 });
    answerFirst();
    await closing;

    expect(namesSent()[1]).toEqual(['span-b0']);
  });

  it('as an observer sends what waits when the runtime closes, and nothing after', async () => {
    vi.useFakeTimers();
    const exporter = exporterOf();
    const observer = exporter.observer();
    exporter.start();
    observer.onSpan?.(span('a'), { runId: 'run-9' } as never);

    await observer.close?.();

    expect(collector.requests[0].spans[0].attributes).toContainEqual({
      key: 'cogitator.run_id',
      value: { stringValue: 'run-9' },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, false])('sends nothing unless enabled: %s', async (enabled) => {
    vi.useFakeTimers();
    const exporter = exporterOf({ enabled });
    exporter.start();
    exporter.exportSpan('run-1', span('a'));
    await exporter.flush();

    expect(vi.getTimerCount()).toBe(0);
    expect(collector.requests).toEqual([]);
  });
});
