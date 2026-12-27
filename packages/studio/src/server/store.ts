import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  HistoryMessage,
  HostEvent,
  RawSpan,
  RegistryInfo,
  ReplayEntry,
  ThreadLineage,
  ThreadReplay,
  RunRecord,
  RunStatus,
  SpanRecord,
  StudioStats,
  TargetStats,
  ThreadRecord,
  ThreadTree,
  UsageInfo,
  WorkflowNodeRecord,
} from '../protocol.js';
import { applyTeamEvent, emptyTeam } from '../team.js';

/** Prices a model call, `null` when the model's price is unknown. */
export type Pricer = (
  model: string,
  usage: { inputTokens: number; outputTokens: number }
) => number | null;

export interface RunQuery {
  /** Registry key of an agent or workflow. */
  target?: string;
  kind?: RunRecord['kind'];
  /** Words looked up in the input, the output, the target and the error. */
  q?: string;
  limit?: number;
}

/** What changed after an event, for the server to push to the UI. */
export interface StoreChange {
  runs: RunRecord[];
  /** A thread that changed, such as the active branch the studio keeps of it */
  thread?: ThreadRecord;
  token?: { runId: string; text: string; revision: number };
  reasoning?: { runId: string; text: string; revision: number };
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function spanKind(name: string): SpanRecord['kind'] {
  if (name === 'llm.chat' || name === 'llm.decide') return 'llm';
  if (name.startsWith('tool.')) return 'tool';
  if (name === 'agent.run') return 'agent';
  if (name === 'agent.handoff') return 'handoff';
  return 'other';
}

function writeAtomic(path: string, content: string): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content);
  renameSync(temporary, path);
}

/**
 * The runs and threads of the studio, kept as JSON files under
 * `.cogitator/studio` so the history survives restarts without a database.
 * It turns what the host reports into run records: spans priced per model
 * call, nested runs under the tool call that started them, workflow nodes
 * with their status.
 */
export class StudioStore {
  private readonly runs = new Map<string, RunRecord>();
  private readonly threads = new Map<string, ThreadRecord>();
  private readonly roots = new Map<string, string>();
  private registry?: RegistryInfo;
  /** The revision the last change of a run took. */
  private revision = 0;
  /** Runs changed since the last write, written once they have their revision. */
  private readonly unsaved = new Set<RunRecord>();

  constructor(
    private readonly directory: string,
    private readonly price: Pricer
  ) {
    mkdirSync(join(directory, 'runs'), { recursive: true });
    this.load();
  }

  private load(): void {
    for (const name of readdirSync(join(this.directory, 'runs'))) {
      if (!name.endsWith('.json')) continue;
      try {
        const run = JSON.parse(
          readFileSync(join(this.directory, 'runs', name), 'utf-8')
        ) as RunRecord;
        run.revision ??= 0;
        this.revision = Math.max(this.revision, run.revision);
        this.runs.set(run.id, run);
      } catch {
        continue;
      }
    }
    for (const run of this.runs.values()) {
      if (run.status !== 'running' && run.status !== 'waiting') continue;
      this.end(run, {
        status: 'failed',
        error: 'Cogitator Studio stopped during the run',
        endedAt: run.endedAt ?? run.startedAt,
      });
    }
    this.save([]);
    const threadsFile = join(this.directory, 'threads.json');
    if (existsSync(threadsFile)) {
      try {
        for (const thread of JSON.parse(readFileSync(threadsFile, 'utf-8')) as ThreadRecord[]) {
          this.threads.set(thread.id, thread);
        }
      } catch {
        this.threads.clear();
      }
    }
  }

  /**
   * The revision of the next change: above every earlier one, and, being
   * the time in microseconds at least, above those of a session before a
   * restart, which a page still open may have seen.
   */
  private nextRevision(): number {
    this.revision = Math.max(this.revision + 1, Date.now() * 1000);
    return this.revision;
  }

  /** Marks a run to be written by the next `save`. */
  private persist(run: RunRecord): void {
    this.unsaved.add(run);
  }

