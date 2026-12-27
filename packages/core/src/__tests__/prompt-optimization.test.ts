import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapturedPrompt, DegradationAlert, ExecutionTrace } from '@cogitator-ai/types';
import { PromptMonitor, wrapWithPromptLogger } from '../learning/index';
import { traceOf } from './helpers/causal';
import { answer, callTools, scriptedBackend, type ScriptedTurn } from './helpers/scripted-backend';

interface Run {
  score?: number;
  duration?: number;
  cost?: number;
  failed?: boolean;
}

const run = ({ score = 0.8, duration = 100, cost = 0.01, failed = false }: Run): ExecutionTrace =>
  traceOf([], {
    score,
    duration,
    usage: { inputTokens: 1, outputTokens: 1, cost },
    metrics: { ...traceOf([]).metrics, success: !failed },
  });

describe('PromptMonitor', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const watching = (
    baseline: Run[],
    config: ConstructorParameters<typeof PromptMonitor>[0] = {}
  ) => {
    const monitor = new PromptMonitor(config);
    monitor.computeBaselineFromHistory('a1', baseline.map(run));
    return (runs: Run[]) => {
      let alerts: DegradationAlert[] = [];
      for (const each of runs) alerts = monitor.recordExecution(run(each));
      return alerts;
    };
  };
  const times = (count: number, each: Run): Run[] => Array<Run>(count).fill(each);

  it.each<[string, Run[], Run[], string[]]>([
    ['the score fell by 15%', [{ score: 1 }], times(5, { score: 0.85 }), ['score_drop']],
    ['the score fell to nothing', [{ score: 1 }], times(5, { score: 0 }), ['score_drop']],
    ['the score fell a little', [{ score: 1 }], times(5, { score: 0.86 }), []],
    ['runs take twice as long', [{}], times(5, { duration: 200 }), ['latency_spike']],
    ['runs take a little longer', [{}], times(5, { duration: 199 }), []],
    ['runs cost over twice as much', [{}], times(5, { cost: 0.021 }), ['cost_spike']],
    ['runs cost twice as much', [{}], times(5, { cost: 0.02 }), []],
    ['one run in five fails', [{}], [{ failed: true }, ...times(4, {})], ['error_rate_increase']],
    ['one run in ten fails', [{}], [...times(9, {}), { failed: true }], []],
    [
      'as many fail as before',
      [{ failed: true }, ...times(9, {})],
      [{ failed: true }, ...times(4, {})],
      [],
    ],
    ['only four runs were seen', [{ score: 1 }], times(4, { score: 0 }), []],
  ])('decides whether to warn when %s', (_, baseline, runs, types) => {
    expect(watching(baseline)(runs).map((alert) => alert.type)).toEqual(types);
  });

  it('has nothing to compare with before there is a baseline', () => {
    const monitor = new PromptMonitor();

    for (const each of times(9, { score: 0 })) {
      expect(monitor.recordExecution(run(each))).toEqual([]);
    }
    const good = new PromptMonitor().computeBaselineFromHistory('a1', [run({ score: 1 })]);
    monitor.setBaseline('a1', good);
    expect(monitor.recordExecution(run({ score: 0 })).map((alert) => alert.type)).toEqual([
      'score_drop',
    ]);
  });

  it.each<[number, boolean, string, string]>([
    [0.71, true, 'warning', 'alert_only'],
    [0.69, true, 'critical', 'rollback'],
    [0.69, false, 'critical', 'alert_only'],
  ])('answers a score of %d with auto rollback %s', (score, enableAutoRollback, severity, act) => {
    const seen: DegradationAlert[] = [];
    const watch = watching([{ score: 1 }], {
      enableAutoRollback,
      onAlert: (alert) => seen.push(alert),
    });

    const [alert] = watch(times(5, { score }));

    expect(alert).toMatchObject({
      agentId: 'a1',
      severity,
      autoAction: act,
      actionTaken: false,
      baselineValue: 1,
      currentValue: expect.closeTo(score),
    });
    expect(seen).toEqual([alert]);
  });

  it('keeps alerts until they are resolved', () => {
    const monitor = new PromptMonitor();
    monitor.computeBaselineFromHistory('a1', [run({ score: 1 })]);
    for (const each of times(6, { score: 0 })) monitor.recordExecution(run(each));

    const [first, second] = monitor.getAlerts('a1');
    monitor.resolveAlert(first.id);

    expect(monitor.getAlerts('a1')).toHaveLength(2);
    expect(monitor.getActiveAlerts('a1')).toEqual([second]);
    expect(monitor.getActiveAlerts('a2')).toEqual([]);
  });

  it('measures the runs of a window', () => {
    const monitor = new PromptMonitor();
    const scores = [0.1, 0.5, 0.9, 0.7, 0.3];
    for (const [i, score] of scores.entries()) {
      monitor.recordExecution(run({ score, duration: (i + 1) * 100, cost: 0.02, failed: i === 0 }));
    }

    const expected = {
      totalRuns: 5,
      successfulRuns: 4,
      failedRuns: 1,
      avgScore: expect.closeTo(0.5),
      minScore: 0.1,
      maxScore: 0.9,
      scoreP50: 0.5,
      scoreP95: 0.7,
      avgLatency: 300,
      p50Latency: 300,
      p95Latency: 400,
      p99Latency: 400,
      totalCost: expect.closeTo(0.1),
      avgCostPerRun: expect.closeTo(0.02),
    };
    expect(monitor.getCurrentMetrics('a1')).toMatchObject(expected);
    expect(
      new PromptMonitor().computeBaselineFromHistory(
        'a1',
        scores.map((score, i) =>
          run({ score, duration: (i + 1) * 100, cost: 0.02, failed: i === 0 })
        )
      )
    ).toMatchObject(expected);
    expect(monitor.getCurrentMetrics('a2')).toBeNull();
  });

  it.each([
    [10, ['score_drop']],
    [9, []],
  ])('takes a finished window of %d runs as the next baseline or not', (count, types) => {
    const monitor = new PromptMonitor({ windowSize: 1000 });
    for (const each of times(count, { score: 1 })) monitor.recordExecution(run(each));

    vi.setSystemTime(1000);
    let alerts: DegradationAlert[] = [];
    for (const each of times(5, { score: 0.5 })) alerts = monitor.recordExecution(run(each));

    expect(monitor.getCurrentMetrics('a1')).toMatchObject({ totalRuns: 5, avgScore: 0.5 });
    expect(alerts.map((alert) => alert.type)).toEqual(types);
  });

  it('allows a rollback again only after the cooldown', () => {
    const monitor = new PromptMonitor({ enableAutoRollback: true, rollbackCooldown: 1000 });
    expect(monitor.canRollback('a1')).toBe(true);

    monitor.recordRollback('a1');
    vi.setSystemTime(999);
    expect(monitor.canRollback('a1')).toBe(false);
    expect(monitor.canRollback('a2')).toBe(true);
    vi.setSystemTime(1000);
    expect(monitor.canRollback('a1')).toBe(true);
    expect(new PromptMonitor().canRollback('a1')).toBe(false);
  });
});

