/**
 * Runtime types for Cogitator
 */

import type { Message, ToolCall, ToolCallMessage, ToolResult, ToolResultMessage } from './message';
import type {
  RunDataPart,
  Tool,
  ToolInputAbandoned,
  ToolInputAvailable,
  ToolInputDelta,
  ToolInputStart,
  ToolProgress,
} from './tool';
import type {
  ChatResponse,
  LLMBackend,
  LLMProvider,
  LLMProvidersConfig,
  ModelPriceConfig,
  LLMRetryConfig,
  PromptCacheConfig,
  CompletionWindow,
  ReasoningConfig,
  ToolChoice,
} from './llm';
import type { MemoryConfig, MemoryEntry } from './memory';
import type { SandboxManagerConfig } from './sandbox';
import type { ReflectionConfig, Reflection, ReflectionSummary } from './reflection';
import type { GuardrailConfig } from './constitutional';
import type { CostRoutingConfig } from './cost-routing';
import type { PiiConfig, PromptInjectionConfig } from './security';
import type { DeployConfig } from './deploy';
import type { DecisionBackend } from './decision';
import type { ContextManagerConfig } from './context';
import type { RunMiddleware } from './middleware';
import type { Workspace } from './workspace';
import type { TodoItem } from './todos';
import type { LoggingConfig } from './logging';
import type { ABTestStore, ABTestVariant, InstructionVersionStore } from './prompt-optimization';
import type { MultitaskStrategy, QueuedRunMessage, RunInterrupt } from './run-control';
import type { CommandsConfig, ExpandedCommand, SubagentsConfig } from './subagents';
import type {
  BudgetUsage,
  PermissionDecision,
  PermissionDecisionEvent,
  PermissionMode,
  PermissionOptions,
  PermissionRememberLayer,
  PermissionRuleRef,
  PermissionRules,
  InheritedPermissionRules,
  PermissionsConfig,
  BudgetSpend,
  SessionBudgetConfig,
  SessionSpend,
} from './permissions';
import type { HooksConfig } from './hooks';
import type { PluginsConfig } from './plugins';
import type { TriggersConfig } from './triggers';
import type { DurableQueuedMessage, DurableRunsConfig, QueuedModelResponse } from './durable-runs';
import type { CogitatorCheckpointsConfig, FileCheckpointsConfig } from './checkpoints';
import type { InstructionsConfig, LoadedInstructionFile } from './instructions';

/**
 * Where a run's spans go in a distributed trace: the trace they join and the span that is the
 * parent of the run's root span. W3C ids: 32 lowercase hex characters for the trace, 16 for the
 * span.
 */
export interface TraceParent {
  traceId: string;
  parentSpanId?: string;
}

/** Telemetry settings of a runtime. */
export interface TelemetryConfig {
  /**
   * Record the GenAI content attributes on the spans: what the model was sent and answered
   * (`gen_ai.system_instructions`, `gen_ai.input.messages`, `gen_ai.output.messages`,
   * `gen_ai.tool.definitions`) and tool arguments and results (`gen_ai.tool.call.arguments`,
   * `gen_ai.tool.call.result`, `tool.arguments`), and the text of errors (`tool.error` of a tool,
   * `error` of a run, a workflow or a swarm). Off by default: prompts, answers and errors are often
   * sensitive and large. A failed span says what failed in `error.type` either way.
   * `decision.answers` of `decide()` is recorded whatever this says.
   */
  captureContent?: boolean;
}

/**
 * Sees every run of a `Cogitator`, next to the callbacks a single run passes.
 * An observer that throws is logged and never fails the run.
 */
export interface RunObserver {
  /**
   * This observer wants model and tool content on its spans (see
   * `TelemetryConfig.captureContent`). Content is recorded while such an observer watches, and
   * only observers that asked for it receive it.
   */
  captureContent?: boolean;
  onRunStart?(event: {
    runId: string;
    agentId: string;
    agentName: string;
    input: string;
    threadId: string;
    model?: string;
  }): void;
  /** A finished span of the run, with the id of the run it belongs to. */
  onSpan?(span: Span, run: { runId: string }): void;
  onRunComplete?(result: RunResult): void;
  /** The todo list of the run each time `write_todos` changes it, see `RunOptions.onTodos` */
  onTodos?(todos: readonly TodoItem[], run: { runId: string }): void;
  /**
   * A run that failed, with what its finished model calls used and cost:
   * a run cut short by its timeout or an abort still spent them.
   */
  onRunError?(error: Error, runId: string, usage?: RunUsage): void;
  /** Called by `cogitator.close()`: send what is still buffered and release resources. */
  close?(): Promise<void> | void;
}

