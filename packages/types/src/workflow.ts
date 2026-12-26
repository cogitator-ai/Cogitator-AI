/**
 * Workflow types for DAG-based multi-step pipelines
 *
 * Includes:
 * - Core workflow execution types
 * - Human-in-the-loop approval system
 * - Saga pattern (retry, compensation, circuit breaker)
 * - Map-Reduce patterns
 * - Timer and scheduling system
 * - Subworkflow support
 * - Trigger system (cron, webhooks)
 * - OpenTelemetry observability
 * - Workflow management API
 */

export type WorkflowState = Record<string, unknown>;

export interface NodeConfig<S = WorkflowState> {
  name?: string;
  timeout?: number;
  retries?: number;
  retryDelay?: number;
  /**
   * Saga rollback for this node: when a later node of the same run fails, the executor
   * calls `compensate` for every completed node that has one (see `CompensationConfig`).
   */
  compensation?: CompensationConfig<S>;
}

export interface NodeContext<S = WorkflowState> {
  state: S;
  input?: unknown;
  nodeId: string;
  workflowId: string;
  step: number;
  /**
   * The key of this visit of the node, `workflow:<workflowId>:node:<name>:visit:<n>`: the same
   * when the node is retried or its run resumed, a new one when the workflow comes back to the
   * node. Pass it to an external API that takes an idempotency key, so a node that runs again
   * does not charge a card or send a message twice.
   */
  idempotencyKey?: string;
  reportProgress?: (progress: number) => void;
}

export interface NodeResult<S = WorkflowState> {
  state?: Partial<S>;
  output?: unknown;
  next?: string | string[];
}

export type NodeFn<S = WorkflowState> = (ctx: NodeContext<S>) => Promise<NodeResult<S>>;

/**
 * A step of a workflow. `fn` and the compensation hooks are declared as
 * methods, so a `Workflow<MyState>` is a `Workflow` too: registries, servers
 * and the studio hold workflows of different state types side by side.
 */
export interface WorkflowNode<S = WorkflowState> {
  name: string;
  fn(ctx: NodeContext<S>): Promise<NodeResult<S>>;
  config?: NodeConfig<S>;
}

export type Edge = SequentialEdge | ConditionalEdge | ParallelEdge | LoopEdge;

export interface SequentialEdge {
  type: 'sequential';
  from: string;
  to: string;
}

export interface ConditionalEdge {
  type: 'conditional';
  from: string;
  condition: (state: unknown) => string | string[];
  targets: string[];
}

export interface ParallelEdge {
  type: 'parallel';
  from: string;
  to: string[];
}

export interface LoopEdge {
  type: 'loop';
  from: string;
  condition: (state: unknown) => boolean;
  back: string;
  exit: string;
}

export interface Workflow<S = WorkflowState> {
  name: string;
  initialState: S;
  nodes: Map<string, WorkflowNode<S>>;
  edges: Edge[];
  entryPoint: string;
}

export type CheckpointStrategy = 'per-iteration' | 'per-node';

/**
 * Where a run stands between two node completions: `current` are the nodes of the step in flight
 * that have not completed, `next` the nodes already queued for the step after it. A finished run
 * has neither
 */
export interface WorkflowFrontier {
  current: string[];
  next: string[];
}

export interface WorkflowExecuteOptions {
  maxConcurrency?: number;
  maxIterations?: number;
  checkpoint?: boolean;
  checkpointStrategy?: CheckpointStrategy;
  /**
   * Nodes that already ran (when resuming): they are passed over by name, not run again, for the
   * whole run. A loop cannot pass through them again, so resume a run with `frontier` instead
   */
  skipNodes?: Set<string>;
  /**
   * Where a resumed run goes on (see `WorkflowCheckpoint.frontier`): it starts there instead of
   * at the entry point and passes over no node by name, so `skipNodes` is not used
   */
  frontier?: WorkflowFrontier;
  /**
   * With `frontier`: the nodes that completed before the run being resumed stopped, in the order
   * they first completed. They are listed in the checkpoints of the resumed run and compensated
   * if it fails
   */
  completedNodes?: string[];
  /** Outputs of the nodes that already ran, so the nodes after them get their inputs */
  nodeResults?: Record<string, unknown>;
  /**
   * How many times each node completed before the run being resumed stopped (see
   * `WorkflowCheckpoint.nodeVisits`). Idempotency keys count visits, so a resumed run finds the
   * results its node runs already stored
   */
  nodeVisits?: Record<string, number>;
  workflowId?: string;
  onNodeStart?: (node: string) => void;
  onNodeComplete?: (node: string, result: unknown, duration: number) => void;
  onNodeError?: (node: string, error: Error) => void;
  onNodeProgress?: (node: string, progress: number) => void;
}

