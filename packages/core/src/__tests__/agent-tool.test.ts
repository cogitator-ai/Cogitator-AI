import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { DelegationCompleteEvent, DelegationStartEvent } from '@cogitator-ai/types';
import { Agent } from '../agent';
import { agentAsTool, type AgentAsToolOptions } from '../agent-tool';
import { Cogitator } from '../cogitator';
import { tool } from '../tool';
import { answer, callTools, scriptedBackend, type ScriptedTurn } from './helpers/scripted-backend';
import { createToolContext } from './helpers/tool-context';

const named = { name: 'delegate', description: 'Delegates a task' };
const untilAborted: ScriptedTurn = { stream: [], thenWait: true };

describe('agentAsTool()', () => {
  let cogitator: Cogitator | undefined;
  const refunds: Array<{ amount: number; userId?: string; deps: unknown }> = [];

  const refund = tool({
    name: 'refund',
    description: 'Refunds money',
    parameters: z.object({ amount: z.number() }),
    requiresApproval: ({ amount }) => amount > 100,
    execute: async ({ amount }, { userId, deps }) => {
      refunds.push({ amount, userId, deps });
      return 'refunded';
    },
  });
  const ask = tool({
    name: 'ask',
    description: 'Asks the person',
    parameters: z.object({}),
    execute: async (_args, context) =>
      context.interrupt?.({ reason: 'which', message: 'Which order?', responseSchema: z.string() }),
  });

  afterEach(async () => {
    refunds.length = 0;
    await cogitator?.close();
  });

  function delegate(
    turns: ScriptedTurn[],
    options: Partial<AgentAsToolOptions> = {},
    agentTimeout?: number
  ) {
    const scripted = scriptedBackend(turns);
    cogitator = new Cogitator({ llm: { backends: { mock: scripted.backend } } });
    const agent = new Agent({
      name: 'clerk',
      model: 'mock/m',
      instructions: 'Handle orders.',
      tools: [refund, ask],
      ...(agentTimeout !== undefined && { timeout: agentTimeout }),
    });
    return { tool: agentAsTool(cogitator, agent, { ...named, ...options }), ...scripted };
  }

  const refundCall = (amount: number) =>
    callTools([{ id: 'c1', name: 'refund', arguments: { amount } }]);

  it('is a tool that takes a task and counts as a call of its agent', () => {
    const { tool: delegated } = delegate([]);

    expect(delegated).toMatchObject({
      sideEffects: ['external'],
      access: { kind: 'agent', agent: 'clerk' },
    });
    expect(delegated.toJSON()).toMatchObject({
      ...named,
      parameters: { properties: { task: { type: 'string' } }, required: ['task'] },
    });
  });

  it('runs the agent on the task and answers with its output alone', async () => {
    const { tool: delegated, requests } = delegate([answer('Order 7 is on its way')]);

    const result = await delegated.execute({ task: 'Where is order 7?' }, createToolContext());

    expect(result).toEqual({ output: 'Order 7 is on its way', success: true });
    expect(requests[0].messages).toEqual([
      { role: 'system', content: 'Handle orders.' },
      { role: 'user', content: 'Where is order 7?' },
    ]);
  });

  it('adds the usage and the tool calls when they are asked for', async () => {
    const { tool: delegated } = delegate([refundCall(5), answer('Done')], {
      includeUsage: true,
      includeToolCalls: true,
    });

    const result = await delegated.execute({ task: 'Refund 5' }, createToolContext());

    expect(result.usage).toMatchObject({ inputTokens: 20, outputTokens: 10, totalTokens: 30 });
    expect(result.toolCalls).toEqual([{ name: 'refund', arguments: { amount: 5 } }]);
  });

  it('runs for the user and with the deps of the calling run', async () => {
    const { tool: delegated } = delegate([refundCall(5), answer('Done')]);

    await delegated.execute(
      { task: 'Refund 5' },
      createToolContext({ userId: 'ann', deps: { shop: 'north' } })
    );

    expect(refunds).toEqual([{ amount: 5, userId: 'ann', deps: { shop: 'north' } }]);
  });

  it('answers with the error of an agent that fails, and reports both ends of the run', async () => {
    const events: Array<DelegationStartEvent | DelegationCompleteEvent> = [];
    const { tool: delegated } = delegate(
      [
        () => {
          throw new Error('the model is gone');
        },
      ],
      {
        onDelegationStart: (event) => events.push(event),
        onDelegationComplete: (event) => events.push(event),
      }
    );

    const result = await delegated.execute({ task: 'Go' }, createToolContext());

    expect(result).toEqual({
      output: '',
      success: false,
      error: expect.stringContaining('the model is gone'),
    });
    expect(events).toEqual([
      expect.objectContaining({ agent: 'clerk', task: 'Go', parentRunId: 'test-run' }),
      expect.objectContaining({ status: 'failed', error: result.error }),
    ]);
  });

  it.each<[string, number | undefined, number, number]>([
    ['its own timeout before that of the agent', 25, 60_000, 25],
    ['the timeout of the agent', undefined, 30, 30],
  ])('stops the agent after %s', async (_name, timeout, agentTimeout, stopsAfter) => {
    const { tool: delegated } = delegate(
      [untilAborted],
      timeout === undefined ? {} : { timeout },
      agentTimeout
    );

    const result = await delegated.execute({ task: 'Go' }, createToolContext());

    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining(`${stopsAfter}ms`),
    });
  });

  it('stops the agent when the calling run is stopped', async () => {
    const caller = new AbortController();
    const { tool: delegated } = delegate([
      (request) => {
        caller.abort(new Error('the caller left'));
        request.signal?.throwIfAborted();
        return answer('too late');
      },
    ]);

    const result = await delegated.execute(
      { task: 'Go' },
      createToolContext({ signal: caller.signal })
    );

    expect(result).toMatchObject({ success: false, output: '' });
  });

  it.each<[string, AgentAsToolOptions['onApproval'], number]>([
    ['declines a call nobody can approve', undefined, 0],
    ['declines a call its caller wants to wait on, as nothing can resume it', () => 'pause', 0],
    ['runs a call its caller approves', () => ({ approved: true }), 1],
  ])('%s', async (_name, onApproval, runs) => {
    const { tool: delegated, requests } = delegate([refundCall(500), answer('Told the person')], {
      ...(onApproval && { onApproval }),
    });

    const result = await delegated.execute({ task: 'Refund 500' }, createToolContext());

    expect(result).toEqual({ output: 'Told the person', success: true });
    expect(refunds).toHaveLength(runs);
    const told = String(requests[1].messages.at(-1)?.content);
    expect(told.includes('no one can approve calls of a delegated agent')).toBe(runs === 0);
  });

  it('does not report an agent that stopped at a question as a success', async () => {
    const { tool: delegated } = delegate([callTools([{ id: 'c1', name: 'ask', arguments: {} }])]);

    const result = await delegated.execute({ task: 'Refund it' }, createToolContext());

    expect(result).toEqual({
      output: '',
      success: false,
      error: expect.stringContaining('paused to ask "Which order?"'),
    });
  });
});
