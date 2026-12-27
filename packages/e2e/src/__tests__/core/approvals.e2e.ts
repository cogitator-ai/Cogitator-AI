import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const MODEL = 'qwen2.5:0.5b';

describe('Core: approvals that outlive the process', () => {
  let dir: string;
  let fake: FakeOllama;
  const refunded: Array<{ order: string; amount: number }> = [];

  const refund = tool({
    name: 'refund_order',
    description: 'Refund an order to the customer',
    parameters: z.object({ order: z.string(), amount: z.number() }),
    requiresApproval: ({ amount }) => amount > 100,
    execute: async (args) => {
      refunded.push(args);
      return { refunded: args.amount };
    },
  });

  const agent = () =>
    new Agent({
      id: 'support',
      name: 'support',
      model: `ollama/${MODEL}`,
      instructions: 'Refund orders.',
      tools: [refund],
    });

  /** Runs `work` in a runtime of its own on the database file, closed when it is done */
  async function inProcess<T>(work: (cogitator: Cogitator) => Promise<T>): Promise<T> {
    const cogitator = new Cogitator({
      llm: { providers: { ollama: { baseUrl: fake.url } } },
      memory: { adapter: 'sqlite', sqlite: { path: join(dir, 'memory.db') } },
    });
    try {
      return await work(cogitator);
    } finally {
      await cogitator.close();
    }
  }

  beforeEach(async () => {
    refunded.length = 0;
    dir = mkdtempSync(join(tmpdir(), 'e2e-approvals-'));
    fake = await startFakeOllama(
      (messages) => {
        const answer = messages.filter((message) => message.role === 'tool').at(-1);
        return answer
          ? { content: `The refund tool said: ${answer.content}` }
          : {
              toolCalls: [
                { name: 'refund_order', arguments: { order: 'A-0', amount: 20 } },
                { name: 'refund_order', arguments: { order: 'A-1', amount: 340 } },
              ],
            };
      },
      [MODEL]
    );
  });

  afterEach(async () => {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs an approved call once in the process that resumes the thread', async () => {
    const paused = await inProcess((cogitator) =>
      cogitator.run(agent(), { input: 'Refund both', threadId: 'refunds', userId: 'ann' })
    );
    expect(paused.status).toBe('paused');
    expect(paused.pendingApprovals).toEqual([
      expect.objectContaining({
        toolName: 'refund_order',
        arguments: { order: 'A-1', amount: 340 },
      }),
    ]);
    expect(refunded).toEqual([]);

    const approve = { defaultDecision: { approved: true } };
    await expect(
      inProcess((cogitator) =>
        cogitator.resume(agent(), 'refunds', { ...approve, userId: 'mallory' })
      )
    ).rejects.toMatchObject({ code: 'THREAD_ACCESS_DENIED' });
    expect(refunded).toEqual([]);

    const done = await inProcess((cogitator) =>
      cogitator.resume(agent(), 'refunds', { ...approve, userId: 'ann' })
    );
    expect(done.status).toBe('completed');
    expect(done.output).toBe('The refund tool said: {"refunded":340}');
    expect(refunded).toEqual([
      { order: 'A-0', amount: 20 },
      { order: 'A-1', amount: 340 },
    ]);
    expect(done.usage).toMatchObject({ inputTokens: 24, outputTokens: 14 });

    await expect(
      inProcess((cogitator) => cogitator.resume(agent(), 'refunds', { ...approve, userId: 'ann' }))
    ).rejects.toThrow();
    expect(refunded).toHaveLength(2);
  });

  it('tells the model why a call was declined and never runs it', async () => {
    await inProcess((cogitator) =>
      cogitator.run(agent(), { input: 'Refund both', threadId: 'refunds' })
    );
    const done = await inProcess((cogitator) =>
      cogitator.resume(agent(), 'refunds', {
        defaultDecision: { approved: false, reason: 'a manager must sign this off' },
      })
    );

    expect(done.status).toBe('completed');
    expect(done.output).toContain('a manager must sign this off');
    expect(refunded).toEqual([{ order: 'A-0', amount: 20 }]);
  });
});
