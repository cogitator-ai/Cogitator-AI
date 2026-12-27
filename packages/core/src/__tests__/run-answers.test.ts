import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ErrorCode, type CogitatorConfig, type ToolCall } from '@cogitator-ai/types';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { tool } from '../tool';
import { answer, callTools, scriptedBackend, type ScriptedTurn } from './helpers/scripted-backend';

const pay = (id: string, amount: number): ToolCall => ({
  id,
  name: 'pay',
  arguments: { amount },
});

/** A runtime with an agent whose payments a person approves, and the payments made */
function cashier(turns: ScriptedTurn[], config: CogitatorConfig = {}) {
  const { backend, requests } = scriptedBackend(turns);
  const paid: number[] = [];
  const agent = new Agent({
    name: 'cashier',
    model: 'mock/m',
    instructions: 'Pay.',
    tools: [
      tool({
        name: 'pay',
        description: 'Pays',
        parameters: z.object({ amount: z.number() }),
        requiresApproval: true,
        execute: async ({ amount }) => {
          paid.push(amount);
          return `paid ${amount}`;
        },
      }),
    ],
  });
  const cog = new Cogitator({
    llm: { backends: { mock: backend } },
    memory: { adapter: 'memory' },
    ...config,
  });
  return { cog, agent, paid, requests };
}

describe('the answers a paused run gets', () => {
  it('hold each for its own call, and the results go to the model in call order', async () => {
    const { cog, agent, paid, requests } = cashier(
      [callTools([pay('a', 1), pay('b', 2), pay('c', 3)]), answer('done')],
      { permissions: {} }
    );
    await cog.run(agent, { input: 'pay', threadId: 't' });

    const result = await cog.resume(agent, 't', {
      decisions: {
        c: { approved: true, updatedArguments: { amount: 30 } },
        b: { approved: false, reason: 'too much' },
      },
      defaultDecision: { approved: true },
    });

    expect(result.status).toBe('completed');
    expect(paid).toEqual([1, 30]);
    const told = requests[1].messages.filter((message) => message.role === 'tool');
    expect(told.map((message) => message.toolCallId)).toEqual(['a', 'b', 'c']);
    expect(told.map((message) => String(message.content))).toEqual([
      expect.stringContaining('paid 1'),
      expect.stringContaining('too much'),
      expect.stringContaining('paid 30'),
    ]);
    await cog.close();
  });

  it('count once when two come at the same time of a durable run', async () => {
    const { cog, agent, paid } = cashier([callTools([pay('a', 1)]), answer('done')], {
      durable: true,
    });
    await cog.run(agent, { input: 'pay', threadId: 't' });

    const answers = await Promise.allSettled(
      [1, 2].map(() => cog.resume(agent, 't', { defaultDecision: { approved: true } }))
    );

    expect(answers.map((each) => each.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(paid).toEqual([1]);
    await cog.close();
  });

  it('that guardrails.onToolApproval gives as no keep the tool from running', async () => {
    const { cog, agent, paid } = cashier([callTools([pay('a', 1)]), answer('done')], {
      guardrails: {
        enabled: true,
        filterInput: false,
        filterOutput: false,
        onToolApproval: async () => false,
      },
    });
    const result = await cog.run(agent, { input: 'pay' });
    expect(result.status).toBe('completed');
    expect(paid).toEqual([]);
    await cog.close();
  });

  it('tell the calls behind a question that was cancelled why they never started', async () => {
    const { backend, requests } = scriptedBackend([
      callTools([
        { id: 'q', name: 'ask', arguments: {} },
        { id: 'l', name: 'look', arguments: {} },
      ]),
      answer('fine'),
    ]);
    const looked: string[] = [];
    const ask = tool({
      name: 'ask',
      description: 'Asks',
      parameters: z.object({}),
      execute: (_args, context) => context.interrupt!({ reason: 'size', message: 'Which size?' }),
    });
    const look = tool({
      name: 'look',
      description: 'Looks',
      parameters: z.object({}),
      execute: async () => {
        looked.push('look');
        return 'seen';
      },
    });
    const agent = new Agent({ name: 'a', model: 'mock/m', instructions: 'x', tools: [ask, look] });
    const cog = new Cogitator({
      llm: { backends: { mock: backend } },
      memory: { adapter: 'memory' },
    });
    await cog.run(agent, { input: 'go', threadId: 't', parallelToolCalls: false });
    await cog.cancelPause('t', { reason: 'not today' });
    await cog.run(agent, { input: 'and now?', threadId: 't' });

    const told = requests[1].messages.filter((message) => message.role === 'tool');
    expect(told.map((message) => String(message.content))).toEqual([
      expect.stringContaining('declined to answer \\"Which size?\\": not today'),
      expect.stringContaining('Not started'),
    ]);
    expect(looked).toEqual([]);
    await cog.close();
  });
});

describe('a run that goes on after its answers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('has the deadline it was started with, unless the resume gives one', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const hang: ScriptedTurn = () => new Promise(() => undefined);
    const outcomes: string[] = [];
    const resume = async (name: string, options: { timeout?: number }) => {
      const { cog, agent } = cashier([callTools([pay('a', 1)]), hang]);
      const paused = await cog.run(agent, { input: 'pay', timeouts: { totalMs: 1_000 } });
      void cog
        .resume(agent, paused.checkpoint!, { defaultDecision: { approved: true }, ...options })
        .catch((error: { code?: string }) => outcomes.push(`${name} ${error.code}`));
    };
    await resume('kept', {});
    await resume('given', { timeout: 5_000 });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcomes).toEqual([`kept ${ErrorCode.RUN_TIMEOUT}`]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(outcomes).toEqual([`kept ${ErrorCode.RUN_TIMEOUT}`, `given ${ErrorCode.RUN_TIMEOUT}`]);
  });
});