export interface CogitatorConfig {
  llm?: {
    defaultProvider?: LLMProvider;
    defaultModel?: string;
    providers?: LLMProvidersConfig;
    /**
     * Backends of your own, by name: an agent with model `name/model` (or
     * `provider: 'name'`) runs on it. A name of a built-in provider replaces it.
     */
    backends?: Record<string, LLMBackend>;
    /**
     * Decision model providers of your own, by provider name, for
     * `cog.decide()`. OpenRouter is built in, from `providers.openrouter`.
     */
    decisionBackends?: Record<string, DecisionBackend>;
    /** Configuration passed to backend plugins registered with `registerLLMBackend`, by provider name. */
    plugins?: Record<string, unknown>;
    /**
     * Retries for failed LLM calls, on every backend the runtime uses; `false`
     * turns them off. On by default: 2 retries with exponential backoff.
     */
    retry?: LLMRetryConfig | false;
    /**
     * Prices of your own, in USD per million tokens, by model: for a fine-tune, a model the
     * catalogue does not list yet, a negotiated rate or a self-hosted model you want to cost.
     * They win over the model registry for calls whose provider reports no cost. A key is the
     * model string a run uses or its tail after any `/`: `openai/gpt-6.2-sol` prices that model
     * string and the ones ending in it (`openrouter/openai/gpt-6.2-sol`), `gpt-6.2-sol` the model at every
     * provider that serves it under that name. Ollama and vLLM models are free without one.
     */
    pricing?: Record<string, ModelPriceConfig>;
    /**
     * Prompt caching for agent runs; `false` turns it off. On by default:
     * Anthropic requests mark their stable prefix for caching, and every
     * provider's cache hits lower the run's cost.
     */
    promptCache?: PromptCacheConfig | false;
    /**
     * How the models learn what a tool returns (its `outputSchema`, such as an MCP tool's). With
     * `native` (the default) Gemini gets it as the function's `responseJsonSchema` and other
     * providers do not get it, with `description` the providers without a field for it read it
     * at the end of the tool's description
     */
    toolOutputSchemas?: 'native' | 'description';
    /**
     * When a model an agent falls back from (`fallbackModels`) is skipped. Each model has its
     * own breaker, shared by every run of this runtime: after `failureThreshold` failures in a
     * row, or at once for an out-of-quota account, a rejected key or a missing model, turns go
     * straight to the next model for `resetTimeout` ms, and then try it again.
     */
    modelCircuitBreaker?: ModelCircuitBreakerConfig;
    /**
     * Short names a Markdown subagent or command may give as its `model`, such as Claude Code's
     * `sonnet`, `opus`, `haiku` and `fable`, each to a model as `provider/model`. A name without
     * an entry runs on the delegating agent's model, with a warning
     */
    modelAliases?: Record<string, string>;
  };
  /**
   * Where paused runs are kept. Defaults to the memory adapter's threads (so
   * pauses last as long as the memory does), or to process memory without one.
   */
  runCheckpoints?: RunCheckpointStore;
  /**
   * Durable runs: a run keeps a checkpoint after every model turn and every batch of tool calls,
   * so when its process stops, another (or the same, restarted) recovers it with
   * `cogitator.recoverRuns()` and goes on from its last step. `true` makes every run durable with
   * the default store, an object sets the store, the lease and who holds the runs. Unset, runs
   * keep no checkpoint while they go on, as before. An agent's `durable` and a run's own win
   */
  durable?: boolean | DurableRunsConfig;
  /**
   * File checkpoints: a run with a workspace that can snapshot (`LocalWorkspace`,
   * `DockerWorkspace` over one, the remote workspaces) takes a snapshot of its files before every
   * user message it writes to the thread, and names it in the entry
   * (`metadata.fileCheckpoint`), so `rewind()` can bring the files back with the conversation.
   * `true` turns them on for every run, an object also sets what snapshots leave out and whether
   * a rewind restores files by default. Unset, runs take no checkpoints, as before. An agent's
   * `checkpoints` and a run's own win
   */
  checkpoints?: boolean | CogitatorCheckpointsConfig;
  /**
   * What a run on a thread does while another run of this runtime goes on there (see
   * `MultitaskStrategy`), for runs that set no `multitaskStrategy` of their own. Unset, runs of
   * one thread go on side by side, as they always did
   */
  multitaskStrategy?: MultitaskStrategy;
  /**
   * Watch every run of this runtime, whoever starts it: a script, a server
   * adapter, a workflow node or a swarm. Exporters such as `OTLPExporter` and
   * `LangfuseExporter` give one with `observer()`.
   */
  observers?: RunObserver[];
  /** Telemetry settings: content capture for the spans of every run. */
  telemetry?: TelemetryConfig;
  /**
   * Hooks around the model and tool calls of every run of this runtime, outermost, before the
   * agent's and the run's own (see `RunMiddleware`). Their `wrapToolCall` also wraps tool
   * calls made with `invokeTool()`.
   */
  middleware?: RunMiddleware[];
  /**
   * Versioned instructions and A/B tests. Runs of an agent with a deployed
   * version use its instructions; while an A/B test runs, each thread gets
   * one variant. Every run's outcome is recorded against what it used.
   */
  prompts?: PromptsConfig;
  limits?: {
    maxConcurrentRuns?: number;
    defaultTimeout?: number;
    maxTokensPerRun?: number;
    /**
     * Most characters of a tool's result the model reads (default 100 000, about 25 000
     * tokens). A longer result is cut in the middle, with a note of how much was left out, so
     * one huge output cannot fill the context. A tool's own `maxResultLength` overrides it. The
     * application still gets the whole result, in `onToolResult`.
     */
    maxToolResultLength?: number;
    /**
     * Milliseconds the full text of long tool results stays in a run's workspace
     * (`.cogitator/tool-results/<runId>/`, see `RunOptions.workspace`): saving a result removes
     * the folders of runs older than this. Default: 7 days, `Infinity` keeps them all
     */
    toolResultRetention?: number;
    /**
     * What a run does when it reaches `maxTokensPerRun` or a cost routing budget
     * (`costRouting.budget`): `throw` (default) fails it with `RUN_TOKEN_LIMIT_EXCEEDED` or
     * `BUDGET_EXCEEDED`, as before. `interrupt` pauses it with an interrupt of kind `budget`, as a
     * session budget does: resume to raise the limit, go on past it or stop
     */
    onExceeded?: 'throw' | 'interrupt';
  };
  /**
   * Permission rules and modes for every run of this runtime: which tool calls run, ask a person
   * or are refused, and where the rules come from (code, Claude Code compatible settings files).
   * Unset, a call asks only when its tool needs approval, as before
   */
  permissions?: PermissionsConfig;
  /**
   * Hooks that run at points of every run of this runtime (`PreToolUse`, `Stop`, ...), in the
   * format of Claude Code's `settings.json`: in code, from settings files, or both. Unset, no
   * hook runs
   */
  hooks?: HooksConfig;
  /**
   * Instructions the runtime adds to every agent's system prompt, such as the project's
   * `AGENTS.md` (`projectFiles`). Unset, an agent's prompt is its own instructions
   */
  instructions?: InstructionsConfig;
  /**
   * Agents runs hand tasks to, in the format of Claude Code's subagents: Markdown files of
   * `agents/` folders and definitions in code. Runs get an `agent` tool to delegate with, and
   * `send_message`, `task_output` and `task_stop` for delegates that go on in the background.
   * Unset, runs get none of them
   */
  subagents?: SubagentsConfig;
  /**
   * Commands a run's input names (`/review src/app.ts`), in the format of Claude Code's custom
   * commands: Markdown files of `commands/` folders and templates in code. The input is replaced
   * by the expanded template before the run starts. Unset, an input starting with `/` is sent as
   * it is
   */
  commands?: CommandsConfig;
  /**
   * Experimental. Plugins of this runtime, in the format of Claude Code's plugins with Cogitator's
   * extension: plugins in code, plugin folders and the plugins `cogitator plugin install`
   * installed, each adding tools, skills, subagents, commands, hooks, MCP servers, LLM backends
   * and Studio panels. Unset, only the core's own plugin loads (the built-in LLM providers), as
   * before. See `cog.experimental_plugins`
   */
  experimental_plugins?: PluginsConfig;
  /**
   * Experimental. Routines and what starts them: schedules, API calls, webhooks, GitHub, email
   * and Slack events, tasks agents give themselves. Each firing starts a session with the
   * routine's prompt as the task and the event as untrusted data, results and failures go to an
   * inbox. Unset, there is no trigger manager. See `cog.experimental_triggers`
   */
  experimental_triggers?: TriggersConfig;
  /**
   * What a session (a thread across its runs) and each agent in it may spend in money, tokens and
   * tool calls. A run that reaches a limit pauses with an interrupt of kind `budget`
   */
  budget?: SessionBudgetConfig;
  memory?: MemoryConfig;
  /** Sandbox configuration for isolated tool execution */
  sandbox?: SandboxManagerConfig;
  /** Reflection configuration for self-analyzing agents */
  reflection?: ReflectionConfig;
  /** Constitutional AI guardrails; fields left out take `DEFAULT_GUARDRAIL_CONFIG`. On unless `enabled: false`. */
  guardrails?: Partial<GuardrailConfig>;
  /** Cost-aware model routing configuration */
  costRouting?: CostRoutingConfig;
  /** Prompt injection detection and PII masking */
  security?: {
    /** Prompt injection detection; fields left out take the detector's defaults */
    promptInjection?: Partial<PromptInjectionConfig>;
    /** Keep personal data and secrets away from the model provider */
    pii?: PiiConfig;
  };
  /** Context management for long conversations (128k+ tokens) */
  context?: ContextManagerConfig;
  logging?: LoggingConfig;
  deploy?: DeployConfig;
}