export interface WorkflowResult<S = WorkflowState> {
  workflowId: string;
  workflowName: string;
  state: S;
  nodeResults: Map<string, { output: unknown; duration: number }>;
  duration: number;
  checkpointId?: string;
  error?: Error;
}

export type WorkflowEvent =
  | { type: 'node:start'; node: string; timestamp: number }
  | { type: 'node:complete'; node: string; output: unknown; duration: number }
  | { type: 'node:error'; node: string; error: Error }
  | { type: 'workflow:complete'; state: unknown; duration: number };

export type StreamingWorkflowEvent =
  | { type: 'workflow_started'; workflowId: string; workflowName: string; timestamp: number }
  | { type: 'node_started'; nodeName: string; timestamp: number }
  | { type: 'node_progress'; nodeName: string; progress: number; timestamp: number }
  | {
      type: 'node_completed';
      nodeName: string;
      output: unknown;
      duration: number;
      timestamp: number;
    }
  | { type: 'node_error'; nodeName: string; error: Error; timestamp: number }
  | {
      type: 'workflow_completed';
      workflowId: string;
      result: WorkflowResult<unknown>;
      duration: number;
    };

export interface WorkflowCheckpoint {
  id: string;
  workflowId: string;
  workflowName: string;
  state: WorkflowState;
  completedNodes: string[];
  nodeResults: Record<string, unknown>;
  /**
   * How many times each node completed so far: a node in a loop completes once per pass. The
   * idempotency key of a node run is `workflow:<workflowId>:node:<name>:visit:<n>`, so a run
   * resumed from this checkpoint gives each node the key it had the first time. Checkpoints
   * without it count each completed node once
   */
  nodeVisits?: Record<string, number>;
  /**
   * Where the run stood when the checkpoint was saved. A resumed run starts there, so a run that
   * stopped inside a loop goes on in the pass it stopped in. Checkpoints saved before this field
   * existed are resumed by passing over `completedNodes` by name, which cannot tell the passes of
   * a loop apart
   */
  frontier?: WorkflowFrontier;
  timestamp: number;
  /** The user the checkpoint belongs to, set by servers */
  owner?: string;
}

export interface CheckpointStore {
  save(checkpoint: WorkflowCheckpoint): Promise<void>;
  load(id: string): Promise<WorkflowCheckpoint | null>;
  list(workflowName: string): Promise<WorkflowCheckpoint[]>;
  delete(id: string): Promise<void>;
}

export interface AddNodeOptions<S = WorkflowState> {
  after?: string[];
  config?: NodeConfig<S>;
}

export interface AddConditionalOptions {
  after?: string[];
}

export interface AddLoopOptions<S = unknown> {
  /** Loop back while this holds for the workflow state */
  condition: (state: S) => boolean;
  back: string;
  exit: string;
  after?: string[];
}

export interface AddParallelOptions {
  after?: string[];
}

export type ApprovalType = 'approve-reject' | 'multi-choice' | 'free-form' | 'numeric-rating';

export interface ApprovalChoice {
  id: string;
  label: string;
  value: unknown;
  description?: string;
}

export interface ApprovalRequest {
  id: string;
  workflowId: string;
  runId: string;
  nodeId: string;
  type: ApprovalType;
  title: string;
  description?: string;
  choices?: ApprovalChoice[];
  assignee?: string;
  assigneeGroup?: string[];
  deadline?: number;
  timeout?: number;
  timeoutAction?: 'approve' | 'reject' | 'escalate' | 'fail';
  escalateTo?: string;
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  metadata?: Record<string, unknown>;
  createdAt: number;
}

