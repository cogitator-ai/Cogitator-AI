import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, QueuedCompletion } from '@cogitator-ai/types';
import { ErrorCode } from '@cogitator-ai/types';
import { OpenAIBackend } from '../llm/openai';
import { RetryingBackend } from '../llm/retry';

const api = vi.hoisted(() => ({ create: vi.fn(), retrieve: vi.fn(), cancel: vi.fn() }));

vi.mock('openai', () => ({
  default: class {
    responses = api;
    baseURL = 'https://api.openai.com/v1';
  },
}));

const answer = (status: string, extra: Record<string, unknown> = {}) => ({
  id: 'resp_1',
  status,
  error: null,
  incomplete_details: null,
  background: true,
  service_tier: 'default',
  output:
    status === 'completed'
      ? [
          {
            type: 'message',
            id: 'm',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'pong', annotations: [] }],
          },
        ]
      : [],
  usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
  ...extra,
});
const httpError = (status: number, message = 'nope') =>
  Object.assign(new Error(message), { name: 'APIError', status, error: { message } });

const request = (queued: Partial<QueuedCompletion> = {}, extra: Partial<ChatRequest> = {}) => ({
  model: 'gpt-6-luna',
  messages: [{ role: 'user' as const, content: 'ping' }],
  queued: { window: '2h' as const, ...queued },
  ...extra,
});
const backend = () => new OpenAIBackend({ apiKey: 'k', maxRetries: 0 });
const collect = async <T>(stream: AsyncIterable<T>): Promise<T[]> => {
  const items: T[] = [];
  for await (const item of stream) items.push(item);
  return items;
};
const settle = async <T>(promise: Promise<T>): Promise<T> => {
  promise.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(3_600_000);
  return promise;
};

beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of Object.values(api)) mock.mockReset();
  api.create.mockResolvedValue(answer('queued'));
  api.cancel.mockResolvedValue(answer('cancelled'));
});
afterEach(() => vi.useRealTimers());