/** See `CogitatorConfig.llm.modelCircuitBreaker`. */
export interface ModelCircuitBreakerConfig {
  /** Failures in a row that make a model be skipped (default 5) */
  failureThreshold?: number;
  /** How long a failing model is skipped, in ms (default 30 000) */
  resetTimeout?: number;
  /** Calls that must succeed after `resetTimeout` before the model counts as healthy (default 3) */
  halfOpenRequests?: number;
}

/** A turn of a run moved from one model to the next of the agent's `fallbackModels`. */
export interface ModelFallbackEvent {
  /** The model that failed, as `provider/model` */
  from: string;
  /** The model the turn goes on with, as `provider/model` */
  to: string;
  /** Why `from` failed: its error, or a `CIRCUIT_OPEN` error when it was skipped */
  error: Error;
}

/** A model turn of a run, as the run keeps it: after every `afterModel` middleware. */
export interface KeptModelTurn {
  /** The turn's text, empty when it only calls tools */
  content: string;
  /** The tool calls the turn asks for, none on a final answer */
  toolCalls: ToolCall[];
  /** The model that answered, as `provider/model` */
  model: string;
}

export type ImageInput =
  string | { data: string; mimeType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' };

export type AudioFormat = 'mp3' | 'mp4' | 'mpeg' | 'mpga' | 'm4a' | 'wav' | 'webm' | 'ogg' | 'flac';

export type AudioInput = string | { data: string; format: AudioFormat };

export interface RunOptions<TDeps = unknown> {
  input: string;
  /** Images to include with the input. Can be URLs or base64 encoded data. */
  images?: ImageInput[];
  /** Audio files to transcribe and include with the input. Can be URLs or base64 encoded data. */
  audio?: AudioInput[];
  /** Data added to the system prompt for this run, as JSON: the model reads it */
  context?: Record<string, unknown>;
  /**
   * Your own values for the run's tools, such as a database client, a logger or the signed-in
   * user: tools get them as `context.deps`. Unlike `context`, they never reach the model, the
   * memory, spans or a paused run's checkpoint, so pass them again to `resume()`. Required when
   * the agent declares its deps type (`new Agent<Deps>(...)`)
   */
  deps?: TDeps;
  /**
   * The workspace for this run, instead of the agent's `workspace`: tools get it as
   * `context.workspace`, and a tool result too long for the model is saved there in full, the
   * model gets a preview and the path to read the rest from. Like `deps` it is not kept in a
   * paused run's checkpoint, so pass it again to `resume()`. The run only uses it, whoever
   * created it starts and disposes it
   */
  workspace?: Workspace;
  threadId?: string;
  /** Milliseconds the whole run may take (`RUN_TIMEOUT`), see also `timeouts` */
  timeout?: number;
  /**
   * Deadlines of the stages of the run, over the agent's `timeouts` field by field. Each unset
   * one is off, `totalMs` falls back to `timeout`
   */
  timeouts?: RunTimeouts;
  /**
   * Lets each model turn of the run wait in the provider's queue for a cheaper answer: OpenAI
   * aims for 2 hours at 30% less or 8 hours at 40% less, per turn and not for the whole run. For
   * work nobody waits for: evals, summaries, nightly reports. The run fails before it asks when
   * its model has no windows, fallback models answer at once at their usual price. Such a run has
   * no default timeout and its `stepMs` and `chunkMs` are off, `totalMs` still holds. With
   * `durable`, the provider stores the answers (`store: true`), so a recovered run picks up the
   * one it waited for. Over the agent's setting, `false` turns that off
   */
  completionWindow?: CompletionWindow | false;
  /** Abort signal for cancelling the run. */
  signal?: AbortSignal;
  stream?: boolean;
  onToken?: (token: string) => void;
  /**
   * Pieces of the model's reasoning summary while streaming: needs `stream: true` and
   * `reasoning.summary`, with or without `onToken`
   */
  onReasoning?: (delta: string) => void;
  /** Called when an agent hands the conversation over to another */
  onHandoff?: (handoff: HandoffEvent) => void;
  /** Called when a turn moves from a failing model to the next of the agent's `fallbackModels` */
  onModelFallback?: (event: ModelFallbackEvent) => void;
  /**
   * Called for each model turn the run keeps, before its tool calls run: the text and calls as
   * every `afterModel` middleware left them. A run without `stream: true` gets the text of
   * turns that call tools only from here
   */
  onModelTurn?: (turn: KeptModelTurn) => void;
  /**
   * Whether an aborted run saves the text it already streamed to `onToken` as an assistant
   * message with `metadata.interrupted: true` (default true). Turn it off when your code keeps
   * what the user really got itself, as a voice runner keeps only what was spoken
   */
  saveInterruptedReply?: boolean;
  /** Overrides the agent's `reasoning` for this run */
  reasoning?: ReasoningConfig;
  /**
   * Which tools the model may or must call. `'none'` keeps it from calling any on every turn.
   * `'required'` or a named function forces a call on each turn until the model makes one,
   * then the run goes back to `'auto'` so the model can answer from the results (forcing it on
   * every turn would loop until `maxIterations`). A named function the agent does not have
   * fails the run with `VALIDATION_ERROR`.
   */
  toolChoice?: ToolChoice;
  /**
   * Decides tool calls that need approval (`requiresApproval`) while the run
   * waits. Return `{ approved }` to go on, or `'pause'` to pause the run: it
   * returns with `status: 'paused'`, the calls in `pendingApprovals` and a
   * `checkpoint` to continue from with `cogitator.resume()`. Return `undefined`
   * to leave a call to `guardrails.onToolApproval`, as if there were no
   * `onApproval`. Without either, such calls always pause the run.
   */
  onApproval?: (
    request: ToolApprovalRequest
  ) =>
    | ToolApprovalDecision
    | 'pause'
    | undefined
    | Promise<ToolApprovalDecision | 'pause' | undefined>;
  /**
   * The run's permission mode and rules (`session` layer), over the agent's and the runtime's:
   * the mode replaces theirs, the rules join theirs. Pass them again to `resume()` to change them,
   * a resumed run keeps the mode it paused in otherwise
   */
  permissions?: PermissionOptions;
  /**
   * Hears every permission decision of the run: the automatic ones (a rule, the mode, the `auto`
   * classifier) and the answers to approvals. Each is also saved to the thread as an `approval`
   * entry once the run has permissions set up
   */
  onPermissionDecision?: (event: PermissionDecisionEvent) => void;
  /** Budgets of the run's session over the runtime's `budget`, field by field */
  budget?: SessionBudgetConfig;
  /** A budget of the run's session passed its warning share, see `SessionBudgetConfig.warnAt` */
  onBudgetWarning?: (warning: BudgetUsage & { runId: string; threadId: string }) => void;
  onToolCall?: (call: ToolCall) => void;
  onToolResult?: (result: ToolResult) => void;
  /** What a running tool has so far, each time it reports it with `context.update()` */
  onToolUpdate?: (update: ToolUpdate) => void;
  /**
   * The model began to write a tool call: its id and name, before the arguments. Needs
   * `stream: true`, as do `onToolInputDelta` and `onToolInputAvailable`. A backend that gets whole
   * calls only (Gemini, Ollama) reports each call in one piece when it arrives
   */
  onToolInputStart?: (event: ToolInputStart) => void;
  /** The next piece of the JSON arguments of the call the model writes, see `onToolInputStart` */
  onToolInputDelta?: (event: ToolInputDelta) => void;
  /**
   * A call the model wrote is complete, with its arguments read, see `onToolInputStart`. It may
   * still not run: a turn cut at the token limit keeps no calls, and an `afterModel` middleware
   * may change them. `onToolCall` reports the calls that run
   */
  onToolInputAvailable?: (event: ToolInputAvailable) => void;
  /**
   * A call the model began to write will not run: its arguments never came complete (the turn
   * was cut at the token limit, failed or was aborted), or the turn did not keep it (an
   * `afterModel` middleware, a turn that may not call tools). Every call `onToolInputStart`
   * reported ends in `onToolCall` or here
   */
  onToolInputAbandoned?: (event: ToolInputAbandoned) => void;
  /**
   * The agent's todo list each time `write_todos` changes it (`AgentConfig.todos`), the whole
   * list every time
   */
  onTodos?: (todos: readonly TodoItem[]) => void;
  /**
   * The data parts the run's tools send with `context.data()`, each time one is sent: a part with
   * an id seen before replaces the earlier one
   */
  onData?: (part: RunDataPart) => void;
  /**
   * The state the run starts from, shared with its client, such as the state of an AG-UI client:
   * tools read and replace it with `context.state`. Any JSON value. It is not saved with the
   * thread, so a client that holds the state sends it with every run and resume
   */
  state?: unknown;
  /** The run's state each time a tool replaces it with `context.state.set()`, see `state` */
  onState?: (state: unknown) => void;
  /**
   * A streamed step is taken back and tried again: what the step streamed so far (its text,
   * reasoning and tool call input) is void, and the step streams anew. With it set, a model that
   * fails after its answer began to stream moves on to the next of `fallbackModels`, and a model
   * whose streamed answer came out empty is asked again; without it such a step fails the run, as
   * what reached the caller cannot be taken back
   */
  onStepReset?: (reset: StepReset) => void;

  /** Enable/disable memory for this run. Default: true if adapter configured */
  useMemory?: boolean;
  /** Load conversation history from memory. Default: true */
  loadHistory?: boolean;
  /**
   * The conversation before `input`, as the caller holds it: the run reads it instead of the
   * thread's history in memory. User, assistant and tool messages only, since the agent's
   * instructions are the system prompt. `saveHistory` still saves only the new turn, never these.
   * What memory recalls for the turn (facts, retrieved items) still comes with the input, and the
   * history is sent as given: trim a long one yourself, the context budget applies to memory only.
   */
  history?: Array<Message | ToolCallMessage | ToolResultMessage>;
  /** Save messages to memory after each turn. Default: true */
  saveHistory?: boolean;

  /** Callback when run starts */
  onRunStart?: (data: { runId: string; agentId: string; input: string; threadId: string }) => void;
  /** Callback when run completes */
  onRunComplete?: (result: RunResult) => void;
  /** Callback when run fails, with what its finished model calls used and cost */
  onRunError?: (error: Error, runId: string, usage?: RunUsage) => void;
  /** Callback when a span is created */
  onSpan?: (span: Span) => void;
  /**
   * The trace this run joins: its root span becomes a child of `parentSpanId`. Without it, a run
   * started inside a tool of another run joins that run's trace under the tool's span, and any
   * other run starts a trace of its own.
   */
  trace?: TraceParent;
  /** Callback when memory operation fails */
  onMemoryError?: (error: Error, operation: 'save' | 'load') => void;
  /**
   * Called with each entry the run saved to its thread, once the write succeeded: the input, each
   * model turn, tool results and session events such as an `interrupt`. An aborted or failed run
   * reports what it wrote too, before its promise rejects, so a caller knows the run's place in
   * the thread without a `RunResult`. The run does not wait for it: an error it throws, or a
   * promise it returns that rejects, is logged.
   */
  onMemoryEntry?: (entry: MemoryEntry) => unknown;
  /**
   * Called as a tool call of the run delegates to another agent (a subagent, in the foreground
   * or the background, or an agent used as a tool), before the delegated run starts. The
   * callbacks it returns join that run's options, so its tokens, tool calls and end reach the
   * caller tagged by the call that started it. A delegated run passes this on: what the returned
   * stream sets as `onDelegatedRun` hears of the runs it delegates in turn, else this one does,
   * each tagged by its own parent call. A background run streams after the call returned, and
   * possibly after this run ended
   */
  onDelegatedRun?: (run: DelegatedRunStart) => DelegatedRunStream | undefined;
  /**
   * Runs on a branch of the thread: history is read along the branch ending at `fromEntryId`
   * (null for none, a new root), and the run's entries go after it, one after another. With
   * `activate: false` the thread's active leaf stays where it was, so a fork or a replay writes
   * a branch of its own while the conversation goes on; true by default. Such a run does not
   * take the thread's place for a paused run: when it pauses, resume it with its checkpoint, not
   * its thread id. Needs a memory adapter with branches (every built-in one).
   */
  branch?: { fromEntryId: string | null; activate?: boolean };
  /**
   * Notes for this turn only, such as the current time, sent with the input after what memory
   * recalls for it (the `brief` partition of a context). They are not saved with the input and,
   * unlike the system prompt, do not change the prefix later turns read from the prompt cache.
   */
  brief?: string;
  /**
   * The moment memory reads the turn at, the clock by default: what a turn's "yesterday" or
   * "now" means when memory is searched, and which memory items hold. Set it to replay a
   * conversation or evaluate one recorded at another time.
   */
  asOf?: Date;

  /**
   * Run the tool calls of a step that are safe to run together at the same time
   * (`isConcurrencySafe`, by default a tool's `annotations.readOnlyHint`), at most
   * `maxParallelToolCalls` at once. A call that is not safe waits for the calls before it and
   * runs alone. Results reach the conversation in the order of the calls either way. Default:
   * false, every call runs after the one before it
   */
  parallelToolCalls?: boolean;
  /** Most calls of a step that run at once with `parallelToolCalls` (default 10) */
  maxParallelToolCalls?: number;

  /**
   * What the run does when another run of this runtime goes on in its thread (`threadId`), see
   * `MultitaskStrategy`. Overrides `CogitatorConfig.multitaskStrategy`. Unset, both go on side by
   * side, as they always did. A run started from a tool call of the run going on is
   * never held back, it would wait for itself. A run on a branch that leaves the active leaf
   * where it is (`branch.activate: false`) does not count as the thread's run
   */
  multitaskStrategy?: MultitaskStrategy;

  /**
   * Whether the run keeps a checkpoint after every step, so `cogitator.recoverRuns()` continues
   * it after its process stops (see `CogitatorConfig.durable`). Overrides the agent's and the
   * runtime's setting. A run started from a tool call of another run is never durable on its own:
   * its caller is, and recovers the call
   */
  durable?: boolean;
  /**
   * Whether the run takes a file checkpoint before every user message it writes, see
   * `CogitatorConfig.checkpoints`. Overrides the agent's and the runtime's setting. The
   * checkpoint is of the workspace of the agent the run is on when the message is written, the
   * agent it handed over to included
   */
  checkpoints?: boolean | FileCheckpointsConfig;
  /**
   * The id the run gets instead of a new one, unique among the runs of the runtime: a queue job
   * that may run again (on another worker) names its run so the next attempt recovers it. A
   * durable run with this id that is still kept fails the run with `RUN_LEASED`
   */
  runId?: string;
  /**
   * Metadata kept with the entry of the run's input in its thread, such as the trigger event a
   * routine's run started from (`trigger`), so the session's log tells what started it
   */
  inputMetadata?: Record<string, unknown>;

  /**
   * Hooks around this run's model and tool calls, after the Cogitator's and the agent's
   * middleware (see `RunMiddleware`). Pass them again to `resume()`.
   */
  middleware?: RunMiddleware<TDeps>[];

  /**
   * The user the run acts for. It owns the threads the run creates, scopes the
   * facts and embeddings put into the context, and reaches tools as `context.userId`.
   */
  userId?: string;
  /**
   * Who may continue a given `threadId`. `'owner'` (default): only the user who
   * created the thread, so a client cannot read or extend another user's
   * conversation by sending its id; the run fails with `THREAD_ACCESS_DENIED`.
   * `'shared'`: anyone, for threads your server derives itself, such as a group
   * chat several users write to.
   */
  threadAccess?: 'owner' | 'shared';
  channelType?: string;
  channelId?: string;
  /** The topic of the chat the run serves (`ChannelMessage.topicId`), as its tools get it */
  topicId?: string;
  /** The conversation the run serves (`ChannelMessage.conversationId`), as its tools get it */
  conversationId?: string;
}

/** A run another run delegated to from one of its tool calls, see `RunOptions.onDelegatedRun` */
export interface DelegatedRunStart {
  /** The tool call that delegated */
  parentToolCallId: string;
  /** The run the tool call belongs to */
  parentRunId: string;
  /** The name of the agent the run is delegated to */
  agent: string;
  /** The subagent task the run belongs to, for a subagent */
  taskId?: string;
  /** The thread the delegated run works in, when it is known before the run starts */
  threadId?: string;
  /** The run goes on in the background, past the tool call that started it */
  background: boolean;
  /** How many runs delegated down to this one: 1 for a run of a tool call of a top run */
  depth: number;
}

/** Why a streamed step starts over, see `RunOptions.onStepReset` */
export interface StepReset {
  /**
   * `fallback` when the model failed mid-answer and the step moves to the next model,
   * `empty_answer` when the model's answer came out empty and it is asked again
   */
  reason: 'fallback' | 'empty_answer';
  /** The model the step goes on with, as `provider/model` */
  model: string;
}

/** The callbacks a delegated run streams through, see `RunOptions.onDelegatedRun` */
export type DelegatedRunStream = Pick<
  RunOptions,
  | 'onToken'
  | 'onReasoning'
  | 'onToolCall'
  | 'onToolResult'
  | 'onToolUpdate'
  | 'onToolInputStart'
  | 'onToolInputDelta'
  | 'onToolInputAvailable'
  | 'onToolInputAbandoned'
  | 'onData'
  | 'onStepReset'
  | 'onRunStart'
  | 'onRunComplete'
  | 'onRunError'
  | 'onMemoryEntry'
  | 'onDelegatedRun'
>;

/**
 * Deadlines of the stages of a run, in ms, each off unless set:
 * - `totalMs`: the whole run, `RUN_TIMEOUT` (it replaces `timeout`)
 * - `stepMs`: one model call, from sending it to its last chunk, retries and fallback models
 *   included, `RUN_STEP_TIMEOUT`
 * - `chunkMs`: a streamed model call without a chunk for this long, the first one included,
 *   `RUN_CHUNK_TIMEOUT`
 * - `toolMs`: a tool call of a tool without a `timeout` of its own: the call fails with
 *   `errorCode: 'TOOL_TIMEOUT'` and the model reads why, the run goes on
 */
export interface RunTimeouts {
  totalMs?: number;
  stepMs?: number;
  chunkMs?: number;
  toolMs?: number;
}

/** What a running tool reported with `context.update()`, see `RunOptions.onToolUpdate` */
export interface ToolUpdate extends ToolProgress {
  callId: string;
  name: string;
}

/**
 * `deps` as a run of an agent with deps type `TDeps` must pass them: required when the agent
 * declares its deps type, optional otherwise.
 */
export type RunDeps<TDeps> = unknown extends TDeps ? { deps?: unknown } : { deps: TDeps };

export interface PromptsConfig {
  /** Default: in process memory */
  versions?: InstructionVersionStore;
  /** Default: in process memory */
  abTests?: ABTestStore;
  /** Score of a completed run, 0 – 1, for version metrics and A/B tests. Default: 1 */
  score?: (result: RunResult) => number | Promise<number>;
  /** Deploy the winning instructions when an A/B test completes with a significant winner */
  autoDeployWinner?: boolean;
}

/** The versioned instructions a run used. */
export interface RunPrompt {
  /** Instructions are versioned per agent `id` when it was set explicitly, else per `name` */
  key: string;
  versionId?: string;
  version?: number;
  abTest?: { id: string; variant: ABTestVariant };
}

/** The conversation went from one agent to another. */
export interface HandoffEvent {
  from: string;
  to: string;
  reason?: string;
}

/** A tool call waiting for a person to approve it. */
export interface ToolApprovalRequest {
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  description: string;
  /** What the tool touches, as it declares (`sideEffects`) */
  sideEffects?: string[];
  /** The agent a call made with `invokeTool` is made for, as its options name it */
  agentId?: string;
  /** The thread a call made with `invokeTool` belongs to, as its options name it */
  threadId?: string;
  /** The user a call made with `invokeTool` acts for, as its options name it */
  userId?: string;
  /** Why the call asks: the rule, the mode or the tool's own approval setting */
  reason?: string;
  /** The `ask` rule that made the call ask, when one did */
  rule?: PermissionRuleRef;
  /**
   * A rule an "always allow" answer would save, such as `Bash(npm test *)`, for a client's
   * "always allow" choice. Present once the run has permissions set up
   */
  suggestedRule?: string;
  /** The permission mode of the run */
  mode?: PermissionMode;
  /**
   * The subagent the call is made in, when the approval of a delegated run bubbles up
   * (`approvalMode: 'bubble'`): its name, `parent/child` for one more layer down. Its
   * `toolCallId` is then the call's id under the delegating call's (`<toolCallId>/<id>`)
   */
  subagent?: string;
}

/**
 * The answer to an approval. An approval may change the arguments (`updatedArguments`): the call
 * runs with them once they pass the tool's schema and the permission rules again. `remember`
 * saves an allow rule ("always allow"): `true` saves the request's `suggestedRule` to
 * `permissions.rememberIn`, or name the rule and the layer. On a rejection `remember` saves the
 * same rule as a deny rule ("always reject"), so such calls are refused without asking
 */
export type ToolApprovalDecision =
  | {
      approved: true;
      updatedArguments?: Record<string, unknown>;
      remember?: boolean | ToolApprovalRemember;
    }
  | { approved: false; reason?: string; remember?: boolean | ToolApprovalRemember };

/** Which rule an "always allow" or "always reject" answer saves, and where */
export interface ToolApprovalRemember {
  /** The rule, which must match the answered call (default: the request's `suggestedRule`) */
  rule?: string;
  layer?: PermissionRememberLayer;
}

/** The agent a tool call made outside a run belongs to, see `ToolInvocationOptions.agent`. */
export interface ToolInvocationAgent {
  readonly id: string;
  readonly name: string;
  readonly model: string | undefined;
  readonly config: {
    readonly middleware?: readonly RunMiddleware[];
    readonly workspace?: Workspace;
    readonly permissions?: PermissionOptions;
  };
}

/** Options of one tool call made outside an agent run, see `ToolInvoker`. */
export interface ToolInvocationOptions {
  /** Id of the call, reported back as `callId` (default: a fresh id) */
  toolCallId?: string;
  /** Run and agent the call is made for, as the tool's context reports them */
  runId?: string;
  agentId?: string;
  /**
   * The agent the call is made for, so it gets the gates a run of that agent applies: the
   * guardrails are built with its model unless `guardrails.model` is set (as for a run, the
   * first call or run builds them), its `middleware` wraps the call after the Cogitator's, and
   * its id and name are the call's `agentId` and `agentName` unless `agentId` is set
   */
  agent?: ToolInvocationAgent;
  /** Cancels the call */
  signal?: AbortSignal;
  /** What the tool has so far, each time it reports it with `context.update()` */
  onUpdate?: (update: ToolUpdate) => void;
  threadId?: string;
  /** The user the call acts for */
  userId?: string;
  channelType?: string;
  channelId?: string;
  topicId?: string;
  conversationId?: string;
  /**
   * More fields for the tool's context, e.g. an MCP server's `elicit`. They cannot replace
   * `agentId`, `runId` or `signal`
   */
  context?: Record<string, unknown>;
  /**
   * `deps` for the tool, as a run passes them (`RunOptions.deps`)
   */
  deps?: unknown;
  /** The workspace the tool gets as `context.workspace` (default: the `agent`'s workspace) */
  workspace?: Workspace;
  /**
   * Decides a call that needs approval (`requiresApproval`, or the guardrails), as
   * `RunOptions.onApproval` does in a run. Without it `guardrails.onToolApproval` decides. A call
   * nobody decides, or one answered with `'pause'`, is refused: there is no run to pause, so the
   * result carries the request in `pendingApproval`
   */
  onApproval?: RunOptions['onApproval'];
  /** The permission mode and rules of the call, as a run's `permissions` */
  permissions?: PermissionOptions;
  /** Hears the permission decision of the call, see `RunOptions.onPermissionDecision` */
  onPermissionDecision?: RunOptions['onPermissionDecision'];
}

/** What a tool call made outside a run returned, see `ToolInvoker`. */
export interface ToolInvocationResult extends ToolResult {
  /** The call needed approval that nobody gave, so the tool did not run */
  pendingApproval?: ToolApprovalRequest;
  /** The permission decision of the call, when the runtime has permissions set up */
  permission?: PermissionDecision;
}

/**
 * Runs single tool calls the way an agent run does: arguments validated against the tool's
 * schema, approval asked for calls that need it, the guardrails applied, the sandbox used for
 * sandboxed tools, and `tool.timeout` kept. A `Cogitator` is one, so code that runs tools
 * outside a run (an MCP server, a self-modifying agent) takes it to honor all of that.
 */
export interface ToolInvoker {
  /**
   * Never throws for a failing tool: the error is in the result's `error`. An error a
   * `wrapToolCall` middleware of the Cogitator throws, and a `tripwire()` raised in the tool
   * itself (a nested agent run), are thrown, as they would fail a run.
   */
  invokeTool(
    tool: Tool,
    args: unknown,
    options?: ToolInvocationOptions
  ): Promise<ToolInvocationResult>;
}

/**
 * Everything needed to continue a paused run, as plain JSON: keep it on your
 * server (it holds the conversation) and hand it to `cogitator.resume()`.
 */
/** The part of a run's cost already counted, kept in checkpoints so a resumed run adds to it. */
export interface RunCostState {
  /** USD providers reported for their calls. */
  reportedUsd: number;
  /**
   * Tokens of calls whose provider reported no cost, kept before costs were kept per model, so
   * priced on the run's model. A checkpoint saved since then holds them in `unreportedByModel`.
   */
  unreported: RunCostTokens;
  /** Tokens of calls whose provider reported no cost, by the model each call used. */
  unreportedByModel?: Record<string, RunCostTokens>;
}

/** Tokens a run used, as its cost is counted. */
export interface RunCostTokens {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  /** Part of `cacheWriteTokens` written with the 1-hour TTL; missing in checkpoints saved before it existed */
  cacheWrite1hTokens?: number;
}

export interface RunCheckpoint {
  version: 1;
  /**
   * `paused` (also when missing) for a run that waits for approvals or answers, `running` for the
   * checkpoint a durable run keeps after every step (`durable`)
   */
  status?: 'paused' | 'running';
  runId: string;
  agentId: string;
  threadId: string;
  userId?: string;
  /** The model the run uses, and the provider it was routed to */
  model: string;
  provider?: string;
  input: string;
  /** The conversation, all of it, except in a durable run's store, see `compact` */
  messages: Message[];
  /**
   * How a durable run's store keeps `messages` small: the first `base` messages are the record's
   * `base`, and each of `logged` is the message of that entry of the thread's log at that index
   * of the conversation. `messages` holds the others, in order. `written` counts the entries the
   * run wrote to the log by then, all named `tag` in their metadata (`durableRun`), so a recovery
   * takes in those it wrote after. Never set in a checkpoint handed to a caller
   */
  compact?: {
    base: number;
    logged: { at: number; entryId: string }[];
    written?: number;
    tag?: string;
    /**
     * The run's tool calls (`toolCalls` is then empty): one of an assistant message of the
     * conversation by its index and place there, or a call kept whole when no message holds it
     */
    calls?: ({ at: number; index: number } | { call: ToolCall })[];
  };
  /** Messages queued on the run's handle it had not delivered yet, with their ids, see `RunHandle` */
  queued?: DurableQueuedMessage[];
  /**
   * A durable run answered and its stop processing (follow-ups queued for the stop, `beforeStop`
   * middleware and `Stop` hooks) has not settled yet: a recovery runs it before the run ends
   */
  stopping?: true;
  /**
   * Why the run's last model turn ended, so a recovered run that already answered still reports
   * a cut off (`length`) or withheld (`content_filter`) answer
   */
  finishReason?: ChatResponse['finishReason'];
  /**
   * The run used up `maxIterations` and its next model call is the closing one, without tools,
   * that answers with what it has (`onIterationLimit: 'answer'`)
   */
  closingTurn?: true;
  /**
   * Background subagents of a durable run whose outcome the run has not read: those going on,
   * lost when its process stops, so the recovered run reports them as failed with an unknown
   * outcome (`task_output`, the stop notice), and those that ended, with how
   */
  background?: {
    taskId: string;
    agent: string;
    name?: string;
    /** How it ended, for one that ended before the checkpoint */
    status?: 'completed' | 'paused' | 'failed' | 'stopped';
    output?: string;
    error?: string;
  }[];
  /**
   * Results of background tool calls (`Tool.background`) that came back and the model has not
   * read. A background call without one here or in `messages` was lost with its process
   */
  lateResults?: ToolResult[];
  toolCalls: ToolCall[];
  prompt?: RunPrompt;
  /** The agent the run was in when it paused, after handoffs */
  activeAgent?: string;
  handoffs?: HandoffEvent[];
  /** The tool calls of the turn that paused, with the decisions made so far */
  turn: {
    toolCalls: ToolCall[];
    decisions: Record<string, ToolApprovalDecision>;
    /**
     * Calls of the turn that already ran, their results in `messages`: a pause on a question of a
     * tool keeps them in the turn so the resumed run does not run them again and still hands
     * over when one of them was a handoff. Missing when no call of the turn ran yet
     */
    completed?: string[];
    /** Calls of the turn the permissions refused, with why, by tool call id */
    denied?: Record<string, string>;
    /**
     * Calls of the turn the rules, the mode or the classifier allowed rather than a person: a
     * resume decides them again under its own mode and rules
     */
    automatic?: string[];
    /**
     * Approvals the turn asked for the arguments a `wrapToolCall` middleware changed calls to: a
     * decision for such a call decides these arguments, not the ones the model sent
     */
    changed?: ToolApprovalRequest[];
    /**
     * Calls of `changed` whose approval the `beforeToolCall` middleware (the `PreToolUse` hooks)
     * asked for as the call started: the arguments there are the ones a decision approves
     */
    admitted?: string[];
    /**
     * What the calls of the turn that ran before the pause returned, by call id, so the step's
     * `afterToolBatch` middleware (`PostToolBatch` hooks) see them as they were after the resume
     */
    results?: Record<
      string,
      { result: unknown; error?: string; arguments?: Record<string, unknown> }
    >;
    /**
     * Delegated runs that paused with their approvals or questions bubbling up to this run
     * (`approvalMode: 'bubble'`), by the tool call that started each: a resume answers them through
     * this run (their interrupt ids start with `<toolCallId>/`) and the call goes on with its
     * delegate
     */
    children?: Record<string, RunCheckpoint>;
  };
  /**
   * What the run waits on, approvals among them (`kind: 'approval'`), and the answers given so
   * far to the questions its tools asked. Missing in checkpoints saved before it existed
   */
  interrupts?: RunInterrupt[];
  /**
   * The iteration the run stops at, when a follow-up message moved it past `maxIterations`.
   * Missing when it is the agent's `maxIterations`
   */
  iterationLimit?: number;
  iterations: number;
  lastToolCallSignature: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    reasoningTokens: number;
    /**
     * Cost so far: USD the providers reported, and the tokens of calls that reported none (priced
     * from the model registry). Missing in checkpoints saved before it existed, which then price
     * every token from the registry.
     */
    cost?: RunCostState;
  };
  reasoning: string[];
  startedAt: number;
  /**
   * The trace the paused run belongs to and its root span, so the resumed run continues the
   * trace under it. Missing in checkpoints saved before it existed
   */
  trace?: { traceId: string; rootSpanId: string };
  /**
   * Where the run writes next (`parentId`, after the thread's active leaf when absent) and where
   * it started writing (`branchPoint`), so the resumed run goes on along its branch and reports
   * the same place
   */
  branch?: { parentId?: string | null; activate: boolean; branchPoint?: string | null };
  /** The run's own `completionWindow`, which `resume()` keeps unless its options set one */
  completionWindow?: CompletionWindow | false;
  /**
   * The answer a durable run waits for in the provider's queue. A recovery fetches it instead of
   * ordering it again
   */
  queuedResponse?: QueuedModelResponse;
  /**
   * How the paused run ran its tools, so `resume()` runs them the same way unless its options
   * say otherwise. Missing in checkpoints saved before it existed
   */
  toolExecution?: {
    parallelToolCalls?: boolean;
    maxParallelToolCalls?: number;
    timeouts?: RunTimeouts;
  };
  /**
   * The permission mode the run paused in and the rules a person allowed for the session, so the
   * resumed run goes on the same way. Missing for a run without permissions set up
   */
  permissions?: {
    mode: PermissionMode;
    /** Rules a person allowed for the session ("always allow" to the `session` layer) */
    remembered?: PermissionRules;
    /**
     * The run's own rules (`RunOptions.permissions`), kept unless the resume passes its own, with
     * where their path patterns start from
     */
    rules?: PermissionRules & { inherited?: InheritedPermissionRules[] };
  };
  /**
   * What the run counted against its budgets before it paused: the tool calls it ran, the limits
   * an answer lifted or raised for the rest of the run, and how much of the run's spending the
   * session already holds. Missing for a run without budgets
   */
  budget?: {
    /**
     * The run's own budgets (`RunOptions.budget`, without `onWarning`), kept unless the resume
     * passes its own
     */
    limits?: Omit<SessionBudgetConfig, 'onWarning'>;
    /** What the run spent so far, by agent too */
    spent: BudgetSpend;
    /** How much of `spent` the session's record already holds */
    recorded: BudgetSpend;
    /** Limits a `continue` answer lifted for the rest of the run, by `<scope>.<metric>` */
    lifted?: string[];
    /** Run limits a `continue` answer raised, by `<scope>.<metric>` */
    raised?: Record<string, number>;
  };
  /** The project instruction files the run read before it paused, see `RunResult.instructions` */
  instructions?: LoadedInstructionFile[];
  /**
   * What middleware and hooks added for the model's next call before the run paused
   * (`RunMiddlewareContext.addContext`), so the resumed run sends it
   */
  context?: string[];
  /**
   * Where the `beforeStop` middleware (the `Stop` hooks) left the run: how often in a row they
   * kept it going and whether they did since the last user message (`stop_hook_active`)
   */
  stopHooks?: { continuations: number; continued: boolean };
  /**
   * The command the run's input named, so a resumed run keeps its model, effort and tool limits
   * (`disallowed-tools`, `allowed-tools`)
   */
  command?: ExpandedCommand;
}

