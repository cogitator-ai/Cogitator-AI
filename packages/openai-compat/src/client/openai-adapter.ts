/**
 * OpenAI SDK Adapter
 *
 * Implements the OpenAI Assistants API semantics on top of Cogitator.
 */

import { type Cogitator, Agent, isPausedRun, pendingQuestions } from '@cogitator-ai/core';
import {
  CogitatorError,
  type ImageInput,
  type ResponseFormat as AgentResponseFormat,
  type KeptModelTurn,
  type RunOptions,
  type Span,
  type Tool,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolCall as AgentToolCall,
  type ToolResult,
} from '@cogitator-ai/types';
import { EventEmitter } from 'events';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import {
  ThreadManager,
  assistantMessage,
  type LLMThreadMessage,
  type StoredAssistant,
  type StoredThread,
} from './thread-manager';
import type { ThreadStorage } from './storage';
import { InvalidRequestError, unansweredQuestionsError } from './errors';
import { RunStepRecorder, isSettledStep, settledEvent, type RunStepEventType } from './run-steps';
import type {
  Assistant,
  AssistantTool,
  CreateMessageRequest,
  FunctionDefinition,
  Run,
  RunError,
  RunStatus,
  RunStep,
  RunStepDelta,
  Message,
  MessageDelta,
  MessageIncompleteReason,
  CreateRunRequest,
  ResponseFormat,
  SubmitToolOutputsRequest,
  Thread,
  ToolCall,
} from '../types/openai-types';

export type StreamEventType =
  | 'thread.run.created'
  | 'thread.run.queued'
  | 'thread.run.in_progress'
  | 'thread.run.requires_action'
  | 'thread.run.completed'
  | 'thread.run.failed'
  | 'thread.run.cancelling'
  | 'thread.run.cancelled'
  | 'thread.run.expired'
  | 'thread.run.incomplete'
  | RunStepEventType
  | 'thread.message.created'
  | 'thread.message.in_progress'
  | 'thread.message.delta'
  | 'thread.message.completed'
  | 'thread.message.incomplete'
  | 'done'
  | 'error';

export type StreamEventData = Run | RunStep | RunStepDelta | Message | MessageDelta | string;

export interface StreamEmitterEvents {
  event: [type: StreamEventType, data: StreamEventData];
  error: [error: Error];
  end: [];
}

export interface RunStreamEvent {
  event: StreamEventType;
  data: StreamEventData;
}

export interface OpenAIAdapterOptions {
  /** Server-side Cogitator tools available to every run */
  tools?: Tool[];

  /**
   * Model used when an assistant/run asks for the advertised `cogitator`
   * model id (the one listed by `GET /v1/models`).
   */
  defaultModel?: string;

  /** Maximum number of finished runs kept in memory, with their steps (default: 10 000) */
  maxStoredRuns?: number;

  /**
   * Persistence for assistants, threads, messages and files (default: in-memory).
   * Runs are not persisted: they live in the memory of the process that
   * created them, whatever the storage.
   */
  storage?: ThreadStorage;
}

export const COGITATOR_MODEL_ID = 'cogitator';

const ACTIVE_STATUSES: readonly RunStatus[] = [
  'queued',
  'in_progress',
  'requires_action',
  'cancelling',
];
const RUN_TTL_SECONDS = 600;
const CHARS_PER_TOKEN = 4;
const TRANSCRIPT_HEADER = 'Conversation so far:\n\n';

/** The tool calls a run waits on in `requires_action`, and how the outputs reach it. */
interface PendingToolOutputs {
  calls: ToolCall[];
  resolve: (outputs: Map<string, string>) => void;
  reject: (error: Error) => void;
}

