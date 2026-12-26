import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Cogitator } from '@cogitator-ai/core';
import type { Agent, RunOptions, RunResult, Tool } from '@cogitator-ai/types';
import { InMemoryCheckpointStore } from '@cogitator-ai/workflows';
import { processAgentJob } from '../processors/agent';
import { buildSwarmConfig, processSwarmJob } from '../processors/swarm';
import { processSwarmAgentJob } from '../processors/swarm-agent';
import { processWorkflowJob, workflowCheckpointId } from '../processors/workflow';
import type {
  JobExecutionOptions,
  SerializedAgent,
  SerializedSwarm,
  SerializedWorkflow,
  SerializedWorkflowEdge,
  SerializedWorkflowNode,
  WorkerRuntime,
  WorkflowJobPayload,
} from '../types';

type Answer = (agent: Agent, options: RunOptions) => Promise<string> | string;

let cogitator: Cogitator;
let runs: { agent: string; config: Agent['config']; options: RunOptions }[];
let answer: Answer;

beforeEach(() => {
  runs = [];
  answer = (agent, options) => `${agent.name} on ${options.input}`;
  cogitator = new Cogitator();
  vi.spyOn(cogitator, 'run').mockImplementation(async (agent, options): Promise<RunResult> => {
    runs.push({ agent: agent.name, config: agent.config, options });
    return {
      output: await answer(agent, options),
      runId: 'run',
      agentId: 'agent',
      threadId: 'thread',
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, cost: 0.25, duration: 1 },
      toolCalls: [],
      messages: [],
      trace: { traceId: 't', spans: [] },
    };
  });
});

afterEach(async () => {
  await cogitator.close();
});

const agentConfig = (overrides: Partial<SerializedAgent> = {}): SerializedAgent => ({
  name: 'writer',
  instructions: 'Write',
  model: 'qwen2.5:0.5b',
  provider: 'ollama',
  tools: [],
  ...overrides,
});
const agentsRun = () => runs.map((run) => run.agent);

describe('processAgentJob', () => {
  const job = (config: SerializedAgent) => ({
    type: 'agent' as const,
    jobId: 'j',
    agentConfig: config,
    input: 'hi',
    threadId: 't',
    userId: 'alice',
  });

  it("runs the agent on its thread for its user with the worker's tools", async () => {
    const search = { name: 'search' } as Tool;
    const wire = {
      name: 'search',
      description: 'd',
      parameters: { type: 'object' as const, properties: {} },
    };
    const result = await processAgentJob(
      job(agentConfig({ model: 'ollama/qwen2.5:0.5b', tools: [wire] })),
      { cogitator, tools: [search] }
    );

    expect(result).toMatchObject({
      type: 'agent',
      output: 'writer on hi',
      tokenUsage: { prompt: 3, completion: 2, total: 5 },
    });
    expect(runs[0].options).toEqual({ input: 'hi', threadId: 't', userId: 'alice' });
    expect(runs[0].config).toMatchObject({ model: 'qwen2.5:0.5b', provider: 'ollama' });
    expect(runs[0].config.tools).toEqual([search]);

    await expect(
      processAgentJob(job(agentConfig({ tools: [wire] })), { cogitator })
    ).rejects.toThrow('not registered here: search');
  });
});

