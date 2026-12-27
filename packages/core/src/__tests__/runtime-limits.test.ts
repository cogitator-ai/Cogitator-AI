import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ChatRequest, ChatResponse, ChatStreamChunk, LLMBackend } from '@cogitator-ai/types';
import { CogitatorError, ErrorCode } from '@cogitator-ai/types';
import { z } from 'zod';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { tool } from '../tool';
import { RunLimiter } from '../cogitator/run-limiter';
import { ContextManager } from '../context/context-manager';
import { ReflectionEngine } from '../reflection/reflection-engine';
import { deferred } from './helpers/scripted-backend';

vi.mock('../llm/index', async (importOriginal) => {
  const original = await importOriginal<typeof import('../llm/index')>();
  return { ...original, createLLMBackend: vi.fn() };
});

function scriptedBackend(next: (request: ChatRequest) => Promise<ChatResponse>) {
  const requests: ChatRequest[] = [];
  const backend: LLMBackend = {
    provider: 'openai',
    chat: vi.fn(async (request: ChatRequest) => {
      requests.push(request);
      return next(request);
    }),
    chatStream: vi.fn(async function* (): AsyncGenerator<ChatStreamChunk> {
      yield { id: 's', delta: { content: 'unused' }, finishReason: 'stop' };
    }),
  };
  return { backend, requests };
}

const answer = (content: string, tokens = 10): ChatResponse => ({
  id: 'r',
  content,
  finishReason: 'stop',
  usage: { inputTokens: tokens, outputTokens: 0, totalTokens: tokens },
});

async function useBackend(backend: LLMBackend) {
  const { createLLMBackend } = await import('../llm/index');
  vi.mocked(createLLMBackend).mockReturnValue(backend);
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('llm.defaultModel', () => {
  it('runs an agent without a model on the default model', async () => {
    const { backend, requests } = scriptedBackend(async () => answer('hi'));
    await useBackend(backend);
    const cog = new Cogitator({ llm: { defaultModel: 'openai/gpt-6-luna' } });

    await cog.run(new Agent({ name: 'a', instructions: 'x' }), { input: 'hello' });

    expect(requests[0].model).toBe('gpt-6-luna');
    const { createLLMBackend } = await import('../llm/index');
    expect(vi.mocked(createLLMBackend).mock.calls[0][0]).toBe('openai');
    await cog.close();
  });

  it("prefers the agent's own model", async () => {
    const { backend, requests } = scriptedBackend(async () => answer('hi'));
    await useBackend(backend);
    const cog = new Cogitator({ llm: { defaultModel: 'openai/gpt-6-luna' } });

    await cog.run(new Agent({ name: 'a', model: 'openai/gpt-6.1-sol', instructions: 'x' }), {
      input: 'hello',
    });

    expect(requests[0].model).toBe('gpt-6.1-sol');
    await cog.close();
  });

  it('fails clearly when there is no model at all', async () => {
    const cog = new Cogitator();
    const error = await cog
      .run(new Agent({ name: 'lonely', instructions: 'x' }), { input: 'hello' })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CogitatorError);
    expect((error as CogitatorError).code).toBe(ErrorCode.CONFIGURATION_ERROR);
    expect((error as Error).message).toContain('lonely');
    await cog.close();
  });
});

describe('a run cut short', () => {
  it('reports what its finished model calls used and cost', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const waiting = deferred();
    let calls = 0;
    const { backend } = scriptedBackend((request) => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve({
          id: 'r1',
          content: '',
          toolCalls: [{ id: 'c1', name: 'lookup', arguments: {} }],
          finishReason: 'tool_calls',
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cost: 0.01 },
        });
      }
      waiting.resolve();
      return new Promise((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    await useBackend(backend);
    const observed = vi.fn();
    const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const cog = new Cogitator({ observers: [{ onRunError: observed }] });
    const lookup = tool({
      name: 'lookup',
      description: 'Looks something up',
      parameters: z.object({}),
      execute: async () => 'found',
    });
    const onRunError = vi.fn();

    const run = cog
      .run(new Agent({ name: 'a', model: 'openai/x', instructions: 'x', tools: [lookup] }), {
        input: 'hi',
        timeout: 60_000,
        onRunError,
        onSpan: (span) => void spans.push(span),
      })
      .catch((e: unknown) => e);
    await waiting.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    const error = await run;

    const usage = expect.objectContaining({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      cost: 0.01,
    });
    expect(error).toBeInstanceOf(CogitatorError);
    expect((error as CogitatorError).code).toBe(ErrorCode.RUN_TIMEOUT);
    expect((error as CogitatorError).details).toEqual({ timeout: 60_000, usage });
    expect(onRunError).toHaveBeenCalledWith(error, expect.any(String), usage);
    expect(observed).toHaveBeenCalledWith(error, expect.any(String), usage);
    expect(spans.find((span) => span.name === 'llm.chat')?.attributes['llm.cost']).toBe(0.01);
    await cog.close();
  });
});