describe('OpenAI completion windows', () => {
  it('orders the answer in the background and waits for it, at a discount', async () => {
    api.retrieve
      .mockResolvedValueOnce(answer('queued'))
      .mockResolvedValueOnce(answer('in_progress'))
      .mockResolvedValue(answer('completed'));

    const response = await settle(backend().chat(request({ continuationId: 'run_1' })));

    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create.mock.calls[0]?.[0]).toMatchObject({
      background: true,
      stream: false,
      store: false,
      service_tier: 'default',
      background_options: { completion_window: '2h', continuation_id: 'run_1' },
    });
    expect(api.retrieve).toHaveBeenCalledTimes(3);
    expect(response).toMatchObject({ content: 'pong', usage: { inputTokens: 100, discount: 0.3 } });
  });

  it('takes no discount for an answer OpenAI served another way', async () => {
    api.retrieve.mockResolvedValue(answer('completed', { service_tier: 'priority' }));
    const response = await settle(backend().chat(request({ window: '8h' })));
    expect(response.usage.discount).toBeUndefined();
  });

  it('gives a stream the whole answer as one chunk', async () => {
    api.retrieve.mockResolvedValue(answer('completed'));
    const chunks = await settle(collect(backend().chatStream(request())));
    expect(chunks).toEqual([
      expect.objectContaining({ delta: { content: 'pong' }, finishReason: 'stop' }),
    ]);
  });

  it('gives a stream the reasoning and the tool calls of the answer too', async () => {
    api.retrieve.mockResolvedValue(
      answer('completed', {
        output: [
          { type: 'reasoning', id: 'rs', summary: [{ type: 'summary_text', text: 'Look it up.' }] },
          {
            type: 'function_call',
            id: 'fc',
            call_id: 'call_1',
            name: 'lookup',
            status: 'completed',
            arguments: '{"id":7}',
          },
        ],
      })
    );
    const chunks = await settle(collect(backend().chatStream(request())));
    expect(chunks).toMatchObject([
      {
        delta: {
          reasoning: 'Look it up.',
          toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { id: 7 } }],
        },
        finishReason: 'tool_calls',
      },
    ]);
  });

  it('stores the answer when asked to, and reports its id before it waits', async () => {
    const order: string[] = [];
    api.retrieve.mockImplementation(async () => {
      order.push('poll');
      return answer('completed');
    });
    await settle(
      backend().chat(
        request({
          store: true,
          onQueued: async (id) => {
            await Promise.resolve();
            order.push(id);
          },
        })
      )
    );
    expect(api.create.mock.calls[0]?.[0]).toMatchObject({ store: true });
    expect(order).toEqual(['resp_1', 'poll']);
  });

  it('cancels an answer nobody could note', async () => {
    const onQueued = () => Promise.reject(new Error('the store is down'));
    await expect(settle(backend().chat(request({ onQueued })))).rejects.toThrow('store is down');
    expect(api.cancel).toHaveBeenCalledWith('resp_1');
  });

  it('fetches an answer ordered before instead of ordering it again', async () => {
    api.retrieve.mockResolvedValue(answer('completed'));
    await settle(backend().chat(request({ responseId: 'resp_old' })));
    expect(api.create).not.toHaveBeenCalled();
    expect(api.retrieve.mock.calls[0]?.[0]).toBe('resp_old');
  });

  it.each([
    ['is gone', () => Promise.reject(httpError(404))],
    ['failed', () => Promise.resolve(answer('failed', { error: { code: 'server_error' } }))],
    ['was cancelled', () => Promise.resolve(answer('cancelled'))],
  ])('orders again when the earlier answer %s', async (_name, earlier) => {
    api.retrieve.mockImplementationOnce(earlier).mockResolvedValue(answer('completed'));
    const response = await settle(backend().chat(request({ responseId: 'resp_old' })));
    expect(response.content).toBe('pong');
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['cancelled', () => Promise.resolve(answer('cancelled'))],
    ['deleted', () => Promise.reject(httpError(404))],
  ])('fails when the answer it waits for was %s', async (how, gone) => {
    api.retrieve.mockImplementation(gone);
    await expect(settle(backend().chat(request()))).rejects.toMatchObject({
      code: ErrorCode.LLM_INVALID_RESPONSE,
      message: expect.stringContaining(`resp_1 was ${how}`) as unknown,
    });
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('outlasts failing polls, and a retry goes on waiting for the same answer', async () => {
    for (let at = 0; at < 12; at++) api.retrieve.mockRejectedValueOnce(httpError(503));
    api.retrieve.mockResolvedValue(answer('completed'));
    const response = await settle(new RetryingBackend(backend()).chat(request()));
    expect(response.content).toBe('pong');
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.retrieve).toHaveBeenCalledTimes(13);
  });

  it('orders a new answer for a failed one, and for a request sent again', async () => {
    api.retrieve
      .mockResolvedValueOnce(answer('failed', { error: { code: 'server_error', message: 'x' } }))
      .mockResolvedValue(answer('completed'));
    const retrying = new RetryingBackend(backend());
    const same = request();
    await settle(retrying.chat(same));
    expect(api.create).toHaveBeenCalledTimes(2);
    await settle(retrying.chat(same));
    expect(api.create).toHaveBeenCalledTimes(3);
  });

  it('is not held to requestTimeout', async () => {
    for (let at = 0; at < 20; at++) api.retrieve.mockResolvedValueOnce(answer('queued'));
    api.retrieve.mockResolvedValue(answer('completed'));
    const retrying = new RetryingBackend(backend(), { requestTimeout: 1_000 });
    expect((await settle(retrying.chat(request()))).content).toBe('pong');
    expect((await settle(collect(retrying.chatStream(request())))).length).toBe(1);
    expect(api.cancel).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 1],
    [() => true, 0],
  ])('cancels on abort unless it is kept for another process', async (keepOnAbort, cancelled) => {
    api.retrieve.mockResolvedValue(answer('queued'));
    const controller = new AbortController();
    const waiting = backend().chat(request({ keepOnAbort }, { signal: controller.signal }));
    waiting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort(new Error('enough'));
    await expect(waiting).rejects.toThrow('enough');
    expect(api.cancel).toHaveBeenCalledTimes(cancelled);
  });

  it('orders nothing for a call aborted before', async () => {
    const waiting = backend().chat(request({}, { signal: AbortSignal.abort(new Error('enough')) }));
    await expect(settle(waiting)).rejects.toThrow('enough');
    expect(api.create).not.toHaveBeenCalled();
  });

  it('cancels an answer ordered before when the call that fetches it is aborted', async () => {
    api.retrieve.mockResolvedValue(answer('in_progress'));
    const controller = new AbortController();
    const waiting = backend().chat(
      request({ responseId: 'resp_old' }, { signal: controller.signal })
    );
    waiting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort(new Error('enough'));
    await expect(waiting).rejects.toThrow('enough');
    expect(api.cancel.mock.calls).toEqual([['resp_old']]);
  });

  it('fails with the abort even when OpenAI refuses the cancel', async () => {
    api.retrieve.mockResolvedValue(answer('queued'));
    api.cancel.mockRejectedValue(httpError(409));
    const controller = new AbortController();
    const waiting = backend().chat(request({}, { signal: controller.signal }));
    waiting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort(new Error('enough'));
    await expect(waiting).rejects.toThrow('enough');
  });

  it('cancels an answer ordered while its request was abandoned', async () => {
    let ordered: (value: unknown) => void = () => undefined;
    api.create.mockReturnValue(new Promise((resolve) => (ordered = resolve)));
    api.retrieve.mockResolvedValue(answer('cancelled'));
    const abandoned = new AbortController();
    const waiting = backend().chat(request({ abandoned: abandoned.signal }));
    abandoned.abort();
    ordered(answer('queued'));
    await expect(settle(waiting)).rejects.toThrow('was cancelled');
    expect(api.cancel.mock.calls).toEqual([['resp_1']]);
  });

  it('cancels an answer that was ordered while the call was aborted', async () => {
    let ordered: (value: unknown) => void = () => undefined;
    api.create.mockReturnValue(new Promise((resolve) => (ordered = resolve)));
    const controller = new AbortController();
    const waiting = backend().chat(request({}, { signal: controller.signal }));
    controller.abort(new Error('enough'));
    ordered(answer('queued'));
    await expect(settle(waiting)).rejects.toThrow('enough');
    expect(api.cancel).toHaveBeenCalledWith('resp_1');
  });

  it('cancels an answer it gave up polling for once the request is abandoned', async () => {
    api.retrieve.mockRejectedValue(httpError(503));
    const abandoned = new AbortController();
    const waiting = new RetryingBackend(backend(), { maxRetries: 1 }).chat(
      request({ abandoned: abandoned.signal })
    );
    await expect(settle(waiting)).rejects.toThrow();
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.cancel).not.toHaveBeenCalled();
    abandoned.abort();
    expect(api.cancel).toHaveBeenCalledTimes(1);
    expect(api.cancel).toHaveBeenCalledWith('resp_1');
  });

  it('has nothing to cancel when the request ends with its answer', async () => {
    api.retrieve.mockResolvedValue(answer('completed'));
    const abandoned = new AbortController();
    await settle(backend().chat(request({ abandoned: abandoned.signal })));
    abandoned.abort();
    expect(api.cancel).not.toHaveBeenCalled();
  });

  it('cancels once when a call is aborted and its request abandoned', async () => {
    api.retrieve.mockResolvedValue(answer('queued'));
    const controller = new AbortController();
    const waiting = backend().chat(
      request({ abandoned: controller.signal }, { signal: controller.signal })
    );
    waiting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort(new Error('enough'));
    await expect(waiting).rejects.toThrow('enough');
    expect(api.cancel).toHaveBeenCalledTimes(1);
  });

  it('passes on what OpenAI refuses, without a retry', async () => {
    api.create.mockRejectedValue(httpError(400, 'windows are not supported for this model'));
    await expect(settle(new RetryingBackend(backend()).chat(request()))).rejects.toThrow(
      'not supported for this model'
    );
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('refuses a request it cannot send to the Responses API', async () => {
    const chat = new OpenAIBackend({ apiKey: 'k', api: 'chat-completions' });
    expect(chat.supportsCompletionWindow).toBe(false);
    expect(new OpenAIBackend({ apiKey: 'k', provider: 'groq' }).supportsCompletionWindow).toBe(
      false
    );
    const refusal = { code: ErrorCode.CONFIGURATION_ERROR };
    await expect(chat.chat(request())).rejects.toMatchObject(refusal);
    await expect(backend().chat(request({}, { stop: ['END'] }))).rejects.toMatchObject(refusal);
    expect(api.create).not.toHaveBeenCalled();
  });
});
