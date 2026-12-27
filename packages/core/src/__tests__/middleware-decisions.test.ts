import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type {
  RunMiddleware,
  RunMiddlewareContext,
  ToolCall,
  ToolCallEvent,
  ToolCallRequest,
  ToolCallVerdict,
} from '@cogitator-ai/types';
import { canonicalArguments, MiddlewarePipeline, middlewareStop } from '../middleware/pipeline';
import { tripwire } from '../middleware/tripwire';
import { getLogger } from '../logger';
import { tool } from '../tool';

const context: RunMiddlewareContext = {
  runId: 'run_1',
  agentId: 'agent_1',
  agentName: 'agent',
  iteration: 1,
  signal: new AbortController().signal,
  state: new Map(),
};

const transfer = tool({
  name: 'transfer',
  description: 'Moves money',
  parameters: z.object({ amount: z.number() }),
  execute: async () => 'moved',
});

const asked: ToolCall = { id: 'c1', name: 'transfer', arguments: { amount: 1 } };
const callEvent = { toolCall: asked, tool: transfer } as unknown as ToolCallEvent;
afterEach(() => {
  vi.restoreAllMocks();
});

describe('beforeToolCall of several middleware', () => {
  const verdictOf = (...verdicts: Array<ToolCallVerdict | undefined>) =>
    new MiddlewarePipeline(
      verdicts.map((verdict, index) => ({ name: `m${index}`, beforeToolCall: () => verdict }))
    ).beforeToolCall(callEvent, context);

  it.each<[string, Array<ToolCallVerdict | undefined>, ToolCallVerdict | undefined]>([
    ['nothing was said', [undefined, undefined], undefined],
    [
      'the strictest decision wins whatever the order',
      [
        { decision: 'deny', reason: 'too much' },
        { decision: 'allow', reason: 'fine' },
        { decision: 'ask', reason: 'sure?' },
      ],
      { decision: 'deny', reason: 'too much' },
    ],
    [
      'ask outranks allow',
      [
        { decision: 'allow', reason: 'fine' },
        { decision: 'ask', reason: 'sure?' },
      ],
      { decision: 'ask', reason: 'sure?' },
    ],
    [
      'defer outranks ask, and deny defer',
      [{ decision: 'ask' }, { decision: 'defer' }, { decision: 'deny' }, { decision: 'defer' }],
      { decision: 'deny' },
    ],
    [
      'a stricter decision without a reason does not borrow one',
      [{ decision: 'allow', reason: 'fine' }, { decision: 'deny' }],
      { decision: 'deny' },
    ],
    [
      'the first of two equal decisions keeps its reason',
      [
        { decision: 'deny', reason: 'first' },
        { decision: 'deny', reason: 'second' },
      ],
      { decision: 'deny', reason: 'first' },
    ],
  ])('%s', async (_label, verdicts, expected) => {
    expect(await verdictOf(...verdicts)).toEqual(expected);
  });

  it('shows each one the arguments the ones before it changed, the last change counting', async () => {
    const seen: unknown[] = [];
    const change = (name: string, amount?: number): RunMiddleware => ({
      name,
      beforeToolCall: ({ toolCall }) => {
        seen.push(toolCall.arguments);
        return amount === undefined ? undefined : { updatedArguments: { amount } };
      },
    });
    const merged = await new MiddlewarePipeline([
      change('a', 2),
      { name: 'b', beforeToolCall: () => ({ decision: 'ask' }) },
      change('c'),
      change('d', 3),
      change('e'),
    ]).beforeToolCall(callEvent, context);

    expect(seen).toEqual([{ amount: 1 }, { amount: 2 }, { amount: 2 }, { amount: 3 }]);
    expect(merged).toEqual({ decision: 'ask', updatedArguments: { amount: 3 } });
    expect(asked.arguments).toEqual({ amount: 1 });
  });
});