interface RunState {
  run: Run;
  /** The API key owner that created the run, when the server scopes runs by key */
  owner?: string;
  steps: RunStepRecorder;
  abortController: AbortController;
  emitter: EventEmitter<StreamEmitterEvents>;
  events: RunStreamEvent[];
  ended: boolean;
  pending?: PendingToolOutputs;
  /** Whether the client that started or last resumed the run reads its tokens */
  stream: boolean;
  /** Outputs the client submitted for its function calls, by tool call id */
  clientOutputs: Map<string, string>;
  /** Stores of the messages the run wrote, awaited before the run completes */
  messageWrites: Promise<unknown>[];
  /**
   * Events waiting for a message store to finish, delivered in order: the event of a sealed
   * message goes out once it is stored, and every event after it waits its turn
   */
  outbox: Promise<void>;
  /** Events in `outbox` not delivered yet */
  queued: number;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

/** The assistant message a run writes, from its first token to the stored message. */
interface RunMessage {
  id: string;
  /** Unix seconds of its first token, which the stored message keeps */
  createdAt: number;
  announced: boolean;
  written: boolean;
  text: string;
}

function newRunMessage(): RunMessage {
  return {
    id: `msg_${nanoid()}`,
    createdAt: nowSeconds(),
    announced: false,
    written: false,
    text: '',
  };
}

class RunTerminatedError extends Error {
  constructor(readonly status: 'cancelled' | 'expired') {
    super(status === 'cancelled' ? 'Run was cancelled' : 'Run expired waiting for tool outputs');
    this.name = 'RunTerminatedError';
  }
}

class PromptBudgetExceededError extends Error {
  constructor(maxPromptTokens: number) {
    super(`The prompt does not fit in max_prompt_tokens (${maxPromptTokens})`);
    this.name = 'PromptBudgetExceededError';
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function isActive(status: RunStatus): boolean {
  return ACTIVE_STATUSES.includes(status);
}

/**
 * Whether `requester` may use a thread or run of `owner`. Everything is reachable without a
 * requester (no API keys configured, or a direct adapter call), and a thread stored before key
 * scoping has no owner, so every key reaches it.
 */
function canAccess(owner: string | undefined, requester: string | undefined): boolean {
  return owner === undefined || requester === undefined || owner === requester;
}

/** The agent response format and extra instructions for an OpenAI `response_format`. */
export function toAgentResponseFormat(format: ResponseFormat | undefined): {
  responseFormat?: AgentResponseFormat;
  instructions?: string;
} {
  if (!format || format === 'auto' || format.type === 'text') return {};
  if (format.type === 'json_object') return { responseFormat: { type: 'json' } };
  return {
    responseFormat: { type: 'json' },
    instructions: `Respond with a JSON object that matches this JSON Schema (${format.json_schema.name}):\n${JSON.stringify(format.json_schema.schema)}`,
  };
}

/** A Zod schema from the JSON Schema of a function, accepting any object when it cannot be converted. */
export function toZodParameters(schema: Record<string, unknown> | undefined): z.ZodType {
  try {
    return z.fromJSONSchema(schema ?? { type: 'object', properties: {} });
  } catch {
    return z.record(z.string(), z.unknown());
  }
}

function renderMessage(message: LLMThreadMessage): string {
  return `${message.role === 'assistant' ? 'Assistant' : 'User'}: ${message.content}`;
}

function renderInput(prior: LLMThreadMessage[], current: LLMThreadMessage): string {
  if (prior.length === 0) return current.content;
  return `${TRANSCRIPT_HEADER}${prior.map(renderMessage).join('\n\n')}\n\n${renderMessage(current)}`;
}

/** Rough token count (4 characters per token), the estimate the prompt budget is held to. */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * The most recent part of `prior` that fits in `budget` tokens next to the
 * current message, or null when the current message alone does not fit.
 */
function fitPromptBudget(
  prior: LLMThreadMessage[],
  current: LLMThreadMessage,
  budget: number
): LLMThreadMessage[] | null {
  if (estimateTokens(current.content) > budget) return null;

  const fixedCost = estimateTokens(`${TRANSCRIPT_HEADER}${renderMessage(current)}`);
  const costs = prior.map((message) => estimateTokens(`${renderMessage(message)}\n\n`));
  let total = fixedCost + costs.reduce((sum, cost) => sum + cost, 0);
  let start = 0;
  while (start < prior.length && total > budget) {
    total -= costs[start];
    start++;
  }
  return start < prior.length ? prior.slice(start) : [];
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

const APPROVING_OUTPUTS = new Set(['approve', 'approved', 'yes', 'true']);

/**
 * The decision a client gives as the output of a server tool call that needs approval:
 * `{"approved": true}` or `approve` lets it run, `{"approved": false, "reason": "..."}` declines it
 * with the reason, and any other output declines it with that output as the reason, so nothing
 * ambiguous ever runs the tool.
 */
export function toolOutputToDecision(output: string): ToolApprovalDecision {
  const text = output.trim();
  if (APPROVING_OUTPUTS.has(text.toLowerCase())) return { approved: true };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === true) return { approved: true };
    if (typeof parsed === 'string' && APPROVING_OUTPUTS.has(parsed.trim().toLowerCase())) {
      return { approved: true };
    }
    if (typeof parsed === 'object' && parsed !== null && 'approved' in parsed) {
      const { approved, reason } = parsed as { approved: unknown; reason?: unknown };
      if (approved === true) return { approved: true };
      if (approved === false) {
        return { approved: false, ...(typeof reason === 'string' && reason && { reason }) };
      }
    }
  } catch {
    return { approved: false, reason: text || 'Declined by the client' };
  }
  return { approved: false, reason: text || 'Declined by the client' };
}

function toFunctionCall(request: ToolApprovalRequest): ToolCall {
  return {
    id: request.toolCallId,
    type: 'function',
    function: { name: request.toolName, arguments: JSON.stringify(request.arguments) },
  };
}

/**
 * OpenAI SDK Adapter
 *
 * Runs execute and are kept in this process: a run is only visible, cancellable
 * and resumable (`submit_tool_outputs`) through the adapter that created it,
 * and is lost when the process exits. Serve one adapter per thread set (a single
 * instance, or sticky routing by thread) when running several processes.
 *
 * @example
 * ```typescript
 * const adapter = createOpenAIAdapter(cogitator, { tools: [calculator] });
 * const assistant = await adapter.createAssistant({ model: 'openai/gpt-6.2-sol' });
 * ```
 */
export class OpenAIAdapter {
  private cogitator: Cogitator;
  private threadManager: ThreadManager;
  private runs = new Map<string, RunState>();
  private activeRunByThread = new Map<string, string>();
  private tools: Tool[];
  private defaultModel?: string;
  private maxStoredRuns: number;

