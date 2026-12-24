import type { Tool, ToolCall, ToolResult } from '@cogitator-ai/types';
import { z } from 'zod';
import { ANTHROPIC_WAIT_TOOL } from '../llm/anthropic-async-tools';
import { tool } from '../tool';
import { STOPPED_IN_BACKGROUND } from '../utils/late-results';

/** Most calls of a run in the background at once: a call past it holds its step, as any call does */
export const MAX_BACKGROUND_CALLS = 20;

/** The tool a model waits for its background calls with, as Anthropic names it too */
export const WAIT = 'wait';

/** The tool a model stops a background call with, unless subagents bring theirs, which does both */
export const STOP_CALL = 'task_stop';

/** Longest timer Node.js takes, for a wait that ends by itself */
const NO_TIMEOUT = 2 ** 31 - 1;

/** A call that left its step while its tool still runs */
export interface BackgroundCall {
  toolCall: ToolCall;
  /** What the call comes to. It rejects only with an error that has to end the run */
  result: Promise<ToolResult>;
  /** Aborts the signal of the tool */
  abort: (reason: Error) => void;
}

/**
 * When a call leaves its step for the background: some time after the step let it in, whether its
 * tool runs by then or waits for a lock another call holds, unless `mayLeave` says no then, which
 * keeps it in the step until it returns
 */
export class StepExit {
  /** Resolves once the call left its step */
  readonly left: Promise<void>;
  private leave: () => void = () => undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ended = false;

  constructor(private readonly mayLeave: () => boolean) {
    this.left = new Promise((resolve) => {
      this.leave = resolve;
    });
  }

  /** The step let the call in, which may leave `afterMs` from now, never when undefined */
  start(afterMs: number | undefined): void {
    clearTimeout(this.timer);
    if (afterMs === undefined || this.ended) return;
    this.timer = setTimeout(
      () => {
        if (this.mayLeave()) this.leave();
      },
      Math.min(afterMs, NO_TIMEOUT)
    );
  }

  /** The call returned or left */
  end(): void {
    this.ended = true;
    clearTimeout(this.timer);
  }
}

/** A background call the model has not read the outcome of */
export interface LateResult {
  toolCall: ToolCall;
  result: ToolResult;
}

/**
 * The background calls of one run: those going on, and those that ended and wait for the model to
 * read them. The run takes the ended ones before each model call, waits for the rest before it
 * stops, and stops them when it ends in any other way.
 */
export class BackgroundCalls {
  private readonly going = new Map<
    string,
    { toolCall: ToolCall; stop: (reason: string) => void }
  >();
  private ended: LateResult[] = [];
  private failure: { error: unknown } | undefined;
  private readonly waiters = new Set<() => void>();
  /** How many calls the model made in its last turn, a `wait` among others holds nothing */
  turnCalls = 0;

  /**
   * @param onEnd hears of each call once, as it ends
   * @param steered whether a steering message waits for the model, which ends a `wait`
   */
  constructor(
    private readonly onEnd: (late: LateResult) => void,
    readonly steered: () => boolean = () => false
  ) {}

  /** Whether one more call may go to the background */
  get free(): boolean {
    return this.going.size < MAX_BACKGROUND_CALLS;
  }

  /** How many calls go on */
  get running(): number {
    return this.going.size;
  }

  /** Whether the model has an outcome to read, now or later */
  get pending(): boolean {
    return this.going.size > 0 || this.ready;
  }

  /** Whether the model has an outcome to read now */
  get ready(): boolean {
    return this.ended.length > 0 || this.failure !== undefined;
  }

  add(call: BackgroundCall): void {
    const { toolCall } = call;
    const end = (result: ToolResult) => {
      if (!this.going.delete(toolCall.id)) return;
      const late = { toolCall, result };
      this.ended.push(late);
      this.onEnd(late);
      this.wake();
    };
    this.going.set(toolCall.id, {
      toolCall,
      stop: (reason) => {
        end(stoppedResult(toolCall));
        call.abort(new Error(reason));
      },
    });
    call.result.then(end, (error: unknown) => {
      if (!this.going.delete(toolCall.id)) return;
      this.failure ??= { error };
      this.wake();
    });
  }

  /** Takes over a call of a run that stopped: with the result that came back, else as stopped */
  restore(toolCall: ToolCall, result: ToolResult | undefined): void {
    const late = { toolCall, result: result ?? stoppedResult(toolCall) };
    this.ended.push(late);
    if (!result) this.onEnd(late);
  }