describe('hooks that decide for the run', () => {
  it('takes the first answer to an approval and asks nobody after it', async () => {
    const asked: string[] = [];
    const answer = (name: string, approved?: boolean): RunMiddleware => ({
      name,
      decideApproval: () => {
        asked.push(name);
        return approved === undefined ? undefined : { approved };
      },
    });
    const pipeline = new MiddlewarePipeline([
      answer('silent'),
      answer('no', false),
      answer('yes', true),
    ]);
    expect(await pipeline.decideApproval({} as never, context)).toEqual({ approved: false });
    expect(asked).toEqual(['silent', 'no']);
  });

  it('goes on with every message a stop hook gives, in order', async () => {
    const keep = (name: string, continueWith?: string): RunMiddleware => ({
      name,
      beforeStop: () => (continueWith === undefined ? undefined : { continueWith }),
    });
    const event = { output: 'done', continuations: 0, continued: false };
    expect(
      await new MiddlewarePipeline([
        keep('a', 'Run the tests'),
        keep('b'),
        keep('c', ''),
        keep('d', 'Commit'),
      ]).beforeStop(event, context)
    ).toEqual(['Run the tests', 'Commit']);
  });

  it('skips a compaction at the first middleware that says so, naming it', async () => {
    const asked: string[] = [];
    const layer = (name: string, decision?: { skip: boolean; reason?: string }): RunMiddleware => ({
      name,
      beforeCompaction: () => {
        asked.push(name);
        return decision;
      },
    });
    const event = { trigger: 'auto', scope: 'turn' } as const;
    expect(
      await new MiddlewarePipeline([
        layer('a'),
        layer('b', { skip: false }),
        layer('c', { skip: true, reason: 'not now' }),
        layer('d', { skip: true }),
      ]).beforeCompaction(event, context)
    ).toEqual({ skip: true, reason: 'not now', middleware: 'c' });
    expect(asked).toEqual(['a', 'b', 'c']);
    expect(await new MiddlewarePipeline([layer('a')]).beforeCompaction(event, context)).toEqual({
      skip: false,
    });
  });

  it('blocks a model switch with the first reason given, naming the middleware', async () => {
    const pipeline = (...blocks: Array<string | undefined>) =>
      new MiddlewarePipeline(
        blocks.map((block, index) => ({
          name: `m${index}`,
          beforeModelSwitch: () => (block === undefined ? undefined : { block }),
        }))
      );
    const event = { from: 'a/m', to: 'b/m' } as unknown as Parameters<
      MiddlewarePipeline['beforeModelSwitch']
    >[0];
    expect(await pipeline(undefined, 'budget', 'other').beforeModelSwitch(event, context)).toEqual({
      block: 'budget',
      middleware: 'm1',
    });
    expect(await pipeline(undefined).beforeModelSwitch(event, context)).toBeUndefined();
  });

  it('collects the context start hooks add, in order', async () => {
    const layers: RunMiddleware[] = [
      { name: 'a', startRun: () => ({ context: 'from a' }), beforeRun: () => ({ context: '1' }) },
      { name: 'b', startRun: () => undefined, beforeRun: () => ({ context: '' }) },
      { name: 'c', startRun: () => ({ context: 'from c' }), beforeRun: () => ({ context: '2' }) },
    ];
    const pipeline = new MiddlewarePipeline(layers);
    expect(await pipeline.startRun({} as never, context)).toEqual(['from a', 'from c']);
    expect(await pipeline.beforeRun({ input: 'x', messages: [] }, context)).toEqual(['1', '2']);
  });

  it('changes the conversation through every beforeModel hook, each seeing the one before', async () => {
    const add = (text: string): RunMiddleware => ({
      name: text,
      beforeModel: ({ messages }) => ({ messages: [...messages, { role: 'user', content: text }] }),
    });
    const event = { messages: [], model: 'p/m' };
    const changed = await new MiddlewarePipeline([
      add('one'),
      { name: 'reads', beforeModel: () => undefined },
      add('two'),
    ]).beforeModel(event, context);
    expect(changed?.map((message) => message.content)).toEqual(['one', 'two']);
    expect(event.messages).toEqual([]);
    expect(
      await new MiddlewarePipeline([{ name: 'reads', beforeModel: () => undefined }]).beforeModel(
        event,
        context
      )
    ).toBeUndefined();
  });
});

describe('a middleware hook that fails', () => {
  const trip = () => tripwire('stop here');
  const call: ToolCallRequest = {
    toolCall: asked,
    tool: transfer,
    args: asked.arguments,
    approved: false,
  };
  const response = {
    id: 'r',
    content: 'x',
    finishReason: 'stop' as const,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };

  it.each<[keyof RunMiddleware, (pipeline: MiddlewarePipeline) => Promise<unknown>]>([
    ['startRun', (p) => p.startRun({} as never, context)],
    ['beforeRun', (p) => p.beforeRun({ input: 'x', messages: [] }, context)],
    ['beforeToolCall', (p) => p.beforeToolCall(callEvent, context)],
    ['decideApproval', (p) => p.decideApproval({} as never, context)],
    ['afterToolBatch', (p) => p.afterToolBatch({} as never, context)],
    ['beforeStop', (p) => p.beforeStop({} as never, context)],
    ['beforeCompaction', (p) => p.beforeCompaction({} as never, context)],
    ['beforeModelSwitch', (p) => p.beforeModelSwitch({} as never, context)],
    ['beforeModel', (p) => p.beforeModel({ messages: [], model: 'm' }, context)],
    ['afterModel', (p) => p.afterModel({ response, messages: [], model: 'm' }, context)],
    [
      'wrapToolCall',
      (p) =>
        p.callTool(
          call,
          async () => ({ callId: 'c1', name: 'transfer', result: null }),
          context,
          () => ({ ok: true, args: {} })
        ),
    ],
  ])('stops the run from %s with a tripwire that names it', async (hook, run) => {
    const pipeline = new MiddlewarePipeline([
      { name: 'quiet' },
      { name: 'guard', [hook]: trip } as RunMiddleware,
    ]);
    await expect(run(pipeline)).rejects.toMatchObject({
      details: { middleware: 'guard', reason: 'stop here' },
    });
  });

  it('changes nothing when it only hears of what happened, the next one still told', async () => {
    vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const heard: string[] = [];
    const pipeline = new MiddlewarePipeline([
      { name: 'broken', afterCompaction: trip, onNotification: trip },
      {
        name: 'next',
        afterCompaction: () => void heard.push('compaction'),
        onNotification: () => void heard.push('notification'),
      },
    ]);
    await pipeline.afterCompaction({ trigger: 'auto', scope: 'turn' }, context);
    await pipeline.onNotification({} as never, context);
    expect(heard).toEqual(['compaction', 'notification']);
  });
});