/** Where a run's entries went in the thread's tree of memory */
export interface RunMemoryPlace {
  readonly threadId: string;
  /** The entry the run's first entry went after, null for none */
  readonly branchPoint: string | null;
  /** The run's last entry */
  readonly leafId?: string;
}

/**
 * Where paused runs wait for their approvals, one per thread. The runtime
 * saves a run's checkpoint when it pauses and removes it once the run goes
 * on, so `cogitator.resume(agent, threadId)` finds it.
 */
export interface RunCheckpointStore {
  save(checkpoint: RunCheckpoint): Promise<void>;
  load(threadId: string): Promise<RunCheckpoint | null>;
  delete(threadId: string): Promise<void>;
}

/** Options for `cogitator.resume()`: run options, minus what the checkpoint fixes. */
export interface ResumeOptions<TDeps = unknown> extends Omit<
  RunOptions<TDeps>,
  'input' | 'images' | 'audio' | 'context' | 'threadId' | 'threadAccess' | 'history'
> {
  /**
   * Who resumes the run. When set, or when resuming by thread id, it must be
   * the user the run belongs to, or the resume fails with `THREAD_ACCESS_DENIED`.
   */
  userId?: string;
  /** Decisions for the paused calls, by tool call id; calls left out pause again */
  decisions?: Record<string, ToolApprovalDecision>;
  /** Decision for every paused call `decisions` leaves out, e.g. one "approve all" answer */
  defaultDecision?: ToolApprovalDecision;
  /**
   * Answers to the run's interrupts, by interrupt id (`RunResult.interrupts`). Each is checked
   * against the interrupt's `responseSchema`, an answer after its `expiresAt` fails the resume
   * with `INTERRUPT_EXPIRED`. An approval's answer is a decision (`{ approved, reason? }`), the
   * same as in `decisions`. Interrupts left out keep the run paused
   */
  responses?: Record<string, unknown>;
}

