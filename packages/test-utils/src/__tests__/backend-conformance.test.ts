import { describe, it, expect, vi, afterEach } from 'vitest';
import { connect } from 'node:http2';
import { text as textOf } from 'node:stream/consumers';
import {
  CogitatorError,
  ErrorCode,
  type ChatRequest,
  type ChatResponse,
  type ChatStreamChunk,
  type LLMBackend,
  type LLMErrorKind,
  type ToolCall,
} from '@cogitator-ai/types';
import {
  backendConformanceCases,
  CONFORMANCE_FIXTURE,
  startFakeProvider,
  type BackendConformanceTarget,
  type ConformanceMode,
  type ConformanceScenario,
  type ProviderWire,
} from '../conformance';

/** What the provider below answers: the turn itself, or how it failed */
interface Answer {
  content?: string;
  toolCalls?: ToolCall[];
  finishReason?: ChatResponse['finishReason'];
  usage?: { inputTokens: number; outputTokens: number };
  error?: { code: ErrorCode; kind: LLMErrorKind; retryable: boolean; retryAfter?: number };
}

const { text, partialText, toolCall, usage } = CONFORMANCE_FIXTURE;
const unavailable = (kind: LLMErrorKind, retryable: boolean): Answer => ({
  error: { code: ErrorCode.LLM_UNAVAILABLE, kind, retryable },
});

const ANSWERS: Record<Exclude<ConformanceScenario, 'abort'>, Answer> = {
  text: { content: text, finishReason: 'stop', usage },
  'tool-call': { toolCalls: [toolCall], finishReason: 'tool_calls' },
  'tool-call-with-stop': { toolCalls: [toolCall], finishReason: 'tool_calls' },
  'truncated-tool-call': { finishReason: 'length' },
  'content-filter': { finishReason: 'content_filter' },
  'stream-error': { content: partialText, ...unavailable('overloaded', true) },
  'rate-limit': {
    error: {
      code: ErrorCode.LLM_RATE_LIMITED,
      kind: 'rate_limit',
      retryable: true,
      retryAfter: 7000,
    },
  },
  quota: { error: { code: ErrorCode.LLM_QUOTA_EXCEEDED, kind: 'quota', retryable: false } },
  auth: unavailable('authentication', false),
  overloaded: unavailable('overloaded', true),
  'server-error': unavailable('server_error', true),
  'context-overflow': {
    error: {
      code: ErrorCode.LLM_CONTEXT_LENGTH_EXCEEDED,
      kind: 'context_overflow',
      retryable: false,
    },
  },
};

/** A provider that says in so many words what the backend should make of its answer */
const plainWire: ProviderWire = {
  name: 'Plain',
  path: (mode) => new RegExp(`^/${mode}$`),
  reply(scenario, mode) {
    if (scenario !== 'abort') {
      return { type: 'json', body: { scenario, answer: ANSWERS[scenario] } };
    }
    return mode === 'chat'
      ? { type: 'hang' }
      : { type: 'stream', contentType: 'text/plain', chunks: [text], hang: true };
  },
};

interface Fault {
  /** What the backend makes of an answer instead of what it says */
  answer?: (answer: Answer, scenario: ConformanceScenario) => Answer;
  /** How it sends a request */
  send?: (url: string, mode: ConformanceMode, init: RequestInit) => Promise<Response>;
  /** How it fails */
  fail?: (error: NonNullable<Answer['error']>) => Error;
  /** What an aborted call ends with, nothing for a call that ends as if it was done */
  aborted?: (reason: unknown) => Error | undefined;
}

const correct: Required<Fault> = {
  answer: (answer) => answer,
  send: (url, mode, init) => fetch(`${url}/${mode}`, init),
  fail: ({ kind, ...error }) =>
    new CogitatorError({ message: CONFORMANCE_FIXTURE.errorMessage, details: { kind }, ...error }),
  aborted: (reason) => reason as Error,
};