describe('PromptLogger', () => {
  const request = {
    model: 'm',
    messages: [
      { role: 'system' as const, content: 'Be brief.' },
      { role: 'user' as const, content: 'hello' },
    ],
    tools: [{ name: 'search', description: 'Search', parameters: {} as never }],
    temperature: 0.5,
    maxTokens: 9,
  };
  const context = {
    runId: 'r1',
    agentId: 'a1',
    threadId: 'th1',
    injectedDemos: 'demo',
    injectedInsights: 'insight',
  };

  function logging(
    turn: ScriptedTurn,
    config: Parameters<typeof wrapWithPromptLogger>[2] = {},
    failing = false
  ) {
    const { backend, requests } = scriptedBackend([turn]);
    const captured: CapturedPrompt[] = [];
    const logger = wrapWithPromptLogger(
      backend,
      {
        capture: async (prompt) => {
          if (failing) throw new Error('db down');
          captured.push(prompt);
        },
      },
      config
    );
    logger.setContext(context);
    return { logger, captured, requests };
  }
  const streamed = async (logger: ReturnType<typeof logging>['logger']) => {
    const chunks = [];
    for await (const chunk of logger.chatStream(request)) chunks.push(chunk);
    return chunks;
  };

  it('captures a request with its answer', async () => {
    const calls = [{ id: 'c1', name: 'search', arguments: { q: 'x' } }];
    const { logger, captured, requests } = logging(callTools(calls, 'let me look'));

    const response = await logger.chat(request);

    expect(response.content).toBe('let me look');
    expect(requests).toEqual([request]);
    expect(captured).toEqual([
      expect.objectContaining({
        ...context,
        model: 'm',
        provider: 'openai',
        systemPrompt: 'Be brief.',
        messages: [{ role: 'user', content: 'hello' }],
        tools: request.tools,
        temperature: 0.5,
        maxTokens: 9,
        promptTokens: 10,
        response: {
          content: 'let me look',
          toolCalls: calls,
          completionTokens: 5,
          finishReason: 'tool_calls',
          latencyMs: expect.any(Number),
        },
      }),
    ]);
  });

  it('captures a streamed answer in one piece', async () => {
    const usage = { inputTokens: 7, outputTokens: 3, totalTokens: 10 };
    const chunks = [
      { id: 's', delta: { content: 'he' } },
      { id: 's', delta: { content: 'llo' } },
      { id: 's', delta: {}, finishReason: 'length' as const, usage },
    ];
    const { logger, captured } = logging({ chunks });

    expect(await streamed(logger)).toEqual(chunks);
    expect(captured).toMatchObject([
      {
        promptTokens: 7,
        response: { content: 'hello', completionTokens: 3, finishReason: 'length' },
      },
    ]);
  });

  it('captures the tool calls of a stream, each put together from its parts', async () => {
    const { logger, captured } = logging({
      chunks: [
        { id: 's', delta: { toolCalls: [{ id: 'c1', name: 'search', arguments: { q: 'x' } }] } },
        { id: 's', delta: { toolCalls: [{ id: 'c2', name: 'open' }, { arguments: { lost: 1 } }] } },
        {
          id: 's',
          delta: { toolCalls: [{ id: 'c1', name: 'search', arguments: { page: 2 } }] },
          finishReason: 'tool_calls',
        },
      ],
    });

    await streamed(logger);

    expect(captured[0].response?.toolCalls).toEqual([
      { id: 'c1', name: 'search', arguments: { q: 'x', page: 2 } },
      { id: 'c2', name: 'open', arguments: {} },
    ]);
  });

  it('captures what a reader took who left the stream early', async () => {
    const { logger, captured } = logging({
      chunks: [
        { id: 's', delta: { content: 'he' } },
        { id: 's', delta: { content: 'llo' } },
      ],
    });

    for await (const chunk of logger.chatStream(request)) {
      expect(chunk.delta.content).toBe('he');
      break;
    }

    expect(captured.map((prompt) => prompt.response?.content)).toEqual(['he']);
  });

  const down: ScriptedTurn = async () => {
    throw new Error('llm down');
  };

  it('captures a failed call and passes its error on', async () => {
    const { logger, captured } = logging(down);

    await expect(logger.chat(request)).rejects.toThrow('llm down');
    await expect(streamed(logger)).rejects.toThrow('llm down');

    const failure = { response: { finishReason: 'error' }, metadata: { error: 'llm down' } };
    expect(captured).toMatchObject([failure, failure]);
  });

  it('never fails a call because the store is down', async () => {
    const { logger } = logging(answer('ok'), {}, true);
    expect((await logger.chat(request)).content).toBe('ok');
    expect(await streamed(logger)).toHaveLength(2);

    const both = logging(down, {}, true).logger;
    await expect(both.chat(request)).rejects.toThrow('llm down');
    await expect(streamed(both)).rejects.toThrow('llm down');
  });

  it('leaves messages, answers and tools out when told to', async () => {
    const { logger, captured } = logging(
      callTools([{ id: 'c1', name: 'search', arguments: { q: 'secret' } }], 'secret'),
      { captureContent: false, captureTools: false }
    );

    await logger.chat(request);
    await streamed(logger);

    for (const prompt of captured) {
      expect(prompt).toMatchObject({
        systemPrompt: '',
        messages: [],
        response: { content: '', toolCalls: [{ id: 'c1', name: 'search', arguments: {} }] },
        promptTokens: 10,
      });
      expect(prompt.tools).toBeUndefined();
      expect(prompt.injectedDemos).toBeUndefined();
      expect(prompt.injectedInsights).toBeUndefined();
    }
    expect(captured).toHaveLength(2);
  });

  it('captures nothing without a context or when it is off', async () => {
    const { logger, captured } = logging(answer('ok'));
    logger.clearContext();
    expect((await logger.chat(request)).content).toBe('ok');
    expect(await streamed(logger)).toHaveLength(2);
    expect(captured).toEqual([]);

    const off = logging(answer('ok'), { enabled: false });
    await off.logger.chat(request);
    await streamed(off.logger);
    expect(off.captured).toEqual([]);
  });
});