export interface ApprovalResponse {
  requestId: string;
  decision: unknown;
  respondedBy: string;
  respondedAt: number;
  comment?: string;
  delegatedTo?: string;
  delegationReason?: string;
}

export interface ApprovalChainStep {
  assignee: string;
  role?: string;
  required: boolean;
  timeout?: number;
  timeoutAction?: 'approve' | 'reject' | 'escalate' | 'skip';
}

export interface HumanNodeConfig<S = WorkflowState> extends NodeConfig {
  approval: {
    type: ApprovalType;
    title: string;
    description?: string | ((state: S) => string);
    choices?: ApprovalChoice[];
    assignee?: string | ((state: S) => string);
    assigneeGroup?: string[] | ((state: S) => string[]);
    chain?: ApprovalChainStep[];
    timeout?: number;
    timeoutAction?: 'approve' | 'reject' | 'escalate' | 'fail';
    escalateTo?: string;
    priority?: 'low' | 'normal' | 'high' | 'urgent';
  };
}

export interface ApprovalStore {
  createRequest(request: ApprovalRequest): Promise<void>;
  getRequest(id: string): Promise<ApprovalRequest | null>;
  getPendingRequests(workflowId?: string): Promise<ApprovalRequest[]>;
  getPendingForAssignee(assignee: string): Promise<ApprovalRequest[]>;
  submitResponse(response: ApprovalResponse): Promise<void>;
  getResponse(requestId: string): Promise<ApprovalResponse | null>;
  deleteRequest(id: string): Promise<void>;
  onResponse(requestId: string, callback: (response: ApprovalResponse) => void): () => void;
}

export interface ApprovalNotifier {
  notify(request: ApprovalRequest): Promise<void>;
  notifyEscalation(request: ApprovalRequest, reason: string): Promise<void>;
  notifyTimeout(request: ApprovalRequest): Promise<void>;
  notifyDelegation(request: ApprovalRequest, from: string, to: string): Promise<void>;
}

export type BackoffStrategy = 'constant' | 'linear' | 'exponential';

export interface RetryConfig {
  maxRetries: number;
  backoff?: BackoffStrategy;
  initialDelay?: number;
  maxDelay?: number;
  multiplier?: number;
  jitter?: number;
  isRetryable?: (error: Error) => boolean;
}

export type CircuitBreakerState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerConfig {
  enabled?: boolean;
  threshold: number;
  resetTimeout: number;
  successThreshold?: number;
  halfOpenMax?: number;
  onStateChange?: (from: CircuitBreakerState, to: CircuitBreakerState, nodeId: string) => void;
}

export interface CircuitBreakerStatus {
  state: CircuitBreakerState;
  failures: number;
  successes: number;
  lastFailure?: number;
  lastSuccess?: number;
  nextAttempt?: number;
}

export type CompensationOrder = 'reverse' | 'forward' | 'parallel';

export interface CompensationConfig<S = WorkflowState> {
  compensate?(state: S, originalResult: unknown): Promise<void>;
  compensateCondition?(state: S, error: Error): boolean;
  compensateOrder?: CompensationOrder;
  compensateTimeout?: number;
}

export interface SagaNodeConfig extends NodeConfig {
  retry?: RetryConfig;
  circuitBreaker?: CircuitBreakerConfig;
  compensation?: CompensationConfig;
  idempotencyKey?: string | ((state: unknown) => string);
}

