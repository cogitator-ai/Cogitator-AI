import type OpenAI from 'openai';
import type { Response } from 'openai/resources/responses/responses';
import {
  isRetryableError,
  type CompletionWindow,
  type QueuedCompletion,
} from '@cogitator-ai/types';
import { getLogger } from '../logger';
import { abortReason, llmInvalidResponse, LLMError, type LLMErrorContext } from './errors';
import type { ResponsesRequestParams } from './openai-responses';

/** What OpenAI takes off its Standard token prices for an answer it may take longer for */
const WINDOW_DISCOUNTS: Record<CompletionWindow, number> = { '2h': 0.3, '8h': 0.4 };

const FIRST_POLL_MS = 2_000;
const LONGEST_POLL_MS = 60_000;
/** Polls that may fail in a row before the call does */
const FAILED_POLLS = 10;

type Responses = Pick<OpenAI['responses'], 'create' | 'retrieve' | 'cancel'>;

interface QueueCall {
  params: ResponsesRequestParams;
  queued: QueuedCompletion;
  signal: AbortSignal | undefined;
  ctx: LLMErrorContext;
  /** The `LLMError` for an error of the SDK */
  wrap: (error: unknown) => Error;
}

/**
 * Orders answers in one of OpenAI's completion windows and waits for them. A call the runtime
 * repeats after its polls failed waits for the answer it ordered first, so nothing is paid twice,
 * and one that asks again with an answer in hand gets a new one.
 */
export class OpenAIResponseQueue {
  /** What each request ordered, `null` once that answer was given or is of no use */
  private readonly ordered = new WeakMap<QueuedCompletion, string | null>();

  constructor(private readonly responses: () => Responses) {}

  /** The finished answer: `completed`, `incomplete` or `failed` */
  async answer(call: QueueCall): Promise<Response> {
    const { queued } = call;
    const known = this.ordered.get(queued);
    const earlier = known === undefined ? queued.responseId : known;
    if (earlier) {
      this.take(queued, earlier);
      const found = await this.wait(earlier, call);
      this.ordered.set(queued, null);
      if (found && found.status !== 'failed' && found.status !== 'cancelled') return found;
      getLogger().warn('An answer ordered before cannot be fetched, it is ordered again', {
        model: call.ctx.model,
        responseId: earlier,
        status: found?.status ?? 'not found',
      });
    }

    const id = await this.order(call);
    const response = await this.wait(id, call);
    this.ordered.set(queued, null);
    if (response && response.status !== 'cancelled') return response;
    throw llmInvalidResponse(
      call.ctx,
      `The answer ${id} was ${response ? 'cancelled' : 'deleted'} before it could be fetched`
    );
  }

  /**
   * Puts the request in the queue. It is sent without the caller's signal: a request dropped on
   * its way may still be taken, and then nobody would cancel it
   */
  private async order(call: QueueCall): Promise<string> {
    const { params, queued, signal, wrap } = call;
    const aborted = abortReason(signal);
    if (aborted) throw aborted;
    let response: Response;
    try {
      response = await this.responses().create({
        ...params,
        stream: false,
        background: true,
        service_tier: 'default',
        store: queued.store === true,
        background_options: {
          completion_window: queued.window,
          ...(queued.continuationId !== undefined && { continuation_id: queued.continuationId }),
        },
      });
    } catch (error) {
      throw abortReason(signal) ?? wrap(error);
    }
    const { id } = response;
    this.take(queued, id);
    try {
      await queued.onQueued?.(id);
    } catch (error) {
      this.cancel(queued, id);
      throw error;
    }
    return id;
  }

  /** Asks for the answer until it is there, undefined when OpenAI does not have it (any more) */
  private async wait(id: string, call: QueueCall): Promise<Response | undefined> {
    const { queued, signal, wrap } = call;
    let delay = FIRST_POLL_MS;
    let failures = 0;
    try {
      for (;;) {
        await pause(delay, signal);
        delay = Math.min(delay * 1.5, LONGEST_POLL_MS);
        try {
          const response = await this.responses().retrieve(id, {}, signal ? { signal } : {});
          failures = 0;
          if (response.status !== 'queued' && response.status !== 'in_progress') return response;
        } catch (error) {
          if (signal?.aborted) break;
          const failure = wrap(error);
          if (failure instanceof LLMError && failure.kind === 'not_found') return undefined;
          if (!isRetryableError(failure) || ++failures >= FAILED_POLLS) throw failure;
        }
      }
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
    if (!queued.keepOnAbort?.()) this.cancel(queued, id);
    throw abortReason(signal) ?? new Error('Aborted');
  }

  /** Remembers what the request waits for, and cancels it if the request is abandoned meanwhile */
  private take(queued: QueuedCompletion, id: string): void {
    if (this.ordered.get(queued) === id) return;
    this.ordered.set(queued, id);
    const { abandoned } = queued;
    if (abandoned?.aborted) this.cancel(queued, id);
    else abandoned?.addEventListener('abort', () => this.cancel(queued, id), { once: true });
  }

  /** Takes an answer nobody got yet back out of the queue, without holding up the caller */
  private cancel(queued: QueuedCompletion, id: string): void {
    if (this.ordered.get(queued) !== id) return;
    this.ordered.set(queued, null);
    this.responses()
      .cancel(id)
      .catch((error: unknown) => {
        getLogger().warn('Could not cancel an answer in the queue, OpenAI may still bill it', {
          responseId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
}

/** The discount `response` was made with, none when OpenAI served it another way */
export function windowDiscount(response: Response, window: CompletionWindow): number | undefined {
  return response.background === true && response.service_tier === 'default'
    ? WINDOW_DISCOUNTS[window]
    : undefined;
}

/** Waits `ms`, rejecting as soon as `signal` aborts */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(abortReason(signal) ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}
