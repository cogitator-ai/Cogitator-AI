import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostEvent, RawSpan, ReplayEntry, RunRecord } from '../protocol.js';
import { reloadsProject } from '../server/host-manager.js';
import { StudioStore } from '../server/store.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function store(price: (model: string) => number | null = () => 0.5): {
  store: StudioStore;
  dir: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'cogitator-studio-store-'));
  dirs.push(dir);
  return { store: new StudioStore(dir, (model) => price(model)), dir };
}

function started(
  runId: string,
  rootRunId: string,
  startedAt: number,
  target = 'assistant',
  model = 'openai/gpt-x'
): HostEvent {
  return {
    type: 'run.started',
    runId,
    kind: 'agent',
    target,
    agentName: target,
    input: 'go',
    rootRunId,
    startedAt,
    model,
  };
}

function toolSpan(id: string, callId: string, start: number, end: number): RawSpan {
  return {
    id,
    traceId: 't',
    name: 'tool.delegate',
    status: 'ok',
    startTime: start,
    endTime: end,
    duration: end - start,
    attributes: { 'tool.name': 'delegate', 'tool.call_id': callId },
  };
}

const done = (runId: string, endedAt: number): HostEvent => ({
  type: 'run.completed',
  runId,
  output: 'ok',
  usage: { inputTokens: 1, outputTokens: 1, cost: 0, duration: 1 },
  endedAt,
});