  constructor(cogitator: Cogitator, options?: OpenAIAdapterOptions) {
    this.cogitator = cogitator;
    this.threadManager = new ThreadManager(options?.storage);
    this.tools = options?.tools ?? [];
    this.defaultModel = options?.defaultModel;
    this.maxStoredRuns = options?.maxStoredRuns ?? 10_000;
  }

  /**
   * Get the thread manager for direct access
   */
  getThreadManager(): ThreadManager {
    return this.threadManager;
  }

  async createAssistant(params: {
    model: string;
    name?: string;
    description?: string;
    instructions?: string;
    tools?: AssistantTool[];
    metadata?: Record<string, string>;
    temperature?: number;
    top_p?: number;
    response_format?: ResponseFormat;
  }): Promise<Assistant> {
    const stored = await this.threadManager.createAssistant(params);
    return this.toAssistant(stored);
  }

  async getAssistant(id: string): Promise<Assistant | undefined> {
    const stored = await this.threadManager.getAssistant(id);
    return stored ? this.toAssistant(stored) : undefined;
  }

  async updateAssistant(
    id: string,
    updates: Partial<{
      model: string;
      name: string;
      description: string;
      instructions: string;
      tools: AssistantTool[];
      metadata: Record<string, string>;
      temperature: number;
      top_p: number;
      response_format: ResponseFormat;
    }>
  ): Promise<Assistant | undefined> {
    const stored = await this.threadManager.updateAssistant(id, updates);
    return stored ? this.toAssistant(stored) : undefined;
  }

  async deleteAssistant(id: string): Promise<boolean> {
    return this.threadManager.deleteAssistant(id);
  }

  async listAssistants(): Promise<Assistant[]> {
    const assistants = await this.threadManager.listAssistants();
    return assistants.map((s) => this.toAssistant(s));
  }

  private toAssistant(stored: StoredAssistant): Assistant {
    return {
      id: stored.id,
      object: 'assistant',
      created_at: stored.created_at,
      name: stored.name,
      description: stored.description ?? null,
      model: stored.model,
      instructions: stored.instructions,
      tools: stored.tools,
      metadata: stored.metadata,
      temperature: stored.temperature,
      top_p: stored.top_p,
      response_format: stored.response_format,
    };
  }

  /**
   * Create a thread. With an `owner` (the API key that created it, see the server's `apiKeys`),
   * only that owner reaches the thread, its messages and its runs.
   *
   * The thread, message and run methods below take the `owner` of the caller last: a thread or
   * run of another owner is treated as missing. Without one, nothing is scoped.
   */
  async createThread(metadata?: Record<string, string>, owner?: string): Promise<Thread> {
    return this.threadManager.createThread(metadata, owner);
  }

  async getThread(id: string, owner?: string): Promise<Thread | undefined> {
    return (await this.accessibleThread(id, owner))?.thread;
  }

  async updateThread(
    id: string,
    updates: { metadata?: Record<string, string> },
    owner?: string
  ): Promise<Thread | undefined> {
    if (!(await this.accessibleThread(id, owner))) return undefined;
    return this.threadManager.updateThread(id, updates);
  }

  async deleteThread(id: string, owner?: string): Promise<boolean> {
    if (!(await this.accessibleThread(id, owner))) return false;
    return this.threadManager.deleteThread(id);
  }

  async addMessage(
    threadId: string,
    params: CreateMessageRequest,
    owner?: string
  ): Promise<Message | undefined> {
    if (!(await this.accessibleThread(threadId, owner))) return undefined;
    return this.threadManager.addMessage(threadId, params);
  }

  async getMessage(
    threadId: string,
    messageId: string,
    owner?: string
  ): Promise<Message | undefined> {
    const stored = await this.accessibleThread(threadId, owner);
    return stored?.messages.find((message) => message.id === messageId);
  }

  async listMessages(
    threadId: string,
    options?: {
      limit?: number;
      order?: 'asc' | 'desc';
      after?: string;
      before?: string;
      run_id?: string;
    },
    owner?: string
  ): Promise<Message[]> {
    if (!(await this.accessibleThread(threadId, owner))) return [];
    return this.threadManager.listMessages(threadId, options);
  }

  private async accessibleThread(
    id: string,
    owner: string | undefined
  ): Promise<StoredThread | undefined> {
    const stored = await this.threadManager.getStoredThread(id);
    return stored && canAccess(stored.owner, owner) ? stored : undefined;
  }

  private accessibleRun(
    threadId: string,
    runId: string,
    owner: string | undefined
  ): RunState | undefined {
    const state = this.runs.get(runId);
    return state?.run.thread_id === threadId && canAccess(state.owner, owner) ? state : undefined;
  }

