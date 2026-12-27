import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  ExecutionCheckpoint,
  LLMBackend,
  Message,
} from '@cogitator-ai/types';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { tool } from '../tool';
import { TimeTravel } from '../time-travel/index';
import { InMemoryTraceStore } from '../learning/trace-store';
import { buildExecutionTrace } from '../learning/trace-builder';
import { newSpanId, newTraceId } from '../observability/trace-context';
import { answer, scriptedBackend } from './helpers/scripted-backend';

vi.mock('../llm/index', async (importOriginal) => {
  const original = await importOriginal<typeof import('../llm/index')>();
  return { ...original, createLLMBackend: vi.fn() };
});

const searchImpl = vi.fn(async ({ q }: { q: string }) => ({ hits: [`real result for ${q}`] }));
const search = tool({
  name: 'search',
  description: 'Search the web',
  parameters: z.object({ q: z.string() }),
  execute: searchImpl,
});
const notify = tool({
  name: 'notify',
  description: 'Send a notification',
  parameters: z.object({ text: z.string() }),
  execute: async () => 'sent',
});

/** Calls `search` once, then answers with what the tool returned. */
function searchingBackend() {
  const requests: ChatRequest[] = [];
  const backend: LLMBackend = {
    provider: 'openai',
    chat: vi.fn(async (request: ChatRequest): Promise<ChatResponse> => {
      requests.push(request);
      const toolMessage = request.messages.filter((m) => m.role === 'tool').at(-1);
      if (!toolMessage) {
        return {
          id: 'r1',
          content: '',
          toolCalls: [{ id: `call_${requests.length}`, name: 'search', arguments: { q: 'ai' } }],
          finishReason: 'tool_calls',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return {
        id: 'r2',
        content: `Found: ${String(toolMessage.content)}`,
        finishReason: 'stop',
        usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
      };
    }),
    chatStream: vi.fn(async function* (): AsyncGenerator<ChatStreamChunk> {
      yield { id: 's', delta: {}, finishReason: 'stop' };
    }),
  };
  return { backend, requests };
}

describe('TimeTravel on real runs', () => {
  let cog: Cogitator;
  let requests: ChatRequest[];
  const agent = () =>
    new Agent({
      name: 'researcher',
      model: 'openai/gpt-6-luna',
      instructions: 'Research the question.',
      tools: [search, notify],
    });

  beforeEach(async () => {
    searchImpl.mockClear();
    const scripted = searchingBackend();
    requests = scripted.requests;
    const { createLLMBackend } = await import('../llm/index');
    vi.mocked(createLLMBackend).mockReturnValue(scripted.backend);
    cog = new Cogitator();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await cog.close();
  });

  it('stores tool results in checkpoints', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });

    const checkpoint = await tt.checkpoint(run, 1);

    expect(checkpoint.toolResults).toEqual({ call_1: { hits: ['real result for ai'] } });
    expect(checkpoint.pendingToolCalls).toEqual([]);
  });

  it('answers a mocked tool by name without running it', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });
    const checkpoint = await tt.checkpoint(run, 0);
    searchImpl.mockClear();

    const fork = await tt.forkWithMockedTool(agent(), checkpoint.id, 'search', { hits: [] });

    expect(searchImpl).not.toHaveBeenCalled();
    expect(fork.result.output).toBe('Found: {"hits":[]}');
  });

  it('removes skipped tools from the replayed agent', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });
    const checkpoint = await tt.checkpoint(run, 0);
    requests.length = 0;

    await tt.replay(agent(), checkpoint.id, { skipTools: ['notify'] });

    expect(requests[0].tools?.map((t) => t.name)).toEqual(['search']);
  });

  it('compares a fork with the original run', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });
    const checkpoint = await tt.checkpoint(run, 0);

    const fork = await tt.forkWithMockedTool(agent(), checkpoint.id, 'search', { hits: [] });
    const diff = await tt.compareWithOriginal(fork.result);

    expect(diff.trace1Id).toBe(run.runId);
    expect(diff.trace2Id).toBe(fork.result.runId);
    expect(diff.commonSteps + diff.trace1OnlySteps).toBeGreaterThan(0);
    const forkTrace = await tt.getTraceStore().get(fork.result.runId);
    expect(forkTrace?.traceId).toBe(fork.result.trace.traceId);
    expect(forkTrace?.output).toBe('Found: {"hits":[]}');
    expect(forkTrace?.steps.find((s) => s.type === 'tool_call')?.toolResult?.result).toEqual({
      hits: [],
    });
  });

  it('finds runs that said different things similar, not identical', async () => {
    const said = ['yes', 'no', 'no'];
    const { backend } = scriptedBackend(said.map((text) => answer(text)));
    const talking = new Cogitator({ llm: { backends: { openai: backend } } });
    const travel = new TimeTravel(talking);
    const plain = new Agent({ name: 'a', model: 'openai/m', instructions: 'x' });
    const ids: string[] = [];
    for (const _ of said) {
      const run = await talking.run(plain, { input: 'q' });
      await travel.checkpoint(run, 0);
      ids.push(run.runId);
    }

    const statuses = async (one: string, other: string) =>
      (await travel.compare(one, other)).stepDiffs.map((step) => step.status);
    expect(await statuses(ids[0], ids[1])).toEqual(['similar']);
    expect(await statuses(ids[1], ids[2])).toEqual(['identical']);
    await talking.close();
  });

  it('compares a deterministic replay with the steps it replayed', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });
    const checkpoint = await tt.checkpoint(run, 1);

    const replay = await tt.replayDeterministic(agent(), checkpoint.id);
    const diff = await tt.compareWithOriginal(replay);

    expect(diff.trace2Id).toBe(replay.runId);
    expect(diff.trace2OnlySteps).toBe(0);
    expect(diff.commonSteps).toBeGreaterThan(0);
  });

  it('compares a replay with an original an older version stored under its trace id', async () => {
    const traceStore = new InMemoryTraceStore();
    const tt = new TimeTravel(cog, { traceStore });
    const run = await cog.run(agent(), { input: 'Research AI' });
    const checkpoint = await tt.checkpoint(run, 1);
    await traceStore.delete(run.runId);
    const legacy = buildExecutionTrace(run, 'Research AI', { id: run.trace.traceId });
    delete legacy.traceId;
    await traceStore.store(legacy);
    expect(await traceStore.get(run.runId)).toBeNull();

    const replay = await tt.replayDeterministic(agent(), checkpoint.id);
    const diff = await tt.compareWithOriginal(replay);
    expect(diff.trace1Id).toBe(run.trace.traceId);
    expect(diff.commonSteps).toBeGreaterThan(0);
    expect(diff.trace2OnlySteps).toBe(0);
  });

  it('keeps runs that share a trace apart and still takes a trace id that names one run', async () => {
    const tt = new TimeTravel(cog);
    const trace = { traceId: newTraceId(), parentSpanId: newSpanId() };
    const first = await cog.run(agent(), { input: 'Research AI', trace });
    const second = await cog.run(agent(), { input: 'Research AI', trace });
    const alone = await cog.run(agent(), { input: 'Research AI' });
    expect(first.trace.traceId).toBe(second.trace.traceId);

    await tt.checkpoint(first, 0);
    await tt.checkpoint(second, 0);
    await tt.checkpoint(alone, 0);

    expect((await tt.getTraceStore().get(first.runId))?.runId).toBe(first.runId);
    expect((await tt.getTraceStore().get(second.runId))?.runId).toBe(second.runId);
    expect((await tt.getCheckpoints(first.runId)).every((c) => c.runId === first.runId)).toBe(true);
    expect((await tt.compare(first.runId, second.runId)).trace2Id).toBe(second.runId);
    expect((await tt.compare(alone.trace.traceId, first.runId)).trace1Id).toBe(alone.runId);
    await expect(tt.compare(first.trace.traceId, alone.runId)).rejects.toThrow(/pass a run id/);
  });

  it('applies name-keyed results in a deterministic replay', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });
    const checkpoint = await tt.checkpoint(run, 1);

    const replay = await tt.replay(agent(), checkpoint.id, {
      mode: 'deterministic',
      modifiedToolResults: { search: { hits: ['mocked'] } },
    });

    const toolMessage = replay.messages.find((m) => m.role === 'tool');
    expect(toolMessage?.content).toBe('{"hits":["mocked"]}');
  });

  it('keeps at most maxCheckpointsPerTrace checkpoints per trace', async () => {
    const tt = new TimeTravel(cog, { config: { maxCheckpointsPerTrace: 2 } });
    const run = await cog.run(agent(), { input: 'Research AI' });

    vi.useFakeTimers({ toFake: ['Date'] });
    for (let step = 0; step < 4; step++) {
      vi.setSystemTime(step);
      await tt.checkpoint(run, step % 2, `cp${step}`);
    }

    const kept = await tt.getCheckpoints(run.trace.traceId);
    expect(kept.map((c) => c.label).sort()).toEqual(['cp2', 'cp3']);
  });

  it('keeps every checkpoint when its limits are zero', async () => {
    const tt = new TimeTravel(cog, {
      config: { maxCheckpointsPerTrace: 0, checkpointRetention: 0 },
    });
    const run = await cog.run(agent(), { input: 'Research AI' });

    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    await tt.checkpoint(run, 0);
    vi.setSystemTime(1000);
    await tt.checkpoint(run, 1);

    expect(await tt.getCheckpoints(run.runId)).toHaveLength(2);
  });

  it('does not replace the trace of a finished run by what it was when it paused', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });
    const paused = { ...run, status: 'paused' as const, output: '' };
    const recorded = async () => (await tt.getTraceStore().get(run.runId))?.output;

    await tt.checkpoint(paused, 0);
    expect(await recorded()).toBe('');
    await tt.checkpoint(run, 1);
    await tt.checkpoint(paused, 0);

    expect(await recorded()).toBe(run.output);
  });

  it('deletes checkpoints older than checkpointRetention', async () => {
    const tt = new TimeTravel(cog, { config: { checkpointRetention: 1000 } });
    const run = await cog.run(agent(), { input: 'Research AI' });
    const old = await tt.checkpoint(run, 0, 'old');
    old.createdAt = new Date(Date.now() - 5000);
    await tt.getCheckpointStore().save(old);

    await tt.checkpoint(run, 1, 'fresh');

    const labels = (await tt.getCheckpoints(run.trace.traceId)).map((c) => c.label);
    expect(labels).toEqual(['fresh']);
  });
});