describe('StudioStore', () => {
  it('puts a nested run under the tightest tool call that was open when it started', () => {
    const { store: s } = store();
    s.apply(started('root', 'root', 0));
    s.apply(started('a', 'root', 15, 'researcher'));
    s.apply(started('b', 'root', 40, 'writer'));
    s.apply(started('c', 'root', 18, 'checker'));
    s.apply({ type: 'run.span', runId: 'a', span: toolSpan('sa', 'call_a1', 16, 30) });
    s.apply(done('c', 25));
    s.apply(done('a', 31));
    s.apply(done('b', 50));
    s.apply({ type: 'run.span', runId: 'root', span: toolSpan('s1', 'call_1', 10, 32) });
    s.apply({ type: 'run.span', runId: 'root', span: toolSpan('s2', 'call_2', 35, 55) });
    s.apply(done('root', 60));

    expect(s.getRun('root')?.children).toEqual(['a', 'b']);
    expect(s.getRun('a')).toMatchObject({
      parentRunId: 'root',
      parentToolCallId: 'call_1',
      children: ['c'],
    });
    expect(s.getRun('c')).toMatchObject({ parentRunId: 'a', parentToolCallId: 'call_a1' });
    expect(s.getRun('b')).toMatchObject({ parentRunId: 'root', parentToolCallId: 'call_2' });
    expect(s.getRunTree('root')?.descendants.map((run) => run.id)).toEqual(['a', 'c', 'b']);
    expect(s.listRuns().map((run) => run.id)).toEqual(['root']);
  });

  it('prices model calls at the provider of the run model', () => {
    const priced: string[] = [];
    const { store: s } = store((model) => {
      priced.push(model);
      return 0.25;
    });
    s.apply(started('r', 'r', 0));
    s.apply({
      type: 'run.span',
      runId: 'r',
      span: {
        id: 'l',
        traceId: 't',
        name: 'llm.chat',
        status: 'ok',
        startTime: 1,
        endTime: 2,
        duration: 1,
        attributes: { 'llm.model': 'gpt-x', 'llm.input_tokens': 100, 'llm.output_tokens': 20 },
      },
    });
    s.apply(done('r', 3));
    expect(priced).toEqual(['openai/gpt-x']);
    expect(s.getRun('r')?.spans[0]).toMatchObject({
      kind: 'llm',
      model: 'openai/gpt-x',
      cost: 0.25,
    });
    expect(s.getRun('r')?.usage).toMatchObject({ cost: 0.25, priced: true });
  });

  it('shows a decision model call as a model call, priced at the run provider', () => {
    const { store: s } = store((model) =>
      model === 'openrouter/typesafe/jev-1.13' ? 0.042 : null
    );
    s.apply(started('d', 'd', 1, 'decide', 'openrouter/typesafe/jev-1.13'));
    s.apply({
      type: 'run.span',
      runId: 'd',
      span: {
        id: 'sp',
        traceId: 't',
        name: 'llm.decide',
        status: 'ok',
        startTime: 1,
        endTime: 2,
        duration: 1,
        attributes: {
          'llm.model': 'typesafe/jev-1.13',
          'llm.input_tokens': 1000,
          'llm.output_tokens': 0,
        },
      },
    });
    expect(s.getRun('d')?.spans[0]).toMatchObject({ kind: 'llm', inputTokens: 1000 });
  });

  it('marks runs a stopped studio left running as failed when it loads again', () => {
    const { store: first, dir } = store();
    first.apply(started('r', 'r', 0));
    const again = new StudioStore(dir, () => null);
    expect(again.getRun('r')).toMatchObject({
      status: 'failed',
      error: 'Cogitator Studio stopped during the run',
    });
  });

  it('keeps the newest todo list of a run, also after it loads again', () => {
    const { store: first, dir } = store();
    first.apply(started('r', 'r', 0));
    first.apply({
      type: 'run.todos',
      runId: 'r',
      todos: [{ id: 'plan', content: 'Plan it', status: 'in_progress' }],
    });
    first.apply({
      type: 'run.todos',
      runId: 'r',
      todos: [
        { id: 'plan', content: 'Plan it', status: 'completed' },
        { id: 'ship', content: 'Ship it', status: 'in_progress' },
      ],
    });
    first.apply(done('r', 10));

    const expected = [
      { id: 'plan', content: 'Plan it', status: 'completed' },
      { id: 'ship', content: 'Ship it', status: 'in_progress' },
    ];
    expect(first.getRun('r')?.todos).toEqual(expected);
    expect(new StudioStore(dir, () => null).getRun('r')?.todos).toEqual(expected);
  });

  it('keeps why an approval asked once it is answered, and the rule the runtime saved for it', () => {
    const { store: s } = store();
    s.apply(started('r', 'r', 0));
    s.apply({
      type: 'run.approval',
      runId: 'r',
      approvalId: 'r:c',
      callId: 'c',
      toolName: 'run_command',
      arguments: { command: 'npm test' },
      description: '',
      askReason: 'The ask rule Bash(npm *) asks before the call',
      rule: 'Bash(npm *)',
      suggestedRule: 'run_command(npm test *)',
    });
    expect(s.getRun('r')?.toolCalls[0].approval).toEqual({
      id: 'r:c',
      status: 'waiting',
      askReason: 'The ask rule Bash(npm *) asks before the call',
      rule: 'Bash(npm *)',
      suggestedRule: 'run_command(npm test *)',
    });
    s.apply({ type: 'run.approval.decided', runId: 'r', approvalId: 'r:c', approved: true });
    expect(s.getRun('r')?.toolCalls[0].approval).not.toHaveProperty('remembered');
    s.apply({
      type: 'run.approval.remembered',
      runId: 'r',
      callId: 'c',
      rule: 'run_command(npm test *)',
      layer: 'session',
    });
    expect(s.getRun('r')?.toolCalls[0].approval).toEqual({
      id: 'r:c',
      status: 'approved',
      askReason: 'The ask rule Bash(npm *) asks before the call',
      rule: 'Bash(npm *)',
      suggestedRule: 'run_command(npm test *)',
      remembered: { rule: 'run_command(npm test *)', layer: 'session' },
    });
  });

  it('fails the runs of a host that went away and their pending approvals', () => {
    const { store: s } = store();
    s.apply(started('r', 'r', 0));
    s.apply({
      type: 'run.approval',
      runId: 'r',
      approvalId: 'r:c',
      callId: 'c',
      toolName: 'publish',
      arguments: {},
      description: '',
    });
    const changed = s.abandonRunning('The project reloaded');
    expect(changed.map((run) => run.id)).toEqual(['r']);
    expect(s.getRun('r')?.toolCalls[0].approval).toMatchObject({
      status: 'rejected',
      reason: 'The project reloaded',
    });
  });

  it('has nothing waiting for an answer in a run it finds unfinished after a restart', () => {
    const { store: s, dir } = store();
    s.apply(started('r', 'r', 5));
    s.apply({
      type: 'run.approval',
      runId: 'r',
      approvalId: 'r:c',
      callId: 'c',
      toolName: 'publish',
      arguments: {},
      description: '',
    });

    s.apply({ ...started('swarm', 'swarm', 6), kind: 'swarm' } as HostEvent);

    const restarted = new StudioStore(dir, () => null);
    expect(restarted.getRun('swarm')).toMatchObject({ status: 'failed' });
    expect(restarted.getRun('swarm')?.usage).toBeUndefined();
    expect(restarted.getRun('r')).toMatchObject({
      status: 'failed',
      endedAt: 5,
      toolCalls: [{ approval: { status: 'rejected' } }],
    });
  });

  it('counts what a run spent before it failed, was stopped or lost its host', () => {
    const { store: s } = store((model) => (model.endsWith('gpt-x') ? 0.5 : null));
    const spend = (runId: string, model: string, id: string): HostEvent => ({
      type: 'run.span',
      runId,
      span: {
        id,
        traceId: 't',
        name: 'llm.chat',
        status: 'ok',
        startTime: 1,
        endTime: 2,
        duration: 1,
        attributes: { 'llm.model': model, 'llm.input_tokens': 100, 'llm.output_tokens': 20 },
      },
    });
    const end = (runId: string, stopped: boolean): HostEvent => ({
      type: 'run.failed',
      runId,
      error: 'boom',
      endedAt: 9,
      stopped,
    });
    s.apply({ ...started('swarm', 'swarm', 0), kind: 'swarm' } as HostEvent);
    for (const id of ['failed', 'stopped', 'unpriced', 'early']) s.apply(started(id, id, 4));
    s.apply(started('worker', 'swarm', 1));
    for (const id of ['failed', 'stopped', 'worker']) {
      s.apply(spend(id, 'gpt-x', `${id}-1`));
      s.apply(spend(id, 'gpt-x', `${id}-2`));
    }
    s.apply(spend('unpriced', 'local', 'l'));
    s.apply(end('failed', false));
    s.apply(end('stopped', true));
    s.apply(end('unpriced', false));
    s.apply(end('early', false));
    s.abandonRunning('gone');

    const spent = { inputTokens: 200, outputTokens: 40, cost: 1, priced: true };
    expect(s.getRun('failed')?.usage).toEqual({ ...spent, duration: 5 });
    expect(s.getRun('stopped')?.usage).toEqual({ ...spent, duration: 5 });
    expect(s.getRun('worker')?.usage).toMatchObject(spent);
    expect(s.getRun('swarm')?.usage).toMatchObject(spent);
    expect(s.getRun('unpriced')?.usage).toMatchObject({ inputTokens: 100, cost: 0, priced: false });
    expect(s.getRun('early')?.usage).toBeUndefined();
  });

  it('goes on waiting until the last of several approvals is answered', () => {
    const { store: s } = store();
    s.apply(started('r', 'r', 0));
    for (const callId of ['a', 'b']) {
      s.apply({
        type: 'run.approval',
        runId: 'r',
        approvalId: `r:${callId}`,
        callId,
        toolName: 'publish',
        arguments: {},
        description: '',
      });
    }
    const decide = (approvalId: string, approved: boolean, reason?: string) =>
      s.apply({ type: 'run.approval.decided', runId: 'r', approvalId, approved, reason });
    decide('r:b', false, 'not today');
    expect(s.getRun('r')?.status).toBe('waiting');
    decide('r:unknown', true);
    expect(s.getRun('r')?.status).toBe('waiting');
    decide('r:a', true);
    expect(s.getRun('r')?.status).toBe('running');
    expect(s.getRun('r')?.toolCalls.map((call) => call.approval)).toEqual([
      { id: 'r:a', status: 'approved' },
      { id: 'r:b', status: 'rejected', reason: 'not today' },
    ]);
  });

  it('keeps the result of a tool call from what comes in late', () => {
    const { store: s } = store();
    const update = (content: string) =>
      s.apply({ type: 'run.tool.update', runId: 'r', callId: 'c', content }).runs.length;
    const call = () => s.getRun('r')?.toolCalls;
    s.apply(started('r', 'r', 0));
    for (let i = 0; i < 2; i++) {
      s.apply({
        type: 'run.tool.call',
        runId: 'r',
        call: { id: 'c', name: 'build', arguments: {} },
      });
    }
    expect(update('10%')).toBe(1);
    expect(call()).toEqual([{ id: 'c', name: 'build', arguments: {}, progress: '10%' }]);
    s.apply({ type: 'run.tool.result', runId: 'r', callId: 'c', result: 'built' });
    expect(update('90%')).toBe(0);
    s.apply({
      ...done('r', 5),
      toolCalls: [
        { id: 'c', name: 'build', arguments: {}, result: 'other' },
        { id: 'd', name: 'late', arguments: {}, result: 1 },
      ],
    } as HostEvent);
    expect(call()).toEqual([
      { id: 'c', name: 'build', arguments: {}, result: 'built' },
      { id: 'd', name: 'late', arguments: {}, result: 1 },
    ]);
  });

  it('loads what it can read when a file is damaged', () => {
    const { store: first, dir } = store();
    first.touchThread('t', 'assistant', 'hi');
    first.apply(started('good', 'good', 0));
    first.apply(done('good', 1));
    writeFileSync(join(dir, 'runs', 'cut.json'), '{"id":"cut","sta');
    writeFileSync(join(dir, 'runs', 'notes.txt'), '{"id":"notes"}');
    const again = new StudioStore(dir, () => null);
    expect(again.listRuns().map((run) => run.id)).toEqual(['good']);
    expect(again.listThreads().map((thread) => thread.id)).toEqual(['t']);

    writeFileSync(join(dir, 'threads.json'), '[{"id":"t"');
    const without = new StudioStore(dir, () => null);
    expect(without.listThreads()).toEqual([]);
    expect(without.getRun('good')?.status).toBe('completed');
  });

  it('writes a run into its own directory whatever its id says', () => {
    const { store: s, dir } = store();
    const id = '../../outside/run';
    s.apply(started(id, id, 0));
    expect(readdirSync(join(dir, 'runs'))).toEqual(['______outside_run.json']);
    expect(readdirSync(dir)).toEqual(['runs']);
    expect(new StudioStore(dir, () => null).getRun(id)?.input).toBe('go');
  });

  it('finds runs by every word of a search, their nested runs left out', () => {
    const { store: s } = store();
    s.apply(started('old', 'old', 1, 'writer'));
    s.apply(started('new', 'new', 2, 'writer'));
    s.apply(started('nested', 'new', 3, 'writer'));
    s.apply({ ...done('new', 4), output: 'Rome in SPRING' } as HostEvent);
    s.apply({
      type: 'run.failed',
      runId: 'old',
      error: 'No route to Rome',
      stopped: false,
      endedAt: 5,
    });
    const found = (query: Parameters<StudioStore['listRuns']>[0]) =>
      s.listRuns(query).map((run) => run.id);

    expect(found({})).toEqual(['new', 'old']);
    expect(found({ limit: 1 })).toEqual(['new']);
    expect(found({ q: '  rome ' })).toEqual(['new', 'old']);
    expect(found({ q: 'spring rome writer' })).toEqual(['new']);
    expect(found({ q: 'route spring' })).toEqual([]);
    expect(found({ kind: 'workflow' })).toEqual([]);
    expect(found({ target: 'assistant' })).toEqual([]);
  });

  it('replays only finished turns of a thread', () => {
    const { store: s } = store();
    s.touchThread('t', 'assistant', 'hi');
    s.apply({ ...started('r1', 'r1', 0), threadId: 't' } as HostEvent);
    s.addRunToThread('t', 'r1');
    s.apply(done('r1', 1));
    s.apply({ ...started('r2', 'r2', 2), threadId: 't' } as HostEvent);
    s.addRunToThread('t', 'r2');
    expect(s.history('t')).toEqual([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'ok' },
    ]);
    expect(() => s.touchThread('t', 'writer', 'x')).toThrow('belongs to the agent "assistant"');
  });
});