/** Why the model's last answer in a run was withheld; see `RunResult.blocked`. */
export type RunBlockReason = 'content_filter' | 'refusal';

/** What a run's model calls used and cost, so far or in all. */
export type RunUsage = RunResult['usage'];

export interface RunResult {
  readonly output: string;
  readonly structured?: unknown;
  /**
   * Why the final answer does not match the agent's `responseFormat`, after the one chance the
   * run gives the model to correct it, in the words the model was given: `structured` is then
   * absent. Unset when the answer matches or the agent asked for plain text
   */
  readonly structuredError?: string;
  readonly runId: string;
  readonly agentId: string;
  readonly threadId: string;
  /**
   * The model that gave the final answer, as `provider/model`, when it may differ from the
   * agent's `model`: cost routing picked it, or the turn fell back to one of `fallbackModels`
   */
  readonly modelUsed?: string;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
    readonly cost: number;
    readonly duration: number;
    /** Hidden reasoning tokens; already counted in `outputTokens` */
    readonly reasoningTokens?: number;
    /** Input tokens served from the prompt cache; already counted in `inputTokens` */
    readonly cachedInputTokens?: number;
    /** Input tokens written to the prompt cache; already counted in `inputTokens` */
    readonly cacheWriteTokens?: number;
  };
  /** The model's reasoning summary for the run, when the agent asked for one (`reasoning.summary`) */
  readonly reasoning?: string;
  /**
   * True when the model's last answer stopped at the output token limit (`maxTokens`): the
   * output may be cut off, or empty when a reasoning model spent the whole limit thinking
   */
  readonly truncated?: boolean;
  /**
   * Set when the model's last answer was withheld instead of finished: `content_filter` when the
   * provider's safety system filtered it, `refusal` when the model declined to answer. The run
   * still completes, with `output` holding what the model said before it stopped: the explanation
   * of a refusal, often nothing for a filter. The runtime does not ask again for such an answer.
   */
  readonly blocked?: RunBlockReason;
  /** The versioned instructions or A/B variant the run used */
  readonly prompt?: RunPrompt;
  /** Handoffs during the run, in order */
  readonly handoffs?: readonly HandoffEvent[];
  /** The agent that answered, when the run handed the conversation over */
  readonly finalAgent?: string;
  /** `paused` when tool calls wait for approval; see `pendingApprovals` and `checkpoint` */
  readonly status?: 'completed' | 'paused';
  /**
   * True when tool calls used up the agent's `maxIterations` before the model answered. With
   * `onIterationLimit: 'answer'` the output is the answer of one extra turn without tools.
   */
  readonly iterationLimitReached?: boolean;
  readonly pendingApprovals?: readonly ToolApprovalRequest[];
  /**
   * What a paused run waits on: approvals (`kind: 'approval'`, the calls of `pendingApprovals`)
   * and questions its tools asked (`kind: 'input'`). Answer them in `ResumeOptions.responses`
   */
  readonly interrupts?: readonly RunInterrupt[];
  /**
   * Messages queued on the run's handle (`cogitator.start()`) that it did not deliver, because it
   * paused or ran out of iterations first. They never reached the thread
   */
  readonly undelivered?: readonly QueuedRunMessage[];
  /** Pass to `cogitator.resume()` with the decisions to continue a paused run */
  readonly checkpoint?: RunCheckpoint;
  readonly toolCalls: readonly ToolCall[];
  readonly messages: readonly Message[];
  readonly trace: {
    readonly traceId: string;
    readonly spans: readonly Span[];
  };
  readonly reflections?: readonly Reflection[];
  readonly reflectionSummary?: ReflectionSummary;
  /** Where the run wrote in the thread's memory, when it wrote anything */
  readonly memory?: RunMemoryPlace;
  /**
   * The agent's todo list as the run left it, when the agent keeps one (`AgentConfig.todos`) and
   * the list was written in this run or an earlier run of the thread
   */
  readonly todos?: readonly TodoItem[];
  /**
   * Set when the run ended because a person answered `{ action: 'stop' }` to a budget it reached:
   * which limit, and how much of it was spent
   */
  readonly budgetStop?: BudgetUsage;
  /** What the run's session spent with this run, when it has budgets */
  readonly sessionSpend?: SessionSpend;
  /**
   * Set when a middleware or a hook ended the run before its next model call
   * (`RunMiddlewareContext.stop`, a hook's `"continue": false`): why, and which middleware
   */
  readonly stopped?: { readonly reason: string; readonly middleware: string };
  /** The project instruction files the run read (`instructions.projectFiles`), in prompt order */
  readonly instructions?: readonly LoadedInstructionFile[];
  /** The command the input named, when `commands` expanded it */
  readonly command?: ExpandedCommand;
}

export interface Span {
  id: string;
  traceId: string;
  parentId?: string;
  name: string;
  kind: 'internal' | 'client' | 'server' | 'producer' | 'consumer';
  status: 'ok' | 'error' | 'unset';
  startTime: number;
  endTime: number;
  duration: number;
  attributes: Record<string, unknown>;
  events?: { name: string; timestamp: number; attributes?: Record<string, unknown> }[];
}