  /**
   * Create a run and start executing it in the background.
   *
   * Rejects when the assistant or thread does not exist (or the thread belongs to another
   * `owner`), or when the thread already has an active run.
   */
  async createRun(threadId: string, request: CreateRunRequest, owner?: string): Promise<Run> {
    const assistant = await this.threadManager.getAssistant(request.assistant_id);
    if (!assistant) {
      throw new InvalidRequestError(`Assistant ${request.assistant_id} not found`, 'assistant_id');
    }

    const thread = await this.accessibleThread(threadId, owner);
    if (!thread) {
      throw new InvalidRequestError(`Thread ${threadId} not found`);
    }

    const activeRunId = this.activeRunByThread.get(threadId);
    if (activeRunId) {
      const visible = this.accessibleRun(threadId, activeRunId, owner) !== undefined;
      throw new InvalidRequestError(
        `Thread ${threadId} already has an active run${visible ? ` ${activeRunId}` : ''}.`
      );
    }
    if (request.max_prompt_tokens !== undefined && !isPositiveInteger(request.max_prompt_tokens)) {
      throw new InvalidRequestError(
        'max_prompt_tokens must be a positive integer',
        'max_prompt_tokens'
      );
    }

    const runId = `run_${nanoid()}`;
    const now = nowSeconds();

    const run: Run = {
      id: runId,
      object: 'thread.run',
      created_at: now,
      thread_id: threadId,
      assistant_id: request.assistant_id,
      status: 'queued',
      required_action: null,
      last_error: null,
      expires_at: now + RUN_TTL_SECONDS,
      started_at: null,
      cancelled_at: null,
      failed_at: null,
      completed_at: null,
      incomplete_details: null,
      model: request.model ?? assistant.model,
      instructions: request.instructions ?? assistant.instructions,
      tools: request.tools ?? assistant.tools,
      metadata: request.metadata ?? {},
      usage: null,
      temperature: request.temperature ?? assistant.temperature,
      top_p: request.top_p ?? assistant.top_p,
      max_prompt_tokens: request.max_prompt_tokens,
      max_completion_tokens: request.max_completion_tokens,
      truncation_strategy: request.truncation_strategy,
      response_format: request.response_format ?? assistant.response_format,
      tool_choice: request.tool_choice,
      parallel_tool_calls: request.parallel_tool_calls,
    };

    const state: RunState = {
      run,
      ...(owner !== undefined && { owner }),
      steps: new RunStepRecorder(run, (event, data) => this.emitStep(state, event, data)),
      abortController: new AbortController(),
      emitter: new EventEmitter<StreamEmitterEvents>(),
      events: [],
      ended: false,
      stream: !!request.stream,
      clientOutputs: new Map(),
      messageWrites: [],
      outbox: Promise.resolve(),
      queued: 0,
    };
    this.runs.set(runId, state);
    this.activeRunByThread.set(threadId, runId);
    this.evictFinishedRuns();

    try {
      for (const msg of request.additional_messages ?? []) {
        await this.threadManager.addMessage(threadId, msg);
      }
    } catch (error) {
      this.runs.delete(runId);
      this.activeRunByThread.delete(threadId);
      throw error;
    }

    this.emit(state, 'thread.run.created', run);
    this.emit(state, 'thread.run.queued', run);

    void this.executeRun(state, assistant, request);

    return structuredClone(run);
  }

  /**
   * Get a run by ID
   */
  getRun(threadId: string, runId: string, owner?: string): Run | undefined {
    const state = this.accessibleRun(threadId, runId, owner);
    return state ? structuredClone(state.run) : undefined;
  }

  /**
   * List runs of a thread, newest first
   */
  listRuns(threadId: string, owner?: string): Run[] {
    return Array.from(this.runs.values())
      .filter((state) => state.run.thread_id === threadId && canAccess(state.owner, owner))
      .map((state) => structuredClone(state.run))
      .reverse();
  }

  /**
   * The steps of a run in the order they were created, or undefined when there is no such run.
   * Steps are kept with their run (see `maxStoredRuns`).
   */
  listRunSteps(threadId: string, runId: string, owner?: string): RunStep[] | undefined {
    return this.accessibleRun(threadId, runId, owner)?.steps.list();
  }

  getRunStep(threadId: string, runId: string, stepId: string, owner?: string): RunStep | undefined {
    return this.accessibleRun(threadId, runId, owner)?.steps.get(stepId);
  }

  /**
   * Cancel a run. Throws when the run already finished.
   */
  cancelRun(threadId: string, runId: string, owner?: string): Run | undefined {
    const state = this.accessibleRun(threadId, runId, owner);
    if (!state) {
      return undefined;
    }
    if (!isActive(state.run.status) || state.run.status === 'cancelling') {
      throw new InvalidRequestError(`Cannot cancel run with status '${state.run.status}'.`);
    }

    state.run.status = 'cancelling';
    this.emit(state, 'thread.run.cancelling', state.run);
    this.terminate(state, new RunTerminatedError('cancelled'));
    return structuredClone(state.run);
  }

  /**
   * Submit outputs for the tool calls of a run that requires action. Outputs for every pending
   * tool call must be provided: the result of a client-side function, or the decision on a
   * server tool that needs approval (see `toolOutputToDecision`).
   */
  async submitToolOutputs(
    threadId: string,
    runId: string,
    request: SubmitToolOutputsRequest,
    owner?: string
  ): Promise<Run | undefined> {
    const state = this.accessibleRun(threadId, runId, owner);
    if (!state) {
      return undefined;
    }

    const pending = state.pending;
    if (state.run.status !== 'requires_action' || !pending) {
      throw new InvalidRequestError(
        `Run is not waiting for tool outputs (status: '${state.run.status}').`
      );
    }

    const outputs = new Map(
      (request.tool_outputs ?? []).map((output) => [output.tool_call_id, output.output])
    );
    const missing = pending.calls.filter((call) => !outputs.has(call.id));
    if (missing.length > 0) {
      throw new InvalidRequestError(
        `Missing tool outputs for tool calls: ${missing.map((call) => call.id).join(', ')}`,
        'tool_outputs'
      );
    }
    const unknown = [...outputs.keys()].filter(
      (id) => !pending.calls.some((call) => call.id === id)
    );
    if (unknown.length > 0) {
      throw new InvalidRequestError(`Unknown tool call ids: ${unknown.join(', ')}`, 'tool_outputs');
    }

    state.pending = undefined;
    state.stream = !!request.stream;
    this.clearExpiry(state);
    state.run.status = 'in_progress';
    state.run.required_action = null;
    this.emit(state, 'thread.run.in_progress', state.run);

    pending.resolve(outputs);

    return structuredClone(state.run);
  }

