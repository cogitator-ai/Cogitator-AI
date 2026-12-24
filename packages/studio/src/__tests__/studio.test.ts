import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';
import { startStudio, type StudioHandle } from '../server/server.js';
import type {
  ForkPreview,
  ForkSummary,
  HostStatus,
  RewindSummary,
  RunRecord,
  StudioEvent,
  StudioStats,
  ThreadRecord,
  ThreadTree,
} from '../protocol.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, 'fixtures', 'project');
const SCRATCH = join(HERE, '.scratch');
const PRICE = 0.002;
const WORKSPACE = join(SCRATCH, 'workspace');
process.env.STUDIO_FIXTURE_WORKSPACE = WORKSPACE;

let studio: StudioHandle;
let base: string;
const studioDir = mkdtempSync(join(tmpdir(), 'cogitator-studio-'));
const output: string[] = [];

async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.body !== undefined && { 'content-type': 'application/json' }),
      ...init.headers,
    },
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
  });
  const json = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(`${response.status} ${json.error ?? ''}`);
  return json;
}

/** A reload compiles the project in a new process, which a busy CI runner takes over 20 s for */
const RELOAD_TIMEOUT_MS = 60_000;

async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function run(
  id: string
): Promise<{ run: RunRecord; descendants: RunRecord[]; forks: RunRecord[] }> {
  return api(`/api/runs/${id}`);
}

function settled(id: string, statuses: RunRecord['status'][] = ['completed', 'failed', 'stopped']) {
  return waitFor(async () => {
    const tree = await run(id);
    return statuses.includes(tree.run.status) ? tree : undefined;
  });
}

async function chat(
  input: string,
  threadId?: string,
  agent = 'assistant'
): Promise<{ runId: string; threadId: string }> {
  return api('/api/chat', {
    method: 'POST',
    body: { agent, input, ...(threadId && { threadId }) },
  });
}

async function status(path: string, body: unknown): Promise<number> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return response.status;
}

beforeAll(async () => {
  studio = await startStudio({
    projectDir: FIXTURE,
    studioDir,
    port: 0,
    watch: false,
    price: () => PRICE,
    log: (line) => output.push(line),
  });
  base = studio.url.replace(/\/$/, '').replace('localhost', '127.0.0.1');
  await studio.ready();
}, 60_000);

afterAll(async () => {
  await studio?.close();
  rmSync(studioDir, { recursive: true, force: true });
  rmSync(SCRATCH, { recursive: true, force: true });
});

describe('loading the project', () => {
  it('finds the agents and workflows of the registry and relays the project output', async () => {
    const state = await api<{ host: HostStatus; project: string }>('/api/state');
    expect(state.host.state).toBe('ready');
    if (state.host.state !== 'ready') return;
    expect(state.host.registry.agents.map((agent) => agent.key)).toEqual([
      'assistant',
      'researcher',
      'publisher',
      'coder',
    ]);
    expect(state.host.registry.defaultModel).toBe('scripted/test-model');
    expect(
      state.host.registry.agents[0].tools.map((tool) => [tool.name, tool.requiresApproval])
    ).toEqual([
      ['lookup_weather', false],
      ['publish', true],
      ['confirm_plan', false],
      ['researcher', false],
    ]);
    expect(state.host.registry.workflows).toEqual([
      expect.objectContaining({
        key: 'report',
        nodes: ['draft', 'review'],
        initialState: { topic: 'tides' },
      }),
    ]);
    expect(state.host.memory).toBe('studio');
    expect(output).toContain('the fixture registry loads');
  });
});