/** Searches for "ai", then for "ml", then answers. */
function twoSearchBackend() {
  const requests: ChatRequest[] = [];
  const backend: LLMBackend = {
    provider: 'openai',
    chat: vi.fn(async (request: ChatRequest): Promise<ChatResponse> => {
      requests.push(request);
      const results = request.messages.filter((m) => m.role === 'tool').length;
      if (results < 2) {
        const q = results === 0 ? 'ai' : 'ml';
        return {
          id: `r${requests.length}`,
          content: `searching ${q}`,
          toolCalls: [{ id: `call_${q}`, name: 'search', arguments: { q } }],
          finishReason: 'tool_calls',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return {
        id: 'done',
        content: 'done',
        finishReason: 'stop',
        usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
      };
    }),
    chatStream: vi.fn(async function* (): AsyncGenerator<ChatStreamChunk> {
      yield { id: 's', delta: {}, finishReason: 'stop' };
    }),
  };
  return { backend, requests };
}

describe('TimeTravel checkpoints anchored on tool calls', () => {
  let cog: Cogitator;
  let requests: ChatRequest[];
  const agent = () =>
    new Agent({
      name: 'researcher',
      model: 'openai/gpt-6-luna',
      instructions: 'Research the question.',
      tools: [search],
    });

  beforeEach(async () => {
    const scripted = twoSearchBackend();
    requests = scripted.requests;
    const { createLLMBackend } = await import('../llm/index');
    vi.mocked(createLLMBackend).mockReturnValue(scripted.backend);
    cog = new Cogitator();
  });

  afterEach(async () => {
    await cog.close();
  });

  it('holds the conversation before the result of the pending tool call', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });

    const [first, second] = await Promise.all([tt.checkpoint(run, 0), tt.checkpoint(run, 1)]);

    expect(first.pendingToolCalls.map((c) => c.id)).toEqual(['call_ai']);
    expect(first.toolResults).toEqual({});
    expect(first.messages.filter((m) => m.role === 'tool')).toEqual([]);
    expect(first.messages.at(-1)?.content).toBe('searching ai');

    expect(second.pendingToolCalls.map((c) => c.id)).toEqual(['call_ml']);
    expect(Object.keys(second.toolResults)).toEqual(['call_ai']);
    expect(second.messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId)).toEqual([
      'call_ai',
    ]);
    expect(second.messages.at(-1)?.content).toBe('searching ml');
  });

  it('checkpoints every tool call, not every model call', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });

    const all = await tt.checkpointAll(run);
    const every = await tt.checkpointEvery(run, 1);
    const sparse = await tt.checkpointEvery(run, 2, 'sparse');

    expect(all.map((c) => c.pendingToolCalls[0]?.id)).toEqual(['call_ai', 'call_ml']);
    expect(every).toHaveLength(2);
    expect(sparse.map((c) => [c.stepIndex, c.label])).toEqual([[0, 'sparse_step_0']]);
    expect(await tt.getCheckpoints(run.runId)).toHaveLength(5);
    expect(await tt.deleteCheckpoint(sparse[0].id)).toBe(true);
    expect(await tt.getCheckpoints(run.runId)).toHaveLength(4);
  });

  it('records a deterministic replay with the steps before its checkpoint', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });
    const calls = async (stepIndex: number) => {
      const { id } = await tt.checkpoint(run, stepIndex);
      const replay = await tt.replayDeterministic(agent(), id);
      const trace = await tt.getTraceStore().get(replay.runId);
      return trace?.steps.flatMap((step) => (step.toolCall ? [step.toolCall.id] : []));
    };

    expect(await calls(0)).toEqual([]);
    expect(await calls(1)).toEqual(['call_ai']);
    expect(await calls(2)).toEqual(['call_ai', 'call_ml']);
  });

  it('reports the step a live replay diverged at and the steps it replayed', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });
    const checkpoint = await tt.checkpoint(run, 1);

    const replay = await tt.replayLive(agent(), checkpoint.id);

    expect(replay.stepsReplayed).toBe(1);
    expect(replay.stepsExecuted).toBe(2);
    expect(replay.divergedAt).toBe(1);

    const fromStart = await tt.replayLive(agent(), (await tt.checkpoint(run, 0)).id);
    expect(fromStart.divergedAt).toBe(1);
    const past = await tt.replayLive(agent(), (await tt.checkpoint(run, 2)).id, {
      skipTools: ['search'],
    });
    expect(past.stepsReplayed).toBe(2);
  });

  it('keeps the history in a live replay of messages without a system message', async () => {
    const tt = new TimeTravel(cog);
    const run = await cog.run(agent(), { input: 'Research AI' });
    const checkpoint = await tt.checkpoint(run, 1);
    requests.length = 0;

    await tt.replay(agent(), checkpoint.id, {
      modifiedMessages: checkpoint.messages.filter((m) => m.role !== 'system'),
    });

    const system = requests[0].messages.find((m) => m.role === 'system');
    expect(system?.content).toContain('Research the question.');
    expect(system?.content).toContain('Replay Context');
    expect(system?.content).toContain('searching ai');
  });
});