  /**
   * Get the event emitter of a run (all runs have one)
   */
  getStreamEmitter(runId: string): EventEmitter<StreamEmitterEvents> | undefined {
    return this.runs.get(runId)?.emitter;
  }

  /**
   * Position in the run's event log; pass it to {@link streamRunEvents} to
   * stream only events emitted after this point.
   */
  getRunEventCursor(runId: string): number {
    const state = this.runs.get(runId);
    return state ? state.events.length + state.queued : 0;
  }

  /**
   * Stream run events as server-sent-event payloads, starting at `fromIndex`
   * of the run's event log (0 replays the whole run). The stream ends after the
   * next `done` event, which follows a terminal status or `requires_action`.
   */
  async *streamRunEvents(runId: string, fromIndex = 0): AsyncGenerator<RunStreamEvent> {
    const state = this.runs.get(runId);
    if (!state) return;

    let index = fromIndex;
    let wake: (() => void) | null = null;
    const onEvent = () => {
      if (wake) {
        wake();
        wake = null;
      }
    };
    state.emitter.on('event', onEvent);
    state.emitter.on('end', onEvent);

    try {
      while (true) {
        if (index < state.events.length) {
          const event = state.events[index++];
          yield event;
          if (event.event === 'done') return;
          continue;
        }
        if (state.ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      state.emitter.off('event', onEvent);
      state.emitter.off('end', onEvent);
    }
  }

  private emit(state: RunState, event: StreamEventType, data: StreamEventData): void {
    const payload: RunStreamEvent = {
      event,
      data: typeof data === 'string' ? data : structuredClone(data),
    };
    if (state.queued === 0) {
      this.deliver(state, payload);
      return;
    }
    this.enqueue(state, async () => this.deliver(state, payload));
  }

  /**
   * Emit a step event. The settle event of a step that waits in the outbox is named by the
   * status the step has when it goes out, so a message step whose message was not stored after
   * all goes out failed.
   */
  private emitStep(state: RunState, event: RunStepEventType, data: RunStep | RunStepDelta): void {
    if (state.queued === 0 || !isSettledStep(data)) {
      this.emit(state, event, data);
      return;
    }
    this.enqueue(state, async () =>
      this.deliver(state, { event: settledEvent(data), data: structuredClone(data) })
    );
  }

  /** Send an event to the run's listeners: one that throws is logged and never stops the run */
  private deliver(state: RunState, payload: RunStreamEvent): void {
    state.events.push(payload);
    try {
      state.emitter.emit('event', payload.event, payload.data);
    } catch (error) {
      console.error(`[CogitatorOpenAI] A listener of run ${state.run.id} failed:`, error);
    }
  }

  /** Runs `step` once every event queued before it is out, holding back the events after it */
  private enqueue(state: RunState, step: () => Promise<void>): void {
    state.queued++;
    state.outbox = state.outbox
      .then(step)
      .catch((error: unknown) => {
        console.error(`[CogitatorOpenAI] Run ${state.run.id} could not send an event:`, error);
      })
      .finally(() => {
        state.queued--;
      });
  }

  private end(state: RunState): void {
    if (state.queued > 0) {
      void state.outbox.then(() => this.end(state));
      return;
    }
    if (state.ended) return;
    state.ended = true;
    this.clearExpiry(state);
    if (this.activeRunByThread.get(state.run.thread_id) === state.run.id) {
      this.activeRunByThread.delete(state.run.thread_id);
    }
    state.emitter.emit('end');
  }

  private clearExpiry(state: RunState): void {
    if (state.expiryTimer !== undefined) {
      clearTimeout(state.expiryTimer);
      state.expiryTimer = undefined;
    }
  }

  /** Stops the run with `reason`: a cancel, an expiry, or a store of its messages that failed */
  private terminate(state: RunState, reason: Error): void {
    this.clearExpiry(state);
    const pending = state.pending;
    state.pending = undefined;
    pending?.reject(reason);
    state.abortController.abort(reason);
  }

  private evictFinishedRuns(): void {
    if (this.runs.size <= this.maxStoredRuns) return;
    for (const [id, state] of this.runs) {
      if (this.runs.size <= this.maxStoredRuns) return;
      if (state.ended) this.runs.delete(id);
    }
  }

  /**
   * What the client learns of a failed run: the message of an
   * `InvalidRequestError` or a `CogitatorError`; any other error is logged
   * and reported as a generic server error.
   */
  private clientErrorMessage(run: Run, error: unknown): string {
    if (error instanceof InvalidRequestError || CogitatorError.isCogitatorError(error)) {
      return error.message;
    }
    console.error(`[CogitatorOpenAI] Run ${run.id} failed:`, error);
    return 'Internal server error';
  }

  private resolveModel(model: string): string {
    if (model !== COGITATOR_MODEL_ID) return model;
    if (!this.defaultModel) {
      throw new InvalidRequestError(
        `Model '${COGITATOR_MODEL_ID}' requires the server to be configured with a defaultModel`,
        'model'
      );
    }
    return this.defaultModel;
  }

  /**
   * Turn assistant `function` tools into Cogitator tools the API client executes. Each one needs
   * approval, so the run pauses before calling it and the call reaches the client through
   * `requires_action`; the run resumes once the client submitted its output, which the tool then
   * returns. While the client works the run is paused, not running, so its timeout does not run
   * against the client's time (the run's `expires_at` bounds that).
   */
  private createClientTools(state: RunState, definitions: FunctionDefinition[]): Tool[] {
    return definitions.map((definition) => {
      const parameters = toZodParameters(definition.parameters);
      return {
        name: definition.name,
        description: definition.description ?? definition.name,
        parameters,
        requiresApproval: true,
        execute: async (_args: unknown, context) => {
          const output =
            context.toolCallId !== undefined
              ? state.clientOutputs.get(context.toolCallId)
              : undefined;
          if (output === undefined) {
            throw new Error(
              `Function "${definition.name}" runs on the API client, which submitted no output for this call`
            );
          }
          return output;
        },
        toJSON: () => {
          const schema = (definition.parameters ?? {}) as {
            properties?: Record<string, unknown>;
            required?: string[];
          };
          return {
            name: definition.name,
            description: definition.description ?? definition.name,
            parameters: {
              type: 'object',
              properties: schema.properties ?? {},
              required: schema.required,
            },
          };
        },
      } satisfies Tool<unknown, string>;
    });
  }

  /**
   * Put the run in `requires_action` with `calls` and wait for the client's outputs, or for the
   * run to be cancelled or to expire (`RUN_TTL_SECONDS`). The messages before the pause are
   * stored and their events sent first, so a client that sees `requires_action` has all of them,
   * and a store that failed fails the run instead.
   */
  private async awaitToolOutputs(state: RunState, calls: ToolCall[]): Promise<Map<string, string>> {
    await Promise.all(state.messageWrites);
    await state.outbox;
    const { signal } = state.abortController;
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new RunTerminatedError('cancelled');
    }
    return new Promise<Map<string, string>>((resolve, reject) => {
      state.pending = { calls, resolve, reject };
      state.run.status = 'requires_action';
      state.run.required_action = {
        type: 'submit_tool_outputs',
        submit_tool_outputs: { tool_calls: calls },
      };
      state.run.expires_at = nowSeconds() + RUN_TTL_SECONDS;
      this.emit(state, 'thread.run.requires_action', state.run);
      this.emit(state, 'done', '[DONE]');

      this.clearExpiry(state);
      state.expiryTimer = setTimeout(() => {
        this.terminate(state, new RunTerminatedError('expired'));
      }, RUN_TTL_SECONDS * 1000);
    });
  }

  /**
   * The decisions that resume a paused run: a client function runs (it returns the output the
   * client submitted), a server tool that needs approval runs or not as the client's output says.
   */
  private toDecisions(
    state: RunState,
    pending: readonly ToolApprovalRequest[],
    outputs: Map<string, string>,
    clientTools: ReadonlySet<string>
  ): Record<string, ToolApprovalDecision> {
    const decisions: Record<string, ToolApprovalDecision> = {};
    for (const request of pending) {
      const output = outputs.get(request.toolCallId) ?? '';
      if (clientTools.has(request.toolName)) {
        state.clientOutputs.set(request.toolCallId, output);
        decisions[request.toolCallId] = { approved: true };
      } else {
        decisions[request.toolCallId] = toolOutputToDecision(output);
      }
    }
    return decisions;
  }

  /**
   * The input of a run: the last user message, preceded by the transcript of
   * the thread before it. With `max_prompt_tokens` the oldest messages are
   * left out until the input fits next to `instructions`; when even the last
   * user message does not fit, it throws `PromptBudgetExceededError`.
   */
  private async buildRunInput(
    threadId: string,
    request: CreateRunRequest,
    instructions: string
  ): Promise<{ input: string; images?: ImageInput[]; hasHistory: boolean }> {
    let messages = await this.threadManager.getMessagesForLLM(threadId);
    const truncation = request.truncation_strategy;
    if (truncation?.type === 'last_messages' && truncation.last_messages) {
      messages = messages.slice(-truncation.last_messages);
    }

    let lastUserIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        lastUserIndex = i;
        break;
      }
    }
    if (lastUserIndex === -1) {
      throw new InvalidRequestError('No user message found');
    }