describe('chat', () => {
  it('streams tokens and reasoning and records the run with its trace and cost', async () => {
    const events: StudioEvent[] = [];
    const controller = new AbortController();
    const stream = fetch(`${base}/api/events`, { signal: controller.signal })
      .then(async (response) => {
        const reader = response.body!.getReader();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += new TextDecoder().decode(value);
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6)) as StudioEvent);
          }
        }
      })
      .catch(() => undefined);

    const { runId, threadId } = await chat('hello there');
    const { run: record } = await settled(runId);
    controller.abort();
    await stream;

    expect(record.status).toBe('completed');
    expect(record.output).toBe('Echo: hello there (turn 1)');
    expect(record.reasoning).toBe('Thinking about it');
    expect(record.threadId).toBe(threadId);
    const tokens = events.filter((event) => event.type === 'token' && event.runId === runId);
    expect(tokens.map((event) => (event.type === 'token' ? event.text : '')).join('')).toBe(
      record.output
    );
    expect(events.some((event) => event.type === 'reasoning' && event.runId === runId)).toBe(true);

    const llm = record.spans.filter((span) => span.kind === 'llm');
    expect(llm).toHaveLength(1);
    expect(llm[0]).toMatchObject({
      model: 'scripted/test-model',
      inputTokens: 10,
      outputTokens: 5,
      cost: PRICE,
    });
    const prompt = JSON.parse(String(llm[0].attributes['gen_ai.input.messages'])) as Array<{
      role: string;
      parts: Array<{ type: string; content?: string }>;
    }>;
    expect(prompt.at(-1)).toEqual({
      role: 'user',
      parts: [{ type: 'text', content: 'hello there' }],
    });
    expect(JSON.parse(String(llm[0].attributes['gen_ai.output.messages']))).toEqual([
      expect.objectContaining({
        role: 'assistant',
        parts: expect.arrayContaining([{ type: 'text', content: record.output }]),
      }),
    ]);
    expect(record.spans.some((span) => span.kind === 'agent')).toBe(true);
    expect(record.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    expect(record.steps).toEqual([expect.objectContaining({ index: 0, label: 'from the start' })]);

    const thread = await api<{ thread: ThreadRecord; runs: RunRecord[] }>(
      `/api/threads/${threadId}`
    );
    expect(thread.thread).toMatchObject({
      agent: 'assistant',
      title: 'hello there',
      runs: [runId],
    });
  });

  it('keeps the conversation of a thread', async () => {
    const first = await chat('one');
    await settled(first.runId);
    const second = await chat('two', first.threadId);
    const { run: record } = await settled(second.runId);
    expect(record.output).toBe('Echo: two (turn 2)');
  });

  it('shows tool calls with their arguments and results', async () => {
    const { runId } = await chat('what is the weather');
    const { run: record } = await settled(runId);
    expect(record.output).toBe('Done: sunny in Lisbon');
    expect(record.toolCalls).toEqual([
      expect.objectContaining({
        name: 'lookup_weather',
        arguments: { city: 'Lisbon' },
        result: 'sunny in Lisbon',
      }),
    ]);
    expect(record.spans.filter((span) => span.kind === 'tool').map((span) => span.name)).toEqual([
      'tool.lookup_weather',
    ]);
    expect(record.spans.filter((span) => span.kind === 'llm')).toHaveLength(2);
    expect(record.steps?.map((step) => step.label)).toEqual(['before lookup_weather']);
  });
});

describe('approvals', () => {
  it('pause the run until the studio approves the call', async () => {
    const { runId } = await chat('please publish');
    const waiting = await settled(runId, ['waiting']);
    const call = waiting.run.toolCalls.find((candidate) => candidate.name === 'publish');
    expect(call?.approval?.status).toBe('waiting');
    expect(call?.arguments).toEqual({ title: 'Hello' });

    await api(`/api/approvals/${encodeURIComponent(call!.approval!.id)}`, {
      method: 'POST',
      body: { approved: true },
    });
    const { run: record } = await settled(runId);
    expect(record.status).toBe('completed');
    expect(record.output).toBe('Done: published Hello');
    expect(record.toolCalls[0].approval?.status).toBe('approved');
  });

  it('tell the model why a call was rejected', async () => {
    const { runId } = await chat('publish it');
    const waiting = await settled(runId, ['waiting']);
    const approval = waiting.run.toolCalls[0].approval!;
    await api(`/api/approvals/${encodeURIComponent(approval.id)}`, {
      method: 'POST',
      body: { approved: false, reason: 'not today' },
    });
    const { run: record } = await settled(runId);
    expect(record.toolCalls[0].approval).toMatchObject({ status: 'rejected', reason: 'not today' });
    expect(record.output).toContain('not today');
  });

  it('say why a call asks and allow calls like it for good', async () => {
    const { runId, threadId } = await api<{ runId: string; threadId: string }>('/api/chat', {
      method: 'POST',
      body: { agent: 'publisher', input: 'please publish' },
    });
    const waiting = await settled(runId, ['waiting']);
    const approval = waiting.run.toolCalls[0].approval!;
    expect(approval.askReason).toEqual(expect.any(String));
    expect(approval.suggestedRule).toEqual(expect.stringContaining('publish'));

    await api(`/api/approvals/${encodeURIComponent(approval.id)}`, {
      method: 'POST',
      body: { approved: true, remember: true },
    });
    const { run: record } = await settled(runId);
    expect(record.status).toBe('completed');
    expect(record.toolCalls[0].approval).toMatchObject({
      status: 'approved',
      remembered: { rule: approval.suggestedRule, layer: 'session' },
    });

    const again = await api<{ runId: string }>('/api/chat', {
      method: 'POST',
      body: { agent: 'publisher', input: 'publish again', threadId },
    });
    const { run: second } = await settled(again.runId, ['completed', 'failed', 'waiting']);
    expect(second.status).toBe('completed');
    expect(second.toolCalls[0].approval).toBeUndefined();
  });

  it('show no saved rule when the runtime saved none for an "always allow"', async () => {
    const { runId } = await chat('please publish');
    const waiting = await settled(runId, ['waiting']);
    const approval = waiting.run.toolCalls.find((call) => call.name === 'publish')!.approval!;
    expect(approval.suggestedRule).toBeUndefined();

    await api(`/api/approvals/${encodeURIComponent(approval.id)}`, {
      method: 'POST',
      body: { approved: true, remember: true },
    });
    const { run: record } = await settled(runId);
    expect(record.status).toBe('completed');
    expect(record.toolCalls[0].approval?.status).toBe('approved');
    expect(record.toolCalls[0].approval).not.toHaveProperty('remembered');
  });

  it('refuse a remember that is not true or false', async () => {
    await expect(
      api('/api/approvals/nothing', { method: 'POST', body: { approved: true, remember: 'yes' } })
    ).rejects.toThrow('400 "remember" must be true or false');
  });

  it('end when the run is stopped', async () => {
    const { runId } = await chat('publish now');
    await settled(runId, ['waiting']);
    await api(`/api/runs/${runId}/stop`, { method: 'POST', body: {} });
    const { run: record } = await settled(runId);
    expect(record.status).toBe('stopped');
    expect(record.toolCalls[0].approval?.status).toBe('rejected');
  });
});

