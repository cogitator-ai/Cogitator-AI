import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import type {
  AgentConfig,
  AgentWireRunResult,
  ChatRequest,
  ChatStreamChunk,
  Handoff,
  LLMBackend,
  Agent as IAgent,
  RunResult,
} from '@cogitator-ai/types';
import { Agent } from '../agent';
import { Cogitator } from '../cogitator';
import { tool } from '../tool';
import { defineSkill } from '../skill';
import { getLogger } from '../logger';
import { LocalWorkspace } from '../workspace/local-workspace';
import {
  AGENT_CONFIG_WIRE_FIELDS,
  AgentWireError,
  fromAgentWire,
  fromAgentWireRunResult,
  toAgentWire,
  toAgentWireRunResult,
} from '../agent-wire';

const search = tool({
  name: 'search',
  description: 'Search the web',
  parameters: z.object({ query: z.string() }),
  execute: async ({ query }) => ({ hits: [query] }),
});
const cite = tool({
  name: 'cite',
  description: 'Format a citation',
  parameters: z.object({ url: z.string() }),
  execute: async ({ url }) => `[${url}]`,
});
const refund = tool({
  name: 'refund',
  description: 'Refund an order',
  parameters: z.object({ order: z.string() }),
  execute: async ({ order }) => ({ refunded: order }),
});

const Verdict = z.object({ verdict: z.enum(['run', 'hold']), reason: z.string() });