describe('processSwarmAgentJob', () => {
  const payload = {
    type: 'swarm-agent' as const,
    jobId: 'job_1',
    swarmId: 'swarm_1',
    agentName: 'writer',
    agentConfig: agentConfig(),
    input: 'draft',
    context: { topic: 'tides' },
    runOptions: {
      timeout: 1000,
      threadId: 'th',
      userId: 'alice',
      saveHistory: false,
      trace: { traceId: 'a'.repeat(32), parentSpanId: 'b'.repeat(16) },
    },
    stateKeys: { blackboard: 'b', messages: 'm', results: 'swarm:swarm_1:results' },
  };

  it('runs the turn with its options and publishes the result tagged with the job id', async () => {
    const publish = vi.fn().mockResolvedValue(1);
    const result = await processSwarmAgentJob(payload, { cogitator, publisher: { publish } });

    expect(result).toMatchObject({
      jobId: 'job_1',
      swarmId: 'swarm_1',
      agentName: 'writer',
      output: 'writer on draft',
      tokenUsage: { prompt: 3, completion: 2, total: 5 },
    });
    expect(publish.mock.calls).toEqual([['swarm:swarm_1:results', JSON.stringify(result)]]);
    expect(runs[0].options).toEqual({
      input: 'draft',
      context: { topic: 'tides', _distributedSwarm: true },
      ...payload.runOptions,
    });
  });

  it('keeps the result under the key the job names before it publishes it', async () => {
    const calls: unknown[][] = [];
    const publisher = {
      set: async (...args: unknown[]) => {
        calls.push(['set', ...args]);
        return 'OK';
      },
      publish: async (...args: unknown[]) => {
        calls.push(['publish', ...args]);
        return 1;
      },
    };
    const result = JSON.stringify(
      await processSwarmAgentJob(
        {
          ...payload,
          stateKeys: { ...payload.stateKeys, result: 'swarm:{swarm_1}:result:job_1' },
          resultTtl: 5_000,
        },
        { cogitator, publisher }
      )
    );

    expect(calls).toEqual([
      ['set', 'swarm:{swarm_1}:result:job_1', result, 'PX', 5_000],
      ['publish', 'swarm:swarm_1:results', result],
    ]);
  });

  it('publishes a success of any attempt', async () => {
    const publish = vi.fn().mockResolvedValue(1);
    await processSwarmAgentJob(payload, {
      cogitator,
      publisher: { publish },
      isFinalAttempt: false,
    });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('publishes a failure only on the final attempt and rethrows it', async () => {
    answer = () => Promise.reject(new Error('model down'));
    const publish = vi.fn().mockResolvedValue(1);
    const attempt = (isFinalAttempt?: boolean) =>
      processSwarmAgentJob(payload, { cogitator, publisher: { publish }, isFinalAttempt });

    await expect(attempt(false)).rejects.toThrow('model down');
    expect(publish).not.toHaveBeenCalled();

    await expect(attempt()).rejects.toThrow('model down');
    expect(JSON.parse(publish.mock.calls[0][1] as string)).toMatchObject({
      jobId: 'job_1',
      error: 'model down',
    });
  });
});

describe('processSwarmJob', () => {
  const agents = [agentConfig({ name: 'a' }), agentConfig({ name: 'b' })];
  const coordinator = agentConfig({ name: 'lead' });
  const run = (swarmConfig: SerializedSwarm, input = 'go') =>
    processSwarmJob({ type: 'swarm', jobId: 'j', swarmConfig, input }, { cogitator });

  it.each<[Omit<SerializedSwarm, 'agents'>, object]>([
    [
      { topology: 'sequential' },
      { strategy: 'pipeline', pipeline: { stages: [{ name: 'a' }, { name: 'b' }] } },
    ],
    [
      { topology: 'hierarchical', coordinator },
      {
        strategy: 'hierarchical',
        supervisor: { name: 'lead' },
        workers: [{ name: 'a' }, { name: 'b' }],
      },
    ],
    [
      { topology: 'debate', maxRounds: 2, coordinator },
      { strategy: 'debate', moderator: { name: 'lead' }, debate: { rounds: 2 } },
    ],
    [{ topology: 'debate' }, { debate: { rounds: 3 } }],
    [
      { topology: 'voting' },
      {
        strategy: 'consensus',
        consensus: {
          threshold: 0.5,
          maxRounds: 3,
          resolution: 'majority',
          onNoConsensus: 'escalate',
        },
      },
    ],
    [
      { topology: 'voting', consensusThreshold: 0.8, coordinator },
      {
        supervisor: { name: 'lead' },
        consensus: { threshold: 0.8, onNoConsensus: 'supervisor-decides' },
      },
    ],
  ])('translates %j', (serialized, expected) => {
    expect(buildSwarmConfig({ ...serialized, agents }, { cogitator })).toMatchObject(expected);
  });

  it.each<[SerializedSwarm, string]>([
    [{ topology: 'hierarchical', agents }, 'requires a coordinator'],
    [{ topology: 'collaborative', agents: [] }, 'requires at least one agent'],
  ])('refuses %j', (serialized, message) => {
    expect(() => buildSwarmConfig(serialized, { cogitator })).toThrow(message);
  });

  it('runs a sequential swarm end to end and adds up what it used', async () => {
    const result = await run({ topology: 'sequential', agents });

    expect(agentsRun()).toEqual(['a', 'b']);
    expect(runs[1].options.input).toContain('a on go');
    expect(result).toMatchObject({ type: 'swarm', rounds: 1 });
    expect(result.agentOutputs.map((one) => one.agent)).toEqual(['a', 'b']);
    expect(result.output).toBe(result.agentOutputs[1].output);
    expect(result.usage).toEqual({
      totalTokens: 10,
      cost: 0.5,
      runs: 2,
      byAgent: {
        a: { tokens: 5, cost: 0.25, runs: 1 },
        b: { tokens: 5, cost: 0.25, runs: 1 },
      },
    });
  });

  it('counts the rounds of a debate', async () => {
    const result = await run({ topology: 'debate', agents, maxRounds: 2 });
    expect(result.rounds).toBe(2);
    expect(agentsRun().filter((name) => name === 'a')).toHaveLength(2);
  });

  it('counts the rounds a vote took to agree', async () => {
    answer = ({ name }) => (name === 'a' || runs.length > 2 ? 'VOTE: ship' : 'VOTE: wait');
    const vote = { topology: 'voting' as const, agents, consensusThreshold: 1 };
    const result = await run({ ...vote, maxRounds: 5 });
    expect(result.rounds).toBe(2);
    expect(agentsRun()).toHaveLength(4);
  });

  it('has every agent contribute in every round, each building on the others', async () => {
    answer = (agent, options) => `${agent.name}#${(options.input.match(/\[/g) ?? []).length}`;
    const team = ['researcher', 'writer', 'editor'];
    const result = await run(
      {
        topology: 'collaborative',
        agents: team.map((name) => agentConfig({ name })),
        maxRounds: 2,
      },
      'Write about tides'
    );

    expect(agentsRun()).toEqual([...team, ...team]);
    const { input } = runs[5].options;
    expect(input).toContain('Write about tides');
    expect(input).toContain('[researcher, round 1]\nresearcher#0');
    expect(input).toContain('[writer, round 2]\nwriter#4');
    const last = runs.map((run) => run.options.input.includes('write the complete answer'));
    expect(last).toEqual([false, false, false, false, false, true]);
    expect(result.rounds).toBe(2);
    expect(result.output).toBe('editor#5');
    expect(result.agentOutputs.map((one) => one.agent)).toEqual(agentsRun());
  });

  it('ends with the coordinator combining the contributions', async () => {
    answer = (agent) => `${agent.name} says`;
    const result = await run({ topology: 'collaborative', agents, coordinator, maxRounds: 1 });

    expect(agentsRun()).toEqual(['a', 'b', 'lead']);
    expect(runs[1].options.input).toContain('write the complete answer');
    expect(runs[2].options.input).toContain('You lead a collaboration of a, b');
    expect(runs[2].options.input).toContain('b says');
    expect(result.output).toBe('lead says');
  });
});

describe('processWorkflowJob', () => {
  const agent = (id: string, name = id, config: object = {}): SerializedWorkflowNode => ({
    id,
    type: 'agent',
    config: { agentConfig: agentConfig({ name }), prompt: 'x', ...config },
  });
  const transform = (id: string, config: Record<string, unknown>): SerializedWorkflowNode => ({
    id,
    type: 'transform',
    config,
  });
  const template = (id: string, text: string) =>
    transform(id, { transform: 'template', template: text });
  const fan: SerializedWorkflowNode = { id: 'fan', type: 'parallel', config: {} };
  /** `'a > b'` is an edge, `'a > b : true'` one a condition takes */
  const edges = (...drawn: string[]): SerializedWorkflowEdge[] =>
    drawn.map((edge) => {
      const [from, to, condition] = edge.split(/ [>:] /);
      return { from, to, ...(condition && { condition }) };
    });
  const graph = (
    nodes: SerializedWorkflowNode[],
    lines: SerializedWorkflowEdge[] = []
  ): SerializedWorkflow => ({ id: 'wf', name: 'test', nodes, edges: lines });
  const job = (
    workflowConfig: SerializedWorkflow,
    input: Record<string, unknown> = {},
    overrides: Partial<WorkflowJobPayload> = {}
  ): WorkflowJobPayload => ({
    type: 'workflow',
    jobId: 'j',
    runId: 'r',
    input,
    workflowConfig,
    ...overrides,
  });
  const run = (
    payload: WorkflowJobPayload,
    runtime: WorkerRuntime = {},
    execution: JobExecutionOptions = {}
  ) => processWorkflowJob(payload, { cogitator, ...runtime }, execution);
  /** Answers once its run is aborted, or right away when another agent asks */
  const whenAborted = (options: RunOptions) =>
    new Promise<string>((resolve) => {
      options.signal?.addEventListener('abort', () => resolve('aborted'));
    });

  it('runs agent and transform nodes in order with templated prompts', async () => {
    const result = await run(
      job(
        graph(
          [
            agent('write', 'writer', {
              prompt: 'About {{topic.name}}, {{topic}}{{gone.at}}',
              outputKey: 'draft',
            }),
            transform('shout', { transform: 'uppercase' }),
          ],
          edges('write > shout')
        ),
        { topic: { name: 'rust' } }
      )
    );

    const draft = 'writer on About rust, {"name":"rust"}';
    expect(result.output).toEqual({
      topic: { name: 'rust' },
      draft,
      shout: draft.toUpperCase(),
    });
    expect(result.nodeResults).toEqual({ write: draft, shout: draft.toUpperCase() });
  });

  it('shows an agent without a prompt the state, not the bookkeeping of the run', async () => {
    await run(
      job(graph([template('a', 'A'), agent('b', 'b', { prompt: undefined })], edges('a > b')), {
        topic: 'rust',
      })
    );
    expect(JSON.parse(runs[0].options.input)).toEqual({ topic: 'rust', a: 'A' });
  });

  it.each<[string, unknown, unknown]>([
    ['uppercase', 'aB', 'AB'],
    ['lowercase', 'aB', 'ab'],
    ['trim', ' a ', 'a'],
    ['trim', 5, '5'],
    ['trim', null, ''],
    ['json-parse', '{"a":[1]}', { a: [1] }],
    ['json-parse', { a: 1 }, { a: 1 }],
    ['json-stringify', { a: 1 }, '{"a":1}'],
  ])('%s turns %j into %j', async (kind, value, expected) => {
    const node = transform('t', { transform: kind, inputKey: 'in.value', outputKey: 'out' });
    const result = await run(job(graph([node]), { in: { value } }));
    expect(result.output.out).toEqual(expected);
  });

  it('fails on text that is not JSON', async () => {
    const node = transform('t', { transform: 'json-parse', inputKey: 'text' });
    await expect(run(job(graph([node]), { text: '{' }))).rejects.toThrow('invalid JSON');
  });

  it.each<[string, unknown, unknown, boolean]>([
    ['exists', 0, undefined, true],
    ['exists', null, undefined, false],
    ['equals', 5, 5, true],
    ['equals', '5', 5, false],
    ['not-equals', '5', 5, true],
    ['not-equals', 5, 5, false],
    ['contains', 'a story', 'story', true],
    ['contains', 'room 42', 42, true],
    ['contains', ['a', 'b'], 'b', true],
    ['contains', ['ab'], 'b', false],
    ['contains', { b: 1 }, 'b', false],
    ['gt', 6, 5, true],
    ['gt', 5, 5, false],
    ['gt', '6', 5, false],
    ['lt', 4, 5, true],
    ['lt', 5, 5, false],
    ['lt', 4, '5', false],
  ])('takes the branch of a condition: %s %j %j', async (operator, key, value, passed) => {
    const result = await run(
      job(
        graph(
          [
            { id: 'check', type: 'condition', config: { key: 'key', operator, value } },
            template('yes', ' yes '),
            transform('after-yes', { transform: 'uppercase' }),
            template('no', ' no '),
            transform('join', { transform: 'trim' }),
          ],
          edges(
            'check > yes : true',
            'check > no : false',
            'yes > after-yes',
            'yes > join',
            'no > join'
          )
        ),
        { key }
      )
    );

    const skipped = { skipped: true };
    expect(result.nodeResults).toEqual({
      check: passed,
      yes: passed ? ' yes ' : skipped,
      'after-yes': passed ? ' YES ' : skipped,
      no: passed ? skipped : ' no ',
      join: passed ? 'yes' : 'no',
    });
  });

  it('starts a graph of many roots at all of them', async () => {
    const result = await run(
      job(
        graph(
          [
            template('a', 'A {{name}}'),
            template('b', 'B {{name}}'),
            template('join', '{{a}}+{{b}}'),
          ],
          edges('a > join', 'b > join')
        ),
        { name: 'ada' }
      )
    );
    expect(result.output).toEqual({ name: 'ada', a: 'A ada', b: 'B ada', join: 'A ada+B ada' });
    expect(Object.keys(result.nodeResults).sort()).toEqual(['a', 'b', 'join']);
  });

  it('runs every branch of a wide fan-out at once and joins them', async () => {
    const branches = ['a', 'b', 'c', 'd', 'e', 'f'];
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => (release = resolve));
    answer = async ({ name }) => {
      if (runs.length === branches.length) release();
      await allStarted;
      return name;
    };
    const result = await run(
      job(
        graph(
          [fan, ...branches.map((name) => agent(name)), template('join', '{{a}}+{{f}}')],
          edges(...branches.flatMap((name) => [`fan > ${name}`, `${name} > join`]))
        )
      )
    );
    expect(result.output.join).toBe('a+f');
    expect(result.usage).toEqual({
      inputTokens: 18,
      outputTokens: 12,
      totalTokens: 30,
      cost: 1.5,
      runs: 6,
    });
  });

  it('runs a long chain to its end', async () => {
    const ids = Array.from({ length: 120 }, (_, at) => `n${at}`);
    const nodes = ids.map((id, at) =>
      transform(id, { transform: 'trim', ...(at === 0 && { inputKey: 'text' }) })
    );
    const chain = edges(...ids.slice(1).map((id, at) => `${ids[at]} > ${id}`));
    expect((await run(job(graph(nodes, chain), { text: ' x ' }))).output.n119).toBe('x');
  });

  describe('with checkpoints', () => {
    let checkpoints: InMemoryCheckpointStore;
    beforeEach(() => {
      checkpoints = new InMemoryCheckpointStore();
    });
    const reviewerFails: Answer = (agent, options) => {
      if (agent.name === 'reviewer') throw new Error('provider down');
      return `${agent.name} on ${options.input}`;
    };
    const twoAgents = graph(
      [
        agent('a', 'writer', { prompt: '{{secret}}', outputKey: 'seen' }),
        agent('b', 'reviewer', { prompt: 'Review {{seen}}' }),
      ],
      edges('a > b')
    );

    it('goes on from its checkpoint when a retried job runs again, and lets it go once done', async () => {
      const works = answer;
      answer = reviewerFails;
      const retried = job(
        graph(
          [
            agent('write', 'writer', { prompt: 'Write about {{topic}}', outputKey: 'draft' }),
            { id: 'check', type: 'condition', config: { key: 'draft', operator: 'exists' } },
            agent('review', 'reviewer', { prompt: 'Review {{draft}}' }),
            template('skip', 'none'),
          ],
          edges('write > check', 'check > review : true', 'check > skip : false')
        ),
        { topic: 'rust' }
      );

      await expect(run(retried, { checkpoints }, { willRetry: () => true })).rejects.toThrow(
        'provider down'
      );
      const kept = await checkpoints.list('test');
      expect(kept.map((one) => one.id)).toEqual([workflowCheckpointId(retried)]);
      expect(kept[0].completedNodes).toEqual(['write', 'check']);

      answer = works;
      const result = await run(retried, { checkpoints }, { willRetry: () => false });

      expect(agentsRun()).toEqual(['writer', 'reviewer', 'reviewer']);
      expect(result.output).toEqual({
        topic: 'rust',
        draft: 'writer on Write about rust',
        review: 'reviewer on Review writer on Write about rust',
      });
      expect(result.nodeResults.skip).toEqual({ skipped: true });
      expect(result.usage).toMatchObject({ totalTokens: 10, runs: 2 });
      expect(await checkpoints.list('test')).toEqual([]);
    });

    it('lets its checkpoint go when its last attempt fails', async () => {
      answer = reviewerFails;
      await expect(
        run(job(twoAgents), { checkpoints }, { willRetry: () => false })
      ).rejects.toThrow('provider down');
      expect(await checkpoints.list('test')).toEqual([]);
    });

    it('never resumes a job from the checkpoint of another job with the same runId', async () => {
      const works = answer;
      answer = reviewerFails;
      await expect(
        run(
          job(twoAgents, { secret: 'A-SECRET' }, { jobId: 'one' }),
          { checkpoints },
          { willRetry: () => true }
        )
      ).rejects.toThrow('provider down');
      answer = works;
      const other = await run(job(twoAgents, { secret: 'B-secret' }, { jobId: 'two' }), {
        checkpoints,
      });

      expect(other.output).toMatchObject({ secret: 'B-secret', seen: 'writer on B-secret' });
      expect(await checkpoints.list('test')).toHaveLength(1);
    });

    it('aborts the agent runs next to a failing node and fails once they settled', async () => {
      let slowSettled = false;
      answer = async ({ name }, options) => {
        if (name === 'bad') throw new Error('bad node');
        await whenAborted(options);
        await new Promise((resolve) => setTimeout(resolve, 5));
        slowSettled = true;
        return 'slow';
      };
      await expect(
        run(job(graph([fan, agent('bad'), agent('slow')], edges('fan > bad', 'fan > slow'))), {
          checkpoints,
        })
      ).rejects.toThrow('bad node');
      expect(slowSettled).toBe(true);
    });

    it('aborts the agent runs in flight when a checkpoint cannot be saved', async () => {
      const save = checkpoints.save.bind(checkpoints);
      let saves = 0;
      checkpoints.save = async (checkpoint) => {
        if (++saves > 1) throw new Error('redis down');
        await save(checkpoint);
      };
      answer = ({ name }, options) => (name === 'slow' ? whenAborted(options) : name);

      await expect(
        run(job(graph([fan, agent('fast'), agent('slow')], edges('fan > fast', 'fan > slow'))), {
          checkpoints,
        })
      ).rejects.toThrow('redis down');
      expect(runs[1].options.signal?.aborted).toBe(true);
    });

    it('reports a node that ran with no output as run after a resume from a JSON store', async () => {
      const save = checkpoints.save.bind(checkpoints);
      checkpoints.save = async (checkpoint) => {
        await save(JSON.parse(JSON.stringify(checkpoint)) as typeof checkpoint);
      };
      const works = answer;
      answer = reviewerFails;
      const payload = job(
        graph(
          [
            transform('parse', { transform: 'json-parse', inputKey: 'none' }),
            agent('b', 'reviewer'),
          ],
          edges('parse > b')
        )
      );
      await expect(run(payload, { checkpoints }, { willRetry: () => true })).rejects.toThrow(
        'provider down'
      );
      answer = works;
      const result = await run(payload, { checkpoints });

      expect(result.nodeResults).toEqual({ parse: undefined, b: 'reviewer on x' });
    });

    it('finishes a run whose checkpoint cannot be deleted at its end', async () => {
      checkpoints.delete = () => Promise.reject(new Error('redis down'));
      expect((await run(job(graph([agent('a')])), { checkpoints })).output).toEqual({
        a: 'a on x',
      });
    });
  });

  it('refuses input keys under the prefix the run keeps for itself', async () => {
    await expect(
      run(
        job(graph([template('a', 'x')]), {
          '__cogitator:usage:x': { totalTokens: -5000, cost: -12.5, runs: -1 },
        })
      )
    ).rejects.toThrow("input key '__cogitator:usage:x'");
  });

  const check: SerializedWorkflowNode = {
    id: 'c',
    type: 'condition',
    config: { key: 'x', operator: 'exists' },
  };
  it.each<[string, SerializedWorkflow, string]>([
    ['a cycle', graph([template('a', ''), template('b', '')], edges('a > b', 'b > a')), 'a cycle'],
    ['two nodes with one id', graph([fan, fan]), "Duplicate workflow node id 'fan'"],
    ['an edge from nowhere', graph([fan], edges('x > fan')), "unknown node 'x'"],
    ['an edge to nowhere', graph([fan], edges('fan > y')), "unknown node 'y'"],
    [
      'an unknown transform',
      graph([transform('a', { transform: 'explode' })]),
      "Invalid config for transform node 'a'",
    ],
    [
      'a template node without a template',
      graph([transform('a', { transform: 'template' })]),
      'has no template',
    ],
    [
      'a condition it cannot check',
      graph([{ ...check, config: { key: '', operator: 'exists' } }]),
      "Invalid config for condition node 'c'",
    ],
    [
      'an agent node without an agent',
      graph([{ id: 'a', type: 'agent', config: {} }]),
      "Invalid config for agent node 'a'",
    ],
    [
      'an unlabelled edge of a condition',
      graph([check, fan], edges('c > fan')),
      "must set condition to 'true' or 'false'",
    ],
    [
      'a label on any other edge',
      graph([fan, check], edges('fan > c : true')),
      "'fan' is not a condition node",
    ],
    [
      'an output key of the run itself',
      graph([transform('a', { transform: 'trim', outputKey: '__cogitator:done:b' })]),
      "Output key '__cogitator:done:b'",
    ],
    [
      'an agent output key of the run itself',
      graph([agent('a', 'a', { outputKey: '__cogitator:usage:b' })]),
      "Output key '__cogitator:usage:b'",
    ],
    [
      'a node id of the run itself',
      graph([{ ...fan, id: '__cogitator:start' }]),
      "node id '__cogitator:start'",
    ],
  ])('refuses %s before running anything', async (_name, workflow, message) => {
    await expect(run(job(workflow))).rejects.toThrow(message);
    expect(runs).toEqual([]);
  });
});