describe('forks', () => {
  const image = {
    type: 'image_url' as const,
    image_url: { url: 'https://example.com/a.png', detail: 'auto' as const },
  };
  const conversation: Message[] = [
    { role: 'system', content: 'You help.' },
    { role: 'user', content: 'earlier question' },
    { role: 'assistant', content: 'earlier answer' },
    { role: 'user', content: [image, { type: 'text', text: 'original question' }] },
  ];

  let cog: Cogitator;
  let requests: ChatRequest[];
  let tt: TimeTravel;
  const agent = new Agent({ name: 'helper', model: 'openai/gpt-6-luna', instructions: 'Own.' });

  const saved = async (overrides: Partial<ExecutionCheckpoint> = {}) => {
    const checkpoint: ExecutionCheckpoint = {
      id: 'c1',
      traceId: 'tr1',
      runId: 'r1',
      agentId: agent.id,
      stepIndex: 2,
      messages: conversation,
      toolResults: { call_1: 'kept' },
      pendingToolCalls: [],
      createdAt: new Date(0),
      metadata: { by: 'me' },
      ...overrides,
    };
    await tt.getCheckpointStore().save(checkpoint);
    return checkpoint;
  };
  const sent = () => {
    const [system, ...rest] = requests.at(-1)!.messages.map((message) => message.content);
    return { system, input: rest.at(-1) };
  };

  beforeEach(async () => {
    const scripted = scriptedBackend([answer('done')]);
    requests = scripted.requests;
    const { createLLMBackend } = await import('../llm/index');
    vi.mocked(createLLMBackend).mockReturnValue(scripted.backend);
    cog = new Cogitator();
    tt = new TimeTravel(cog);
  });

  afterEach(async () => {
    await cog.close();
  });

  it('run a copy of the checkpoint and leave the original as it was', async () => {
    const original = await saved();
    const before = structuredClone(original);

    const { forkId, checkpoint, result } = await tt.fork(agent, 'c1');

    expect(checkpoint).toMatchObject({
      id: forkId,
      runId: 'r1',
      stepIndex: 2,
      messages: conversation,
      toolResults: { call_1: 'kept' },
      label: 'fork_of_c1',
      metadata: { by: 'me', forkedFrom: 'c1', forkType: 'plain' },
    });
    expect(result).toMatchObject({
      output: 'done',
      replayedFrom: forkId,
      originalRunId: 'r1',
      originalTraceId: 'tr1',
      stepsReplayed: 2,
      stepsExecuted: 0,
    });
    expect(result.divergedAt).toBeUndefined();
    expect(await tt.getCheckpoint('c1')).toEqual(before);
    expect(await tt.getCheckpoint(forkId)).toEqual(checkpoint);
  });

  it('go on with the conversation in the instructions and the last input', async () => {
    await saved();

    await tt.fork(agent, 'c1');

    const { system, input } = sent();
    expect(system).toMatch(/^You help\./);
    expect(system).toContain('[assistant]: earlier answer');
    expect(input).toEqual([{ type: 'text', text: 'original question' }, image]);
  });

  it('take a new input and more context, one or both', async () => {
    await saved();

    const withInput = await tt.forkWithNewInput(agent, 'c1', 'new question', 'mine');
    expect(withInput.checkpoint).toMatchObject({ label: 'mine', metadata: { forkType: 'input' } });
    expect(sent()).toMatchObject({ input: 'new question' });

    const withContext = await tt.forkWithContext(agent, 'c1', 'free plan');
    expect(withContext.checkpoint.metadata).toMatchObject({ forkType: 'context' });
    expect(sent().system).toMatch(/^You help\.\n\n---\nAdditional Context:\nfree plan/);
    expect(sent().input).toEqual([{ type: 'text', text: 'original question' }, image]);

    await tt.fork(agent, 'c1', { input: 'new question', additionalContext: 'free plan' });
    expect(sent().system).toContain('free plan');
    expect(sent().input).toBe('new question');
  });

  it('add context to instructions of several parts or to none', async () => {
    await saved({
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'In parts.' }, image] },
        { role: 'user', content: 'q' },
      ],
    });
    await tt.forkWithContext(agent, 'c1', 'free plan');
    expect(sent().system).toMatch(/^In parts\.\s+---\nAdditional Context:\nfree plan/);

    await saved({ messages: [{ role: 'user', content: 'q' }] });
    await tt.forkWithContext(agent, 'c1', 'free plan');
    expect(sent().system).toMatch(/^Context:\nfree plan/);
  });

  it('send an image given as data again', async () => {
    const data = {
      type: 'image_base64' as const,
      image_base64: { data: 'aGk=', media_type: 'image/png' as const },
    };
    await saved({ messages: [{ role: 'user', content: [{ type: 'text', text: 'what?' }, data] }] });

    await tt.fork(agent, 'c1');

    expect(sent().input ?? sent().system).toEqual([{ type: 'text', text: 'what?' }, data]);
  });

  it('go by the instructions of the run, not by those deployed since', async () => {
    await saved();
    const known = new Agent({ ...agent.config, id: 'helper' });
    await cog.prompts.deploy('helper', 'Deployed.');
    await cog.run(known, { input: 'hi' });
    expect(sent().system).toBe('Deployed.');

    await tt.fork(known, 'c1');

    expect(sent().system).toMatch(/^You help\./);
    expect(sent().system).toContain('[assistant]: earlier answer');
  });

  it('are recorded when a later variant fails', async () => {
    await saved();
    const run = cog.run.bind(cog);
    cog.run = (async (forked, options) => {
      if (options.input === 'bad') throw new Error('overloaded');
      return run(forked, options);
    }) as typeof cog.run;

    await expect(
      tt.forkMultiple(agent, 'c1', [{ input: 'good' }, { input: 'bad' }])
    ).rejects.toThrow('overloaded');

    const traces = await tt.getTraceStore().query({});
    expect(traces.map((trace) => trace.input)).toEqual(['good']);
  });

  it('run several variants of one checkpoint and record each', async () => {
    await saved();

    const forks = await tt.forkMultiple(agent, 'c1', [
      { input: 'one' },
      { input: 'two', label: 'second' },
      { mockToolResults: { search: 1 } },
    ]);

    expect(forks.map((fork) => fork.checkpoint.metadata?.forkType)).toEqual([
      'input',
      'input',
      'mocked',
    ]);
    expect(forks[1].checkpoint.label).toBe('second');
    const inputs = await Promise.all(
      forks.map(async (fork) => (await tt.getTraceStore().get(fork.result.runId))?.input)
    );
    expect(inputs).toEqual(['one', 'two', 'original question']);
  });

  it('and replays need a checkpoint that exists', async () => {
    await expect(tt.fork(agent, 'gone')).rejects.toThrow('Checkpoint not found: gone');
    await expect(tt.replay(agent, 'gone')).rejects.toThrow('Checkpoint not found: gone');
    expect(requests).toEqual([]);
  });

  it('leave no model call to a deterministic replay, which gives the checkpoint back', async () => {
    await saved({
      messages: [
        ...conversation.slice(0, 3),
        { role: 'tool', content: 'old', toolCallId: 'call_1', name: 'search' },
        { role: 'tool', content: 'untouched', toolCallId: 'call_2', name: 'read' },
      ],
      toolResults: { call_1: { cached: true } },
      pendingToolCalls: [{ id: 'call_3', name: 'search', arguments: {} }],
    });
    const toolTexts = async (modifiedToolResults?: Record<string, unknown>) =>
      (
        await tt.replay(agent, 'c1', { mode: 'deterministic', modifiedToolResults })
      ).messages.flatMap((message) => (message.role === 'tool' ? [message.content] : []));

    expect(await tt.replayDeterministic(agent, 'c1')).toMatchObject({
      output: 'earlier answer',
      toolCalls: [{ id: 'call_3' }],
      usage: { totalTokens: 0, cost: 0 },
      stepsReplayed: 2,
      stepsExecuted: 0,
    });
    expect(await toolTexts()).toEqual(['{"cached":true}', 'untouched']);
    expect(await toolTexts({ search: 'by name' })).toEqual(['by name', 'untouched']);
    expect(await toolTexts({ search: 'by name', call_1: 'by id' })).toEqual(['by id', 'untouched']);
    expect(requests).toEqual([]);
  });

  it.each([0, -1, 1.5, NaN])('refuse checkpoints every %d steps', async (interval) => {
    const run = await cog.run(agent, { input: 'q' });

    await expect(tt.checkpointEvery(run, interval)).rejects.toThrow('positive integer');
  });
});