describe('questions of tools', () => {
  it('end the run with the question, not as an approval of no calls', async () => {
    const { runId } = await chat('confirm the plan');
    const { run: record } = await settled(runId);
    expect(record.status).toBe('failed');
    expect(record.error).toContain('paused to ask confirm_plan ("Go ahead with the move?")');
    expect(record.error).not.toContain('approval');
  });
});

describe('nested agents', () => {
  it('put the run an agent tool started under its tool call', async () => {
    const { runId } = await chat('do some research');
    const tree = await settled(runId);
    expect(tree.run.output).toContain('Done:');
    expect(tree.run.children).toHaveLength(1);
    const child = tree.descendants[0];
    expect(child).toMatchObject({ target: 'researcher', parentRunId: runId, status: 'completed' });
    expect(child.parentToolCallId).toBe(tree.run.toolCalls[0].id);
    expect(child.spans.some((span) => span.kind === 'llm')).toBe(true);

    const list = await api<{ runs: RunRecord[] }>('/api/runs?target=researcher');
    expect(list.runs).toEqual([]);
  });
});

describe('time-travel forks', () => {
  it('run again from a step with a changed tool result, next to the original', async () => {
    const { runId } = await chat('weather again');
    const { run: original } = await settled(runId);
    const fork = await api<{ runId: string }>(`/api/runs/${runId}/fork`, {
      method: 'POST',
      body: { step: 0, toolResults: { lookup_weather: 'snowing in Lisbon' } },
    });
    const { run: forked } = await settled(fork.runId);

    expect(forked.kind).toBe('fork');
    expect(forked.forkOf).toEqual({
      runId,
      step: 0,
      toolResults: { lookup_weather: 'snowing in Lisbon' },
    });
    expect(forked.output).toBe('Done: snowing in Lisbon');
    expect(forked.toolCalls).toEqual([
      expect.objectContaining({ name: 'lookup_weather', result: 'snowing in Lisbon' }),
    ]);
    expect(forked.usage?.priced).toBe(true);
    expect(original.output).toBe('Done: sunny in Lisbon');
    const tree = await run(runId);
    expect(tree.forks.map((candidate) => candidate.id)).toEqual([fork.runId]);
  });

  it('branch off the thread in its memory tree, while the chat goes on along its own branch', async () => {
    const first = await chat('hello there');
    await settled(first.runId);
    const { runId } = await chat('weather in the tree', first.threadId);
    const { run: original } = await settled(runId);
    const fork = await api<{ runId: string }>(`/api/runs/${runId}/fork`, {
      method: 'POST',
      body: { step: 0, toolResults: { lookup_weather: 'snowing in Lisbon' } },
    });
    const { run: forked } = await settled(fork.runId);
    const next = await chat('and now?', first.threadId);
    const { run: after } = await settled(next.runId);

    expect(forked.memory).toMatchObject({
      threadId: first.threadId,
      branchPoint: original.memory?.branchPoint,
    });
    expect(after.output).toBe('Echo: and now? (turn 3)');
    const tree = await api<ThreadTree>(`/api/threads/${first.threadId}/tree`);
    expect(tree.branching).toBe(true);
    expect(tree.activeLeafId).toBe(after.memory?.leafId);
    const written = (id: string) => tree.entries.filter((entry) => entry.runId === id);
    expect(written(forked.id).map((entry) => [entry.role, entry.text])).toEqual([
      ['user', 'weather in the tree'],
      ['assistant', ''],
      ['tool', '"snowing in Lisbon"'],
      ['assistant', 'Done: snowing in Lisbon'],
    ]);
    expect(written(forked.id)[0]?.parentId).toBe(original.memory?.branchPoint);
    expect(written(runId)[0]?.parentId).toBe(original.memory?.branchPoint);
    expect(written(after.id)[0]?.parentId).toBe(original.memory?.leafId);
  });

  it('refuse a step the run does not have', async () => {
    const { runId } = await chat('weather once more');
    await settled(runId);
    await expect(
      api(`/api/runs/${runId}/fork`, { method: 'POST', body: { step: 7 } })
    ).rejects.toThrow('no step 7');
  });
});