describe('a forked thread', () => {
  const entry = (
    id: string,
    parentId: string | null,
    message: ReplayEntry['message'],
    rest: Partial<ReplayEntry> = {}
  ): ReplayEntry => ({ id, parentId, message, metadata: { forkOf: id }, ...rest });

  it('starts from the messages its branch copied, once more after a rewind inside them', () => {
    const { store: s } = store();
    const origin = s.touchThread('origin', 'assistant', 'hi');
    s.addForkedThread(origin, { threadId: 'fork', entryId: 'e5', base: [] });
    const entries = [
      entry('e1', null, {
        role: 'user',
        content: [
          { type: 'text', text: 'Look' },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          { type: 'text', text: 'here' },
        ],
      }),
      entry('e2', 'e1', { role: 'assistant', content: '' }),
      entry('e3', 'e2', { role: 'tool', content: 'raw' }),
      entry('e4', 'e3', { role: 'user', content: 'summary' }, { type: 'compaction' }),
      entry('e5', 'e4', { role: 'assistant', content: 'A cat' }),
      entry('side', 'e1', { role: 'assistant', content: 'Not on the branch' }),
      entry('own', 'e5', { role: 'user', content: 'My own' }, { metadata: {} }),
    ];
    s.keepReplay('fork', { metadata: {}, entries, activeLeafId: 'own' });
    expect(s.history('fork')).toEqual([
      { role: 'user', content: 'Look\nhere' },
      { role: 'assistant', content: 'A cat' },
    ]);
    s.keepReplay('fork', { metadata: {}, entries, activeLeafId: 'e1' });
    expect(s.history('fork')).toEqual([{ role: 'user', content: 'Look\nhere' }]);
    expect(() => s.addForkedThread(origin, { threadId: 'fork', entryId: 'e1', base: [] })).toThrow(
      'exists already'
    );
  });

  it('ends its lineage at a thread that is gone or comes back to itself', () => {
    const { store: s, dir } = store();
    const thread = (id: string, from: string) => ({
      id,
      agent: 'assistant',
      title: id,
      createdAt: 0,
      updatedAt: 0,
      runs: [],
      forkOf: { threadId: from, entryId: 'e' },
    });
    s.touchThread('t', 'assistant', 'hi');
    writeFileSync(
      join(dir, 'threads.json'),
      JSON.stringify([thread('a', 'b'), thread('b', 'a'), thread('c', 'a'), thread('d', 'gone')])
    );
    const again = new StudioStore(dir, () => null);
    expect(again.lineage('c').map((item) => item.threadId)).toEqual(['b', 'a']);
    expect(again.lineage('d')).toEqual([]);
  });
});

