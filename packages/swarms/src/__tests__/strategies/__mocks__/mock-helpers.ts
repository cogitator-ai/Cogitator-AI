import { nanoid } from 'nanoid';
import { vi } from 'vitest';
import type { Cogitator } from '@cogitator-ai/core';
import type {
  RunOptions,
  RunResult,
  Agent,
  SwarmAgent,
  SwarmAgentMetadata,
} from '@cogitator-ai/types';

export function createMockRunResult(output: string, options?: Partial<RunResult>): RunResult {
  return {
    output,
    runId: options?.runId ?? `run_${nanoid(8)}`,
    agentId: options?.agentId ?? `agent_${nanoid(8)}`,
    threadId: options?.threadId ?? `thread_${nanoid(8)}`,
    usage: options?.usage ?? {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      cost: 0.001,
      duration: 100,
    },
    toolCalls: options?.toolCalls ?? [],
    messages: options?.messages ?? [],
    trace: options?.trace ?? {
      traceId: `trace_${nanoid(12)}`,
      spans: [],
    },
    ...options,
  };
}

export function createMockAgent(
  name: string,
  options?: {
    instructions?: string;
    description?: string;
    model?: string;
  }
): Agent {
  const id = `agent_${nanoid(8)}`;
  const instructions = options?.instructions ?? `You are ${name}`;
  const model = options?.model ?? 'gpt-4o-mini';

  return {
    id,
    name,
    instructions,
    model,
    tools: [],
    config: {
      id,
      name,
      model,
      instructions,
      description: options?.description,
      tools: [],
    },
    clone: () => createMockAgent(name, options),
    serialize: () => ({
      version: '1.0.0',
      id,
      name,
      config: {
        model,
        instructions,
        tools: [],
        description: options?.description,
      },
      metadata: { serializedAt: new Date().toISOString() },
    }),
  };
}

export function createMockSwarmAgent(
  name: string,
  options?: {
    role?: SwarmAgentMetadata['role'];
    expertise?: string[];
    weight?: number;
    instructions?: string;
    description?: string;
  }
): SwarmAgent {
  const agent = createMockAgent(name, {
    instructions: options?.instructions,
    description: options?.description,
  });
  return {
    agent,
    metadata: {
      role: options?.role,
      expertise: options?.expertise,
      weight: options?.weight,
    },
    state: 'idle',
    messageCount: 0,
    tokenCount: 0,
  };
}

export type ResponseGenerator = (
  input: string,
  context?: Record<string, unknown>
) => string | RunResult | Promise<string | RunResult>;

/** A runtime whose agent runs are answered by `answer`, by default at once with `<name> done` */
export function createMockCogitator(
  answer: (
    agent: Agent,
    options: RunOptions
  ) => string | RunResult | Promise<string | RunResult> = (agent) => `${agent.name} done`
) {
  const run = vi.fn(async (agent: Agent, options: RunOptions): Promise<RunResult> => {
    const result = await answer(agent, options);
    return typeof result === 'string' ? createMockRunResult(result) : result;
  });
  const resolveModel = (agent: Agent) => agent.model;
  return { cogitator: { run, resolveModel } as unknown as Cogitator, run };
}

/** An answer that never comes: the run fails once its signal aborts */
export function untilAborted(_agent: Agent, options: RunOptions): Promise<RunResult> {
  return new Promise((_resolve, reject) => {
    options.signal?.addEventListener('abort', () => reject(new Error('run cancelled')));
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