describe('rewind and fork', () => {
  const notes = join(WORKSPACE, 'notes.txt');
  let threadId: string;
  let first: RunRecord;
  let second: RunRecord;

  beforeAll(async () => {
    const started = await chat('write notes.txt first', undefined, 'coder');
    threadId = started.threadId;
    first = (await settled(started.runId)).run;
    const next = await chat('write notes.txt second', threadId, 'coder');
    second = (await settled(next.runId)).run;
  });

  it('marks the user messages that name a file checkpoint in the tree', async () => {
    expect(first.status).toBe('completed');
    expect(second.status).toBe('completed');
    expect(readFileSync(notes, 'utf-8')).toBe('second');
    const tree = await api<ThreadTree>(`/api/threads/${threadId}/tree`);
    const users = tree.entries.filter((entry) => entry.type === 'message' && entry.role === 'user');
    expect(users.map((entry) => [entry.text, entry.checkpoint])).toEqual([
      ['write notes.txt first', true],
      ['write notes.txt second', true],
    ]);
    expect(
      tree.entries.filter((entry) => entry.role !== 'user').every((entry) => !entry.checkpoint)
    ).toBe(true);
  });

  it('reports what a rewind would change in a dry run and changes nothing', async () => {
    const dry = await api<RewindSummary & { thread: ThreadRecord }>(
      `/api/threads/${threadId}/rewind`,
      { method: 'POST', body: { entryId: first.memory?.leafId, files: true, dryRun: true } }
    );
    expect(dry.dryRun).toBe(true);
    expect(dry.conversation.rewound).toBe(false);
    expect(dry.conversation.cut).toContain(second.memory?.leafId);
    expect(dry.conversation.previousLeafId).toBe(second.memory?.leafId);
    expect(dry.files).toMatchObject({ dryRun: true, restored: ['notes.txt'], exact: true });
    expect(dry.thread.rewoundRuns).toBeUndefined();
    expect(readFileSync(notes, 'utf-8')).toBe('second');
    const tree = await api<ThreadTree>(`/api/threads/${threadId}/tree`);
    expect(tree.activeLeafId).toBe(second.memory?.leafId);
  });

  it('restores the files, moves the active leaf back and marks the rewound run', async () => {
    const rewound = await api<RewindSummary & { thread: ThreadRecord }>(
      `/api/threads/${threadId}/rewind`,
      { method: 'POST', body: { entryId: first.memory?.leafId, files: true } }
    );
    expect(rewound.conversation.rewound).toBe(true);
    expect(rewound.files).toMatchObject({ dryRun: false, restored: ['notes.txt'] });
    expect(readFileSync(notes, 'utf-8')).toBe('first');
    expect(rewound.thread.rewoundRuns).toEqual([second.id]);
    const tree = await api<ThreadTree>(`/api/threads/${threadId}/tree`);
    expect(tree.activeLeafId).toBe(first.memory?.leafId);
    const { thread } = await api<{ thread: ThreadRecord }>(`/api/threads/${threadId}`);
    expect(thread.rewoundRuns).toEqual([second.id]);
    expect(studio.store.history(threadId).map((message) => message.content)).toEqual([
      'write notes.txt first',
      first.output,
    ]);
  });

  it('forks the thread with its files into a new thread that starts from the branch', async () => {
    const tree = await api<ThreadTree>(`/api/threads/${threadId}/tree`);
    const start = tree.entries.find((entry) => entry.text === 'write notes.txt first');
    const fork = await api<ForkSummary & { thread: ThreadRecord }>(
      `/api/threads/${threadId}/fork`,
      { method: 'POST', body: { entryId: start?.id, files: true } }
    );
    expect(fork.threadId).toMatch(/^studio_/);
    expect(fork.thread).toMatchObject({
      id: fork.threadId,
      agent: 'coder',
      title: 'Fork of write notes.txt first',
      runs: [],
      forkOf: { threadId, entryId: start?.id },
      base: [{ role: 'user', content: 'write notes.txt first' }],
    });
    expect(fork.files).toMatchObject({ dryRun: false, deleted: ['notes.txt'] });
    expect(existsSync(notes)).toBe(false);
    const forked = await api<ThreadTree>(`/api/threads/${fork.threadId}/tree`);
    expect(forked.entries.map((entry) => [entry.role, entry.text, entry.checkpoint])).toEqual([
      ['user', 'write notes.txt first', true],
    ]);
    expect(studio.store.history(fork.threadId)).toEqual(fork.thread.base);

    const next = await chat('write notes.txt again', fork.threadId, 'coder');
    const { run: continued } = await settled(next.runId);
    expect(continued.status).toBe('completed');
    expect(readFileSync(notes, 'utf-8')).toBe('again');
    expect(studio.store.history(fork.threadId).map((message) => message.content)).toEqual([
      'write notes.txt first',
      'write notes.txt again',
      continued.output,
    ]);
  });

  it('refuses bad bodies, unknown threads and points without a checkpoint', async () => {
    const rewind = `/api/threads/${threadId}/rewind`;
    expect(await status(rewind, {})).toBe(400);
    expect(await status(rewind, { entryId: 5 })).toBe(400);
    expect(await status(rewind, { entryId: first.memory?.leafId, files: 'yes' })).toBe(400);
    expect(await status(rewind, { entryId: first.memory?.leafId, dryRun: 1 })).toBe(400);
    expect(await status(rewind, { entryId: 'not-an-entry', dryRun: true })).toBe(400);
    expect(await status(`/api/threads/${threadId}/fork`, {})).toBe(400);
    expect(await status(`/api/threads/${threadId}/fork`, { entryId: '' })).toBe(400);
    expect(await status('/api/threads/nope/rewind', { entryId: 'x' })).toBe(404);
    expect(await status('/api/threads/nope/fork', { entryId: 'x' })).toBe(404);

    const plain = await chat('hello there');
    const { run } = await settled(plain.runId);
    expect(
      await status(`/api/threads/${plain.threadId}/rewind`, {
        entryId: run.memory?.leafId,
        files: true,
        dryRun: true,
      })
    ).toBe(400);
  });

  it('refuses to rewind a thread a run goes on in, unless asked to abort it', async () => {
    const earlier = await chat('hello to start');
    const { run: done } = await settled(earlier.runId);
    const waiting = await chat('publish it', earlier.threadId);
    await settled(waiting.runId, ['waiting']);
    const rewind = `/api/threads/${earlier.threadId}/rewind`;
    expect(await status(rewind, { entryId: done.memory?.leafId })).toBe(409);
    expect(await status(rewind, { entryId: 'entry_not_there', force: true })).toBe(400);
    expect((await run(waiting.runId)).run.status).toBe('waiting');
    const forced = await api<RewindSummary>(rewind, {
      method: 'POST',
      body: { entryId: done.memory?.leafId, force: true },
    });
    expect(forced.conversation.rewound).toBe(true);
    const { run: stopped } = await settled(waiting.runId);
    expect(stopped.status).toBe('stopped');
    const tree = await api<ThreadTree>(`/api/threads/${earlier.threadId}/tree`);
    expect(tree.activeLeafId).toBe(done.memory?.leafId);
  });
});

