import { createMockRunResult, MockLLMBackend } from '@cogitator-ai/test-utils';
import type {
  ChatRequest,
  CogitatorConfig,
  ResumeOptions,
  RoutineDefinition,
  RunHandle,
  RunResult,
  StartOptions,
  TriggerHttpRequest,
  TriggersConfig,
} from '@cogitator-ai/types';
import { Cogitator } from '../../cogitator';
import { Agent } from '../../agent';
import type { experimental_TriggerManager, TriggerRuntime } from '../../triggers/manager';

const runtimes: Cogitator[] = [];

/** Closes the runtimes the tests made, for `afterEach` */
export async function closeRuntimes(): Promise<void> {
  for (const cog of runtimes.splice(0)) await cog.close();
}

/** Keeps a runtime a test made itself, for {@link closeRuntimes} */
export function keepRuntime(cog: Cogitator): Cogitator {
  runtimes.push(cog);
  return cog;
}

export function worker(): Agent {
  return new Agent({ name: 'worker', model: 'mock/m', instructions: 'You work.' });
}

/** A runtime on a mock backend with `experimental_triggers`, the agent `worker` among its agents */
export function runtime(
  triggers: Omit<TriggersConfig, 'agents'> & { agents?: TriggersConfig['agents'] },
  backend = new MockLLMBackend().setResponses([{ content: 'done' }]),
  config: Partial<CogitatorConfig> = {}
): { cog: Cogitator; manager: experimental_TriggerManager; backend: MockLLMBackend } {
  const cog = keepRuntime(
    new Cogitator({
      llm: { backends: { mock: backend }, retry: false },
      memory: { adapter: 'memory' },
      ...config,
      experimental_triggers: { agents: { worker: worker() }, pollInterval: 20, ...triggers },
    })
  );
  return { cog, manager: cog.experimental_triggers!, backend };
}

export function routine(extra: Partial<RoutineDefinition> = {}): RoutineDefinition {
  return {
    id: 'digest',
    prompt: 'Summarize what came in.',
    target: { agent: 'worker' },
    ...extra,
  };
}

export function request(body: unknown, headers: Record<string, string> = {}): TriggerHttpRequest {
  const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
  return { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, rawBody };
}

export function lastUserText(call: ChatRequest | undefined): string {
  const users = (call?.messages ?? []).filter((message) => message.role === 'user');
  const last = users[users.length - 1];
  return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content);
}

/** A runtime that hands out runs a test drives itself */
export function fakeRuntime(extra: Partial<TriggerRuntime> = {}) {
  const resumed: { threadId: string; runId: string; options: ResumeOptions; settle: Settle }[] = [];
  const started: { options: StartOptions; settle: Settle; aborted: () => boolean }[] = [];
  const runtime: TriggerRuntime = {
    durable: false,
    start: (_agent, options) => {
      const run = pending();
      let aborted = false;
      started.push({ options, settle: run.settle, aborted: () => aborted });
      return handleOf(run.promise, () => {
        aborted = true;
        run.settle.fail(new Error('aborted'));
      });
    },
    resume: async (_agent, threadId, runId, options) => {
      const run = pending();
      options.signal?.addEventListener('abort', () => run.settle.fail(new Error('aborted')));
      resumed.push({ threadId, runId, options, settle: run.settle });
      return { result: run.promise };
    },
    notify: async () => undefined,
    ...extra,
  };
  return { runtime, resumed, started };
}

export interface Settle {
  ok(output: string, status?: RunResult['status']): void;
  fail(error: Error): void;
}

export function pending(): { promise: Promise<RunResult>; settle: Settle } {
  let settle!: Settle;
  const promise = new Promise<RunResult>((resolve, reject) => {
    settle = {
      ok: (output, status) => resolve(createMockRunResult(output, status ? { status } : {})),
      fail: reject,
    };
  });
  return { promise, settle };
}

export function handleOf(result: Promise<RunResult>, abort: () => void): RunHandle {
  return {
    result,
    steer: () => false,
    followUp: () => false,
    inject: () => false,
    queued: [],
    refused: [],
    abort: () => {
      abort();
      return [];
    },
  };
}
