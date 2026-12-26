import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import type {
  Agent,
  AgentConfig,
  ChatRequest,
  ChatResponse,
  Tool,
  ToolCall,
} from '@cogitator-ai/types';
import {
  SelfModifyingAgent,
  type SelfModifyingAgentConfig,
  type SelfModifyingAgentOptions,
} from '../self-modifying-agent';
import { backend, chatResponse, promptOf } from './fixtures';

const INSTRUCTIONS = 'You are a test assistant.';

const agentOf = (
  tools: Tool[] = [],
  config: Partial<AgentConfig> = { temperature: 0.5 },
  model = 'test-model'
) => ({ name: 'test-agent', model, instructions: INSTRUCTIONS, tools, config }) as unknown as Agent;

function toolOf(name: string, execute: (args: { input: string }) => unknown): Tool {
  return {
    name,
    description: name,
    parameters: z.object({ input: z.string() }),
    execute: vi.fn(async (args: unknown) => execute(args as { input: string })),
    toJSON: () => ({
      name,
      description: name,
      parameters: { type: 'object', properties: { input: { type: 'string' } } },
    }),
  };
}

const call = (
  name: string,
  args: Record<string, unknown> = { input: 'x' },
  id = 'c1'
): ToolCall => ({
  id,
  name,
  arguments: args,
});

interface Replies {
  gaps?: unknown[];
  tool?: (request: ChatRequest) => string;
  candidates?: unknown[];
  meta?: unknown;
  agent?: (request: ChatRequest) => string | ChatResponse;
}

/** A model that plays every part of a self-modifying run, told apart by the system message. */
function modelOf({ gaps = [], tool, candidates = [], meta = {}, agent = () => 'done' }: Replies) {
  const llm = backend((request) => {
    const system = String(request.messages[0]?.content);
    if (system.includes('capability analyzer')) return JSON.stringify({ gaps, canProceed: false });
    if (system.includes('You generate JavaScript tools')) return tool?.(request) ?? '';
    if (system.includes('task analysis expert')) return '{}';
    if (system.includes('architecture optimizer')) return JSON.stringify(candidates);
    if (system.includes('meta-reasoning system')) return JSON.stringify(meta);
    return agent(request);
  });
  const requests = () => llm.chat.mock.calls.map(([request]) => request);
  return {
    llm,
    requests,
    agentRequests: () => requests().filter(({ messages }) => messages[0].content === INSTRUCTIONS),
  };
}

const off = { enabled: false };
const quiet: SelfModifyingAgentConfig = {
  toolGeneration: off,
  metaReasoning: off,
  architectureEvolution: off,
  constraints: off,
};
const generating: SelfModifyingAgentConfig = {
  toolGeneration: { requireLLMValidation: false },
  metaReasoning: off,
  architectureEvolution: off,
};

const agents: SelfModifyingAgent[] = [];

function selfModifying(
  model: ReturnType<typeof modelOf>,
  config: SelfModifyingAgentConfig,
  options: Partial<SelfModifyingAgentOptions> = {}
) {
  const agent = new SelfModifyingAgent({ agent: agentOf(), llm: model.llm, config, ...options });
  agents.push(agent);
  return agent;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
});

const gap = (name: string, over: Record<string, unknown> = {}) => ({
  id: name,
  description: `No tool can ${name}`,
  requiredCapability: `Does ${name}`,
  suggestedToolName: name,
  complexity: 'simple',
  confidence: 0.95,
  ...over,
});

const toolAnswer = (name: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    name,
    description: `Does ${name}`,
    implementation: `async function execute(params) { if (typeof params.a !== 'number') throw new Error('a must be a number'); return params.a + 1; }`,
    parameters: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] },
    ...over,
  });

/** Answers a tool request with a tool of the name that was asked for. */
const asAsked = (request: ChatRequest) =>
  toolAnswer(/tool named "(\w+)"/.exec(promptOf(request))?.[1] ?? 'unnamed');

const toolMessages = (request: ChatRequest) =>
  request.messages.filter(({ role }) => role === 'tool').map(({ content }) => content);

/** Lets the model call these tools first, then answer. */
const calling = (...rounds: ToolCall[][]) => {
  const queue = [...rounds];
  return () => {
    const calls = queue.shift();
    return calls ? chatResponse('', calls) : 'done';
  };
};