describe('workflows', () => {
  it('run with live node statuses and rerun from a node', async () => {
    const started = await api<{ runId: string }>('/api/workflows/report/run', {
      method: 'POST',
      body: { input: { topic: 'whales' } },
    });
    const tree = await settled(started.runId);
    expect(tree.run.status).toBe('completed');
    expect(tree.run.nodes?.map((node) => [node.name, node.status])).toEqual([
      ['draft', 'completed'],
      ['review', 'completed'],
    ]);
    expect(JSON.parse(tree.run.output ?? '{}')).toMatchObject({
      topic: 'whales',
      draft: 'Draft about whales',
    });
    expect(tree.descendants.map((child) => child.target)).toEqual(['researcher']);
    expect(tree.run.usage?.inputTokens).toBe(10);
    expect(tree.run.workflowRunId).toBeTruthy();

    const rerun = await api<{ runId: string }>(`/api/runs/${started.runId}/rerun`, {
      method: 'POST',
      body: { fromNode: 'review' },
    });
    const again = await settled(rerun.runId);
    expect(again.run.rerunOf).toEqual({ runId: started.runId, fromNode: 'review' });
    expect(again.run.nodes?.map((node) => [node.name, node.status])).toEqual([
      ['draft', 'skipped'],
      ['review', 'completed'],
    ]);
  });
});

describe('swarms', () => {
  it('runs a team with its agents nested and its graph and task list filled in', async () => {
    const state = await api<{ host: HostStatus }>('/api/state');
    if (state.host.state !== 'ready') throw new Error('the host is not ready');
    expect(state.host.registry.swarms).toEqual([
      expect.objectContaining({
        key: 'newsroom',
        strategy: 'team',
        agents: ['editor', 'scout'],
        lead: 'editor',
        members: ['scout'],
      }),
    ]);

    const started = await api<{ runId: string }>('/api/swarms/newsroom/run', {
      method: 'POST',
      body: { input: 'Report on the sea' },
    });
    const tree = await settled(started.runId);

    expect(tree.run).toMatchObject({ kind: 'swarm', target: 'newsroom', status: 'completed' });
    expect(tree.run.output).toBe('The team found: tides');
    expect(new Set(tree.descendants.map((child) => child.target))).toEqual(
      new Set(['editor', 'scout'])
    );
    expect(tree.run.usage?.inputTokens).toBeGreaterThan(0);
    const team = tree.run.team!;
    expect(team.stopReason).toBe('completed');
    expect(team.tasks).toEqual([
      expect.objectContaining({
        id: 'task-1',
        status: 'completed',
        owner: 'scout',
        result: 'tides',
        createdBy: 'editor',
      }),
    ]);
    expect(team.assignments).toEqual([
      expect.objectContaining({ taskId: 'task-1', by: 'editor', to: 'scout' }),
    ]);
    expect(team.messages).toEqual([
      expect.objectContaining({ from: 'scout', to: ['editor'], content: 'On it' }),
    ]);
    expect(team.members.map((agent) => [agent.name, agent.role, agent.status])).toEqual([
      ['editor', 'lead', 'idle'],
      ['scout', 'member', 'idle'],
    ]);

    const swarmRuns = await api<{ runs: RunRecord[] }>('/api/runs?kind=swarm');
    expect(swarmRuns.runs.map((candidate) => candidate.id)).toContain(started.runId);
  });

  it('refuses a swarm the registry does not have', async () => {
    await expect(
      api('/api/swarms/nowhere/run', { method: 'POST', body: { input: 'go' } })
    ).rejects.toThrow('There is no swarm "nowhere" in the registry');
  });
});