describe('middlewareStop', () => {
  it('names the middleware that asked for the stop, a nested pipeline its own', async () => {
    const stops: string[][] = [];
    const stop = middlewareStop((reason, middleware) => stops.push([middleware, reason]));
    const inner = new MiddlewarePipeline([
      { name: 'inner', beforeRun: (_event, { stop: ask }) => ask?.('enough') },
    ]);
    const outer = new MiddlewarePipeline([
      {
        name: 'outer',
        beforeRun: async (event, given) => {
          given.stop?.('first');
          await inner.beforeRun(event, given);
        },
      },
    ]);
    await outer.beforeRun({ input: 'x', messages: [] }, { ...context, stop });
    stop('from outside');
    expect(stops).toEqual([
      ['outer', 'first'],
      ['inner', 'enough'],
      ['unnamed', 'from outside'],
    ]);
  });
});

describe('canonicalArguments', () => {
  const cyclic = (value: number) => {
    const args: Record<string, unknown> = { value };
    args.self = args;
    return args;
  };

  it.each<[string, unknown, unknown]>([
    ['key order', { a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }],
    ['the order of a set', new Set([1, 2]), new Set([2, 1])],
    [
      'the order of a map',
      new Map([
        ['a', 1],
        ['b', 2],
      ]),
      new Map([
        ['b', 2],
        ['a', 1],
      ]),
    ],
  ])('reads two values that differ only in %s as the same', (_label, a, b) => {
    expect(canonicalArguments(a)).toBe(canonicalArguments(b));
  });

  class Cents {
    constructor(readonly amount: number) {}
  }

  it.each<[string, unknown, unknown]>([
    ['a number and its text', { a: 1 }, { a: '1' }],
    ['null and its text', { a: null }, { a: 'null' }],
    ['a missing field and undefined', {}, { a: undefined }],
    ['NaN and null', { a: NaN }, { a: null }],
    ['maps by their values', new Map([['a', 1]]), new Map([['a', 2]])],
    ['a set and a list', new Set([1]), [1]],
    ['dates', new Date(0), new Date(1)],
    ['bytes', new Uint8Array([1, 2]), new Uint8Array([1, 3])],
    ['buffers', new Uint8Array([1]).buffer, new Uint8Array([2]).buffer],
    ['URLs', new URL('https://a.example'), new URL('https://b.example')],
    ['instances of a class by their fields', new Cents(1), new Cents(2)],
    ['an instance and a plain object', new Cents(1), { amount: 1 }],
    ['cycles by what they hold', cyclic(1), cyclic(2)],
  ])('tells apart %s', (_label, a, b) => {
    expect(canonicalArguments(a)).not.toBe(canonicalArguments(b));
  });
});

describe('the arguments of a tool call between middleware', () => {
  it('are a copy for each, lists and sets included', async () => {
    const given = { list: [1, { deep: 1 }], tags: new Set(['a']) };
    const received: Record<string, unknown>[] = [];
    await new MiddlewarePipeline([
      {
        name: 'edits a copy after it handed the call on',
        wrapToolCall: async (call, next) => {
          const result = await next(call);
          (call.toolCall.arguments.list as unknown[]).push(2);
          (call.toolCall.arguments.tags as Set<string>).add('b');
          return result;
        },
      },
    ]).callTool(
      { toolCall: { ...asked, arguments: given }, tool: transfer, args: given, approved: true },
      async (call) => {
        received.push(call.toolCall.arguments);
        return { callId: 'c1', name: 'transfer', result: null };
      },
      context,
      ({ toolCall }) => ({ ok: true, args: toolCall.arguments })
    );
    const untouched = { list: [1, { deep: 1 }], tags: new Set(['a']) };
    expect(given).toEqual(untouched);
    expect(received).toEqual([untouched]);
  });

  it('stay checked as changed ones for every middleware after the one that changed them', async () => {
    const checked: Array<[number, boolean, boolean]> = [];
    await new MiddlewarePipeline([
      { name: 'first', wrapToolCall: (call, next) => next(call) },
      {
        name: 'raises',
        wrapToolCall: (call, next) =>
          next({ ...call, toolCall: { ...call.toolCall, arguments: { amount: 1000 } } }),
      },
    ]).callTool(
      { toolCall: asked, tool: transfer, args: asked.arguments, approved: true },
      async () => ({ callId: 'c1', name: 'transfer', result: null }),
      context,
      ({ toolCall, approved }, changed) => {
        checked.push([toolCall.arguments.amount as number, approved, changed]);
        return { ok: true, args: toolCall.arguments };
      }
    );
    expect(checked).toEqual([
      [1, true, false],
      [1, true, false],
      [1000, false, true],
    ]);
  });
});