    const current = messages[lastUserIndex];
    const prior = messages.slice(0, lastUserIndex);
    let replayed = prior;
    const maxPromptTokens = request.max_prompt_tokens;
    if (maxPromptTokens !== undefined) {
      const fitted = fitPromptBudget(
        prior,
        current,
        maxPromptTokens - estimateTokens(instructions)
      );
      if (!fitted) throw new PromptBudgetExceededError(maxPromptTokens);
      replayed = fitted;
    }

    return {
      input: renderInput(replayed, current),
      images: current.images,
      hasHistory: prior.length > 0,
    };
  }

  private async executeRun(
    state: RunState,
    assistant: StoredAssistant,
    request: CreateRunRequest
  ): Promise<void> {
    const { run } = state;
    const threadId = run.thread_id;
    const signal = state.abortController.signal;
    let message = newRunMessage();

    const announceMessage = () => {
      if (message.announced) return;
      message.announced = true;
      message.createdAt = nowSeconds();
      state.steps.messageStarted(message.id);
      const inProgress: Message = {
        id: message.id,
        object: 'thread.message',
        created_at: message.createdAt,
        thread_id: threadId,
        status: 'in_progress',
        completed_at: null,
        incomplete_at: null,
        role: 'assistant',
        content: [],
        assistant_id: assistant.id,
        run_id: run.id,
        attachments: [],
        metadata: {},
      };
      this.emit(state, 'thread.message.created', inProgress);
      this.emit(state, 'thread.message.in_progress', inProgress);
    };

    try {
      run.status = 'in_progress';
      run.started_at = nowSeconds();
      this.emit(state, 'thread.run.in_progress', run);

      const format = toAgentResponseFormat(run.response_format);
      const instructions = [
        run.instructions ?? '',
        request.additional_instructions ?? '',
        format.instructions ?? '',
      ]
        .filter((part) => part.length > 0)
        .join('\n\n');

      const { input, images, hasHistory } = await this.buildRunInput(
        threadId,
        request,
        instructions
      );

      const serverToolNames = new Set(this.tools.map((t) => t.name));
      const functionDefinitions = run.tools.flatMap((t) =>
        t.type === 'function' && !serverToolNames.has(t.function.name) ? [t.function] : []
      );
      const clientToolNames = new Set(functionDefinitions.map((definition) => definition.name));
      let tools: Tool[] = [...this.tools, ...this.createClientTools(state, functionDefinitions)];
      const toolChoice = run.tool_choice;
      if (toolChoice === 'none') {
        tools = [];
      } else if (typeof toolChoice === 'object') {
        tools = tools.filter((t) => t.name === toolChoice.function.name);
      }
      const mandatory = toolChoice !== undefined && toolChoice !== 'auto' && tools.length > 0;

      const agent = new Agent({
        name: assistant.name ?? 'assistant',
        model: this.resolveModel(run.model),
        instructions,
        temperature: run.temperature,
        topP: run.top_p,
        maxTokens: run.max_completion_tokens,
        responseFormat: format.responseFormat,
        tools,
      });

      /**
       * Text of the latest model turn, as every middleware left it. A turn that writes text and
       * calls tools becomes its own message, which a run without `stream: true` gets no tokens
       * of, so it takes the text from here when the first call of the turn arrives.
       */
      let turnText: string | undefined;

      const turnOptions = {
        signal,
        parallelToolCalls: run.parallel_tool_calls,
        onToken: (token: string) => {
          if (signal.aborted) return;
          announceMessage();
          message.text += token;
          const delta: MessageDelta = {
            id: message.id,
            object: 'thread.message.delta',
            delta: { content: [{ index: 0, type: 'text', text: { value: token } }] },
          };
          this.emit(state, 'thread.message.delta', delta);
        },
        onApproval: (approval: ToolApprovalRequest) =>
          clientToolNames.has(approval.toolName) ? 'pause' : undefined,
        onModelTurn: (turn: KeptModelTurn) => {
          turnText = turn.content;
        },
        onToolCall: (call: AgentToolCall) => {
          if (signal.aborted) return;
          if (turnText !== undefined && (message.announced || turnText)) {
            announceMessage();
            message.text = turnText;
          }
          turnText = undefined;
          if (message.announced && !message.written) {
            void this.sealMessage(state, assistant.id, message, message.text);
            state.steps.messageFinished(null);
            message = newRunMessage();
          }
          state.steps.toolCalled(call);
        },
        onToolResult: (result: ToolResult) => state.steps.toolReturned(result),
        onSpan: (span: Span) => state.steps.recordSpan(span),
      } satisfies Partial<RunOptions>;

      let result = await this.cogitator.run(agent, {
        ...turnOptions,
        stream: state.stream,
        input,
        images,
        threadId,
        ...(hasHistory && { loadHistory: false }),
        ...(mandatory && { toolChoice }),
      });

      while (isPausedRun(result)) {
        const questions = pendingQuestions(result);
        if (questions.length > 0) throw unansweredQuestionsError(questions, 'Assistants API');
        if (!result.checkpoint) {
          throw new Error(`Run ${run.id} paused without a checkpoint to resume from`);
        }
        const outputs = await this.awaitToolOutputs(
          state,
          result.pendingApprovals.map(toFunctionCall)
        );
        result = await this.cogitator.resume(agent, result.checkpoint, {
          ...turnOptions,
          stream: state.stream,
          decisions: this.toDecisions(state, result.pendingApprovals, outputs, clientToolNames),
        });
      }

      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new RunTerminatedError('cancelled');
      }

      run.usage = result.usage
        ? {
            prompt_tokens: result.usage.inputTokens,
            completion_tokens: result.usage.outputTokens,
            total_tokens: result.usage.totalTokens,
          }
        : null;

      const finalContent = result.output || message.text;
      const incompleteReason: MessageIncompleteReason | undefined = result.truncated
        ? 'max_tokens'
        : result.blocked === 'content_filter'
          ? 'content_filter'
          : undefined;
      if (finalContent || incompleteReason) {
        announceMessage();
        void this.sealMessage(state, assistant.id, message, finalContent, incompleteReason);
      }
      await Promise.all(state.messageWrites);
      state.steps.messageFinished(run.usage);
      state.steps.finish({ status: 'completed' });

      if (result.truncated) {
        run.status = 'incomplete';
        run.incomplete_details = { reason: 'max_completion_tokens' };
        this.emit(state, 'thread.run.incomplete', run);
      } else {
        run.status = 'completed';
        run.completed_at = nowSeconds();
        this.emit(state, 'thread.run.completed', run);
      }
    } catch (error) {
      await Promise.allSettled(state.messageWrites);
      const reason = signal.aborted ? signal.reason : error;
      if (reason instanceof RunTerminatedError) {
        const cancelled = reason.status === 'cancelled';
        await this.keepUnfinishedMessage(
          state,
          assistant.id,
          message,
          cancelled ? 'run_cancelled' : 'run_expired'
        );
        state.steps.finish({ status: reason.status });
        if (cancelled) {
          run.status = 'cancelled';
          run.cancelled_at = nowSeconds();
          this.emit(state, 'thread.run.cancelled', run);
        } else {
          run.status = 'expired';
          this.emit(state, 'thread.run.expired', run);
        }
      } else if (reason instanceof PromptBudgetExceededError) {
        state.steps.finish({ status: 'completed' });
        run.status = 'incomplete';
        run.incomplete_details = { reason: 'max_prompt_tokens' };
        this.emit(state, 'thread.run.incomplete', run);
      } else {
        const lastError: RunError = {
          code: 'server_error',
          message: this.clientErrorMessage(run, reason),
        };
        await this.keepUnfinishedMessage(state, assistant.id, message, 'run_failed');
        state.steps.finish({ status: 'failed', error: lastError });
        run.status = 'failed';
        run.failed_at = nowSeconds();
        run.last_error = lastError;
        this.emit(state, 'thread.run.failed', run);
      }
    } finally {
      run.required_action = null;
      this.terminate(state, new RunTerminatedError('cancelled'));
      this.emit(state, 'done', '[DONE]');
      this.end(state);
    }
  }