describe('a run', () => {
  it('works through rounds of tool calls and tells the model what came of them', async () => {
    const search = toolOf('search', ({ input }) => ({ found: input }));
    const broken = toolOf('broken', () => {
      throw new Error('tool crashed');
    });
    const model = modelOf({
      agent: calling(
        [call('search', { input: 'cats' }, 'c1'), call('broken', { input: 'x' }, 'c2')],
        [call('missing'), call('search', { input: 7 })]
      ),
    });
    const { output, finalConfig } = await selfModifying(model, quiet, {
      agent: agentOf([search, broken], { temperature: 0.15, maxTokens: 321 }),
    }).run('Find cats');

    expect(output).toBe('done');
    expect(search.execute).toHaveBeenCalledTimes(1);
    expect(search.execute).toHaveBeenCalledWith(
      { input: 'cats' },
      expect.objectContaining({ agentId: 'test-agent' })
    );
    const [first, second, third] = model.requests();
    expect(first).toMatchObject({ model: 'test-model', temperature: 0.15, maxTokens: 321 });
    expect(first.tools?.map(({ name }) => name)).toEqual(['search', 'broken']);
    expect(second.messages.slice(1, 5)).toMatchObject([
      { role: 'user', content: 'Find cats' },
      { role: 'assistant', toolCalls: [{ id: 'c1' }, { id: 'c2' }] },
      { role: 'tool', toolCallId: 'c1', name: 'search', content: '{"found":"cats"}' },
      { role: 'tool', toolCallId: 'c2', content: expect.stringContaining('tool crashed') },
    ]);
    expect(toolMessages(third).slice(2)).toEqual([
      '{"error":"Tool \\"missing\\" not found"}',
      expect.stringContaining('Invalid arguments'),
    ]);
    expect(finalConfig).toMatchObject({ model: 'test-model', temperature: 0.15, maxTokens: 321 });
  });

  it('asks for a last answer without tools when the rounds run out', async () => {
    const again = toolOf('again', () => 'more');
    const model = modelOf({
      agent: ({ tools }) => (tools ? chatResponse('', [call('again')]) : 'final'),
    });
    const { output } = await selfModifying(model, quiet, {
      agent: agentOf([again], { maxIterations: 2 }),
    }).run('x');
    expect(output).toBe('final');
    expect(again.execute).toHaveBeenCalledTimes(2);
    expect(model.requests()[0].temperature).toBe(0.7);
  });

  it('changes nothing about itself when that is turned off', async () => {
    const model = modelOf({ gaps: [gap('add')], tool: asAsked });
    const { output, toolsGenerated } = await selfModifying(model, off).run('add 1');
    expect([output, toolsGenerated]).toEqual(['done', []]);
    expect(model.requests()).toHaveLength(1);
    expect(model.requests()[0].tools).toBeUndefined();
  });

  it('waits for the run before it, also when that one failed', async () => {
    let fail: (error: Error) => void = () => undefined;
    const model = modelOf({});
    model.llm.chat.mockImplementationOnce(
      () => new Promise<ChatResponse>((_resolve, reject) => (fail = reject))
    );
    const agent = selfModifying(model, quiet);
    const first = agent.run('first');
    const second = agent.run('second');
    await vi.waitFor(() => expect(model.requests()).toHaveLength(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(model.requests()).toHaveLength(1);
    fail(new Error('offline'));
    await expect(first).rejects.toThrow('offline');
    expect((await second).output).toBe('done');
  });

  it('tells its listeners until they leave', async () => {
    const model = modelOf({});
    const agent = selfModifying(model, quiet);
    const seen: string[] = [];
    const listener = (event: { data: { input: string } }) => void seen.push(event.data.input);
    const completed = vi.fn();
    agent.on('run_started', listener);
    const leave = agent.on('run_started', listener);
    agent.on('run_completed', completed);
    await agent.run('one');
    leave();
    await agent.run('two');
    model.llm.chat.mockRejectedValueOnce(new Error('offline'));
    await expect(agent.run('three')).rejects.toThrow('offline');
    expect(seen).toEqual(['one']);
    expect(completed.mock.calls.map(([{ data }]) => data)).toEqual([
      { success: true, toolsGenerated: 0, adaptationsMade: 0 },
      { success: true, toolsGenerated: 0, adaptationsMade: 0 },
      { success: false, error: 'offline' },
    ]);
  });

  it.each([
    ['ollama/llama3.2', 'llama3.2'],
    ['openai/gpt-4o', 'openai/gpt-4o'],
  ])('asks the backend for the model %s as %s', async (model, asked) => {
    const parts = modelOf({});
    await selfModifying(parts, quiet, { agent: agentOf([], {}, model) }).run('hi');
    expect(parts.requests()[0].model).toBe(asked);
    expect(() => selfModifying(parts, quiet, { agent: agentOf([], {}, '') })).toThrow(
      'to set a model'
    );
  });
});

describe('tools it makes', () => {
  it('are used in this run and the next ones, and their use is counted', async () => {
    const model = modelOf({
      gaps: [gap('add')],
      tool: asAsked,
      agent: (request) =>
        toolMessages(request).length ? 'It is 3' : chatResponse('', [call('add', { a: 2 })]),
    });
    const agent = selfModifying(model, { ...generating, maxInternalTokens: 800 });
    const first = await agent.run('Add one to 2');
    expect(first.toolsGenerated).toMatchObject([{ name: 'add', status: 'active' }]);
    const [before, after] = model.agentRequests();
    expect(before.tools).toEqual([
      {
        name: 'add',
        description: 'Does add',
        parameters: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] },
      },
    ]);
    expect(toolMessages(after)).toEqual(['3']);
    expect(model.requests()[0].maxTokens).toBe(800);
    expect(promptOf(model.requests()[0])).toContain(INSTRUCTIONS);

    model.llm.chat.mockClear();
    const second = await agent.run('Add one to 3');
    expect(second.toolsGenerated).toEqual([]);
    expect(promptOf(model.requests()[0])).toContain('- add: Does add');
    expect(model.agentRequests()[0].tools?.map(({ name }) => name)).toEqual(['add']);
    const [tool] = await agent.getGeneratedTools();
    expect(tool.usageCount).toBe(2);
    await agent.recordToolUsage(tool.id, false, 5);
    expect((await agent.getGeneratedTools())[0].usageCount).toBe(3);
  });

  it('stay within the limits of a run', async () => {
    const gaps = [gap('one'), gap('two'), gap('three'), gap('unsure', { confidence: 0.69 })];
    const made = async (config: SelfModifyingAgentConfig) => {
      const agent = selfModifying(modelOf({ gaps, tool: asAsked }), { ...generating, ...config });
      return (await agent.run('x')).toolsGenerated.map(({ name }) => name);
    };
    expect(await made({})).toEqual(['one', 'two', 'three']);
    expect(
      await made({ toolGeneration: { requireLLMValidation: false, maxToolsPerSession: 1 } })
    ).toEqual(['one']);
    expect(await made({ constraints: { maxModificationsPerRun: 2 } })).toEqual(['one', 'two']);
    expect(await made({ constraints: { enabled: false, maxModificationsPerRun: 2 } })).toHaveLength(
      3
    );
    expect(await made({ toolGeneration: { autoGenerate: false } })).toEqual([]);
  });

  it.each<[string, SelfModifyingAgentConfig, Partial<SelfModifyingAgentOptions>, Replies, string]>([
    [
      'run outside the sandbox',
      { toolGeneration: { requireLLMValidation: false, sandboxConfig: off } },
      {},
      {},
      'Rejected by modification constraints',
    ],
    [
      'break a rule of the user',
      {},
      {
        modificationConstraints: {
          custom: [
            { id: 'c', name: 'c', description: 'no', predicate: ({ target }) => target !== 'add' },
          ],
        },
      },
      {},
      'Rejected by modification constraints',
    ],
    [
      'are more complex than the user allows',
      {},
      {
        modificationConstraints: {
          capability: [
            { id: 'cap', name: 'cap', type: 'tool_category', description: '', maxComplexity: 0 },
          ],
        },
      },
      {},
      'Rejected by modification constraints',
    ],
    [
      'take the name of another tool',
      {},
      { agent: agentOf([toolOf('taken', () => 1)]) },
      { tool: () => toolAnswer('taken') },
      'A tool named "taken" already exists',
    ],
    [
      'are not safe',
      {},
      {},
      {
        tool: () =>
          toolAnswer('add', { implementation: 'async function execute() { return eval("1"); }' }),
      },
      'Security issues persist',
    ],
    ['cannot be read', {}, {}, { tool: () => 'sorry' }, 'Failed to generate valid tool'],
  ])('are refused when they %s', async (_why, config, options, replies, error) => {
    const model = modelOf({ gaps: [gap('add')], tool: asAsked, ...replies });
    const agent = selfModifying(model, { ...generating, ...config }, options);
    const completed = vi.fn();
    agent.on('tool_generation_completed', completed);
    const { output, toolsGenerated } = await agent.run('x');
    expect([output, toolsGenerated]).toEqual(['done', []]);
    expect(await agent.getGeneratedTools()).toEqual([]);
    expect(completed.mock.calls.map(([{ data }]) => data)).toEqual([
      expect.objectContaining({ success: false, error: expect.stringContaining(error) }),
    ]);
    expect(model.agentRequests()[0].tools?.some(({ name }) => name === 'add') ?? false).toBe(false);
  });

  it('are not held to the constraints when those are turned off', async () => {
    const agent = selfModifying(
      modelOf({ gaps: [gap('add')], tool: asAsked }),
      { ...generating, constraints: off },
      {
        modificationConstraints: {
          custom: [{ id: 'c', name: 'c', description: 'no', predicate: () => false }],
        },
      }
    );
    const checkpoint = vi.fn();
    agent.on('checkpoint_created', checkpoint);
    expect((await agent.run('x')).toolsGenerated).toHaveLength(1);
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it('do not stop the run when looking for them fails', async () => {
    const model = modelOf({});
    model.llm.chat.mockRejectedValueOnce(new Error('offline'));
    const agent = selfModifying(model, generating);
    const completed = vi.fn();
    agent.on('tool_generation_completed', completed);
    expect((await agent.run('x')).output).toBe('done');
    expect(completed.mock.calls[0][0].data).toMatchObject({ success: false, error: 'offline' });
  });

  it('can be asked for outside a run', async () => {
    const wanted = gap('add') as Parameters<SelfModifyingAgent['generateTool']>[0];
    const model = modelOf({ tool: asAsked });
    const agent = selfModifying(model, generating);
    expect(await agent.generateTool(wanted)).toMatchObject({ name: 'add', status: 'active' });
    await agent.run('x');
    expect(model.agentRequests()[0].tools?.map(({ name }) => name)).toEqual(['add']);
    expect(await selfModifying(model, quiet).generateTool(wanted)).toBeNull();
  });

  it('do not double when the same one is asked for again', async () => {
    const wanted = gap('add') as Parameters<SelfModifyingAgent['generateTool']>[0];
    const agent = selfModifying(modelOf({ tool: asAsked }), generating);
    expect(await agent.generateTool(wanted)).not.toBeNull();
    expect(await agent.generateTool(wanted)).toBeNull();
    expect(await agent.getGeneratedTools()).toHaveLength(1);
  });

  it('are counted against the limit of active tools, the tools of the agent are not', async () => {
    const model = modelOf({ gaps: [gap('add'), gap('subtract')], tool: asAsked });
    const agent = selfModifying(model, generating, {
      agent: agentOf([toolOf('own', () => 1), toolOf('other', () => 1)]),
      modificationConstraints: {
        resource: [{ id: 'few', resource: 'tools', description: 'one', maxToolsActive: 1 }],
      },
    });
    expect((await agent.run('x')).toolsGenerated.map(({ name }) => name)).toEqual(['add']);
  });
});

describe('going back', () => {
  const failing = (after: () => void = () => undefined) =>
    modelOf({
      gaps: [gap('add')],
      tool: asAsked,
      agent: () => {
        after();
        throw new Error('offline');
      },
    });

  it('a failed run takes the tools it made with it', async () => {
    const model = failing();
    const agent = selfModifying(model, generating);
    const rollback = vi.fn();
    const checkpoint = vi.fn();
    agent.on('rollback_performed', rollback);
    agent.on('checkpoint_created', checkpoint);
    await expect(agent.run('x')).rejects.toThrow('offline');
    expect(await agent.getGeneratedTools()).toEqual([]);
    expect(rollback.mock.calls[0][0].data).toEqual({
      checkpointId: checkpoint.mock.calls[0][0].data.checkpointId,
      reason: 'Run failed',
    });
    model.llm.chat.mockClear();
    model.llm.chat.mockResolvedValue(chatResponse('done'));
    await agent.run('y');
    expect(model.agentRequests()[0].tools).toBeUndefined();
  });

  it('a failed run keeps them without automatic rollback or outside its window', async () => {
    for (const constraints of [{ autoRollback: false }, { enabled: false }]) {
      const agent = selfModifying(failing(), { ...generating, constraints });
      await expect(agent.run('x')).rejects.toThrow('offline');
      expect(await agent.getGeneratedTools()).toHaveLength(1);
    }
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now');
    const late = async (delay: number) => {
      clock.mockReturnValue(start);
      const agent = selfModifying(
        failing(() => clock.mockReturnValue(start + delay)),
        { ...generating, constraints: { rollbackWindow: 60_000 } }
      );
      await expect(agent.run('x')).rejects.toThrow('offline');
      return (await agent.getGeneratedTools()).length;
    };
    expect(await late(59_000)).toBe(0);
    expect(await late(120_000)).toBe(1);
    clock.mockRestore();
  });

  it('a failed run returns to its newest checkpoint', async () => {
    const ids: string[] = [];
    const mark = toolOf('mark', async () => (await agent.createCheckpoint())?.id);
    let asked = 0;
    const model = modelOf({
      gaps: [gap('add')],
      tool: asAsked,
      agent: () => {
        if (asked++) throw new Error('offline');
        return chatResponse('', [call('mark')]);
      },
    });
    const agent = selfModifying(model, generating, { agent: agentOf([mark]) });
    agent.on('checkpoint_created', ({ data }) => ids.push(data.checkpointId));
    const rollback = vi.fn();
    agent.on('rollback_performed', rollback);
    await expect(agent.run('x')).rejects.toThrow('offline');
    expect(ids).toHaveLength(2);
    expect(rollback.mock.calls.map(([{ data }]) => data.checkpointId)).toEqual([ids[1]]);
    expect((await agent.getGeneratedTools()).map(({ name }) => name)).toEqual(['add']);
  });

  it('a critical violation undoes the changes of the run', async () => {
    const model = modelOf({
      gaps: [gap('add')],
      tool: asAsked,
      candidates: [
        {
          id: 'cool',
          config: {
            temperature: 0.2,
            maxTokens: 900,
            reflectionDepth: 1,
            toolStrategy: 'parallel',
          },
        },
      ],
    });
    const agent = selfModifying(model, {
      toolGeneration: { requireLLMValidation: false, sandboxConfig: off },
      metaReasoning: off,
    });
    const events: string[] = [];
    agent.on('architecture_evolved', ({ data }) => events.push(`evolved ${data.candidateId}`));
    agent.on('rollback_performed', ({ data }) => events.push(data.reason));
    await agent.run('x');
    events.length = 0;
    model.llm.chat.mockClear();
    const { finalConfig, toolsGenerated } = await agent.run('x');
    expect(events).toEqual(['evolved cool', 'Critical constraint violation: tool_generation']);
    expect(finalConfig).toMatchObject({
      temperature: 0.5,
      maxTokens: 4096,
      reflectionDepth: 0,
      toolStrategy: 'sequential',
    });
    expect(toolsGenerated).toEqual([]);
    expect(model.agentRequests()[0]).toMatchObject({ temperature: 0.5, maxTokens: 4096 });
  });

  it('works by hand after a run: the tools made since are gone', async () => {
    const agent = selfModifying(modelOf({ gaps: [gap('add')], tool: asAsked }), generating);
    const checkpoints: string[] = [];
    agent.on('checkpoint_created', ({ data }) => checkpoints.push(data.checkpointId));
    await agent.run('x');
    expect(await agent.getGeneratedTools()).toHaveLength(1);
    expect(await agent.rollbackToCheckpoint(checkpoints[0])).toBe(true);
    expect(await agent.getGeneratedTools()).toEqual([]);
  });

  it('works by hand from inside a run', async () => {
    const taken: Array<string | undefined> = [];
    const undone: boolean[] = [];
    const undo = toolOf('undo', async () => {
      const checkpoint = await agent.createCheckpoint();
      taken.push(checkpoint?.id);
      undone.push(
        await agent.rollbackToCheckpoint(taken[0]!),
        await agent.rollbackToCheckpoint('missing')
      );
      return 'undone';
    });
    const model = modelOf({ gaps: [gap('add')], tool: asAsked, agent: calling([call('undo')]) });
    const agent = selfModifying(model, generating, { agent: agentOf([undo]) });
    agent.on('checkpoint_created', ({ data }) => taken.push(data.checkpointId));
    const reasons = vi.fn();
    agent.on('rollback_performed', reasons);
    expect((await agent.run('x')).toolsGenerated).toEqual([]);
    expect(undone).toEqual([true, false]);
    expect(await agent.getGeneratedTools()).toEqual([]);
    expect(reasons).toHaveBeenCalledTimes(1);
    expect(reasons.mock.calls[0][0].data.reason).toBe('Manual rollback');
    expect(new Set(taken).size).toBe(2);
    expect(await agent.createCheckpoint()).toBeNull();
  });
});

describe('thinking about how it goes', () => {
  const thinking = (metaReasoning: SelfModifyingAgentConfig['metaReasoning'] = {}) => ({
    toolGeneration: off,
    architectureEvolution: off,
    metaReasoning: { metaAssessmentCooldown: 0, adaptationCooldown: 0, ...metaReasoning },
  });
  const advice = (recommendation: Record<string, unknown>) => ({
    recommendation: { confidence: 0.9, reasoning: 'stuck', ...recommendation },
  });
  const toCreative = advice({ action: 'switch_mode', newMode: 'creative' });
  const answers = (...replies: Array<string | ChatResponse>) => {
    const queue = [...replies];
    return () => queue.shift() ?? 'done';
  };

  it('does not happen after a good answer', async () => {
    const model = modelOf({ agent: () => '4' });
    expect((await selfModifying(model, thinking()).run('2 + 2?')).output).toBe('4');
    expect(model.requests()).toHaveLength(1);
  });

  it.each<[string, string | ChatResponse]>([
    ['is empty', ' '],
    ['was cut short', { ...chatResponse('half an ans'), finishReason: 'length' }],
    ['is an error', { ...chatResponse('oops'), finishReason: 'error' }],
  ])('switches the mode and tries again when the answer %s', async (_what, answer) => {
    const model = modelOf({ meta: toCreative, agent: answers(answer, '42') });
    const agent = selfModifying(
      model,
      thinking({ modeProfiles: { creative: { temperature: 0.95 } } })
    );
    const modes: string[] = [];
    const assessed = vi.fn();
    agent.on('strategy_changed', ({ data }) =>
      modes.push(`${data.previousMode}->${data.newMode}: ${data.reason}`)
    );
    agent.on('meta_assessment', assessed);
    const result = await agent.run('answer');
    expect(result.output).toBe('42');
    expect(result.adaptationsMade).toMatchObject([
      { type: 'mode_switch', newMode: 'creative', outcome: { improved: true, progressDelta: 1 } },
    ]);
    expect(model.agentRequests().map(({ temperature }) => temperature)).toEqual([0.5, 0.95]);
    expect(modes).toEqual([
      'analytical->analytical: Initial mode selection',
      'analytical->creative: stuck',
    ]);
    expect(assessed.mock.calls[0][0].data.observation).toMatchObject({
      iteration: 1,
      goal: 'answer',
      currentConfidence: 0.2,
      tokensUsed: 20,
      iterationsRemaining: 3,
      budgetRemaining: 0.75,
    });
  });

  it('adds context without changing the temperature', async () => {
    const model = modelOf({
      meta: advice({ action: 'inject_context', contextAddition: 'Think of units' }),
      agent: answers('', '42'),
    });
    await selfModifying(model, thinking()).run('answer');
    const [, retry] = model.agentRequests();
    expect(retry.temperature).toBe(0.5);
    expect(retry.messages.map(({ role, content }) => [role, content])).toEqual([
      ['system', INSTRUCTIONS],
      ['system', 'Think of units'],
      ['user', 'answer'],
    ]);
  });

  it('gives the agent its own temperature back when the new mode did not help', async () => {
    const metas = [toCreative, advice({ action: 'continue' })];
    const model = modelOf({ agent: () => '' });
    const plain = model.llm.chat.getMockImplementation()!;
    model.llm.chat.mockImplementation(async (request) =>
      String(request.messages[0]?.content).includes('meta-reasoning system')
        ? chatResponse(JSON.stringify(metas.shift() ?? {}))
        : plain(request)
    );
    await selfModifying(model, thinking({ maxAdaptations: 2 })).run('x');
    expect(model.agentRequests().map(({ temperature }) => temperature)).toEqual([0.5, 0.9, 0.5]);
  });

  it('gives up when told to, and after the last attempt', async () => {
    const abort = modelOf({ meta: advice({ action: 'abort' }), agent: () => '' });
    expect(await selfModifying(abort, thinking()).run('x')).toMatchObject({
      output: '',
      adaptationsMade: [],
    });
    expect(abort.agentRequests()).toHaveLength(1);

    const stubborn = modelOf({ meta: advice({ action: 'continue' }), agent: () => '' });
    await selfModifying(stubborn, thinking({ maxAdaptations: 1 })).run('x');
    expect(stubborn.agentRequests()).toHaveLength(2);
    expect(stubborn.requests()).toHaveLength(3);
  });

  it('counts the tokens of the last answer after the rounds ran out', async () => {
    const model = modelOf({
      meta: toCreative,
      agent: answers(chatResponse('', [call('missing')]), '', 'ok'),
    });
    const agent = selfModifying(model, thinking(), { agent: agentOf([], { maxIterations: 1 }) });
    const assessed = vi.fn();
    agent.on('meta_assessment', assessed);
    await agent.run('x');
    expect(assessed.mock.calls[0][0].data.observation.tokensUsed).toBe(40);
  });

  it('knows which tools were called and failed', async () => {
    const model = modelOf({
      meta: toCreative,
      agent: answers(chatResponse('', [call('missing')]), '', 'ok'),
    });
    const agent = selfModifying(model, thinking());
    const assessed = vi.fn();
    agent.on('meta_assessment', assessed);
    await agent.run('x');
    expect(assessed.mock.calls[0][0].data.observation).toMatchObject({
      toolSuccessRate: 0,
      tokensUsed: 40,
      recentActions: [
        { type: 'tool_call', toolName: 'missing', error: 'Tool "missing" not found' },
      ],
    });
  });
});

describe('evolving its settings', () => {
  const evolving: SelfModifyingAgentConfig = { toolGeneration: off, metaReasoning: off };

  /** Runs once with the settings of the agent, then with the first proposal. */
  async function evolved(
    config: Record<string, unknown>,
    replies: Replies = {},
    options: Partial<SelfModifyingAgentOptions> = {},
    constraints: SelfModifyingAgentConfig['constraints'] = {}
  ) {
    const model = modelOf({ candidates: [{ id: 'new', config }], ...replies });
    const agent = selfModifying(model, { ...evolving, constraints }, options);
    const changes = vi.fn();
    agent.on('architecture_evolved', changes);
    const first = await agent.run('task');
    expect(first.finalConfig).toMatchObject({
      temperature: 0.5,
      toolStrategy: 'sequential',
      reflectionDepth: 0,
    });
    model.llm.chat.mockClear();
    return { result: await agent.run('task'), model, changes };
  }

  it('tries a proposal in the next run and learns from the one before', async () => {
    const { result, model, changes } = await evolved(
      { temperature: 0.2, model: 'big' },
      {},
      { availableModels: ['big'] }
    );
    expect(result.finalConfig).toMatchObject({ temperature: 0.2, model: 'big' });
    expect(model.agentRequests()[0]).toMatchObject({ temperature: 0.2, model: 'big' });
    expect(changes).toHaveBeenCalledTimes(1);
    const { data } = changes.mock.calls[0][0];
    expect(data).toMatchObject({
      success: true,
      candidateId: 'new',
      changes: { temperature: 0.2 },
    });
    expect(data.metrics.bestScore).toBeCloseTo(
      0.4 + 0.3 * 0.9 + 0.15 + 0.15 * (1 - 20 / 10_000),
      1
    );
  });

  it.each([
    [['ok', 'ok'], 0.9],
    [['ok', 'missing'], 0.6],
    [['missing', 'missing'], 0.4],
  ])('rates an answer after the calls %j at %d', async (names, quality) => {
    const queue: Array<string | ChatResponse> = [
      chatResponse(
        '',
        names.map((name, i) => call(name, { input: 'x' }, `c${i}`))
      ),
    ];
    const { changes } = await evolved(
      { temperature: 0.2 },
      { agent: () => queue.shift() ?? 'done' },
      { agent: agentOf([toolOf('ok', () => 1)]) }
    );
    const { bestScore } = changes.mock.calls[0][0].data.metrics;
    expect(Math.abs(bestScore - (0.4 + 0.3 * quality + 0.3))).toBeLessThan(0.02);
  });

  it.each<[string, Partial<SelfModifyingAgentOptions>, SelfModifyingAgentConfig['constraints']]>([
    [
      'a rule forbids it',
      {
        modificationConstraints: {
          custom: [{ id: 'c', name: 'c', description: 'no', predicate: () => false }],
        },
      },
      {},
    ],
    ['no change is allowed', {}, { maxModificationsPerRun: 0 }],
  ])('keeps its settings when %s', async (_why, options, constraints) => {
    const { result, changes } = await evolved({ temperature: 0.2 }, {}, options, constraints);
    expect(result.finalConfig.temperature).toBe(0.5);
    expect(changes).not.toHaveBeenCalled();
  });

  it('shows the rules the values it wants to change', async () => {
    const cool = (rule: string) => ({
      modificationConstraints: {
        safety: [
          {
            id: 'cool',
            rule,
            severity: 'error' as const,
            description: rule,
            appliesTo: ['config_change' as const],
          },
        ],
      },
    });
    const allowed = await evolved({ temperature: 0.2 }, {}, cool('temperature <= 0.3'));
    expect(allowed.result.finalConfig.temperature).toBe(0.2);
    const refused = await evolved({ temperature: 0.2 }, {}, cool('temperature > 0.3'));
    expect(refused.result.finalConfig.temperature).toBe(0.5);
  });

  it('counts a failed run against the settings it used', async () => {
    const model = modelOf({ candidates: [{ id: 'new', config: { temperature: 0.2 } }] });
    const agent = selfModifying(model, evolving);
    const changes = vi.fn();
    agent.on('architecture_evolved', changes);
    let offline = true;
    const answer = model.llm.chat.getMockImplementation()!;
    model.llm.chat.mockImplementation(async (request) => {
      if (offline && request.messages[0].content === INSTRUCTIONS) throw new Error('offline');
      return answer(request);
    });
    await expect(agent.run('task')).rejects.toThrow('offline');
    offline = false;
    await agent.run('task');
    expect(changes.mock.calls[0][0].data.metrics.bestScore).toBeCloseTo(0.3, 1);
  });

  it('reviews its answer as often as the settings say, and keeps the last good one', async () => {
    const review = (...replies: Array<string | ChatResponse>) => {
      const queue = ['draft', 'draft', ...replies];
      return evolved({ reflectionDepth: 2 }, { agent: () => queue.shift()! });
    };
    const both = await review('better', 'best');
    expect(both.result.output).toBe('best');
    expect(both.model.agentRequests()).toHaveLength(3);
    expect(both.model.agentRequests()[2].messages.slice(-2)).toMatchObject([
      { role: 'assistant', content: 'better' },
      { role: 'user', content: expect.stringContaining('Review your previous answer') },
    ]);
    expect((await review('better', ' ')).result.output).toBe('better');
    const failed = await review({ ...chatResponse('oops'), finishReason: 'error' });
    expect(failed.result.output).toBe('draft');
    expect(failed.model.agentRequests()).toHaveLength(2);
  });

  it.each([
    ['sequential', ['a', 'b'], 1],
    ['parallel', ['a', 'a'], 2],
    ['adaptive', ['a', 'b'], 2],
    ['adaptive', ['a', 'a'], 1],
  ])('%s runs the calls %j at most %d at a time', async (toolStrategy, names, most) => {
    let running = 0;
    let peak = 0;
    const slow = async ({ input }: { input: string }) => {
      peak = Math.max(peak, ++running);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      return input;
    };
    const calls = names.map((name, i) => call(name, { input: `${i}` }, `c${i}`));
    const queue: Array<string | ChatResponse> = ['done', chatResponse('', calls), 'done'];
    const { model } = await evolved(
      { toolStrategy, temperature: 0.4 },
      { agent: () => queue.shift()! },
      { agent: agentOf([toolOf('a', slow), toolOf('b', slow)]) }
    );
    expect(peak).toBe(most);
    expect(toolMessages(model.agentRequests()[1])).toEqual(['0', '1']);
  });
});