function recordingBackend(provider: string) {
  const models: string[] = [];
  const backend: LLMBackend = {
    provider,
    chat: vi.fn(async (request: ChatRequest) => {
      models.push(request.model);
      return {
        id: 'r',
        content: 'ok',
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    }),
    chatStream: vi.fn(async function* (): AsyncGenerator<ChatStreamChunk> {
      yield { id: 's', delta: {}, finishReason: 'stop' };
    }),
  };
  return { backend, models };
}

const router = new Cogitator({
  llm: { backends: { openrouter: recordingBackend('openrouter').backend } },
});
const runtime = { cogitator: router, tools: [search, cite, refund] };

function sendAndReceive(agent: IAgent): Agent {
  return fromAgentWire(JSON.parse(JSON.stringify(toAgentWire(agent))), runtime);
}

function handoffShape(entries: AgentConfig['handoffs']) {
  return entries?.map((entry: IAgent | Handoff) =>
    'agent' in entry
      ? { agent: entry.agent.name, toolName: entry.toolName, description: entry.description }
      : { agent: entry.name }
  );
}

/**
 * The part of a config field that must survive the trip. Fields compare as they are unless they
 * travel in another form (tools as schemas, Zod as JSON Schema, handoffs as names).
 */
function project(key: keyof AgentConfig, config: AgentConfig): unknown {
  switch (key) {
    case 'tools':
      return config.tools?.map((t) => t.toJSON());
    case 'skills':
      return AGENT_CONFIG_WIRE_FIELDS.skills;
    case 'middleware':
      return AGENT_CONFIG_WIRE_FIELDS.middleware;
    case 'workspace':
      return AGENT_CONFIG_WIRE_FIELDS.workspace;
    case 'permissions':
      return AGENT_CONFIG_WIRE_FIELDS.permissions;
    case 'budget':
      return AGENT_CONFIG_WIRE_FIELDS.budget;
    case 'subagents':
      return AGENT_CONFIG_WIRE_FIELDS.subagents;
    case 'durable':
      return AGENT_CONFIG_WIRE_FIELDS.durable;
    case 'checkpoints':
      return AGENT_CONFIG_WIRE_FIELDS.checkpoints;
    case 'responseFormat': {
      const format = config.responseFormat;
      return format?.type === 'json_schema'
        ? z.toJSONSchema(format.schema, { unrepresentable: 'any' })
        : format;
    }
    case 'handoffs':
      return handoffShape(config.handoffs);
    default:
      return config[key];
  }
}

describe('agent wire format', () => {
  it('warns that middleware stays behind', () => {
    const warn = vi.spyOn(getLogger(), 'warn');
    const guarded = new Agent({
      name: 'guarded',
      model: 'openai/gpt-6-luna',
      instructions: 'Help.',
      middleware: [{ name: 'guard', beforeRun: () => undefined }],
    });

    const wire = toAgentWire(guarded);

    expect(JSON.stringify(wire)).not.toContain('guard"');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('does not carry middleware'), {
      agent: 'guarded',
      middleware: ['guard'],
    });
    warn.mockRestore();
  });

  it('carries every AgentConfig field', () => {
    const escalation = new Agent({
      name: 'escalation',
      model: 'anthropic/claude-sonnet-5-5',
      instructions: 'You escalate.',
      tools: [refund],
    });
    const full: Required<AgentConfig> = {
      id: 'agent_chief',
      name: 'chief',
      description: 'Decides what runs',
      provider: 'openrouter',
      model: 'openai/gpt-6-luna',
      fallbackModels: [
        'anthropic/claude-sonnet-5-5',
        { model: 'deepseek/deepseek-v4-pro', provider: 'openrouter' },
      ],
      instructions: 'Decide whether the pitch runs.',
      tools: [search],
      skills: [
        defineSkill({
          name: 'citations',
          version: '1.0.0',
          description: 'Cites sources',
          tools: [cite],
          instructions: 'Cite every source.',
        }),
      ],
      temperature: 0.2,
      topP: 0.9,
      maxTokens: 2048,
      stopSequences: ['END'],
      responseFormat: { type: 'json_schema', schema: Verdict },
      reasoning: { effort: 'medium', summary: true },
      handoffs: [{ agent: escalation, toolName: 'escalate', description: 'When unsure' }],
      maxIterations: 7,
      onIterationLimit: 'stop',
      timeout: 600000,
      completionWindow: '8h',
      timeouts: { stepMs: 30000, chunkMs: 5000, toolMs: 60000 },
      todos: true,
      deferredTools: ['cite'],
      middleware: [{ name: 'audit', afterModel: () => undefined }],
      workspace: new LocalWorkspace({ root: join(tmpdir(), 'wire-workspace'), create: false }),
      permissions: { mode: 'bypassPermissions', allow: ['Bash'] },
      budget: { maxCostUsd: 1000 },
      subagents: ['reviewer'],
      durable: true,
      checkpoints: { exclude: ['dist/**'] },
    };
    const original = new Agent(full);

    const received = sendAndReceive(original);

    expect(Object.keys(AGENT_CONFIG_WIRE_FIELDS).sort()).toEqual(Object.keys(full).sort());
    for (const key of Object.keys(full) as (keyof AgentConfig)[]) {
      expect(project(key, received.config), `AgentConfig.${key}`).toEqual(
        project(key, original.config)
      );
    }
    expect(received.id).toBe('agent_chief');
    expect(received.instructions).toContain('Cite every source.');
    expect(received.config.permissions).toBeUndefined();
    expect(received.config.budget).toBeUndefined();
    expect(received.config.subagents).toBeUndefined();
    expect(received.config.durable).toBeUndefined();
    expect(received.config.checkpoints).toBeUndefined();
  });

  it('carries the agents a handoff reaches, cycles included', () => {
    const billing = new Agent({
      name: 'billing',
      model: 'openai/gpt-6.1-sol',
      instructions: 'You are billing.',
      tools: [refund],
      handoffs: [],
    });
    const triage = new Agent({
      name: 'triage',
      model: 'openai/gpt-6.1-sol',
      instructions: 'You are triage.',
      handoffs: [billing],
    });
    billing.config.handoffs!.push({ agent: triage, toolName: 'back_to_triage' });

    const received = sendAndReceive(triage);
    const [toBilling] = received.config.handoffs ?? [];
    const billingAgent = toBilling as IAgent;
    const [back] = billingAgent.config.handoffs ?? [];

    expect(billingAgent.name).toBe('billing');
    expect(billingAgent.tools.map((t) => t.name)).toEqual(['refund']);
    expect((back as Handoff).agent).toBe(received);
    expect((back as Handoff).toolName).toBe('back_to_triage');
  });

  it('refuses two different handoff agents with one name', () => {
    const a = new Agent({ name: 'twin', model: 'openai/x', instructions: 'a' });
    const b = new Agent({ name: 'twin', model: 'openai/y', instructions: 'b' });
    const entry = new Agent({
      name: 'entry',
      model: 'openai/z',
      instructions: 'e',
      handoffs: [a, b],
    });

    expect(() => toAgentWire(entry)).toThrow(AgentWireError);
  });

  it('runs an agent with an explicit provider on the same route as in-process', async () => {
    const { backend: openrouter, models } = recordingBackend('openrouter');
    const cogitator = new Cogitator({ llm: { backends: { openrouter } } });
    const agent = new Agent({
      name: 'routed',
      model: 'openai/gpt-6.1-sol',
      provider: 'openrouter',
      instructions: 'x',
    });

    await cogitator.run(agent, { input: 'hi' });
    await cogitator.run(fromAgentWire(toAgentWire(agent), { cogitator }), { input: 'hi' });

    expect(models).toEqual(['openai/gpt-6.1-sol', 'openai/gpt-6.1-sol']);
  });

  it('uses resolveModel for an agent without a model', () => {
    const agent = new Agent({ name: 'default', instructions: 'x' });

    expect(() => toAgentWire(agent)).toThrow(/has no model/);
    expect(toAgentWire(agent, { resolveModel: () => 'openai/gpt-6.1-sol' }).model).toBe(
      'openai/gpt-6.1-sol'
    );
  });

  it('refuses unknown fields instead of dropping them', () => {
    const wire = { ...toAgentWire(new Agent({ name: 'a', model: 'openai/x', instructions: 'i' })) };

    expect(() => fromAgentWire({ ...wire, temperatur: 0.1 }, runtime)).toThrow(/temperatur/);
  });

  it('names the tools the receiving side lacks', () => {
    const wire = toAgentWire(
      new Agent({ name: 'a', model: 'openai/x', instructions: 'i', tools: [search, refund] })
    );

    expect(() => fromAgentWire(wire, { cogitator: router, tools: [search] })).toThrow(
      'not registered here: refund'
    );
  });

  it('refuses a provider the receiving side cannot route to', () => {
    const wire = { name: 'a', instructions: 'i', model: 'llama-4', provider: 'nowhere', tools: [] };

    expect(() => fromAgentWire(wire, runtime)).toThrow('"nowhere"');
  });

  it.each([
    [
      'an agent filed under another name',
      { handoffAgents: { billing: { name: 'sales', instructions: 'i', model: 'm', tools: [] } } },
      'handoffAgents.billing holds an agent named "sales"',
    ],
    [
      'a second entry agent',
      { handoffAgents: { a: { name: 'a', instructions: 'other', model: 'm', tools: [] } } },
      'repeats the entry agent "a"',
    ],
    [
      'a handoff to an agent it does not carry',
      { handoffs: [{ agent: 'ghost' }] },
      '"a" hands over to "ghost"',
    ],
  ])('refuses %s', (_name, extra, message) => {
    const wire = { name: 'a', instructions: 'i', model: 'openai/x', tools: [], ...extra };

    expect(() => fromAgentWire(wire, runtime)).toThrow(message);
  });

  it('carries the agents behind the agents it hands over to', () => {
    const last = new Agent({ name: 'last', model: 'openai/x', instructions: 'l' });
    const middle = new Agent({
      name: 'middle',
      model: 'openai/x',
      instructions: 'm',
      handoffs: [{ agent: last, description: 'When stuck' }],
    });
    const entry = new Agent({
      name: 'entry',
      model: 'openai/x',
      instructions: 'e',
      handoffs: [middle],
    });

    const [received] = sendAndReceive(entry).config.handoffs ?? [];
    const [next] = (received as IAgent).config.handoffs ?? [];

    expect((next as Handoff).agent.instructions).toBe('l');
    expect((next as Handoff).description).toBe('When stuck');
    expect((next as Handoff).toolName).toBeUndefined();
  });

  it('gives each call of a run its own output, and takes no arguments that are not an object', () => {
    const result: RunResult = {
      output: 'done',
      runId: 'run_1',
      agentId: 'agent_1',
      threadId: 'thread_1',
      structuredError: 'verdict is missing',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0, duration: 1 },
      handoffs: [{ from: 'a', to: 'b' }],
      toolCalls: [
        { id: 'c1', name: 'search', arguments: { query: 'q' } },
        { id: 'c2', name: 'cite', arguments: { url: 'u' } },
        { id: 'c3', name: 'look', arguments: {} },
        { id: 'c4', name: 'lost', arguments: {} },
      ],
      messages: [
        { role: 'tool', toolCallId: 'c2', name: 'cite', content: '[u]' },
        { role: 'tool', toolCallId: 'c1', name: 'search', content: '{"hits":1}' },
        { role: 'tool', toolCallId: 'c3', name: 'look', content: [{ type: 'text', text: 'seen' }] },
      ],
      trace: { traceId: 't', spans: [] },
    };

    const wire = JSON.parse(JSON.stringify(toAgentWireRunResult(result))) as AgentWireRunResult;

    expect(wire.toolCalls.map((call) => call.output)).toEqual([
      { hits: 1 },
      '[u]',
      [{ type: 'text', text: 'seen' }],
      undefined,
    ]);
    expect(fromAgentWireRunResult(wire, { agentId: 'agent_1' })).toMatchObject({
      structuredError: 'verdict is missing',
      handoffs: [{ from: 'a', to: 'b' }],
    });
    const odd = ['text', null, ['a']].map((input, i) => ({
      id: `o${i}`,
      name: 'odd',
      input,
      output: null,
    }));
    expect(
      fromAgentWireRunResult({ ...wire, toolCalls: odd }, { agentId: 'agent_1' }).toolCalls.map(
        (call) => call.arguments
      )
    ).toEqual([{}, {}, {}]);
  });

  it('keeps the questions a paused run waits on, and joins the trace it is given', () => {
    const question = {
      id: 'q1',
      kind: 'input' as const,
      reason: 'choose_size',
      message: 'Which size?',
      toolCallId: 'c1',
    };
    const wire = toAgentWireRunResult({
      output: '',
      runId: 'run_1',
      agentId: 'agent_1',
      threadId: 'thread_1',
      status: 'paused',
      interrupts: [question],
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0, duration: 1 },
      toolCalls: [],
      messages: [],
      trace: { traceId: 't', spans: [] },
    });
    const back = fromAgentWireRunResult(JSON.parse(JSON.stringify(wire)) as AgentWireRunResult, {
      agentId: 'agent_1',
      traceId: 'trace_of_caller',
    });

    expect(back.interrupts).toEqual([question]);
    expect(back.trace.traceId).toBe('trace_of_caller');
  });

  it('keeps cost, flags and tool outputs of a run', () => {
    const result: RunResult = {
      output: 'partial answer',
      structured: { verdict: 'hold' },
      structuredError: undefined,
      reasoning: 'thought about it',
      runId: 'run_1',
      agentId: 'agent_1',
      threadId: 'thread_1',
      modelUsed: 'openai/gpt-6.1-sol',
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cost: 0.42,
        duration: 1200,
        reasoningTokens: 30,
        cachedInputTokens: 10,
        cacheWriteTokens: 5,
      },
      truncated: true,
      blocked: 'refusal',
      iterationLimitReached: true,
      handoffs: [{ from: 'a', to: 'b' }],
      finalAgent: 'b',
      toolCalls: [{ id: 'c1', name: 'search', arguments: { query: 'q' } }],
      messages: [
        { role: 'assistant', content: '' },
        { role: 'tool', toolCallId: 'c1', name: 'search', content: '{"hits":["q"]}' },
      ],
      trace: { traceId: 't', spans: [] },
    };

    const wire = JSON.parse(JSON.stringify(toAgentWireRunResult(result)));
    const back = fromAgentWireRunResult(wire, { agentId: 'agent_1' });

    expect(wire.toolCalls).toEqual([
      { id: 'c1', name: 'search', input: { query: 'q' }, output: { hits: ['q'] } },
    ]);
    expect(back.usage).toEqual(result.usage);
    expect(back).toMatchObject({
      output: 'partial answer',
      structured: { verdict: 'hold' },
      reasoning: 'thought about it',
      truncated: true,
      blocked: 'refusal',
      iterationLimitReached: true,
      finalAgent: 'b',
      runId: 'run_1',
      threadId: 'thread_1',
      modelUsed: 'openai/gpt-6.1-sol',
    });
    expect(back.toolCalls).toEqual(result.toolCalls);
  });
});