describe('limits.defaultTimeout', () => {
  it('times out runs whose agent sets no timeout', async () => {
    const { backend } = scriptedBackend(
      (request) =>
        new Promise((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    await useBackend(backend);
    const cog = new Cogitator({ limits: { defaultTimeout: 30 } });

    const error = await cog
      .run(new Agent({ name: 'a', model: 'openai/x', instructions: 'x' }), { input: 'hi' })
      .catch((e: unknown) => e);

    expect((error as Error).message).toContain('30ms');
    expect(error).toBeInstanceOf(CogitatorError);
    expect((error as CogitatorError).code).toBe(ErrorCode.RUN_TIMEOUT);
    expect((error as CogitatorError).statusCode).toBe(504);
    await cog.close();
  });

  it('does not abort at once when the timeout is beyond what a timer can hold', async () => {
    const { backend } = scriptedBackend(
      () => new Promise((resolve) => setTimeout(() => resolve(answer('finished')), 20))
    );
    await useBackend(backend);
    const cog = new Cogitator();

    const result = await cog.run(new Agent({ name: 'a', model: 'openai/x', instructions: 'x' }), {
      input: 'hi',
      timeout: 3_000_000_000,
    });

    expect(result.output).toBe('finished');
    await cog.close();
  });

  it("does not override the agent's own timeout", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const asked = deferred();
    const { backend } = scriptedBackend(() => {
      asked.resolve();
      return new Promise((resolve) => setTimeout(() => resolve(answer('slow but fine')), 3_000));
    });
    await useBackend(backend);
    const cog = new Cogitator({ limits: { defaultTimeout: 1_000 } });

    const run = cog.run(
      new Agent({ name: 'a', model: 'openai/x', instructions: 'x', timeout: 5_000 }),
      { input: 'hi' }
    );
    await asked.promise;
    await vi.advanceTimersByTimeAsync(3_000);

    expect((await run).output).toBe('slow but fine');
    await cog.close();
  });
});

describe('limits.maxTokensPerRun', () => {
  const echo = tool({
    name: 'echo',
    description: 'Echo',
    parameters: z.object({ text: z.string() }),
    execute: async ({ text }) => text,
  });

  function looping() {
    let call = 0;
    return scriptedBackend(async () => {
      call++;
      return {
        id: `r${call}`,
        content: '',
        toolCalls: [{ id: `c${call}`, name: 'echo', arguments: { text: String(call) } }],
        finishReason: 'tool_calls',
        usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
      };
    });
  }

  it('stops before a model call that would start over the budget', async () => {
    const { backend, requests } = looping();
    await useBackend(backend);
    const cog = new Cogitator({ limits: { maxTokensPerRun: 120 } });
    const agent = new Agent({ name: 'a', model: 'openai/x', instructions: 'x', tools: [echo] });

    const error = await cog.run(agent, { input: 'go' }).catch((e: unknown) => e);

    expect((error as CogitatorError).code).toBe(ErrorCode.RUN_TOKEN_LIMIT_EXCEEDED);
    expect(requests).toHaveLength(3);
    await cog.close();
  });

  it('lets a run finish when its last answer crosses the budget', async () => {
    const { backend } = scriptedBackend(async () => answer('done', 500));
    await useBackend(backend);
    const cog = new Cogitator({ limits: { maxTokensPerRun: 100 } });

    const result = await cog.run(new Agent({ name: 'a', model: 'openai/x', instructions: 'x' }), {
      input: 'go',
    });

    expect(result.output).toBe('done');
    await cog.close();
  });
});

describe('limits.maxConcurrentRuns', () => {
  it('runs at most the limit at once and queues the rest in order', async () => {
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const { backend } = scriptedBackend((request) => {
      const input = String(request.messages.at(-1)?.content);
      started.push(input);
      return new Promise((resolve) => finish.set(input, () => resolve(answer(input))));
    });
    await useBackend(backend);
    const cog = new Cogitator({ limits: { maxConcurrentRuns: 2 } });
    const agent = new Agent({ name: 'a', model: 'openai/x', instructions: 'x' });

    const runs = ['1', '2', '3', '4', '5'].map((input) => cog.run(agent, { input }));
    await vi.waitFor(() => expect(started).toHaveLength(2));
    for (const [done, next] of [
      ['2', '3'],
      ['1', '4'],
      ['3', '5'],
    ]) {
      finish.get(done)?.();
      await vi.waitFor(() => expect(started.at(-1)).toBe(next));
    }
    expect(started).toEqual(['1', '2', '3', '4', '5']);
    finish.get('4')?.();
    finish.get('5')?.();
    await Promise.all(runs);

    await cog.close();
  });
});

describe('RunLimiter', () => {
  it('drops a waiting run from the queue when it aborts', async () => {
    const limiter = new RunLimiter(1);
    const release = await limiter.acquire(new AbortController().signal);
    const waiting = new AbortController();

    const pending = limiter.acquire(waiting.signal);
    expect(limiter.queued).toBe(1);
    waiting.abort(new Error('gave up'));

    await expect(pending).rejects.toThrow('gave up');
    expect(limiter.queued).toBe(0);
    release();
    expect(limiter.running).toBe(0);
  });

  it('refuses a limit that is not a positive integer', () => {
    expect(() => new RunLimiter(0)).toThrow(
      expect.objectContaining({
        code: ErrorCode.CONFIGURATION_ERROR,
        message: expect.stringContaining('maxConcurrentRuns'),
      })
    );
  });
});

describe('context management', () => {
  it('compresses context whenever `context` is configured', async () => {
    const { backend } = scriptedBackend(async () => answer('ok'));
    await useBackend(backend);
    const shouldCompress = vi.spyOn(ContextManager.prototype, 'shouldCompress');
    const cog = new Cogitator({ context: { strategy: 'truncate' } });

    await cog.run(new Agent({ name: 'a', model: 'openai/x', instructions: 'x' }), { input: 'hi' });

    expect(shouldCompress).toHaveBeenCalled();
    shouldCompress.mockRestore();
    await cog.close();
  });

  it('stays off with enabled: false', async () => {
    const { backend } = scriptedBackend(async () => answer('ok'));
    await useBackend(backend);
    const shouldCompress = vi.spyOn(ContextManager.prototype, 'shouldCompress');
    const cog = new Cogitator({ context: { enabled: false, strategy: 'truncate' } });

    await cog.run(new Agent({ name: 'a', model: 'openai/x', instructions: 'x' }), { input: 'hi' });

    expect(shouldCompress).not.toHaveBeenCalled();
    shouldCompress.mockRestore();
    await cog.close();
  });
});

describe('reflection.reflectAfterError', () => {
  const failing = tool({
    name: 'flaky',
    description: 'Fails',
    parameters: z.object({}),
    execute: async () => {
      throw new Error('upstream down');
    },
  });

  function failingRun() {
    let call = 0;
    return scriptedBackend(async () => {
      call++;
      return call === 1
        ? {
            id: 'r1',
            content: '',
            toolCalls: [{ id: 'c1', name: 'flaky', arguments: {} }],
            finishReason: 'tool_calls' as const,
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          }
        : answer('gave up');
    });
  }

  const reflection = {
    reflection: {
      id: 'r',
      runId: 'run',
      agentId: 'a',
      timestamp: new Date(),
      action: { type: 'tool_call' as const },
      analysis: { wasSuccessful: false, confidence: 0.5, reasoning: 'the service is down' },
      insights: [],
      iterationIndex: 0,
    },
    shouldAdjustStrategy: false,
  };

  it('reflects on a failed tool call with the error reflection', async () => {
    const { backend } = failingRun();
    await useBackend(backend);
    const onError = vi
      .spyOn(ReflectionEngine.prototype, 'reflectOnError')
      .mockResolvedValue(reflection as never);
    const onToolCall = vi.spyOn(ReflectionEngine.prototype, 'reflectOnToolCall');
    const cog = new Cogitator({ reflection: { enabled: true, reflectAfterError: true } });
    const agent = new Agent({ name: 'a', model: 'openai/x', instructions: 'x', tools: [failing] });

    const result = await cog.run(agent, { input: 'go' });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatchObject({ toolName: 'flaky', error: 'upstream down' });
    expect(onToolCall).not.toHaveBeenCalled();
    expect(result.reflections).toHaveLength(1);
    onError.mockRestore();
    onToolCall.mockRestore();
    await cog.close();
  });

  it('does not reflect on errors unless asked', async () => {
    const { backend } = failingRun();
    await useBackend(backend);
    const onError = vi.spyOn(ReflectionEngine.prototype, 'reflectOnError');
    const cog = new Cogitator({ reflection: { enabled: true } });
    const agent = new Agent({ name: 'a', model: 'openai/x', instructions: 'x', tools: [failing] });

    await cog.run(agent, { input: 'go' });

    expect(onError).not.toHaveBeenCalled();
    onError.mockRestore();
    await cog.close();
  });
});