export interface DeadLetterEntry {
  id: string;
  workflowId: string;
  workflowName: string;
  nodeId: string;
  error: {
    message: string;
    name: string;
    stack?: string;
  };
  state: WorkflowState;
  input?: unknown;
  attempts: number;
  maxAttempts: number;
  lastAttempt: number;
  createdAt: number;
  expiresAt?: number;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface DeadLetterQueue {
  add(entry: DeadLetterEntry): Promise<string>;
  get(id: string): Promise<DeadLetterEntry | null>;
  list(filters?: {
    workflowId?: string;
    nodeId?: string;
    limit?: number;
  }): Promise<DeadLetterEntry[]>;
  /**
   * Records a retry attempt (`attempts` + 1, `lastAttempt` now). `WorkflowManager.retryDeadLetter`
   * runs the failed node again and calls it
   */
  retry(id: string): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  count(filters?: { workflowId?: string; nodeId?: string }): Promise<number>;
  clear(): Promise<void>;
}

export interface IdempotencyRecord {
  key: string;
  result?: unknown;
  error?: {
    name: string;
    message: string;
    stack?: string;
  };
  status: 'completed' | 'failed';
  createdAt: number;
  expiresAt?: number;
}

export interface IdempotencyStore {
  check(key: string): Promise<{ isDuplicate: boolean; record?: IdempotencyRecord }>;
  store(key: string, result: unknown, error?: Error): Promise<void>;
  get(key: string): Promise<IdempotencyRecord | null>;
  delete(key: string): Promise<boolean>;
  clear(): Promise<void>;
}

export interface MapNodeConfig<S = WorkflowState, T = unknown> extends NodeConfig {
  items: (state: S) => T[];
  concurrency?: number;
  continueOnError?: boolean;
  onProgress?: (completed: number, total: number, item: T) => void;
  onItemComplete?: (item: T, result: unknown, index: number) => void;
  onItemError?: (item: T, error: Error, index: number) => void;
}

export interface ReduceNodeConfig<S = WorkflowState, T = unknown, R = unknown> extends NodeConfig {
  initial: R | ((state: S) => R);
  reducer: (accumulator: R, result: T, index: number, state: S) => R;
  streaming?: boolean;
  onReduce?: (accumulator: R, result: T, index: number) => void;
}

export interface MapReduceResult<R = unknown> {
  result: R;
  succeeded: number;
  failed: number;
  total: number;
  errors: { index: number; error: Error; item?: unknown }[];
  duration: number;
}

export type TimerType = 'fixed' | 'dynamic' | 'cron' | 'recurring';

export interface TimerConfig {
  type: TimerType;
  delay?: number;
  delayFn?: (state: unknown) => number;
  cron?: string;
  timezone?: string;
  timerId?: string;
  persist?: boolean;
  cancellable?: boolean;
}

export interface TimerEntry {
  id: string;
  workflowId: string;
  runId: string;
  nodeId: string;
  firesAt: number;
  type: TimerType;
  cron?: string;
  timezone?: string;
  cancelled: boolean;
  fired: boolean;
  createdAt: number;
  metadata?: Record<string, unknown>;
  name?: string;
  interval?: number;
  lastRunAt?: number;
  lastRunStatus?: 'ok' | 'error' | 'skipped';
  lastError?: string;
  consecutiveErrors?: number;
  enabled?: boolean;
  /**
   * The routine trigger the entry fires (`routineId`, `triggerId`), or the agent a task it gave
   * itself runs on (`agent`): the trigger manager runs these entries, `HeartbeatScheduler` leaves
   * them alone
   */
  trigger?: { routineId?: string; triggerId?: string; agent?: string };
  /** What the schedule does about occurrences it missed, see `ScheduleCatchUp`. Unset: `latest` */
  catchUp?: 'latest' | 'none' | 'all';
  /** How far back missed occurrences are caught up, ms. Unset: no limit */
  catchUpWindowMs?: number;
  /** The last occurrence the entry fired for, ms since epoch */
  lastOccurrence?: number;
}

export interface TimerStore {
  schedule(entry: Omit<TimerEntry, 'id' | 'cancelled' | 'fired' | 'createdAt'>): Promise<string>;
  cancel(id: string): Promise<void>;
  get(id: string): Promise<TimerEntry | null>;
  getByWorkflow(workflowId: string): Promise<TimerEntry[]>;
  getByRun(runId: string): Promise<TimerEntry[]>;
  getPending(): Promise<TimerEntry[]>;
  getOverdue(): Promise<TimerEntry[]>;
  markFired(id: string): Promise<void>;
  cleanup(olderThan: number): Promise<number>;
  onFire(callback: (entry: TimerEntry) => void): () => void;
  update(id: string, patch: Partial<TimerEntry>): Promise<void>;
  list(filter?: { enabled?: boolean; type?: string }): Promise<TimerEntry[]>;
  /**
   * How long, in ms, a timer handed out by `getOverdue()` stays claimed by
   * this store instance. Only stores that claim timers have it; a
   * `TimerManager` renews claims at a third of it while a handler runs.
   */
  readonly claimTtl?: number;
  /**
   * Extends this store instance's claim on a timer by `claimTtl` from now.
   * Resolves to `false`, changing nothing, when this instance no longer
   * holds a live claim on it (it expired, was released, or another worker
   * took the timer over).
   */
  renew?(id: string): Promise<boolean>;
  /**
   * Gives up this store instance's claim on a timer so another worker's
   * `getOverdue()` can take it right away. Does nothing when this instance
   * does not hold the claim.
   */
  release?(id: string): Promise<void>;
}

export interface CronSchedule {
  expression: string;
  timezone?: string;
  next(): Date;
  prev(): Date;
  hasNext(): boolean;
  iterate(count: number): Date[];
}

export type SubworkflowErrorStrategy = 'propagate' | 'catch' | 'retry' | 'ignore';

export interface SubworkflowConfig<S = WorkflowState, CS = WorkflowState> extends NodeConfig {
  workflow: Workflow<CS>;
  inputMapper?: (parentState: S, input?: unknown) => Partial<CS>;
  outputMapper?: (childResult: WorkflowResult<CS>, parentState: S) => Partial<S>;
  onError?: SubworkflowErrorStrategy;
  retryConfig?: RetryConfig;
  shareCheckpoints?: boolean;
  maxDepth?: number;
  inheritTraceContext?: boolean;
}

export interface SubworkflowResult<CS = WorkflowState> {
  success: boolean;
  result?: WorkflowResult<CS>;
  error?: Error;
  depth: number;
}

export interface CronTriggerConfig {
  expression: string;
  timezone?: string;
  enabled: boolean;
  runImmediately?: boolean;
  condition?: (context: TriggerContext) => boolean;
  input?: Record<string, unknown> | ((context: TriggerContext) => Record<string, unknown>);
  maxConcurrent?: number;
  catchUp?: boolean;
}

export interface WebhookAuthConfig {
  type: 'bearer' | 'basic' | 'hmac' | 'api-key' | 'none';
  secret?: string;
  headerName?: string;
  algorithm?: 'sha256' | 'sha512';
}

export interface WebhookRateLimitConfig {
  requests: number;
  window: number;
  burstLimit?: number;
}

export interface WebhookTriggerConfig {
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  auth?: WebhookAuthConfig;
  rateLimit?: WebhookRateLimitConfig;
  deduplicationKey?: (payload: unknown) => string;
  deduplicationWindow?: number;
  validatePayload?: (payload: unknown) => boolean;
  transformPayload?: (payload: unknown) => unknown;
  responseTimeout?: number;
}

export interface EventTriggerConfig {
  eventType: string;
  source?: string;
  filter?: (event: unknown) => boolean;
  transform?: (event: unknown) => unknown;
}

export interface TriggerContext {
  triggerId: string;
  triggerType: 'cron' | 'webhook' | 'event' | 'manual';
  timestamp: number;
  payload?: unknown;
  headers?: Record<string, string>;
  metadata?: Record<string, unknown>;
  traceContext?: {
    traceId: string;
    spanId: string;
  };
}

export interface WorkflowTrigger {
  id: string;
  workflowName: string;
  type: 'cron' | 'webhook' | 'event';
  config: CronTriggerConfig | WebhookTriggerConfig | EventTriggerConfig;
  enabled: boolean;
  createdAt: number;
  lastTriggered?: number;
  nextTrigger?: number;
  triggerCount: number;
  errorCount: number;
  lastError?: string;
}

export interface TriggerManager {
  register(
    trigger: Omit<WorkflowTrigger, 'id' | 'createdAt' | 'triggerCount' | 'errorCount'>
  ): Promise<string>;
  unregister(id: string): Promise<void>;
  enable(id: string): Promise<void>;
  disable(id: string): Promise<void>;
  get(id: string): Promise<WorkflowTrigger | null>;
  list(workflowName?: string): Promise<WorkflowTrigger[]>;
  listEnabled(): Promise<WorkflowTrigger[]>;
  fire(id: string, context?: Partial<TriggerContext>): Promise<string>;
  onTrigger(callback: (trigger: WorkflowTrigger, context: TriggerContext) => void): () => void;
}

/** Where workflow spans go; `noop` records them nowhere. */
export type SpanExporter = 'console' | 'otlp' | 'jaeger' | 'zipkin' | 'noop';

export interface TracingConfig {
  enabled: boolean;
  serviceName?: string;
  serviceVersion?: string;
  attributes?: Record<string, unknown>;
  sampleRate?: number;
  propagateContext?: boolean;
  exporter?: SpanExporter;
  exporterEndpoint?: string;
  exporterHeaders?: Record<string, string>;
  batchSize?: number;
  flushInterval?: number;
}

export interface MetricsConfig {
  enabled: boolean;
  prefix?: string;
  labels?: Record<string, string>;
  latencyBuckets?: number[];
  tokenBuckets?: number[];
  costBuckets?: number[];
  pushGateway?: string;
  pushInterval?: number;
}

export type SpanKind = 'internal' | 'client' | 'server' | 'producer' | 'consumer';
export type SpanStatus = 'ok' | 'error' | 'unset';

export interface SpanEvent {
  name: string;
  timestamp: number;
  attributes?: Record<string, unknown>;
}

export interface SpanLink {
  traceId: string;
  spanId: string;
  attributes?: Record<string, unknown>;
}

export interface WorkflowSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  startTime: number;
  endTime?: number;
  attributes: Record<string, unknown>;
  events: SpanEvent[];
  links: SpanLink[];
  status: SpanStatus;
  statusMessage?: string;
}