  /**
   * Gives every changed run its next revision and writes the ones marked
   * for it. A client keeps the copy of a run with the highest revision, so a
   * snapshot it loaded never replaces what an event told it since.
   */
  private save(changed: readonly RunRecord[]): void {
    for (const run of new Set([...changed, ...this.unsaved])) run.revision = this.nextRevision();
    for (const run of this.unsaved) {
      writeAtomic(
        join(this.directory, 'runs', `${run.id.replace(/[^\w-]/g, '_')}.json`),
        JSON.stringify(run)
      );
    }
    this.unsaved.clear();
  }

  private persistThreads(): void {
    writeAtomic(join(this.directory, 'threads.json'), JSON.stringify([...this.threads.values()]));
  }

  setRegistry(registry: RegistryInfo): void {
    this.registry = registry;
  }

  getRun(id: string): RunRecord | undefined {
    return this.runs.get(id);
  }

  /** A run with every run it started, nested ones included, and its forks. */
  getRunTree(
    id: string
  ): { run: RunRecord; descendants: RunRecord[]; forks: RunRecord[] } | undefined {
    const run = this.runs.get(id);
    if (!run) return undefined;
    const descendants: RunRecord[] = [];
    const visit = (parent: RunRecord) => {
      for (const childId of parent.children) {
        const child = this.runs.get(childId);
        if (child) {
          descendants.push(child);
          visit(child);
        }
      }
    };
    visit(run);
    const forks = run.forks
      .map((forkId) => this.runs.get(forkId))
      .filter((fork): fork is RunRecord => fork !== undefined);
    return { run, descendants, forks };
  }

  /** Runs the user started (not the nested ones), newest first. */
  listRuns(query: RunQuery = {}): RunRecord[] {
    const words = (query.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    return [...this.runs.values()]
      .filter((run) => !run.parentRunId)
      .filter((run) => !query.target || run.target === query.target)
      .filter((run) => !query.kind || run.kind === query.kind)
      .filter((run) => {
        if (words.length === 0) return true;
        const text = [run.input, run.output ?? '', run.target, run.error ?? '']
          .join('\n')
          .toLowerCase();
        return words.every((word) => text.includes(word));
      })
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, query.limit ?? 200);
  }

  /** Counts, spend, latency and daily activity over every run kept. */
  stats(now = Date.now(), days = 14): StudioStats {
    const startOfDay = (at: number) => {
      const date = new Date(at);
      date.setHours(0, 0, 0, 0);
      return date.getTime();
    };
    const today = new Date(startOfDay(now));
    const activity = Array.from({ length: days }, (_, i) => ({
      day: new Date(
        today.getFullYear(),
        today.getMonth(),
        today.getDate() - (days - 1 - i)
      ).getTime(),
      runs: 0,
      failed: 0,
    }));
    const dayIndex = new Map(activity.map((bucket, i) => [bucket.day, i]));
    const byStatus: Record<RunStatus, number> = {
      running: 0,
      waiting: 0,
      completed: 0,
      failed: 0,
      stopped: 0,
    };
    const targets = new Map<string, TargetStats>();
    const durations: number[] = [];
    let runs = 0;
    let cost = 0;
    let priced = false;
    let inputTokens = 0;
    let outputTokens = 0;

    for (const run of this.runs.values()) {
      const runPriced = run.usage !== undefined && run.usage.priced !== false;
      if (run.kind !== 'workflow' && run.kind !== 'swarm') {
        cost += run.usage?.cost ?? 0;
        priced ||= runPriced;
        inputTokens += run.usage?.inputTokens ?? 0;
        outputTokens += run.usage?.outputTokens ?? 0;
      }

      const kind = run.kind === 'workflow' ? 'workflow' : run.kind === 'swarm' ? 'swarm' : 'agent';
      const key = `${kind}:${run.target}`;
      const target = targets.get(key) ?? {
        target: run.target,
        kind,
        runs: 0,
        failed: 0,
        cost: 0,
        priced: false,
        lastRunAt: 0,
      };
      target.runs += 1;
      target.failed += run.status === 'failed' ? 1 : 0;
      target.cost += run.usage?.cost ?? 0;
      target.priced ||= runPriced;
      target.lastRunAt = Math.max(target.lastRunAt, run.startedAt);
      targets.set(key, target);

      if (run.parentRunId) continue;
      runs += 1;
      byStatus[run.status] += 1;
      if (run.endedAt !== undefined && run.status !== 'running' && run.status !== 'waiting')
        durations.push(run.endedAt - run.startedAt);
      const bucket = dayIndex.get(startOfDay(run.startedAt));
      if (bucket !== undefined) {
        activity[bucket].runs += 1;
        activity[bucket].failed += run.status === 'failed' ? 1 : 0;
      }
    }

    durations.sort((a, b) => a - b);
    const percentile = (p: number) =>
      durations[Math.min(durations.length - 1, Math.ceil((p / 100) * durations.length) - 1)];
    return {
      runs,
      byStatus,
      cost,
      priced,
      inputTokens,
      outputTokens,
      duration: durations.length > 0 ? { p50: percentile(50), p95: percentile(95) } : null,
      activity,
      targets: [...targets.values()].sort((a, b) => b.runs - a.runs || b.lastRunAt - a.lastRunAt),
    };
  }

