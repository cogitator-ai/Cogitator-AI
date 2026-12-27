import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type {
  CogitatorConfig,
  DurableRunStore,
  ResumeOptions,
  RunCheckpoint,
} from '@cogitator-ai/types';
import { ErrorCode } from '@cogitator-ai/types';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { agentAsTool } from '../agent-tool';
import { tool } from '../tool';
import { InMemoryDurableRunStore } from '../cogitator/durable-stores';
import { InMemoryRunCheckpointStore } from '../cogitator/run-checkpoints';
import {
  answer,
  callTools,
  deferred,
  scriptedBackend,
  type ScriptedTurn,
} from './helpers/scripted-backend';

const THREAD = 'order';
const approveAll = { defaultDecision: { approved: true } } as const;

function runtime(turns: ScriptedTurn[], config: CogitatorConfig = {}) {
  const { backend, requests } = scriptedBackend(turns);
  const cog = new Cogitator({
    llm: { backends: { mock: backend }, retry: false },
    memory: { adapter: 'memory' },
    ...config,
  });
  return { cog, requests };
}

/** A tool that keeps the arguments of each call */
function recorder(name: string, requiresApproval = false) {
  const calls: unknown[] = [];
  const recorded = tool({
    name,
    description: name,
    parameters: z.object({ n: z.number().optional() }),
    requiresApproval,
    execute: async (args) => {
      calls.push(args);
      return `${name} done`;
    },
  });
  return { calls, tool: recorded };
}

const worker = (tools: Agent['tools'], name = 'worker', maxIterations = 10) =>
  new Agent({ name, model: 'mock/m', instructions: 'Work.', tools, maxIterations });

const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({
  id,
  name,
  arguments: args,
});

describe('a paused run', () => {
  it('is carried on by one of two resumes at once, and by the next once it paused again', async () => {
    const pay = recorder('pay', true);
    const { cog } = runtime([
      callTools([call('c1', 'pay', { n: 1 })]),
      callTools([call('c2', 'pay', { n: 2 })]),
      answer('paid'),
    ]);
    const agent = worker([pay.tool]);
    await cog.run(agent, { input: 'pay', threadId: THREAD });

    const [first, second] = await Promise.allSettled([
      cog.resume(agent, THREAD, approveAll),
      cog.resume(agent, THREAD, approveAll),
    ]);

    expect(first).toMatchObject({ status: 'fulfilled', value: { status: 'paused' } });
    expect(second).toMatchObject({
      status: 'rejected',
      reason: { code: ErrorCode.RUN_NOT_PAUSED },
    });
    expect(pay.calls).toEqual([{ n: 1 }]);
    expect((await cog.resume(agent, THREAD, approveAll)).output).toBe('paid');
    expect(pay.calls).toEqual([{ n: 1 }, { n: 2 }]);
    await cog.close();
  });

  it('is not guessed at when a newer version wrote it to the store', async () => {
    const runCheckpoints = new InMemoryRunCheckpointStore();
    const pay = recorder('pay', true);
    const { cog } = runtime([callTools([call('c1', 'pay')]), answer('paid')], { runCheckpoints });
    const agent = worker([pay.tool]);
    const { checkpoint } = await cog.run(agent, { input: 'pay', threadId: THREAD });
    await runCheckpoints.save({ ...checkpoint!, version: 2 } as unknown as RunCheckpoint);

    await expect(cog.resume(agent, THREAD, approveAll)).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
    expect(pay.calls).toEqual([]);
    await cog.close();
  });

  it('is over once it was stopped at its budget', async () => {
    const step = recorder('step');
    const { cog } = runtime([callTools([call('c1', 'step'), call('c2', 'step')]), answer('x')], {
      budget: { session: { maxToolCalls: 1 } },
    });
    const agent = worker([step.tool]);
    const { interrupts } = await cog.run(agent, { input: 'go', threadId: THREAD });

    const stopped = await cog.resume(agent, THREAD, {
      responses: { [interrupts![0].id]: { action: 'stop' } },
    });

    expect(stopped.status).toBe('completed');
    expect(await cog.pausedRun(THREAD)).toBeUndefined();
    await expect(
      cog.resume(agent, THREAD, { budget: { session: { maxToolCalls: 5 } } })
    ).rejects.toMatchObject({ code: ErrorCode.RUN_NOT_PAUSED });
    expect(step.calls).toEqual([]);
    await cog.close();
  });

  it('that waits for its closing answer is asked for it once', async () => {
    const { cog, requests } = runtime([callTools([call('c1', 'step')]), answer('that is all')], {
      budget: { session: { maxTokens: 10 } },
    });
    const agent = worker([recorder('step').tool], 'worker', 1);
    const paused = await cog.run(agent, { input: 'go', threadId: THREAD });
    expect(paused.status).toBe('paused');

    const result = await cog.resume(agent, THREAD, { budget: { session: { maxTokens: 1000 } } });

    expect(result.output).toBe('that is all');
    expect(requests).toHaveLength(2);
    const asked = requests[1].messages.filter((message) => message.role === 'user');
    expect(asked).toHaveLength(2);
    await cog.close();
  });
});