export interface NodeMetrics {
  executionCount: number;
  successCount: number;
  failureCount: number;
  retryCount: number;
  avgDuration: number;
  p50Duration: number;
  p95Duration: number;
  p99Duration: number;
  minDuration: number;
  maxDuration: number;
}

export interface WorkflowMetrics {
  workflowName: string;
  executionCount: number;
  successCount: number;
  failureCount: number;
  cancelledCount: number;
  latency: {
    avg: number;
    p50: number;
    p90: number;
    p99: number;
    min: number;
    max: number;
  };
  nodeMetrics: Map<string, NodeMetrics>;
  tokenUsage: {
    input: number;
    output: number;
    total: number;
  };
  totalCost: number;
  lastUpdated: number;
}

export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags?: number;
  traceState?: string;
}

export type Baggage = Record<string, string>;

export interface ScheduleOptions {
  at?: number;
  cron?: string;
  timezone?: string;
  input?: Partial<WorkflowState>;
  priority?: number;
  tags?: string[];
  triggerId?: string;
  traceContext?: TraceContext;
  baggage?: Baggage;
  timeout?: number;
  maxRetries?: number;
}

export type WorkflowRunStatus =
  | 'pending'
  | 'scheduled'
  | 'running'
  | 'paused'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timeout';

export interface WorkflowRun {
  id: string;
  workflowName: string;
  status: WorkflowRunStatus;
  state: WorkflowState;
  input?: unknown;
  output?: unknown;
  currentNodes: string[];
  completedNodes: string[];
  failedNodes: string[];
  startedAt?: number;
  completedAt?: number;
  scheduledFor?: number;
  pausedAt?: number;
  priority: number;
  tags: string[];
  error?: {
    message: string;
    name: string;
    stack?: string;
    nodeId?: string;
  };
  checkpointId?: string;
  triggerId?: string;
  parentRunId?: string;
  traceId?: string;
  metadata?: Record<string, unknown>;
}