  listThreads(agent?: string): ThreadRecord[] {
    return [...this.threads.values()]
      .filter((thread) => !agent || thread.agent === agent)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getThread(id: string): ThreadRecord | undefined {
    return this.threads.get(id);
  }

  /** The thread a chat message goes to, created on the first message. */
  touchThread(id: string, agent: string, input: string): ThreadRecord {
    const now = Date.now();
    const existing = this.threads.get(id);
    if (existing && existing.agent !== agent) {
      throw new Error(`Thread ${id} belongs to the agent "${existing.agent}"`);
    }
    const thread: ThreadRecord = existing ?? {
      id,
      agent,
      title: input.trim().replace(/\s+/g, ' ').slice(0, 80) || 'New thread',
      createdAt: now,
      updatedAt: now,
      runs: [],
    };
    thread.updatedAt = now;
    this.threads.set(id, thread);
    this.persistThreads();
    return thread;
  }

  addRunToThread(threadId: string, runId: string): ThreadRecord | undefined {
    const thread = this.threads.get(threadId);
    if (!thread || thread.runs.includes(runId)) return thread;
    thread.runs.push(runId);
    thread.updatedAt = Date.now();
    this.persistThreads();
    return thread;
  }

  /**
   * `tree` with the run that wrote each entry, found by walking from where each run of the thread
   * ended back to where it went on from.
   */
  attribute(tree: ThreadTree): ThreadTree {
    const parents = new Map(tree.entries.map((entry) => [entry.id, entry.parentId]));
    const owners = new Map<string, string>();
    for (const run of this.runs.values()) {
      const place = run.memory;
      if (!place?.leafId || place.threadId !== tree.threadId) continue;
      let id: string | null | undefined = place.leafId;
      while (id && id !== place.branchPoint && parents.has(id) && !owners.has(id)) {
        owners.set(id, run.id);
        id = parents.get(id);
      }
    }
    return {
      ...tree,
      entries: tree.entries.map((entry) => {
        const runId = owners.get(entry.id);
        return runId ? { ...entry, runId } : entry;
      }),
    };
  }

  /**
   * Marks the runs of a thread that a rewind took off its active branch: those whose last entry
   * is among `cut`. Their turns stay in the thread, shown as rewound, and are not replayed.
   */
  markRewound(threadId: string, cut: readonly string[]): ThreadRecord | undefined {
    const thread = this.threads.get(threadId);
    if (!thread) return undefined;
    const gone = new Set(cut);
    const rewound = new Set(thread.rewoundRuns ?? []);
    for (const runId of thread.runs) {
      const place = this.runs.get(runId)?.memory;
      if (place?.leafId && place.threadId === threadId && gone.has(place.leafId)) {
        rewound.add(runId);
      }
    }
    if (rewound.size === (thread.rewoundRuns?.length ?? 0)) return thread;
    thread.rewoundRuns = thread.runs.filter((runId) => rewound.has(runId));
    thread.updatedAt = Date.now();
    this.persistThreads();
    return thread;
  }

  /**
   * Keeps the active branch of a thread of the studio's own memory, entry by entry, to replay
   * after a restart. A forked thread's `base` follows it: the messages it copied from its origin
   * that are still on the branch
   */
  keepReplay(threadId: string, replay: ThreadReplay): ThreadRecord | undefined {
    const thread = this.threads.get(threadId);
    if (!thread) return undefined;
    thread.replay = {
      metadata: { ...replay.metadata },
      entries: replay.entries.map((entry) => ({ ...entry })),
      ...(replay.activeLeafId !== undefined && { activeLeafId: replay.activeLeafId }),
    };
    if (thread.forkOf) thread.base = baseOf(replay);
    this.persistThreads();
    return thread;
  }

  /** The thread as the studio keeps it, for a fresh memory after a restart. */
  replay(threadId: string): ThreadReplay | undefined {
    return this.threads.get(threadId)?.replay;
  }

  /**
   * The threads a thread was forked from (`forkOf`, in turn), oldest first, with what replays
   * each, so a fresh memory knows where the fork comes from
   */
  lineage(threadId: string): ThreadLineage[] {
    const lineage: ThreadLineage[] = [];
    const seen = new Set<string>([threadId]);
    for (
      let from = this.threads.get(threadId)?.forkOf?.threadId;
      from !== undefined && !seen.has(from) && lineage.length < 64;
      from = this.threads.get(from)?.forkOf?.threadId
    ) {
      seen.add(from);
      const source = this.threads.get(from);
      if (!source) break;
      lineage.unshift({
        threadId: source.id,
        agent: source.agent,
        history: this.history(source.id),
        ...(source.replay && { replay: source.replay }),
      });
    }
    return lineage;
  }

  /** The thread a fork of `source` at `entryId` made, starting from the messages `base`. */
  addForkedThread(
    source: ThreadRecord,
    fork: {
      threadId: string;
      entryId: string;
      base: readonly HistoryMessage[];
      replay?: ThreadReplay;
    }
  ): ThreadRecord {
    if (this.threads.has(fork.threadId)) throw new Error(`Thread ${fork.threadId} exists already`);
    const now = Date.now();
    const thread: ThreadRecord = {
      id: fork.threadId,
      agent: source.agent,
      title: `Fork of ${source.title}`.slice(0, 80),
      createdAt: now,
      updatedAt: now,
      runs: [],
      forkOf: { threadId: source.id, entryId: fork.entryId },
      base: fork.base.map((message) => ({ role: message.role, content: message.content })),
      ...(fork.replay && {
        replay: {
          metadata: { ...fork.replay.metadata },
          entries: fork.replay.entries.map((entry) => ({ ...entry })),
          ...(fork.replay.activeLeafId !== undefined && { activeLeafId: fork.replay.activeLeafId }),
        },
      }),
    };
    this.threads.set(thread.id, thread);
    this.persistThreads();
    return thread;
  }

  /**
   * The conversation of a thread, to replay into a fresh memory: the messages a fork starts from,
   * then its finished turns, without those a rewind took off the branch.
   */
  history(threadId: string): HistoryMessage[] {
    const thread = this.threads.get(threadId);
    if (!thread) return [];
    const rewound = new Set(thread.rewoundRuns ?? []);
    const turns = thread.runs.flatMap((runId) => {
      const run = this.runs.get(runId);
      if (run?.status !== 'completed' || rewound.has(runId)) return [];
      return [
        { role: 'user' as const, content: run.input },
        { role: 'assistant' as const, content: run.output ?? '' },
      ];
    });
    return [...(thread.base ?? []), ...turns];
  }

  /** Marks the runs still going as failed, when the host they ran in went away. */
  abandonRunning(reason: string): RunRecord[] {
    const going = [...this.runs.values()].filter(
      (run) => run.status === 'running' || run.status === 'waiting'
    );
    const changed = [
      ...going.filter((run) => !startsOthers(run)),
      ...going.filter((run) => startsOthers(run)),
    ];
    for (const run of changed)
      this.end(run, { status: 'failed', error: reason, endedAt: Date.now() });
    this.save(changed);
    return changed;
  }

  /**
   * Ends a run without an answer. It keeps what its model calls spent, and nothing in it waits
   * for a decision any more.
   */
  private end(
    run: RunRecord,
    { status, error, endedAt }: { status: 'failed' | 'stopped'; error: string; endedAt: number }
  ): void {
    run.status = status;
    run.error = error;
    run.endedAt = endedAt;
    if (!startsOthers(run)) run.usage = spanUsage(run) ?? run.usage;
    else if (this.roots.has(run.id)) run.usage = this.sumChildren(run);
    for (const call of run.toolCalls) {
      if (call.approval?.status === 'waiting')
        call.approval = { ...call.approval, status: 'rejected', reason: error };
    }
    for (const agent of run.team?.members ?? [])
      if (agent.status === 'working') agent.status = 'idle';
    this.persist(run);
  }

  /**
   * A span as the trace shows it. Model calls name the model without its
   * provider; the run's `provider/model` qualifies it, so it is priced at
   * that provider's price.
   */
  private spanRecord(span: RawSpan, run: RunRecord): SpanRecord {
    const kind = spanKind(span.name);
    const attributes = span.attributes;
    const bare = kind === 'llm' ? str(attributes['llm.model']) : undefined;
    const model = bare && !bare.includes('/') && run.model?.endsWith(`/${bare}`) ? run.model : bare;
    const inputTokens = kind === 'llm' ? num(attributes['llm.input_tokens']) : undefined;
    const outputTokens = kind === 'llm' ? num(attributes['llm.output_tokens']) : undefined;
    const cost =
      model && inputTokens !== undefined && outputTokens !== undefined
        ? (this.price(model, { inputTokens, outputTokens }) ?? undefined)
        : undefined;
    return {
      id: span.id,
      ...(span.parentId && { parentId: span.parentId }),
      name: span.name,
      kind,
      status: span.status,
      startTime: span.startTime,
      endTime: span.endTime,
      duration: span.duration,
      ...(model && { model }),
      ...(inputTokens !== undefined && { inputTokens }),
      ...(outputTokens !== undefined && { outputTokens }),
      ...(cost !== undefined && { cost }),
      attributes,
    };
  }

  /** The team of a swarm of the registry, before its run reports anything. */
  private initialTeam(target: string): RunRecord['team'] {
    const swarm = this.registry?.swarms.find((candidate) => candidate.key === target);
    return swarm?.strategy === 'team' && swarm.lead
      ? emptyTeam(swarm.lead, swarm.members ?? [])
      : undefined;
  }

  private initialNodes(target: string): WorkflowNodeRecord[] {
    const workflow = this.registry?.workflows.find((candidate) => candidate.key === target);
    return (workflow?.nodes ?? []).map((name) => ({ name, status: 'pending' }));
  }

  /**
   * Puts every nested run of a finished root under the run whose tool call
   * started it: the run with the latest tool span that was open when the
   * nested run started. Runs no tool span holds stay under the root.
   */
  private linkNested(rootId: string): RunRecord[] {
    const root = this.runs.get(rootId);
    if (!root) return [];
    const members = [...this.roots]
      .filter(([, r]) => r === rootId)
      .map(([id]) => this.runs.get(id))
      .filter((run): run is RunRecord => run !== undefined);
    const nested = members.filter((run) => run.id !== rootId);
    if (nested.length === 0) return [];
    for (const run of members) run.children = [];
    for (const run of nested) {
      let parent: RunRecord = root;
      let callId: string | undefined;
      let latest = -Infinity;
      for (const candidate of members) {
        if (candidate.id === run.id) continue;
        for (const span of candidate.spans) {
          if (span.kind !== 'tool') continue;
          if (
            span.startTime <= run.startedAt &&
            span.endTime >= run.startedAt &&
            span.startTime > latest
          ) {
            latest = span.startTime;
            parent = candidate;
            callId = str(span.attributes['tool.call_id']);
          }
        }
      }
      run.parentRunId = parent.id;
      if (callId) run.parentToolCallId = callId;
      else delete run.parentToolCallId;
      parent.children.push(run.id);
    }
    for (const run of members) {
      run.children.sort(
        (a, b) => (this.runs.get(a)?.startedAt ?? 0) - (this.runs.get(b)?.startedAt ?? 0)
      );
      this.persist(run);
    }
    return members;
  }

  private sumChildren(run: RunRecord): UsageInfo {
    const total: UsageInfo = {
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      priced: false,
      duration: 0,
    };
    const add = (id: string) => {
      const child = this.runs.get(id);
      if (!child) return;
      if (child.usage) {
        total.inputTokens += child.usage.inputTokens;
        total.outputTokens += child.usage.outputTokens;
        total.cost += child.usage.cost;
        total.priced = total.priced === true || child.usage.priced === true;
      }
    };
    for (const [id, root] of this.roots) if (root === run.id && id !== run.id) add(id);
    total.duration = (run.endedAt ?? Date.now()) - run.startedAt;
    return total;
  }

  /** Applies an event of the host and returns what changed. */
  apply(event: HostEvent): StoreChange {
    const change = this.change(event);
    this.save(change.runs);
    for (const streamed of [change.token, change.reasoning]) {
      const run = streamed && this.runs.get(streamed.runId);
      if (streamed && run) streamed.revision = run.revision = this.nextRevision();
    }
    return change;
  }

  private change(event: HostEvent): StoreChange {
    switch (event.type) {
      case 'thread.replay': {
        const thread = this.keepReplay(event.threadId, event.replay);
        return { runs: [], ...(thread && { thread }) };
      }
      case 'run.started': {
        const run: RunRecord = {
          id: event.runId,
          kind: event.kind,
          target: event.target,
          ...(event.agentName && { agentName: event.agentName }),
          ...(event.threadId && { threadId: event.threadId }),
          input: event.input,
          status: 'running',
          revision: 0,
          startedAt: event.startedAt,
          ...(event.model && { model: event.model }),
          toolCalls: [],
          spans: [],
          children: [],
          forks: [],
          ...(event.forkOf && { forkOf: event.forkOf }),
          ...(event.rerunOf && { rerunOf: event.rerunOf }),
          ...(event.kind === 'workflow' && { nodes: this.initialNodes(event.target) }),
        };
        if (event.kind === 'swarm') {
          const team = this.initialTeam(event.target);
          if (team) run.team = team;
        }
        this.runs.set(run.id, run);
        this.roots.set(run.id, event.rootRunId);
        const changed = [run];
        if (event.rootRunId !== event.runId) {
          const root = this.runs.get(event.rootRunId);
          if (root) {
            run.parentRunId = root.id;
            root.children.push(run.id);
            changed.push(root);
          }
        }
        const origin = event.forkOf ? this.runs.get(event.forkOf.runId) : undefined;
        if (origin) {
          origin.forks.push(run.id);
          this.persist(origin);
          changed.push(origin);
        }
        this.persist(run);
        return { runs: changed };
      }
      case 'run.token': {
        const run = this.runs.get(event.runId);
        if (!run) return { runs: [] };
        run.output = (run.output ?? '') + event.text;
        return {
          runs: [],
          token: { runId: event.runId, text: event.text, revision: run.revision },
        };
      }
      case 'run.reasoning': {
        const run = this.runs.get(event.runId);
        if (!run) return { runs: [] };
        run.reasoning = (run.reasoning ?? '') + event.text;
        return {
          runs: [],
          reasoning: { runId: event.runId, text: event.text, revision: run.revision },
        };
      }
      case 'run.tool.call': {
        const run = this.runs.get(event.runId);
        if (!run) return { runs: [] };
        if (!run.toolCalls.some((call) => call.id === event.call.id)) {
          run.toolCalls.push({
            id: event.call.id,
            name: event.call.name,
            arguments: event.call.arguments,
          });
        }
        return { runs: [run] };
      }
      case 'run.tool.result': {
        const run = this.runs.get(event.runId);
        const call = run?.toolCalls.find((candidate) => candidate.id === event.callId);
        if (!run || !call) return { runs: [] };
        call.result = event.result;
        if (event.error) call.error = event.error;
        if (event.details !== undefined) call.details = event.details;
        if (event.presentation) call.presentation = event.presentation;
        delete call.progress;
        return { runs: [run] };
      }
      case 'run.tool.update': {
        const run = this.runs.get(event.runId);
        const call = run?.toolCalls.find((candidate) => candidate.id === event.callId);
        if (!run || !call || call.result !== undefined) return { runs: [] };
        if (event.content !== undefined) call.progress = event.content;
        if (event.details !== undefined) call.details = event.details;
        if (event.presentation) call.presentation = event.presentation;
        return { runs: [run] };
      }
      case 'run.approval': {
        const run = this.runs.get(event.runId);
        if (!run) return { runs: [] };
        let call = run.toolCalls.find((candidate) => candidate.id === event.callId);
        if (!call) {
          call = { id: event.callId, name: event.toolName, arguments: event.arguments };
          run.toolCalls.push(call);
        }
        call.approval = {
          id: event.approvalId,
          status: 'waiting',
          ...(event.askReason !== undefined && { askReason: event.askReason }),
          ...(event.rule !== undefined && { rule: event.rule }),
          ...(event.suggestedRule !== undefined && { suggestedRule: event.suggestedRule }),
        };
        run.status = 'waiting';
        this.persist(run);
        return { runs: [run] };
      }
      case 'run.approval.remembered': {
        const run = this.runs.get(event.runId);
        const call = run?.toolCalls.find((candidate) => candidate.id === event.callId);
        if (!run || !call?.approval) return { runs: [] };
        call.approval = { ...call.approval, remembered: { rule: event.rule, layer: event.layer } };
        this.persist(run);
        return { runs: [run] };
      }
      case 'run.approval.decided': {
        const run = this.runs.get(event.runId);
        const call = run?.toolCalls.find(
          (candidate) => candidate.approval?.id === event.approvalId
        );
        if (!run || !call?.approval) return { runs: [] };
        call.approval = {
          ...call.approval,
          id: event.approvalId,
          status: event.approved ? 'approved' : 'rejected',
          ...(event.reason && { reason: event.reason }),
        };
        if (
          run.status === 'waiting' &&
          !run.toolCalls.some((c) => c.approval?.status === 'waiting')
        ) {
          run.status = 'running';
        }
        this.persist(run);
        return { runs: [run] };
      }
      case 'run.span': {
        const run = this.runs.get(event.runId);
        if (!run) return { runs: [] };
        if (!run.spans.some((span) => span.id === event.span.id))
          run.spans.push(this.spanRecord(event.span, run));
        run.spans.sort((a, b) => a.startTime - b.startTime);
        if (!run.model) {
          const model = run.spans.find((span) => span.model)?.model;
          if (model) run.model = model;
        }
        return { runs: [run] };
      }
      case 'run.todos': {
        const run = this.runs.get(event.runId);
        if (!run) return { runs: [] };
        run.todos = event.todos.map((todo) => ({ ...todo }));
        this.persist(run);
        return { runs: [run] };
      }
      case 'run.completed': {
        const run = this.runs.get(event.runId);
        if (!run) return { runs: [] };
        run.status = 'completed';
        run.output = event.output;
        run.endedAt = event.endedAt;
        if (event.steps) run.steps = event.steps;
        if (event.memory) run.memory = event.memory;
        for (const call of event.toolCalls ?? []) {
          const known = run.toolCalls.find((candidate) => candidate.id === call.id);
          if (!known) run.toolCalls.push({ ...call });
          else {
            if (known.result === undefined && call.result !== undefined) known.result = call.result;
            if (!known.error && call.error) known.error = call.error;
          }
        }
        if (event.workflowRunId) run.workflowRunId = event.workflowRunId;
        if (run.nodes) {
          for (const node of run.nodes) if (node.status === 'pending') node.status = 'skipped';
        }
        const spanCost = run.spans.reduce((sum, span) => sum + (span.cost ?? 0), 0);
        const priced = event.usage.cost > 0 || run.spans.some((span) => span.cost !== undefined);
        run.usage = startsOthers(run)
          ? this.sumChildren(run)
          : { ...event.usage, cost: event.usage.cost > 0 ? event.usage.cost : spanCost, priced };
        this.persist(run);
        const linked = this.roots.get(run.id) === run.id ? this.linkNested(run.id) : [];
        return { runs: [run, ...linked.filter((other) => other.id !== run.id)] };
      }
      case 'run.failed': {
        const run = this.runs.get(event.runId);
        if (!run) return { runs: [] };
        this.end(run, {
          status: event.stopped ? 'stopped' : 'failed',
          error: event.error,
          endedAt: event.endedAt,
        });
        const linked = this.roots.get(run.id) === run.id ? this.linkNested(run.id) : [];
        return { runs: [run, ...linked.filter((other) => other.id !== run.id)] };
      }
      case 'workflow.node': {
        const run = this.runs.get(event.runId);
        if (!run) return { runs: [] };
        run.nodes ??= [];
        let node = run.nodes.find((candidate) => candidate.name === event.node);
        if (!node) {
          node = { name: event.node, status: 'pending' };
          run.nodes.push(node);
        }
        node.status = event.status;
        if (event.status === 'running') node.startedAt = event.at;
        if (event.duration !== undefined) node.duration = event.duration;
        if (event.output !== undefined) node.output = event.output;
        if (event.error) node.error = event.error;
        this.persist(run);
        return { runs: [run] };
      }
      case 'swarm.event': {
        const run = this.runs.get(event.runId);
        if (!run) return { runs: [] };
        const team = applyTeamEvent(run.team, event.event);
        if (!team) return { runs: [] };
        run.team = team;
        this.persist(run);
        return { runs: [run] };
      }
    }
  }
}

/** Whether the run spends through the runs it starts rather than with model calls of its own. */
function startsOthers(run: RunRecord): boolean {
  return run.kind === 'workflow' || run.kind === 'swarm';
}

/** What the model calls of a run spent, for a run that ended without reporting it. */
function spanUsage(run: RunRecord): UsageInfo | undefined {
  const calls = run.spans.filter((span) => span.inputTokens !== undefined);
  if (calls.length === 0) return undefined;
  const sum = (of: (span: SpanRecord) => number | undefined) =>
    calls.reduce((total, span) => total + (of(span) ?? 0), 0);
  return {
    inputTokens: sum((span) => span.inputTokens),
    outputTokens: sum((span) => span.outputTokens),
    cost: sum((span) => span.cost),
    priced: calls.some((span) => span.cost !== undefined),
    duration: (run.endedAt ?? run.startedAt) - run.startedAt,
  };
}

/**
 * The user and assistant messages the active branch of a forked thread copied from its origin
 * (`metadata.forkOf`)
 */
function baseOf(replay: ThreadReplay): HistoryMessage[] {
  const byId = new Map(replay.entries.map((entry) => [entry.id, entry]));
  const path: ReplayEntry[] = [];
  const seen = new Set<string>();
  for (
    let id: string | null | undefined = replay.activeLeafId;
    id && !seen.has(id);
    id = byId.get(id)?.parentId
  ) {
    seen.add(id);
    const entry = byId.get(id);
    if (!entry) break;
    path.unshift(entry);
  }
  return path.flatMap((entry): HistoryMessage[] => {
    if (entry.metadata?.forkOf === undefined) return [];
    const role = entry.message.role;
    if ((entry.type ?? 'message') !== 'message' || (role !== 'user' && role !== 'assistant')) {
      return [];
    }
    if (entry.message.lateResult) return [];
    const content = entry.message.content;
    const text =
      typeof content === 'string'
        ? content
        : content
            .map((part) => (part.type === 'text' ? part.text : ''))
            .filter(Boolean)
            .join('\n');
    return text ? [{ role, content: text }] : [];
  });
}