function backendWith(fault: Fault, url: string): LLMBackend {
  const { answer, send, fail, aborted } = { ...correct, ...fault };
  const call = (mode: ConformanceMode, signal: AbortSignal | undefined) =>
    send(url, mode, { method: 'POST', body: '{}', headers: { 'x-team': 'evals' }, signal });
  const read = async (response: Response): Promise<Answer> => {
    const body = (await response.json()) as { scenario: ConformanceScenario; answer: Answer };
    return answer(body.answer, body.scenario);
  };
  const response = (turn: Answer): ChatResponse => ({
    id: 'plain',
    content: turn.content ?? '',
    toolCalls: turn.toolCalls,
    finishReason: turn.finishReason ?? 'stop',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, ...turn.usage },
  });
  return {
    provider: 'plain',
    async chat({ signal }: ChatRequest) {
      try {
        const turn = await read(await call('chat', signal));
        if (turn.error) throw fail(turn.error);
        return response(turn);
      } catch (error) {
        if (!signal?.aborted) throw error;
        const failure = aborted(signal.reason);
        if (failure) throw failure;
        return response({});
      }
    },
    async *chatStream({ signal }: ChatRequest): AsyncGenerator<ChatStreamChunk> {
      try {
        const reply = await call('stream', signal);
        if (reply.headers.get('content-type') === 'text/plain') {
          for await (const _ of reply.body ?? []) yield { id: 'plain', delta: { content: text } };
        }
        const turn = await read(reply);
        yield { id: 'plain', delta: { content: turn.content } };
        if (turn.error) throw fail(turn.error);
        const { toolCalls, finishReason, usage: used } = response(turn);
        yield { id: 'plain', delta: { toolCalls }, usage: used };
        yield { id: 'plain', delta: {}, finishReason };
      } catch (error) {
        if (!signal?.aborted) throw error;
        const failure = aborted(signal.reason);
        if (failure) throw failure;
      }
    },
  };
}

function targetWith(fault: Fault = {}): BackendConformanceTarget {
  return {
    name: 'plain',
    wire: plainWire,
    model: 'any',
    headers: { 'X-Team': 'evals' },
    createBackend: (url) => backendWith(fault, url),
  };
}

async function failures(target: BackendConformanceTarget): Promise<Record<string, string>> {
  const failed = await Promise.all(
    backendConformanceCases(target).map(async ({ name, run }) => {
      try {
        await run();
        return [];
      } catch (error) {
        return [[name, error instanceof Error ? error.message : String(error)]];
      }
    })
  );
  return Object.fromEntries(failed.flat()) as Record<string, string>;
}

const both = (...scenarios: ConformanceScenario[]) =>
  scenarios.flatMap((scenario) => [`${scenario} (chat)`, `${scenario} (stream)`]);
const ALL = backendConformanceCases(targetWith()).map(({ name }) => name);
const PERMANENT = both('quota', 'auth', 'context-overflow');
const FAILED = both('rate-limit', 'overloaded', 'server-error').concat(PERMANENT);
const STREAM_ERROR = 'stream-error (stream)';

/** A change to the answer of some scenarios only */
const inCaseOf =
  (scenarios: ConformanceScenario[], change: Partial<Answer>): Fault['answer'] =>
  (answer, scenario) =>
    scenarios.includes(scenario) ? { ...answer, ...change } : answer;