/** What `WorkflowManager.recoverRuns` did with each orphaned run. */
export interface RecoveredRuns {
  /** Runs that were running or waiting, continued from their last checkpoint */
  resumed: string[];
  /** Scheduled and pending runs put back in the queue of this manager */
  queued?: string[];
  skipped: { runId: string; reason: string }[];
}

export interface WorkflowRunFilters {
  status?: WorkflowRunStatus | WorkflowRunStatus[];
  workflowName?: string;
  tags?: string[];
  triggerId?: string;
  parentRunId?: string;
  startedAfter?: number;
  startedBefore?: number;
  completedAfter?: number;
  completedBefore?: number;
  hasError?: boolean;
  limit?: number;
  offset?: number;
  orderBy?: 'startedAt' | 'completedAt' | 'priority';
  orderDirection?: 'asc' | 'desc';
}

export interface WorkflowRunStats {
  total: number;
  byStatus: Record<WorkflowRunStatus, number>;
  /** Mean of completedAt - startedAt over runs that have both, ms */
  avgDuration: number;
  /** completed / (completed + failed + timeout); cancelled runs count as neither */
  successRate: number;
  /** (failed + timeout) / (completed + failed + timeout) */
  failureRate: number;
}

export interface WorkflowManager {
  schedule<S extends WorkflowState>(
    workflow: Workflow<S>,
    options?: ScheduleOptions
  ): Promise<string>;