describe('StudioStore revisions', () => {
  it('give every change of a run a higher revision, streamed text included', () => {
    const { store: s } = store();
    const seen: number[] = [];
    const record = (runId: string) => seen.push(s.getRun(runId)?.revision ?? -1);
    s.apply(started('r1', 'r1', 1));
    record('r1');
    const token = s.apply({ type: 'run.token', runId: 'r1', text: 'Hel' }).token;
    expect(token?.revision).toBe(s.getRun('r1')?.revision);
    record('r1');
    s.apply({ type: 'run.reasoning', runId: 'r1', text: 'thinking' });
    record('r1');
    s.apply(done('r1', 2));
    record('r1');
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('write a run with the revision its last change took', () => {
    const { store: s, dir } = store();
    s.apply(started('r1', 'r1', 1));
    s.apply(done('r1', 2));
    const saved = JSON.parse(readFileSync(join(dir, 'runs', 'r1.json'), 'utf-8')) as RunRecord;
    expect(saved.revision).toBe(s.getRun('r1')?.revision);
  });

  it('go on above what a page saw before a restart, for a run the restart failed', () => {
    const { store: first, dir } = store();
    first.apply(started('r1', 'r1', 1));
    let seen = 0;
    for (let i = 0; i < 50; i++) {
      seen = first.apply({ type: 'run.token', runId: 'r1', text: 'x' }).token?.revision ?? 0;
    }
    vi.useFakeTimers({ now: Date.now() + 2_000 });
    try {
      const reloaded = new StudioStore(dir, () => 0.5).getRun('r1');
      expect(reloaded?.status).toBe('failed');
      expect(reloaded?.revision).toBeGreaterThan(seen);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('StudioStore.stats', () => {
  const HOUR = 3_600_000;

  function finish(s: StudioStore, runId: string, endedAt: number, cost: number): void {
    s.apply({
      type: 'run.completed',
      runId,
      output: 'ok',
      usage: { inputTokens: 10, outputTokens: 5, cost, duration: 1, priced: true },
      endedAt,
    });
  }

  it('counts the runs started from the studio and spends every run, nested ones included', () => {
    const { store: s } = store();
    const now = new Date(2026, 9, 7, 15).getTime();
    s.apply(started('a', 'a', now - 2 * HOUR));
    s.apply({
      type: 'run.span',
      runId: 'a',
      span: toolSpan('t', 'call-1', now - 2 * HOUR, now - 2 * HOUR + 50),
    });
    s.apply(started('nested', 'a', now - 2 * HOUR + 10, 'researcher'));
    finish(s, 'nested', now - 2 * HOUR + 40, 0.5);
    finish(s, 'a', now - 2 * HOUR + 100, 1);
    s.apply(started('b', 'b', now - 30 * HOUR));
    s.apply({
      type: 'run.failed',
      runId: 'b',
      error: 'boom',
      endedAt: now - 30 * HOUR + 300,
      stopped: false,
    });
    s.apply(started('old', 'old', now - 40 * 24 * HOUR));
    finish(s, 'old', now - 40 * 24 * HOUR + 200, 0);

    const stats = s.stats(now, 7);
    expect(stats.runs).toBe(3);
    expect(stats.byStatus).toMatchObject({ completed: 2, failed: 1 });
    expect(stats.cost).toBe(1.5);
    expect(stats.priced).toBe(true);
    expect(stats.inputTokens).toBe(30);
    expect(stats.duration).toEqual({ p50: 200, p95: 300 });
    expect(stats.activity).toHaveLength(7);
    expect(stats.activity.at(-1)).toMatchObject({
      day: new Date(2026, 9, 7).getTime(),
      runs: 1,
      failed: 0,
    });
    expect(stats.activity.at(-2)).toMatchObject({ runs: 1, failed: 1 });
    expect(stats.activity.reduce((sum, day) => sum + day.runs, 0)).toBe(2);
    expect(stats.targets).toEqual([
      expect.objectContaining({ target: 'assistant', kind: 'agent', runs: 3, failed: 1, cost: 1 }),
      expect.objectContaining({ target: 'researcher', kind: 'agent', runs: 1, cost: 0.5 }),
    ]);
  });

  it('counts the spend of a workflow once, not again through its agents', () => {
    const { store: s } = store();
    const now = new Date(2026, 9, 7, 15).getTime();
    s.apply({
      type: 'run.started',
      runId: 'w',
      kind: 'workflow',
      target: 'report',
      input: '{}',
      rootRunId: 'w',
      startedAt: now - 1000,
    });
    s.apply(started('a', 'w', now - 900, 'researcher'));
    finish(s, 'a', now - 500, 0.25);
    s.apply(started('b', 'w', now - 400, 'writer'));
    finish(s, 'b', now - 100, 0.5);
    s.apply({
      type: 'run.completed',
      runId: 'w',
      output: '{}',
      usage: { inputTokens: 0, outputTokens: 0, cost: 0, duration: 900 },
      endedAt: now,
    });

    expect(s.getRun('w')?.usage?.cost).toBe(0.75);
    const stats = s.stats(now, 1);
    expect(stats.runs).toBe(1);
    expect(stats.cost).toBe(0.75);
    expect(stats.inputTokens).toBe(20);
    expect(stats.targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: 'report', kind: 'workflow', cost: 0.75 }),
        expect.objectContaining({ target: 'researcher', cost: 0.25 }),
      ])
    );
  });

  function startWorkflow(s: StudioStore, startedAt: number): void {
    s.apply({
      type: 'run.started',
      runId: 'w',
      kind: 'workflow',
      target: 'report',
      input: '{}',
      rootRunId: 'w',
      startedAt,
    });
  }

  it('counts the spend of the agents a running workflow already finished', () => {
    const { store: s } = store();
    const now = new Date(2026, 9, 7, 15).getTime();
    startWorkflow(s, now - 1000);
    s.apply(started('a', 'w', now - 900, 'researcher'));
    finish(s, 'a', now - 500, 0.25);
    s.apply(started('b', 'w', now - 400, 'writer'));

    const stats = s.stats(now, 1);
    expect(stats.cost).toBe(0.25);
    expect(stats.inputTokens).toBe(10);
    expect(stats.outputTokens).toBe(5);
  });

  it('counts the spend of the finished agents of a workflow the studio stopped during', () => {
    const { store: first, dir } = store();
    const now = new Date(2026, 9, 7, 15).getTime();
    startWorkflow(first, now - 1000);
    first.apply(started('a', 'w', now - 900, 'researcher'));
    finish(first, 'a', now - 500, 0.25);
    first.apply(started('b', 'w', now - 400, 'writer'));

    const again = new StudioStore(dir, () => 0.5);
    expect(again.getRun('w')?.status).toBe('failed');
    const stats = again.stats(now, 1);
    expect(stats.cost).toBe(0.25);
    expect(stats.inputTokens).toBe(10);
  });

  it('counts the spend of the finished agents of a workflow whose host went away', () => {
    const { store: s } = store();
    const now = new Date(2026, 9, 7, 15).getTime();
    startWorkflow(s, now - 1000);
    s.apply(started('a', 'w', now - 900, 'researcher'));
    finish(s, 'a', now - 500, 0.25);
    s.apply(started('b', 'w', now - 400, 'writer'));
    s.abandonRunning('The project reloaded');

    const stats = s.stats(now, 1);
    expect(stats.cost).toBe(0.25);
    expect(stats.inputTokens).toBe(10);
  });

  it('counts an agent that finished after its workflow failed', () => {
    const { store: s } = store();
    const now = new Date(2026, 9, 7, 15).getTime();
    startWorkflow(s, now - 1000);
    s.apply(started('a', 'w', now - 900, 'researcher'));
    s.apply({
      type: 'run.failed',
      runId: 'w',
      error: 'boom',
      endedAt: now - 600,
      stopped: false,
    });
    finish(s, 'a', now - 500, 0.25);

    expect(s.stats(now, 1).cost).toBe(0.25);
  });

  it('counts the spend of a workflow once after the store loads again', () => {
    const { store: first, dir } = store();
    const now = new Date(2026, 9, 7, 15).getTime();
    startWorkflow(first, now - 1000);
    first.apply(started('a', 'w', now - 900, 'researcher'));
    finish(first, 'a', now - 500, 0.25);
    first.apply(started('b', 'w', now - 400, 'writer'));
    finish(first, 'b', now - 100, 0.5);
    first.apply({
      type: 'run.completed',
      runId: 'w',
      output: '{}',
      usage: { inputTokens: 0, outputTokens: 0, cost: 0, duration: 900 },
      endedAt: now,
    });

    const stats = new StudioStore(dir, () => 0.5).stats(now, 1);
    expect(stats.cost).toBe(0.75);
    expect(stats.inputTokens).toBe(20);
  });

  it('has no latency before a run finished', () => {
    const { store: s } = store();
    s.apply(started('r', 'r', Date.now()));
    expect(s.stats().duration).toBeNull();
    expect(s.stats().byStatus.running).toBe(1);
  });
});

describe('reloadsProject', () => {
  it('reloads on source and config changes, not on data and dependencies', () => {
    expect(reloadsProject('src/agents/assistant.ts')).toBe(true);
    expect(reloadsProject('cogitator.yml')).toBe(true);
    expect(reloadsProject('.env')).toBe(true);
    expect(reloadsProject('node_modules/x/index.js')).toBe(false);
    expect(reloadsProject('.cogitator/studio/runs/r.json')).toBe(false);
    expect(reloadsProject('data/memory.db')).toBe(false);
    expect(reloadsProject('README.md')).toBe(false);
  });
});

describe('the memory tree of a thread', () => {
  it('names the run that wrote each entry, from where each run went on and ended', () => {
    const { store: studio } = store();
    const entry = (id: string, parentId: string | null) => ({
      id,
      parentId,
      type: 'message',
      text: id,
      createdAt: 0,
    });
    const place = (
      runId: string,
      threadId: string,
      branchPoint: string | null,
      leafId: string
    ): HostEvent => ({
      type: 'run.completed',
      runId,
      output: 'ok',
      usage: { inputTokens: 1, outputTokens: 1, cost: 0, duration: 1 },
      endedAt: 2,
      memory: { threadId, branchPoint, leafId },
    });
    for (const id of ['other', 'a', 'b', 'c']) studio.apply(started(id, id, 1));
    studio.apply(place('a', 't', null, 'a2'));
    studio.apply(place('b', 't', 'a2', 'b2'));
    studio.apply(place('c', 't', 'a2', 'c1'));
    studio.apply(place('other', 'u', null, 'a1'));

    const tree = studio.attribute({
      threadId: 't',
      activeLeafId: 'b2',
      truncated: false,
      branching: true,
      entries: [
        entry('a1', null),
        entry('a2', 'a1'),
        entry('b1', 'a2'),
        entry('b2', 'b1'),
        entry('c1', 'a2'),
        entry('seeded', null),
      ],
    });

    expect(tree.entries.map((item) => [item.id, item.runId])).toEqual([
      ['a1', 'a'],
      ['a2', 'a'],
      ['b1', 'b'],
      ['b2', 'b'],
      ['c1', 'c'],
      ['seeded', undefined],
    ]);
  });
});