const FAULTS: { fault: string; change: Fault; broken: string[]; says: RegExp }[] = [
  {
    fault: 'cuts the text',
    change: { answer: (answer) => ({ ...answer, content: answer.content?.slice(1) }) },
    broken: [...both('text'), STREAM_ERROR],
    says: /content|the text streamed before the error is passed on/,
  },
  {
    fault: 'counts no tokens',
    change: { answer: ({ usage: _, ...answer }) => answer },
    broken: both('text'),
    says: /usage/,
  },
  {
    fault: 'ends every turn on stop',
    change: { answer: (answer) => ({ ...answer, finishReason: 'stop' }) },
    broken: both('tool-call', 'tool-call-with-stop', 'truncated-tool-call', 'content-filter'),
    says: /a tool turn|cut at the token limit|finishReason is content_filter or refusal, got stop/,
  },
  {
    fault: 'ends a plain answer on a tool stop',
    change: { answer: inCaseOf(['text'], { finishReason: 'tool_calls' }) },
    broken: both('text'),
    says: /finishReason/,
  },
  {
    fault: 'runs a tool in every turn',
    change: { answer: (answer) => ({ ...answer, toolCalls: [toolCall] }) },
    broken: both('text', 'truncated-tool-call', 'content-filter'),
    says: /no tool calls|a cut-off call never runs|a filtered turn runs no tools/,
  },
  {
    fault: 'gives a tool call twice',
    change: { answer: inCaseOf(['tool-call'], { toolCalls: [toolCall, toolCall] }) },
    broken: both('tool-call'),
    says: /one tool call/,
  },
  ...(
    [
      ['names another tool', { name: 'other' }, /tool name/],
      ['loses the arguments of a call', { arguments: {} }, /tool arguments/],
      ['reports arguments it could read as broken', { argumentsError: 'bad' }, /without error/],
      ['gives a call no id', { id: '' }, /the call has an id/],
    ] satisfies [string, Partial<ToolCall>, RegExp][]
  ).map(([fault, call, says]) => ({
    fault,
    change: { answer: inCaseOf(['tool-call'], { toolCalls: [{ ...toolCall, ...call }] }) },
    broken: both('tool-call'),
    says,
  })),
  {
    fault: 'answers where the provider failed',
    change: { answer: ({ error: _, ...answer }) => answer },
    broken: [...FAILED, STREAM_ERROR],
    says: /the call fails/,
  },
  {
    fault: 'fails where the provider answered',
    change: { answer: inCaseOf(['text'], unavailable('server_error', true)) },
    broken: both('text'),
    says: /the call failed: CogitatorError LLM_UNAVAILABLE: Conformance check error/,
  },
  {
    fault: 'passes on the error of its SDK',
    change: { fail: () => new Error('429 from the SDK') },
    broken: [...FAILED, STREAM_ERROR],
    says: /fails with a CogitatorError, got Error: 429 from the SDK/,
  },
  {
    fault: 'gives every error one code',
    change: { fail: (error) => correct.fail({ ...error, code: ErrorCode.LLM_RATE_LIMITED }) },
    broken: [
      ...both('quota', 'auth', 'overloaded', 'server-error', 'context-overflow'),
      STREAM_ERROR,
    ],
    says: /code/,
  },
  {
    fault: 'gives every error one kind',
    change: { fail: (error) => correct.fail({ ...error, kind: 'server_error' }) },
    broken: [
      ...both('rate-limit', 'quota', 'auth', 'overloaded', 'context-overflow'),
      STREAM_ERROR,
    ],
    says: /details\.kind/,
  },
  {
    fault: 'calls every error retryable',
    change: { fail: (error) => correct.fail({ ...error, retryable: true }) },
    broken: PERMANENT,
    says: /retryable/,
  },
  {
    fault: 'gives the wait in seconds',
    change: {
      fail: ({ retryAfter, ...error }) =>
        correct.fail({ ...error, retryAfter: retryAfter && retryAfter / 1000 }),
    },
    broken: both('rate-limit'),
    says: /retryAfter in milliseconds/,
  },
  {
    fault: 'sends every request twice',
    change: {
      send: async (url, mode, init) => {
        await correct.send(url, mode, { ...init, signal: AbortSignal.timeout(50) }).catch(() => {});
        return correct.send(url, mode, init);
      },
    },
    broken: PERMANENT,
    says: /not retried, by the backend or its SDK/,
  },
  {
    fault: 'streams from the chat endpoint',
    change: { send: (url, _mode, init) => correct.send(url, 'chat', init) },
    broken: ALL.filter((name) => name.endsWith('(stream)')),
    says: /the request goes to the stream endpoint/,
  },
  {
    fault: 'drops the headers it was given',
    change: { send: (url, mode, { headers: _, ...init }) => correct.send(url, mode, init) },
    broken: ALL,
    says: /carries the X-Team header/,
  },
  {
    fault: 'fails an aborted call with an error of its own',
    change: { aborted: () => new Error('This operation was aborted') },
    broken: both('abort'),
    says: /fails with the abort reason, got Error: This operation was aborted/,
  },
  {
    fault: 'ends an aborted call as if it was done',
    change: { aborted: () => undefined },
    broken: both('abort'),
    says: /the aborted call fails/,
  },
];

