import { afterEach, describe, it, expect, vi } from 'vitest';
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  ExplorationStrategy,
  LLMBackend,
  ToTRunOptions,
} from '@cogitator-ai/types';
import { calculateCost } from '@cogitator-ai/models';
import { z } from 'zod';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { tool } from '../tool';
import { ThoughtTreeExecutor } from '../reasoning/thought-tree';
import { answer, scriptedBackend, userTexts, type ScriptedTurn } from './helpers/scripted-backend';

const USAGE = { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 };

interface TreeScript {
  /** Child thoughts generated from a node; the root's thought is `root`. */
  children: (thought: string) => string[];
  /** Branch confidence by thought; kept below 0.8 so the search does not stop early. */
  confidence: (thought: string) => number;
  /** Thoughts whose agent run fails. */
  failing?: string[];
  /** Agent runs keep calling a tool instead of answering. */
  loopTools?: boolean;
}

function treeBackend(script: TreeScript) {
  const executorRequests: ChatRequest[] = [];
  const runs: string[] = [];
  let runCalls = 0;

  const reply = (content: string, extra: Partial<ChatResponse> = {}): ChatResponse => ({
    id: 'r',
    content,
    finishReason: 'stop',
    usage: USAGE,
    ...extra,
  });

  const chat = async (request: ChatRequest): Promise<ChatResponse> => {
    const system = request.messages.find((m) => m.role === 'system');
    const instructions = typeof system?.content === 'string' ? system.content : '';
    const user = request.messages.find((m) => m.role === 'user');
    const prompt = typeof user?.content === 'string' ? user.content : '';

    if (instructions.includes('strategic reasoning assistant')) {
      executorRequests.push(request);
      const parent = /Previous thought: (\S+)/.exec(prompt)?.[1] ?? 'root';
      return reply(
        JSON.stringify({
          branches: script
            .children(parent)
            .map((thought) => ({ thought, action: { type: 'sub_goal', goal: thought } })),
        })
      );
    }

    if (instructions.includes('evaluation assistant')) {
      executorRequests.push(request);
      const thought = /Thought: (\S+)/.exec(prompt)?.[1] ?? '';
      return reply(
        JSON.stringify({
          confidence: script.confidence(thought),
          progress: 0.5,
          novelty: 0.5,
          reasoning: 'scored',
        })
      );
    }

    if (!system) {
      executorRequests.push(request);
      return reply('synthesized');
    }

    runCalls++;
    const approach = /Approach: (\S+)/.exec(prompt)?.[1] ?? '';
    if (!request.messages.some((m) => m.role === 'assistant')) runs.push(approach);
    if (script.failing?.includes(approach)) throw new Error(`run of ${approach} failed`);
    if (script.loopTools) {
      return reply('', {
        finishReason: 'tool_calls',
        toolCalls: [{ id: `c${runCalls}`, name: 'probe', arguments: {} }],
      });
    }
    return reply(`done ${approach}`);
  };

  const backend: LLMBackend = {
    provider: 'anthropic',
    chat: vi.fn(chat),
    chatStream: vi.fn(async function* (): AsyncGenerator<ChatStreamChunk> {
      yield* [];
    }),
  };

  return { backend, executorRequests, runs, runCalls: () => runCalls };
}

const json = (value: unknown): ScriptedTurn => answer(JSON.stringify(value));

const probe = tool({
  name: 'probe',
  description: 'Probe',
  parameters: z.object({}),
  execute: async () => 'probed',
});

function setup(script: TreeScript, model = 'anthropic/claude-opus-5-5') {
  const tree = treeBackend(script);
  const cog = new Cogitator({ llm: { backends: { anthropic: tree.backend }, retry: false } });
  const agent = new Agent({ name: 'solver', model, instructions: 'Solve it.', tools: [probe] });
  return { ...tree, cog, agent };
}