  /** The outcomes the model has not read, taken once. Throws the error a call ended the run with */
  take(): LateResult[] {
    if (this.failure) throw this.failure.error;
    return this.takeEnded();
  }

  /** {@link take} for a run that ends anyway, whatever a call failed it with */
  takeEnded(): LateResult[] {
    return this.ended.splice(0);
  }

  /** The outcomes the model has not read, left where they are */
  get unread(): readonly LateResult[] {
    return this.ended;
  }

  /** Stops the call `id`, false when it does not go on */
  stop(id: string, reason: string): boolean {
    const call = this.going.get(id);
    call?.stop(reason);
    return call !== undefined;
  }

  stopAll(reason: string): void {
    for (const id of [...this.going.keys()]) this.stop(id, reason);
  }

  /** Whether the model has not read the outcome of the call `id` yet */
  has(id: string): boolean {
    return this.going.has(id) || this.ended.some((late) => late.toolCall.id === id);
  }

  /** Takes the outcome of the call `id` back when it ended already, so its step has it at once */
  reclaim(id: string): LateResult | undefined {
    if (this.failure) throw this.failure.error;
    const at = this.ended.findIndex((late) => late.toolCall.id === id);
    return at === -1 ? undefined : this.ended.splice(at, 1)[0];
  }

  /** Lets go of the calls that go on without a word: another process has the run now */
  abandon(): void {
    const calls = [...this.going.values()];
    this.going.clear();
    for (const call of calls) call.stop('The run went on in another process');
  }

  /** Makes a wait look again whether it may end */
  wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  /**
   * Waits until an outcome is there to read, `interrupted` says something else asks for the model
   * ({@link wake} makes it look), no call goes on, or `ms` passed. Rejects when `signal` aborts
   */
  async news(signal: AbortSignal, interrupted: () => boolean, ms?: number): Promise<void> {
    const over = () => this.ready || this.going.size === 0 || interrupted();
    signal.throwIfAborted();
    if (over()) return;
    await new Promise<void>((resolve, reject) => {
      const settle = (done: () => void) => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        signal.removeEventListener('abort', onAbort);
        done();
      };
      const waiter = () => {
        if (over()) settle(resolve);
      };
      const onAbort = () => settle(() => reject(signal.reason as Error));
      const timer =
        ms === undefined
          ? undefined
          : setTimeout(() => settle(resolve), Math.min(Math.max(ms, 0), NO_TIMEOUT));
      this.waiters.add(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}

function stoppedResult(toolCall: ToolCall): ToolResult {
  return {
    callId: toolCall.id,
    name: toolCall.name,
    result: null,
    error: `${toolCall.id}: ${STOPPED_IN_BACKGROUND}`,
  };
}

/** The `wait` tool of a run with background calls */
export function waitTool(calls: BackgroundCalls): Tool {
  return tool({
    name: WAIT,
    description:
      'Waits until a tool call you left running in the background returns. Call it alone, and only when you have nothing else to do: results also come on their own while you work',
    parameters: z.object({
      timeout_seconds: z
        .number()
        .positive()
        .optional()
        .describe('Stop waiting after this many seconds, the calls go on'),
    }),
    annotations: { readOnlyHint: true },
    providerTypes: { anthropic: ANTHROPIC_WAIT_TOOL },
    timeout: NO_TIMEOUT,
    execute: async ({ timeout_seconds }, { signal }) => {
      if (!calls.pending) return 'No call is running.';
      const since = Date.now();
      if (calls.turnCalls <= 1) {
        const ms = timeout_seconds === undefined ? undefined : timeout_seconds * 1000;
        await calls.news(signal, calls.steered, ms);
      }
      if (calls.ready) return 'A result arrived.';
      return `No news. The wait ended after ${Math.round((Date.now() - since) / 1000)} seconds.`;
    },
  }) as Tool;
}

/** Stops the background call `id` for the model, undefined when no such call goes on */
export function stopCall(
  calls: BackgroundCalls,
  id: string
): { task_id: string; status: 'stopped' } | undefined {
  return calls.stop(id, `Stopped with ${STOP_CALL}`)
    ? { task_id: id, status: 'stopped' }
    : undefined;
}

/** The `task_stop` tool of a run with background calls and no subagents */
export function stopCallTool(calls: BackgroundCalls): Tool {
  return tool({
    name: STOP_CALL,
    description: 'Stops a tool call you left running in the background',
    parameters: z.object({
      task_id: z.string().min(1).describe('The id of the call, as its first answer names it'),
    }),
    execute: async ({ task_id }) =>
      stopCall(calls, task_id) ?? { error: `No call "${task_id}" is running` },
  }) as Tool;
}