describe('backendConformanceCases', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs every scenario in both modes, stream-error in streams only', () => {
    expect(ALL).toHaveLength(25);
    expect(ALL).toContain('tool-call-with-stop (chat)');
    expect(ALL).toContain('stream-error (stream)');
    expect(ALL).not.toContain('stream-error (chat)');
    expect(new Set(ALL).size).toBe(ALL.length);
  });

  it('skips what the wire has no answer for and what the target leaves out, saying why', () => {
    const cases = backendConformanceCases({
      ...targetWith(),
      wire: {
        ...plainWire,
        reply: (scenario, mode, request) =>
          scenario === 'content-filter' ? undefined : plainWire.reply(scenario, mode, request),
      },
      skip: { quota: 'no quota' },
    });

    expect(cases.flatMap(({ name, skip }) => (skip ? [[name, skip]] : []))).toEqual([
      ['content-filter (chat)', 'Plain has no such case'],
      ['content-filter (stream)', 'Plain has no such case'],
      ['quota (chat)', 'no quota'],
      ['quota (stream)', 'no quota'],
    ]);
  });

  it('passes a correct backend, one that calls a filtered answer a refusal too', async () => {
    const refusing = targetWith({
      answer: inCaseOf(['content-filter'], { finishReason: 'refusal' }),
    });

    expect(await failures(targetWith())).toEqual({});
    expect(await failures(refusing)).toEqual({});
  });

  it('finds each fault with the cases it breaks and no others, saying what is wrong', async () => {
    for (const { fault, change, broken, says } of FAULTS) {
      const failed = await failures(targetWith(change));

      expect(Object.keys(failed).sort(), `a backend that ${fault}`).toEqual([...broken].sort());
      for (const message of Object.values(failed)) expect(message).toMatch(says);
    }
  });

  it.each([
    {
      fault: 'never gives up after an abort',
      chat: (url: string) => async () => {
        await fetch(`${url}/chat`, { method: 'POST' });
        throw new Error('the provider never answers');
      },
      says: 'plain: abort (chat): the call gives up after the abort within 2000ms',
    },
    {
      fault: 'gives up and leaves the provider generating',
      chat:
        (url: string) =>
        ({ signal }: ChatRequest) => {
          void fetch(`${url}/chat`, { method: 'POST' }).catch(() => undefined);
          return new Promise<never>((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason as Error));
          });
        },
      says: 'plain: abort (chat): the connection to the provider closes within 2000ms',
    },
  ])('fails a backend that $fault', async ({ chat, says }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const target: BackendConformanceTarget = {
      ...targetWith(),
      createBackend: (url) => ({
        ...backendWith({}, url),
        chat: (request) => {
          request.signal?.addEventListener('abort', () =>
            setImmediate(() => vi.advanceTimersByTime(2000))
          );
          return chat(url)(request);
        },
      }),
    };
    const abort = backendConformanceCases(target).find(({ name }) => name === 'abort (chat)');

    await expect(abort?.run()).rejects.toThrow(says);
  });

  it('fails a backend that answers without calling the provider', async () => {
    const target: BackendConformanceTarget = {
      ...targetWith(),
      createBackend: (url) => ({
        ...backendWith({}, url),
        chat: async () => ({
          id: 'canned',
          content: text,
          finishReason: 'stop',
          usage: { ...usage, totalTokens: 17 },
        }),
      }),
    };
    const answered = backendConformanceCases(target).find(({ name }) => name === 'text (chat)');

    await expect(answered?.run()).rejects.toThrow('the backend called the provider');
  });
});

describe('startFakeProvider', () => {
  it('answers with the reply set and records the request', async () => {
    const provider = await startFakeProvider();
    try {
      provider.reply(() => ({ type: 'json', status: 201, body: { ok: true } }));
      const response = await fetch(`${provider.url}/v1/things?x=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-key': 'value' },
        body: JSON.stringify({ hello: 'world' }),
      });

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ ok: true });
      expect(provider.requests).toEqual([
        {
          method: 'POST',
          path: '/v1/things?x=1',
          headers: expect.objectContaining({ 'x-key': 'value' }),
          body: { hello: 'world' },
        },
      ]);
    } finally {
      await provider.close();
    }
  });

  it('ends a stream after its last chunk, and holds a hanging one open until the client goes', async () => {
    const provider = await startFakeProvider();
    try {
      const stream = { type: 'stream', contentType: 'text/plain', chunks: ['one', 'two'] } as const;
      provider.reply(() => stream);
      expect(await (await fetch(provider.url)).text()).toBe('onetwo');

      provider.reply(() => ({ ...stream, hang: true }));
      const controller = new AbortController();
      const response = await fetch(provider.url, { signal: controller.signal });
      const reader = response.body!.getReader();
      let text = '';
      while (text.length < 'onetwo'.length) {
        const { value } = await reader.read();
        text += new TextDecoder().decode(value);
      }
      expect(text).toBe('onetwo');
      const more = reader.read().then(
        () => 'ended',
        () => 'aborted'
      );
      const held = new Promise((resolve) => setTimeout(() => resolve('held'), 30));
      expect(await Promise.race([more, held])).toBe('held');

      controller.abort();
      expect(await more).toBe('aborted');
      await provider.latestClosed();
    } finally {
      await provider.close();
    }
  });

  it('speaks HTTP/2 to the clients that need it', async () => {
    const provider = await startFakeProvider({ http2: true });
    const client = connect(provider.url);
    try {
      provider.reply(({ body }) => ({
        type: 'stream',
        contentType: 'text/plain',
        chunks: [JSON.stringify(body)],
      }));
      const request = client.request({ ':method': 'POST', ':path': '/converse', 'x-key': 'value' });
      request.end('{"hello":"world"}');

      expect(await textOf(request)).toBe('{"hello":"world"}');
      expect(provider.requests).toMatchObject([
        { method: 'POST', path: '/converse', headers: { 'x-key': 'value' } },
      ]);
    } finally {
      client.destroy();
      await provider.close();
    }
  });
});