  execute<S extends WorkflowState>(
    workflow: Workflow<S>,
    input?: Partial<S>,
    options?: WorkflowExecuteOptionsV2
  ): Promise<WorkflowResult<S>>;

  cancel(runId: string, reason?: string): Promise<void>;

  getStatus(runId: string): Promise<WorkflowRun | null>;

  listRuns(filters?: WorkflowRunFilters): Promise<WorkflowRun[]>;

  getStats(workflowName?: string): Promise<WorkflowRunStats>;

  pause(runId: string): Promise<void>;

  resume(runId: string): Promise<void>;

  /**
   * Picks up the runs a stopped process left: running and waiting ones are resumed from their last
   * checkpoint, scheduled and pending ones are queued again. Call it once at startup, from the one process that runs these workflows
   */
  recoverRuns(options?: WorkflowExecuteOptionsV2): Promise<RecoveredRuns>;

  retry(runId: string): Promise<string>;

  replay<S extends WorkflowState>(
    workflow: Workflow<S>,
    runId: string,
    fromNode: string,
    options?: WorkflowExecuteOptionsV2
  ): Promise<WorkflowResult<S>>;

  /**
   * Runs a dead-lettered node again: replays its run from the failed node, recording the attempt
   * on the entry and removing the entry when the replay succeeds. The workflow must be registered
   * with this manager and its run must have a checkpoint
   */
  retryDeadLetter<S extends WorkflowState>(
    queue: DeadLetterQueue,
    entryId: string,
    options?: WorkflowExecuteOptionsV2
  ): Promise<WorkflowResult<S>>;

  getActiveCount(): Promise<number>;

  onRunStateChange(callback: (run: WorkflowRun) => void): () => void;

  cleanup(olderThan: number): Promise<number>;
}

export interface RunStore {
  save(run: WorkflowRun): Promise<void>;
  get(id: string): Promise<WorkflowRun | null>;
  list(filters?: WorkflowRunFilters): Promise<WorkflowRun[]>;
  count(filters?: WorkflowRunFilters): Promise<number>;
  update(id: string, updates: Partial<WorkflowRun>): Promise<void>;
  delete(id: string): Promise<void>;
  getStats(workflowName?: string): Promise<WorkflowRunStats>;
  cleanup(olderThan: number): Promise<number>;
}

export interface WorkflowExecuteOptionsV2 extends WorkflowExecuteOptions {
  approvalStore?: ApprovalStore;
  approvalNotifier?: ApprovalNotifier;

  deadLetterQueue?: DeadLetterQueue;
  idempotencyStore?: IdempotencyStore;
  defaultRetry?: RetryConfig;
  defaultCircuitBreaker?: CircuitBreakerConfig;

  timerStore?: TimerStore;

  tracing?: TracingConfig;
  metrics?: MetricsConfig;
  parentTraceContext?: TraceContext;
  baggage?: Baggage;

  priority?: number;
  tags?: string[];
  triggerId?: string;
  parentRunId?: string;

  parentWorkflowId?: string;
  parentNodeId?: string;
  depth?: number;
  metadata?: Record<string, unknown>;

  /** A human node created an approval request (each chain step and escalation included) */
  onApprovalRequired?: (request: ApprovalRequest) => void;
  /** A node's `config.compensation` starts rolling back after a later node failed */
  onCompensationStart?: (nodeId: string) => void;
  /** A node's compensation finished, successfully or not */
  onCompensationComplete?: (nodeId: string) => void;
  /** A timer node persisted a timer in the `timerStore` (`persist: true` configs) */
  onTimerScheduled?: (entry: TimerEntry) => void;
  /** A node that finally failed was written to the `deadLetterQueue` */
  onDeadLetter?: (entry: DeadLetterEntry) => void;
}