describe('rewind and fork across restarts', () => {
  async function restart(): Promise<void> {
    await studio.close();
    studio = await startStudio({
      projectDir: FIXTURE,
      studioDir,
      port: 0,
      watch: false,
      price: () => PRICE,
    });
    base = studio.url.replace(/\/$/, '').replace('localhost', '127.0.0.1');
    await studio.ready();
  }

  async function activePath(threadId: string): Promise<ThreadTree['entries']> {
    const tree = await api<ThreadTree>(`/api/threads/${threadId}/tree`);
    const byId = new Map(tree.entries.map((entry) => [entry.id, entry]));
    const path: ThreadTree['entries'] = [];
    for (let id = tree.activeLeafId; id; id = byId.get(id)?.parentId ?? undefined) {
      const entry = byId.get(id);
      if (!entry) break;
      path.unshift(entry);
    }
    return path;
  }

  it('previews a fork with its files and makes no thread', async () => {
    const started = await chat('write notes.txt preview', undefined, 'coder');
    await settled(started.runId);
    const next = await chat('write notes.txt later', started.threadId, 'coder');
    await settled(next.runId);
    const before = await api<{ threads: ThreadRecord[] }>('/api/state');
    const path = await activePath(started.threadId);
    const point = path[path.findIndex((entry) => entry.text === 'write notes.txt later') - 1]!;
    const preview = await api<ForkPreview>(`/api/threads/${started.threadId}/fork`, {
      method: 'POST',
      body: { entryId: point.id, files: true, dryRun: true },
    });
    expect(preview).toMatchObject({
      dryRun: true,
      files: { dryRun: true, restored: ['notes.txt'] },
    });
    expect(readFileSync(join(WORKSPACE, 'notes.txt'), 'utf-8')).toBe('later');
    const after = await api<{ threads: ThreadRecord[] }>('/api/state');
    expect(after.threads.length).toBe(before.threads.length);
  });

  it('keeps entry ids and checkpoints across restarts, and a rewind inside a run exactly', async () => {
    const started = await chat('write notes.txt kept', undefined, 'coder');
    const { run: first } = await settled(started.runId);
    const next = await chat('write notes.txt cut', started.threadId, 'coder');
    await settled(next.runId);
    const before = await activePath(started.threadId);
    await restart();
    const after = await activePath(started.threadId);
    expect(after.map((entry) => entry.id)).toEqual(before.map((entry) => entry.id));
    expect(after.map((entry) => entry.checkpoint ?? false)).toEqual(
      before.map((entry) => entry.checkpoint ?? false)
    );

    const asked = after.find((entry) => entry.text === 'write notes.txt cut')!;
    const rewound = await api<RewindSummary & { thread: ThreadRecord }>(
      `/api/threads/${started.threadId}/rewind`,
      { method: 'POST', body: { entryId: asked.id, files: true } }
    );
    expect(rewound.conversation.rewound).toBe(true);
    expect(rewound.thread.rewoundRuns).toEqual([next.runId]);
    expect(rewound.files?.safetySnapshotId).toMatch(/^snap_/);
    await restart();
    const kept = await activePath(started.threadId);
    expect(kept.at(-1)?.id).toBe(asked.id);
    expect(kept.map((entry) => entry.text)).toContain('write notes.txt kept');
    expect(kept.some((entry) => entry.id === first.memory?.leafId)).toBe(true);
  });

  it('rewinds the files of a fork of a fork after a restart, its provenance replayed', async () => {
    const started = await chat('write notes.txt origin', undefined, 'coder');
    await settled(started.runId);
    const second = await chat('write notes.txt changed', started.threadId, 'coder');
    await settled(second.runId);
    const path = await activePath(started.threadId);
    const fork = await api<ForkSummary & { thread: ThreadRecord }>(
      `/api/threads/${started.threadId}/fork`,
      { method: 'POST', body: { entryId: path.at(-1)!.id } }
    );
    const forkPath = await activePath(fork.threadId);
    const again = await api<ForkSummary & { thread: ThreadRecord }>(
      `/api/threads/${fork.threadId}/fork`,
      { method: 'POST', body: { entryId: forkPath.at(-1)!.id } }
    );
    await restart();
    const deep = await activePath(again.threadId);
    const point = deep[deep.findIndex((entry) => entry.text === 'write notes.txt changed') - 1]!;
    writeFileSync(join(WORKSPACE, 'notes.txt'), 'edited by hand');
    const rewound = await api<RewindSummary & { thread: ThreadRecord }>(
      `/api/threads/${again.threadId}/rewind`,
      { method: 'POST', body: { entryId: point.id, files: true } }
    );
    expect(rewound.files).toMatchObject({ dryRun: false, restored: ['notes.txt'] });
    expect(readFileSync(join(WORKSPACE, 'notes.txt'), 'utf-8')).toBe('origin');
  });

  it('keeps what a fork of a fork copied after its origin is rewound and the studio restarts', async () => {
    const a = await chat('write notes.txt first a', undefined, 'coder');
    await settled(a.runId);
    const aPath = await activePath(a.threadId);
    const b = await api<ForkSummary & { thread: ThreadRecord }>(`/api/threads/${a.threadId}/fork`, {
      method: 'POST',
      body: { entryId: aPath.at(-1)!.id },
    });
    const more = await chat('write notes.txt then b', b.threadId, 'coder');
    await settled(more.runId);
    const bPath = await activePath(b.threadId);
    const c = await api<ForkSummary & { thread: ThreadRecord }>(`/api/threads/${b.threadId}/fork`, {
      method: 'POST',
      body: { entryId: bPath.at(-1)!.id },
    });
    const bStart = bPath.find((entry) => entry.text === 'write notes.txt first a')!;
    await api(`/api/threads/${b.threadId}/rewind`, {
      method: 'POST',
      body: { entryId: bStart.id },
    });
    await restart();
    const cPath = await activePath(c.threadId);
    const point = cPath[cPath.findIndex((entry) => entry.text === 'write notes.txt then b') - 1]!;
    writeFileSync(join(WORKSPACE, 'notes.txt'), 'by hand');
    const rewound = await api<RewindSummary & { thread: ThreadRecord }>(
      `/api/threads/${c.threadId}/rewind`,
      { method: 'POST', body: { entryId: point.id, files: true } }
    );
    expect(rewound.files).toMatchObject({ dryRun: false, restored: ['notes.txt'] });
    expect(readFileSync(join(WORKSPACE, 'notes.txt'), 'utf-8')).toBe('first a');
  });

  it('replays a fork rewound inside the branch it copied without the cut messages', async () => {
    const started = await chat('write notes.txt alpha');
    await settled(started.runId);
    const next = await chat('write notes.txt beta', started.threadId);
    await settled(next.runId);
    const path = await activePath(started.threadId);
    const fork = await api<ForkSummary & { thread: ThreadRecord }>(
      `/api/threads/${started.threadId}/fork`,
      { method: 'POST', body: { entryId: path.at(-1)!.id } }
    );
    const copied = await activePath(fork.threadId);
    const alphaAnswer =
      copied[copied.findIndex((entry) => entry.text === 'write notes.txt beta') - 1]!;
    await api(`/api/threads/${fork.threadId}/rewind`, {
      method: 'POST',
      body: { entryId: alphaAnswer.id },
    });
    await restart();
    const { thread } = await api<{ thread: ThreadRecord }>(`/api/threads/${fork.threadId}`);
    expect(thread.base?.map((message) => message.content)).not.toContain('write notes.txt beta');
    const replayed = await activePath(fork.threadId);
    expect(replayed.map((entry) => entry.text)).not.toContain('write notes.txt beta');
    expect(replayed.at(-1)?.id).toBe(alphaAnswer.id);
  });
});

