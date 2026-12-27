import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { CogitatorConfig, RunOptions } from '@cogitator-ai/types';
import { ErrorCode } from '@cogitator-ai/types';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { agentAsTool } from '../agent-tool';
import { tool } from '../tool';
import { InMemoryDurableRunStore } from '../cogitator/durable-stores';
import {
  abortReason,
  answer,
  callTools,
  deferred,
  scriptedBackend,
  type ScriptedTurn,
} from './helpers/scripted-backend';

const settle = () => new Promise((resolve) => setImmediate(resolve));
const pay = { id: 'c1', name: 'pay', arguments: {} };
const log = { id: 'c2', name: 'log', arguments: {} };

/** A runtime with one slot whose `pay` tool holds a lock, and what it did, in order */
function runtime(turns: ScriptedTurn[], over: CogitatorConfig = {}) {
  const did: string[] = [];
  const reached = deferred();
  const scripted = scriptedBackend(turns);
  const cog = new Cogitator({
    llm: { backends: { mock: scripted.backend }, retry: false },
    memory: { adapter: 'memory' },
    limits: { maxConcurrentRuns: 1 },
    multitaskStrategy: 'reject',
    durable: { store: new InMemoryDurableRunStore() },
    ...over,
  });
  const agentWith = (execute: (signal: AbortSignal) => Promise<string>, requiresApproval = false) =>
    new Agent({
      name: 'worker',
      model: 'mock/m',
      instructions: 'Work.',
      tools: [
        tool({
          name: 'pay',
          description: 'Pays',
          parameters: z.object({}),
          requiresApproval,
          lockKeys: () => ['run-abort:account'],
          execute: async (_args, { signal }) => {
            did.push('pay');
            return execute(signal);
          },
        }),
        tool({
          name: 'log',
          description: 'Logs',
          parameters: z.object({}),
          execute: async () => {
            did.push('log');
            return 'logged';
          },
        }),
      ],
    });
  return { cog, did, reached, agentWith, requests: scripted.requests };
}

const untilAborted = (signal: AbortSignal | undefined) =>
  new Promise<never>((_, reject) => {
    if (signal?.aborted) reject(abortReason(signal));
    signal?.addEventListener('abort', () => reject(abortReason(signal)), { once: true });
  });

interface Stage {
  /** What the run did before it was aborted */
  did: string[];
  /** The model calls it made */
  calls: number;
  turns?: (reached: () => void) => ScriptedTurn[];
  tool?: (reached: () => void, signal: AbortSignal) => Promise<string>;
  requiresApproval?: boolean;
  config?: (reached: () => void) => CogitatorConfig;
  options?: (reached: () => void) => Partial<RunOptions>;
}

const stages: Record<string, Stage> = {
  'a middleware looks at its input': {
    did: [],
    calls: 0,
    config: (reached) => ({
      middleware: [
        {
          name: 'slow',
          beforeRun: () => {
            reached();
            return new Promise(() => undefined);
          },
        },
      ],
    }),
  },
  'the model answers': {
    did: [],
    calls: 1,
    turns: (reached) => [
      async ({ signal }) => {
        reached();
        return untilAborted(signal);
      },
      answer('done'),
    ],
  },
  'a person decides on a call': {
    did: [],
    calls: 1,
    requiresApproval: true,
    options: (reached) => ({
      onApproval: () => {
        reached();
        return new Promise(() => undefined);
      },
    }),
  },
  'a tool runs': {
    did: ['pay'],
    calls: 1,
    tool: (reached, signal) => {
      reached();
      return untilAborted(signal);
    },
  },
  'the results of a step are reported': {
    did: ['pay', 'log'],
    calls: 1,
    options: (reached) => ({ onToolResult: () => reached() }),
  },
};