describe('a durable run whose process dies right after its resume is saved', () => {
  /** Two processes on the same stores, the first of which dies at its next save after `die()` */
  function processes() {
    const store = new InMemoryDurableRunStore();
    const runCheckpoints = new InMemoryRunCheckpointStore();
    const died = deferred();
    let dying = false;
    const dyingStore: DurableRunStore = {
      acquire: (...args) => store.acquire(...args),
      renew: (...args) => store.renew(...args),
      release: (...args) => store.release(...args),
      append: (...args) => store.append(...args),
      delete: (...args) => store.delete(...args),
      load: (...args) => store.load(...args),
      list: (...args) => store.list(...args),
      save: async (...args) => {
        const saved = await store.save(...args);
        if (!dying) return saved;
        died.resolve();
        return new Promise(() => undefined);
      },
    };
    const start = (turns: ScriptedTurn[], used: DurableRunStore) =>
      runtime(turns, {
        permissions: {},
        durable: { store: used, owner: 'pod', takeoverOnRestart: true },
        runCheckpoints,
      }).cog;
    return {
      first: (turns: ScriptedTurn[]) => start(turns, dyingStore),
      next: (turns: ScriptedTurn[]) => start(turns, store),
      async dieResuming(cog: Cogitator, agent: Agent, options: ResumeOptions) {
        dying = true;
        cog.resume(agent, THREAD, options).catch(() => undefined);
        await died.promise;
        await cog.close();
      },
    };
  }

  it('runs each call with its own arguments when one decision was given for all', async () => {
    const pay = recorder('pay', true);
    const agent = worker([pay.tool]);
    const { first, next, dieResuming } = processes();
    const one = first([callTools([call('c1', 'pay', { n: 1 }), call('c2', 'pay', { n: 2 })])]);
    await one.run(agent, { input: 'go', threadId: THREAD });
    await dieResuming(one, agent, {
      defaultDecision: { approved: true, updatedArguments: { n: 9 } },
    });

    const two = next([answer('done')]);
    const { resumed } = await two.recoverRuns({ agents: [agent] });

    expect((await resumed[0].handle.result).output).toBe('done');
    expect(pay.calls).toEqual([{ n: 1 }, { n: 2 }]);
    await two.close();
  });

  const size = z.object({ size: z.string() });
  const ask = (heard: string[]) =>
    tool({
      name: 'pay',
      description: 'Pays',
      parameters: z.object({}),
      execute: async (_args, context) => {
        const { size: chosen } = await context.interrupt!({
          reason: 'size',
          message: 'Which size?',
          responseSchema: size,
        });
        heard.push(chosen);
        return chosen;
      },
    });

  it.each<
    [string, (heard: string[]) => Agent['tools'][number], (id: string) => ResumeOptions, string]
  >([
    [
      'the decision for it',
      (heard) => approved(heard),
      (id) => ({ decisions: { [id]: { approved: true } } }),
      'approved',
    ],
    ['the decision for all', (heard) => approved(heard), () => approveAll, 'approved'],
    [
      'the decision for it as an answer',
      (heard) => approved(heard),
      (id) => ({ responses: { [id]: { approved: true } } }),
      'approved',
    ],
    [
      'the answer to its question',
      (heard) => ask(heard),
      (id) => ({ responses: { [id]: { size: 'XL' } } }),
      'XL',
    ],
  ])(
    'goes on with the delegate where it paused, with %s',
    async (_name, waiting, answers, expected) => {
      const heard: string[] = [];
      const prep = recorder('prep');
      const inner = worker([prep.tool, waiting(heard)], 'inner');
      const outer = (cog: Cogitator) =>
        worker(
          [agentAsTool(cog, inner, { name: 'ask', description: 'Asks', approvalMode: 'bubble' })],
          'outer'
        );
      const { first, next, dieResuming } = processes();
      const one = first([
        callTools([call('c1', 'ask', { task: 'x' })]),
        callTools([call('i1', 'prep')]),
        callTools([call('i2', 'pay')]),
      ]);
      const { interrupts } = await one.run(outer(one), { input: 'go', threadId: THREAD });
      expect(interrupts).toHaveLength(1);
      await dieResuming(one, outer(one), answers(interrupts![0].id));

      const two = next([answer('inner done'), answer('outer done')]);
      const { resumed } = await two.recoverRuns({ agents: [outer(two)] });

      expect(await resumed[0].handle.result).toMatchObject({
        status: 'completed',
        output: 'outer done',
      });
      expect(prep.calls).toHaveLength(1);
      expect(heard).toEqual([expected]);
      await two.close();
    }
  );

  function approved(heard: string[]) {
    return tool({
      name: 'pay',
      description: 'Pays',
      parameters: z.object({}),
      requiresApproval: true,
      execute: async () => {
        heard.push('approved');
        return 'paid';
      },
    });
  }
});

it('a durable run whose pause cannot be saved stays to be recovered, and pauses again', async () => {
  const store = new InMemoryDurableRunStore();
  const runCheckpoints = new InMemoryRunCheckpointStore();
  const save = runCheckpoints.save.bind(runCheckpoints);
  let full = true;
  runCheckpoints.save = async (checkpoint) => {
    if (full) throw new Error('disk full');
    await save(checkpoint);
  };
  const charge = recorder('charge');
  const pay = recorder('pay', true);
  const agent = worker([charge.tool, pay.tool]);
  const { cog } = runtime(
    [callTools([call('c0', 'charge')]), callTools([call('c1', 'pay')]), answer('done')],
    { durable: { store }, runCheckpoints }
  );
  await expect(cog.run(agent, { input: 'go', threadId: THREAD })).rejects.toThrow('disk full');
  expect(await cog.durableRuns()).toHaveLength(1);

  full = false;
  const { resumed } = await cog.recoverRuns({ agents: [agent] });
  expect((await resumed[0].handle.result).status).toBe('paused');
  expect(await cog.durableRuns()).toEqual([]);
  expect((await cog.resume(agent, THREAD, approveAll)).output).toBe('done');
  expect([charge.calls.length, pay.calls.length]).toEqual([1, 1]);
  await cog.close();
});