describe('history', () => {
  it('is searchable and filtered by agent', async () => {
    const found = await api<{ runs: RunRecord[] }>('/api/runs?q=weather%20again');
    expect(found.runs.map((candidate) => [candidate.kind, candidate.input])).toEqual([
      ['fork', 'weather again'],
      ['agent', 'weather again'],
    ]);
    const forks = await api<{ runs: RunRecord[] }>('/api/runs?kind=fork');
    expect(forks.runs.every((candidate) => candidate.kind === 'fork')).toBe(true);
    const workflows = await api<{ runs: RunRecord[] }>('/api/runs?target=report');
    expect(workflows.runs.length).toBeGreaterThanOrEqual(2);
  });

  it('sums up every run for the overview', async () => {
    const { runs } = await api<{ runs: RunRecord[] }>('/api/runs?limit=1000');
    const stats = await api<StudioStats>('/api/stats');
    expect(stats.runs).toBe(runs.length);
    expect(Object.values(stats.byStatus).reduce((sum, count) => sum + count, 0)).toBe(runs.length);
    expect(stats.activity.at(-1)?.runs).toBe(runs.length);
    expect(stats.cost).toBeGreaterThan(0);
    expect(stats.targets.map((target) => target.target)).toEqual(
      expect.arrayContaining(['assistant', 'report'])
    );
    expect(stats.duration?.p95).toBeGreaterThanOrEqual(stats.duration?.p50 ?? Infinity);
  });

  it('survives a restart of the studio, threads included', async () => {
    const before = await api<{ runs: RunRecord[]; threads: ThreadRecord[] }>('/api/state');
    const thread = before.threads.find((candidate) => candidate.title === 'one');
    await studio.close();
    studio = await startStudio({
      projectDir: FIXTURE,
      studioDir,
      port: 0,
      watch: false,
      price: () => PRICE,
    });
    base = studio.url.replace(/\/$/, '').replace('localhost', '127.0.0.1');
    await studio.ready();

    const after = await api<{ runs: RunRecord[]; threads: ThreadRecord[] }>('/api/state');
    expect(after.runs.map((candidate) => candidate.id)).toEqual(
      before.runs.map((candidate) => candidate.id)
    );
    const continued = await chat('three', thread!.id);
    const { run: record } = await settled(continued.runId);
    expect(record.output).toBe('Echo: three (turn 3)');
  });
});