describe('a run aborted while', () => {
  it.each(Object.entries(stages))(
    '%s starts nothing more and leaves nothing held',
    async (_name, stage) => {
      const controller = new AbortController();
      const reached = deferred();
      const arrive = () => {
        reached.resolve();
        controller.abort(new Error('user stopped'));
      };
      const { cog, did, agentWith, requests } = runtime(
        stage.turns?.(arrive) ?? [callTools([pay, log]), answer('done')],
        stage.config?.(arrive)
      );
      const agent = agentWith(async (signal) => {
        await stage.tool?.(arrive, signal);
        return 'paid';
      }, stage.requiresApproval);
      const errors: string[] = [];

      const run = cog.run(agent, {
        input: 'go',
        threadId: 't',
        signal: controller.signal,
        onRunError: (error) => errors.push(error.message),
        ...stage.options?.(arrive),
      });
      await expect(run).rejects.toThrow('user stopped');
      await reached.promise;
      await settle();

      expect(did).toEqual(stage.did);
      expect(requests).toHaveLength(stage.calls);
      expect(errors).toEqual(['user stopped']);
      expect(await cog.durableRuns()).toEqual([]);
      expect(await cog.pausedRun('t')).toBeUndefined();

      const locked = tool({
        name: 'locked',
        description: 'Needs the lock of pay',
        parameters: z.object({}),
        lockKeys: () => ['run-abort:account'],
        execute: async () => 'got it',
      });
      expect((await cog.invokeTool(locked, {})).result).toBe('got it');
      if (!stage.config) {
        const later = await cog.run(agent, { input: 'again', threadId: 't', runId: 'later' });
        expect(later.runId).toBe('later');
      }
      await cog.close();
    }
  );

  it('it waits for a slot never starts, and the run after it does', async () => {
    const release = deferred();
    const { cog, requests, agentWith } = runtime([
      async () => {
        await release.promise;
        return answer('first');
      },
      answer('third'),
    ]);
    const agent = agentWith(async () => 'paid');
    const first = cog.run(agent, { input: 'one', threadId: 'a' });
    const controller = new AbortController();
    const second = cog.run(agent, { input: 'two', threadId: 'b', signal: controller.signal });
    const third = cog.run(agent, { input: 'three', threadId: 'c' });
    await settle();
    controller.abort(new Error('gave up'));
    await expect(second).rejects.toThrow('gave up');
    release.resolve();

    expect((await first).output).toBe('first');
    expect((await third).output).toBe('third');
    expect(requests).toHaveLength(2);
    await cog.close();
  });
});

describe('the slot of a run', () => {
  it('also carries the runs its tools start, one after another when no other is free', async () => {
    let going = 0;
    let most = 0;
    const work =
      (content: string): ScriptedTurn =>
      async () => {
        most = Math.max(most, ++going);
        await settle();
        going--;
        return answer(content);
      };
    const { cog } = runtime([
      callTools([
        { id: 'c1', name: 'ask', arguments: { task: 'one' } },
        { id: 'c2', name: 'ask', arguments: { task: 'two' } },
      ]),
      work('first'),
      work('second'),
      answer('both done'),
    ]);
    const helper = new Agent({ name: 'helper', model: 'mock/m', instructions: 'Help.' });
    const ask = agentAsTool(cog, helper, { name: 'ask', description: 'Asks' });
    const lead = new Agent({
      name: 'lead',
      model: 'mock/m',
      instructions: 'Lead.',
      tools: [{ ...ask, isConcurrencySafe: true }],
    });

    const result = await cog.run(lead, { input: 'go', parallelToolCalls: true, timeout: 2_000 });

    expect(result.output).toBe('both done');
    expect(most).toBe(1);
    await cog.close();
  });

  it('is waited for within the timeout of the run', async () => {
    const { cog, agentWith, requests } = runtime([
      async ({ signal }) => untilAborted(signal),
      answer('never asked'),
    ]);
    const agent = agentWith(async () => 'paid');
    const controller = new AbortController();
    const first = cog.run(agent, { input: 'one', threadId: 'a', signal: controller.signal });
    first.catch(() => undefined);

    await expect(
      cog.run(agent, { input: 'two', threadId: 'b', timeout: 20 })
    ).rejects.toMatchObject({ code: ErrorCode.RUN_TIMEOUT });
    expect(requests).toHaveLength(1);
    controller.abort();
    await expect(first).rejects.toBeDefined();
    await cog.close();
  });
});