describe('ThoughtTreeExecutor', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the routed model name, not the provider/model id, to the backend', async () => {
    const { cog, agent, executorRequests } = setup({
      children: (thought) => (thought === 'root' ? ['A', 'B'] : []),
      confidence: () => 0.6,
    });
    const executor = new ThoughtTreeExecutor(cog, { maxDepth: 1 });

    await executor.explore(agent, 'goal');

    expect(executorRequests.length).toBeGreaterThan(0);
    expect(new Set(executorRequests.map((r) => r.model))).toEqual(new Set(['claude-opus-5-5']));
    await cog.close();
  });

  it('backtracks to the best alternative left out of the beam when a branch fails', async () => {
    const { cog, agent, runs } = setup({
      children: (thought) => (thought === 'root' ? ['C', 'A', 'B'] : []),
      confidence: (thought) => ({ A: 0.7, B: 0.6, C: 0.5 })[thought] ?? 0.5,
      failing: ['A'],
    });
    const backtracks: Array<[string, string | null]> = [];
    const executor = new ThoughtTreeExecutor(cog, {
      maxDepth: 1,
      beamWidth: 1,
      onBacktrack: (from, to) => backtracks.push([from.branch.thought, to?.branch.thought ?? null]),
    });

    const result = await executor.explore(agent, 'goal');

    expect(runs).toEqual(['A', 'B']);
    expect(backtracks).toEqual([['A', 'B']]);
    expect(result.success).toBe(true);
    expect(result.output).toBe('done B');
    expect(result.stats.backtrackCount).toBe(1);
    await cog.close();
  });

  it.each<[ExplorationStrategy, string[]]>([
    ['beam', ['A', 'B', 'B1', 'A1', 'B11', 'A11']],
    ['best-first', ['A', 'B', 'B1', 'B11', 'A1', 'A11']],
    ['dfs', ['A', 'A1', 'A11', 'B', 'B1', 'B11']],
  ])('runs branches in %s order', async (explorationStrategy, order) => {
    const { cog, agent, runs } = setup({
      children: (thought) => (thought === 'root' ? ['A', 'B'] : [`${thought}1`]),
      confidence: (thought) =>
        ({ A: 0.6, B: 0.5, A1: 0.3, B1: 0.7, A11: 0.3, B11: 0.7 })[thought] ?? 0.5,
    });
    const executor = new ThoughtTreeExecutor(cog, { maxDepth: 3, explorationStrategy });

    await executor.explore(agent, 'goal');

    expect(runs).toEqual(order);
    await cog.close();
  });

  it('stops at the timeout it is configured with unless explore() sets its own', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    const script: TreeScript = {
      children: (thought) => (thought === 'root' ? ['A', 'B'] : []),
      confidence: () => 0.6,
    };
    const runsWith = async (options: ToTRunOptions, minutes = 1) => {
      const { cog, agent, runs } = setup(script);
      const executor = new ThoughtTreeExecutor(cog, {
        maxDepth: 1,
        timeout: 60_000,
        onBranchGenerated: () => vi.setSystemTime(Date.now() + minutes * 60_000 + 1),
      });
      await executor.explore(agent, 'goal', options);
      await cog.close();
      return runs;
    };

    expect(await runsWith({})).toEqual([]);
    expect(await runsWith({ timeout: 120_000 })).toEqual(['A', 'B']);
    expect(await runsWith({ timeout: 120_000 }, 2)).toEqual([]);
  });

  it('aborts what is going on, a run as well as its own calls', async () => {
    const abortedAt = async (turns: ScriptedTurn[], abortOn: number) => {
      const controller = new AbortController();
      const { backend, requests } = scriptedBackend(turns);
      const chat = backend.chat.bind(backend);
      backend.chat = async (request) => {
        if (requests.length === abortOn) controller.abort();
        request.signal?.throwIfAborted();
        return chat(request);
      };
      const cog = new Cogitator({ llm: { backends: { openai: backend }, retry: false } });
      const agent = new Agent({ name: 'a', model: 'openai/m', instructions: 'x' });
      const result = await new ThoughtTreeExecutor(cog).explore(agent, 'goal', {
        abortSignal: controller.signal,
      });
      await cog.close();
      return { calls: requests.length, result };
    };
    const plan = json({ branches: [{ thought: 'A', action: { type: 'sub_goal', goal: 'A' } }] });
    const turns = [plan, json({ confidence: 0.6, progress: 0.6, novelty: 0.6 }), answer('found')];

    for (const calls of [0, 2]) {
      expect(await abortedAt(turns, calls)).toMatchObject({ calls, result: { success: false } });
    }
    expect(await abortedAt(turns, 3)).toMatchObject({
      calls: 3,
      result: { success: true, output: 'found' },
    });
  });

  it('keeps the answer it has when it cannot go on from it', async () => {
    const plan = (thought: string) =>
      json({ branches: [{ thought, action: { type: 'sub_goal', goal: thought } }] });
    const judged = (confidence: number) =>
      json({ confidence, progress: confidence, novelty: confidence });
    const down: ScriptedTurn = async () => {
      throw new Error('overloaded');
    };
    const explore = async (...turns: ScriptedTurn[]) => {
      const { backend } = scriptedBackend(turns);
      const cog = new Cogitator({ llm: { backends: { openai: backend }, retry: false } });
      const agent = new Agent({ name: 'a', model: 'openai/m', instructions: 'x' });
      return new ThoughtTreeExecutor(cog, { maxDepth: 2 })
        .explore(agent, 'goal')
        .finally(() => cog.close());
    };
    const found = [plan('A'), judged(0.6), answer('the answer')];

    for (const after of [[down], [plan('A1'), judged(0.1)]]) {
      expect(await explore(...found, ...after)).toMatchObject({
        success: true,
        output: 'the answer',
        bestPath: [{}, { status: 'completed', branch: { thought: 'A' } }],
      });
    }
    await expect(explore(down)).rejects.toThrow('overloaded');
  });

  it('runs the agent on the goal itself when the plan cannot be read', async () => {
    const { backend } = scriptedBackend([
      answer('let me think'),
      json({ confidence: 0.9, progress: 0.9, novelty: 0.9 }),
      answer('fixed'),
    ]);
    const cog = new Cogitator({ llm: { backends: { openai: backend }, retry: false } });
    const agent = new Agent({ name: 'a', model: 'openai/m', instructions: 'x' });

    const result = await new ThoughtTreeExecutor(cog).explore(agent, 'fix it');

    expect(result).toMatchObject({ success: true, output: 'fixed' });
    await cog.close();
  });

  it('counts what reflection spends on judging its branches', async () => {
    const action = { type: 'tool_call', toolName: 'probe', arguments: {} };
    const { backend, requests } = scriptedBackend([
      answer('sets the engine up'),
      json({ branches: [{ thought: 'A', action }] }),
      json({ wasSuccessful: true, confidence: 0.6, reasoning: '', insights: [] }),
      answer('done'),
    ]);
    const price = (input: number) => ({ input, output: 0 });
    const cog = new Cogitator({
      llm: {
        backends: { openai: backend },
        retry: false,
        pricing: { 'openai/m': price(1e6), 'openai/r': price(1e7) },
      },
      reflection: { enabled: true, reflectionModel: 'openai/r', reflectAtEnd: false },
    });
    const agent = new Agent({ name: 'a', model: 'openai/m', instructions: 'x' });
    await cog.run(agent, { input: 'hi' });
    requests.length = 0;

    const { usage, stats } = await new ThoughtTreeExecutor(cog, { maxDepth: 1 }).explore(
      agent,
      'goal'
    );

    expect(requests.map((request) => request.model)).toEqual(['m', 'r', 'm']);
    expect(usage.inputTokens).toBe(30);
    expect(usage.cost).toBeCloseTo(10 + 100 + 10);
    expect(stats.llmCalls).toBe(2);
    await cog.close();
  });

  it('searches for several goals at once', async () => {
    const { cog, agent } = setup({
      children: (thought) => (thought === 'root' ? ['A', 'B'] : []),
      confidence: () => 0.6,
    });
    const executor = new ThoughtTreeExecutor(cog, { maxDepth: 1 });

    const results = await Promise.all(['one', 'two'].map((goal) => executor.explore(agent, goal)));

    expect(
      results.map(({ tree, stats }) => [tree.goal, tree.nodes.size, stats.totalNodes])
    ).toEqual([
      ['one', 3, 2],
      ['two', 3, 2],
    ]);
    await cog.close();
  });

  it('returns the best answer it has when it is aborted', async () => {
    const { cog, agent, runs } = setup({
      children: (thought) => (thought === 'root' ? ['A', 'B'] : [`${thought}1`]),
      confidence: () => 0.6,
    });
    const controller = new AbortController();
    const executor = new ThoughtTreeExecutor(cog, { onNodeExplored: () => controller.abort() });

    const result = await executor.explore(agent, 'goal', { abortSignal: controller.signal });

    expect(runs).toEqual(['A']);
    expect(result).toMatchObject({ success: true, output: 'done A' });
    await cog.close();
  });

  it('does not run more nodes than it may', async () => {
    const { cog, agent, runs } = setup({
      children: (thought) => ['1', '2'].map((n) => `${thought}${n}`),
      confidence: () => 0.6,
    });

    const { stats } = await new ThoughtTreeExecutor(cog, { maxTotalNodes: 3 }).explore(
      agent,
      'goal'
    );

    expect(runs).toEqual(['root1', 'root2', 'root11']);
    expect(stats).toMatchObject({ exploredNodes: 3, totalNodes: 6, maxDepthReached: 2 });
    await cog.close();
  });

  it('goes no deeper than it may and returns the best path', async () => {
    const { cog, agent, runs } = setup({
      children: (thought) => (thought === 'root' ? ['A', 'B'] : [`${thought}1`]),
      confidence: (thought) => ({ A: 0.7, B: 0.6, A1: 0.3, B1: 0.75 })[thought] ?? 0.5,
    });

    const result = await new ThoughtTreeExecutor(cog, { maxDepth: 2 }).explore(agent, 'goal');

    expect(runs).toEqual(['A', 'B', 'B1', 'A1']);
    expect(result.output).toBe('done B1');
    expect(result.bestPath.map((node) => node.branch.thought).slice(1)).toEqual(['B', 'B1']);
    expect(result.tree.bestPath).toEqual(result.bestPath.map((node) => node.id));
    expect(result.tree.root).toBe(result.bestPath[0]);
    expect(result.tree.bestScore).toBeCloseTo(0.5 * (0.6 + 0.75) + 2 * 0.25);
    await cog.close();
  });

  it('stops at the first answer it is confident enough about', async () => {
    const { cog, agent, runs } = setup({
      children: (thought) => (thought === 'root' ? ['A', 'B', 'C'] : []),
      confidence: (thought) => ({ A: 0.8, B: 0.79, C: 0.7 })[thought] ?? 0,
    });

    const result = await new ThoughtTreeExecutor(cog, { beamWidth: 3 }).explore(agent, 'goal');

    expect(runs).toEqual(['A']);
    expect(result).toMatchObject({ success: true, output: 'done A' });
    await cog.close();
  });

  it('does not stop at a confident branch whose run failed', async () => {
    const { cog, agent, runs } = setup({
      children: (thought) => (thought === 'root' ? ['A', 'B'] : []),
      confidence: (thought) => ({ A: 0.9, B: 0.6 })[thought] ?? 0,
      failing: ['A'],
    });

    const result = await new ThoughtTreeExecutor(cog, { maxDepth: 1 }).explore(agent, 'goal');

    expect(runs).toEqual(['A', 'B']);
    expect(result.output).toBe('done B');
    const failed = [...result.tree.nodes.values()].find((node) => node.branch.thought === 'A');
    expect(failed).toMatchObject({ status: 'failed', result: { error: expect.any(String) } });
    await cog.close();
  });

  it('runs no branch that scores below the threshold', async () => {
    const { cog, agent, runs } = setup({
      children: (thought) => (thought === 'root' ? ['A', 'B', 'C'] : []),
      confidence: (thought) => ({ A: 0.7, B: 0.5, C: 0.48 })[thought] ?? 0,
    });
    const scored: string[] = [];
    const executor = new ThoughtTreeExecutor(cog, {
      maxDepth: 1,
      beamWidth: 3,
      confidenceThreshold: 0.5,
      onBranchEvaluated: (branch, score) => scored.push(`${branch.thought} ${score.confidence}`),
    });

    const { stats } = await executor.explore(agent, 'goal');

    expect(runs).toEqual(['A', 'B']);
    expect(scored).toEqual(['A 0.7', 'B 0.5', 'C 0.48']);
    expect(stats).toMatchObject({ totalNodes: 2, prunedNodes: 1, backtrackCount: 0 });
    await cog.close();
  });

  it('fails when every branch is too weak or its run fails', async () => {
    const weak = setup({ children: () => ['A'], confidence: () => 0 });
    const backtracks: unknown[] = [];
    const nothing = await new ThoughtTreeExecutor(weak.cog, {
      confidenceThreshold: 0.9,
      onBacktrack: (_, to) => backtracks.push(to),
    }).explore(weak.agent, 'goal');
    expect(weak.runs).toEqual([]);
    expect(nothing).toMatchObject({ success: false, output: '', bestPath: [] });
    expect(backtracks).toEqual([null]);
    await weak.cog.close();

    const failing = setup({
      children: (thought) => (thought === 'root' ? ['A', 'B'] : []),
      confidence: () => 0.6,
      failing: ['A', 'B'],
    });
    expect(await new ThoughtTreeExecutor(failing.cog).explore(failing.agent, 'goal')).toMatchObject(
      {
        success: false,
        output: '',
      }
    );
    await failing.cog.close();
  });

  it('starts afresh on every call and tells its progress', async () => {
    const { cog, agent, runs } = setup({
      children: (thought) => (thought === 'root' ? ['A', 'B'] : []),
      confidence: () => 0.6,
    });
    const executor = new ThoughtTreeExecutor(cog, { maxDepth: 1 });
    const explored: number[] = [];

    const first = await executor.explore(agent, 'goal', {
      onProgress: (stats) => explored.push(stats.exploredNodes),
    });
    const second = await executor.explore(agent, 'goal');

    expect(explored).toEqual([0, 1, 2]);
    expect(runs).toEqual(['A', 'B', 'A', 'B']);
    expect(second.stats).toMatchObject({ exploredNodes: 2, totalNodes: 2, llmCalls: 3 });
    expect(second.tree.nodes.size).toBe(first.tree.nodes.size);
    expect(second.runId).not.toBe(first.runId);
    await cog.close();
  });

  it.each<[string, ScriptedTurn, string]>([
    ['writes one', answer('put together'), 'put together'],
    [
      'fails to',
      async () => {
        throw new Error('model is down');
      },
      '',
    ],
  ])('asks for an answer when the best run gave none and the model %s', async (_, last, output) => {
    const { backend, requests } = scriptedBackend([
      answer(
        JSON.stringify({
          branches: [
            { thought: 'A', action: { type: 'tool_call', toolName: 'probe', arguments: { n: 1 } } },
          ],
        })
      ),
      answer('{"confidence":0.9}'),
      answer(''),
      last,
    ]);
    const cog = new Cogitator({ llm: { backends: { openai: backend }, retry: false } });
    const agent = new Agent({ name: 'a', model: 'openai/m', instructions: 'x', tools: [probe] });

    const result = await new ThoughtTreeExecutor(cog, { maxIterationsPerBranch: 1 }).explore(
      agent,
      'goal'
    );

    expect(userTexts(requests[2])[0]).toContain('using the probe tool with arguments: {"n":1}');
    expect(result).toMatchObject({ success: true, output });
    expect(requests).toHaveLength(4);
    await cog.close();
  });

  it('works on a smaller goal and takes a proposed answer without another run', async () => {
    const branches = (thought: string, action: object) =>
      answer(JSON.stringify({ branches: [{ thought, action }] }));
    const { backend, requests } = scriptedBackend([
      branches('split it', { type: 'sub_goal', goal: 'the first part' }),
      answer('{"confidence":0.5}'),
      answer('half of it'),
      branches('finish it', { type: 'response', content: 'all of it' }),
      answer('{"confidence":0.9}'),
    ]);
    const cog = new Cogitator({ llm: { backends: { openai: backend }, retry: false } });
    const agent = new Agent({ name: 'a', model: 'openai/m', instructions: 'x', tools: [probe] });

    const result = await new ThoughtTreeExecutor(cog).explore(agent, 'the goal');

    expect(result).toMatchObject({ success: true, output: 'all of it' });
    expect(requests).toHaveLength(5);
    expect(userTexts(requests[2])[0]).toContain('Work on this sub-goal: the first part');
    const [next] = userTexts(requests[3]);
    expect(next).toContain('half of it');
    expect(next).toMatch(/^(\d+\.|-) .*split it/m);
    expect(next).toContain('probe');
    await cog.close();
  });

  it('caps the tool turns of each branch run at maxIterationsPerBranch, then lets it answer', async () => {
    const { cog, agent, runCalls } = setup({
      children: (thought) => (thought === 'root' ? ['A'] : []),
      confidence: () => 0.6,
      loopTools: true,
    });
    const executor = new ThoughtTreeExecutor(cog, { maxDepth: 1, maxIterationsPerBranch: 2 });

    await executor.explore(agent, 'goal');

    expect(runCalls()).toBe(3);
    await cog.close();
  });

  it("keeps the agent's own maxIterations when it is lower", async () => {
    const { cog, runCalls } = setup({
      children: (thought) => (thought === 'root' ? ['A'] : []),
      confidence: () => 0.6,
      loopTools: true,
    });
    const agent = new Agent({
      name: 'solver',
      model: 'anthropic/claude-opus-5-5',
      instructions: 'Solve it.',
      tools: [probe],
      maxIterations: 1,
    });
    const executor = new ThoughtTreeExecutor(cog, { maxDepth: 1, maxIterationsPerBranch: 3 });

    await executor.explore(agent, 'goal');

    expect(runCalls()).toBe(2);
    await cog.close();
  });

  it('counts the tokens and cost of its own model calls with those of the runs', async () => {
    const { cog, agent, executorRequests, runCalls } = setup({
      children: (thought) => (thought === 'root' ? ['A', 'B'] : []),
      confidence: (thought) => ({ A: 0.7, B: 0.6 })[thought] ?? 0.5,
    });
    const executor = new ThoughtTreeExecutor(cog, { maxDepth: 1 });

    const result = await executor.explore(agent, 'goal');

    const calls = executorRequests.length + runCalls();
    const expected = {
      inputTokens: calls * USAGE.inputTokens,
      outputTokens: calls * USAGE.outputTokens,
    };
    expect(result.stats.llmCalls).toBe(executorRequests.length);
    expect(result.usage).toMatchObject({
      ...expected,
      totalTokens: expected.inputTokens + expected.outputTokens,
    });
    expect(result.stats.tokenUsage).toEqual({
      input: expected.inputTokens,
      output: expected.outputTokens,
    });
    expect(result.usage.cost).toBeGreaterThan(0);
    expect(result.usage.cost).toBeCloseTo(calculateCost('claude-opus-5-5', expected) ?? NaN, 10);
    await cog.close();
  });
});