describe('access', () => {
  it('refuses other host names and cross-site posts on loopback', async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const url = new URL(`${base}/api/state`);
      request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          headers: { host: 'attacker.example' },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        }
      )
        .on('error', reject)
        .end();
    });
    expect(status).toBe(403);
    const crossSite = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://attacker.example' },
      body: JSON.stringify({ agent: 'assistant', input: 'hi' }),
    });
    expect(crossSite.status).toBe(403);
  });

  it('asks for the token when it listens beyond loopback', async () => {
    const exposed = await startStudio({
      projectDir: FIXTURE,
      studioDir: mkdtempSync(join(tmpdir(), 'cogitator-studio-exposed-')),
      host: '0.0.0.0',
      port: 0,
      watch: false,
      price: () => PRICE,
    });
    try {
      const root = `http://127.0.0.1:${exposed.port}`;
      expect((await fetch(`${root}/api/state`)).status).toBe(401);
      const withToken = await fetch(`${root}/api/state?token=${exposed.token}`);
      expect(withToken.status).toBe(200);
      expect(withToken.headers.get('set-cookie')).toContain('cogitator_studio=');
      expect(exposed.url).toContain(`token=${exposed.token}`);
    } finally {
      await exposed.close();
    }
  });
});

describe('reloading', () => {
  it('loads the changed code without restarting the studio', async () => {
    const project = join(SCRATCH, 'reload');
    mkdirSync(SCRATCH, { recursive: true });
    cpSync(FIXTURE, project, { recursive: true });
    const reloading = await startStudio({
      projectDir: project,
      studioDir: mkdtempSync(join(tmpdir(), 'cogitator-studio-reload-')),
      port: 0,
      price: () => PRICE,
    });
    try {
      await reloading.ready();
      const file = join(project, 'src/cogitator.ts');
      writeFileSync(
        file,
        readFileSync(file, 'utf-8').replace("'The fixture assistant'", "'The reloaded assistant'")
      );
      const status = await waitFor(async () => {
        const current = reloading.hostStatus();
        return current.state === 'ready' &&
          current.registry.agents[0].description === 'The reloaded assistant'
          ? current
          : undefined;
      }, RELOAD_TIMEOUT_MS);
      expect(status.state).toBe('ready');
    } finally {
      await reloading.close();
    }
  }, 120_000);

  it('explains a project without a registry', async () => {
    const empty = join(SCRATCH, 'empty');
    mkdirSync(empty, { recursive: true });
    writeFileSync(join(empty, 'package.json'), '{"type":"module"}');
    const broken = await startStudio({
      projectDir: empty,
      port: 0,
      watch: false,
      price: () => PRICE,
    });
    try {
      await expect(broken.ready()).rejects.toThrow('src/cogitator.ts not found');
    } finally {
      await broken.close();
    }
  });
});

describe('a run whose fork steps cannot be recorded', () => {
  it('still completes, without steps, and says why', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogitator-studio-steps-'));
    writeFileSync(join(dir, 'checkpoints'), 'a file where the checkpoints directory goes');
    const lines: string[] = [];
    const broken = await startStudio({
      projectDir: FIXTURE,
      studioDir: dir,
      port: 0,
      watch: false,
      price: () => PRICE,
      log: (line) => lines.push(line),
    });
    try {
      await broken.ready();
      const url = broken.url.replace(/\/$/, '').replace('localhost', '127.0.0.1');
      const response = await fetch(`${url}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'assistant', input: 'hello' }),
      });
      const { runId } = (await response.json()) as { runId: string };
      const finished = await waitFor(async () => {
        const tree = (await (await fetch(`${url}/api/runs/${runId}`)).json()) as {
          run: RunRecord;
        };
        return tree.run.status === 'running' ? undefined : tree.run;
      });
      expect(finished.status).toBe('completed');
      expect(finished.steps).toBeUndefined();
      expect(lines.join('\n')).toContain(`could not record the steps of run ${runId}`);
    } finally {
      await broken.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