  /**
   * Finish a message of the run: store it and emit its final event once it is stored, with the
   * events of the next steps held back until then. Stores to one thread keep the order of the
   * calls, and the run waits for them (`messageWrites`) before it completes. A store that fails,
   * or finds the thread deleted, stops the run right away, and the message ends as incomplete
   * (`run_failed`) instead of completed, as it was never kept.
   */
  private sealMessage(
    state: RunState,
    assistantId: string,
    message: RunMessage,
    content: string,
    incompleteReason?: MessageIncompleteReason
  ): Promise<unknown> {
    const threadId = state.run.thread_id;
    const sealedAs = (reason: MessageIncompleteReason | undefined) =>
      assistantMessage({
        threadId,
        content,
        assistantId,
        runId: state.run.id,
        messageId: message.id,
        incompleteReason: reason,
        createdAt: message.createdAt,
      });
    const sealed = sealedAs(incompleteReason);
    message.written = true;
    const write = this.threadManager.appendMessage(threadId, sealed).then((stored) => {
      if (!stored) {
        throw new InvalidRequestError(
          `Thread ${threadId} was deleted while the run was writing to it`
        );
      }
    });
    this.enqueue(state, () =>
      write.then(
        () =>
          this.deliver(state, {
            event: incompleteReason ? 'thread.message.incomplete' : 'thread.message.completed',
            data: structuredClone(sealed),
          }),
        () => {
          state.steps.messageLost(message.id, {
            code: 'server_error',
            message: 'The message could not be stored',
          });
          this.deliver(state, { event: 'thread.message.incomplete', data: sealedAs('run_failed') });
        }
      )
    );
    write.catch((error: unknown) =>
      this.terminate(state, error instanceof Error ? error : new Error(String(error)))
    );
    state.messageWrites.push(write);
    return write;
  }

  /**
   * Keep what the model wrote of a message the run announced but did not finish, as an
   * incomplete message, so the `message_creation` step points at a message that exists.
   */
  private async keepUnfinishedMessage(
    state: RunState,
    assistantId: string,
    message: RunMessage,
    reason: MessageIncompleteReason
  ): Promise<void> {
    if (!message.announced || message.written) return;
    try {
      await this.sealMessage(state, assistantId, message, message.text, reason);
    } catch (error) {
      console.error(
        `[CogitatorOpenAI] Run ${state.run.id} could not keep its unfinished message:`,
        error
      );
    }
  }
}

/**
 * Create an OpenAI adapter for Cogitator
 */
export function createOpenAIAdapter(
  cogitator: Cogitator,
  options?: OpenAIAdapterOptions
): OpenAIAdapter {
  return new OpenAIAdapter(cogitator, options);
}
