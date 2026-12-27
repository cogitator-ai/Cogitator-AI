import { describe, it, expect, vi } from 'vitest';
import type { ChatRequest, ChatResponse, ChatStreamChunk, LLMBackend } from '@cogitator-ai/types';
import { z } from 'zod';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { tool } from '../tool';
import { findHandoffAgent, handoffTools } from '../cogitator/handoffs';
import { isProviderSafeToolName } from '../tool-name';
import { answer, callTools, scriptedBackend as inTurn } from './helpers/scripted-backend';

const refund = tool({
  name: 'refund',
  description: 'Refund an order',
  parameters: z.object({ order: z.string() }),
  requiresApproval: true,
  execute: async ({ order }) => ({ refunded: order }),
});
const faq = tool({
  name: 'faq',
  description: 'Search the FAQ',
  parameters: z.object({ q: z.string() }),
  execute: async () => 'see the FAQ',
});

const billing = new Agent({
  name: 'billing',
  description: 'Handles refunds and invoices',
  model: 'mock/billing-model',
  instructions: 'You are billing.',
  tools: [refund],
});
const triage = new Agent({
  name: 'triage',
  model: 'mock/triage-model',
  instructions: 'You are triage.',
  tools: [faq],
  handoffs: [billing],
});

/** Triage hands over; billing refunds when asked to and then answers. */
function scriptedBackend(billingRefunds = false) {
  const requests: ChatRequest[] = [];
  const respond = (request: ChatRequest): ChatResponse => {
    requests.push({ ...request, messages: [...request.messages] });
    const system = String(request.messages[0].content);
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    if (system.startsWith('You are triage.')) {
      return {
        id: 't',
        content: '',
        toolCalls: [
          { id: 'h1', name: 'transfer_to_billing', arguments: { reason: 'refund request' } },
        ],
        finishReason: 'tool_calls',
        usage,
      };
    }
    const refunded = request.messages.some((m) => m.role === 'tool' && m.name === 'refund');
    if (billingRefunds && !refunded) {
      return {
        id: 'b',
        content: '',
        toolCalls: [{ id: 'r1', name: 'refund', arguments: { order: 'A-1' } }],
        finishReason: 'tool_calls',
        usage,
      };
    }
    return { id: 'b', content: 'billing here', finishReason: 'stop', usage };
  };
  const backend: LLMBackend = {
    provider: 'openai',
    chat: vi.fn(async (request: ChatRequest) => respond(request)),
    chatStream: vi.fn(async function* (): AsyncGenerator<ChatStreamChunk> {
      yield { id: 's', delta: {}, finishReason: 'stop' };
    }),
  };
  return { backend, requests };
}

describe('handoffs', () => {
  it('goes on as the agent the conversation was handed to', async () => {
    const { backend, requests } = scriptedBackend();
    const cog = new Cogitator({ llm: { backends: { mock: backend } } });
    const onHandoff = vi.fn();

    const result = await cog.run(triage, { input: 'I want my money back', onHandoff });

    expect(result.output).toBe('billing here');
    expect(result.handoffs).toEqual([{ from: 'triage', to: 'billing', reason: 'refund request' }]);
    expect(result.finalAgent).toBe('billing');
    expect(onHandoff).toHaveBeenCalledWith(result.handoffs![0]);
    expect(requests[0].model).toBe('triage-model');
    expect(requests[0].tools?.map((t) => t.name)).toEqual(['faq', 'transfer_to_billing']);
    expect(requests[1].model).toBe('billing-model');
    expect(requests[1].tools?.map((t) => t.name)).toEqual(['refund']);
    expect(requests[1].messages[0]).toEqual({ role: 'system', content: 'You are billing.' });
    expect(requests.map((request) => request.cachePrefix)).toEqual([
      'You are triage.',
      'You are billing.',
    ]);
    expect(requests[1].messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(JSON.parse(String(requests[1].messages.at(-1)?.content))).toEqual({
      transferred: true,
      to: 'billing',
      reason: 'refund request',
    });
    expect(result.trace.spans.some((span) => span.name === 'agent.handoff')).toBe(true);
    await cog.close();
  });

  it('describes the handoff tool from the target agent, or as configured', () => {
    const { backend, requests } = scriptedBackend();
    const custom = triage.clone({
      handoffs: [{ agent: billing, toolName: 'ask_billing', description: 'Money questions' }],
    });
    const cog = new Cogitator({ llm: { backends: { mock: backend } } });

    return cog.run(custom, { input: 'refund' }).then(async () => {
      const handoffTool = requests[0].tools?.find((t) => t.name === 'ask_billing');
      expect(handoffTool?.description).toBe('Money questions');
      await cog.close();
    });
  });

  it('resumes a run that paused after a handoff in the agent it was handed to', async () => {
    const { backend } = scriptedBackend(true);
    const cog = new Cogitator({ llm: { backends: { mock: backend } } });

    const paused = await cog.run(triage, { input: 'refund A-1' });
    expect(paused.status).toBe('paused');
    expect(paused.checkpoint?.activeAgent).toBe('billing');

    const done = await cog.resume(triage, paused.checkpoint!, {
      decisions: { r1: { approved: true } },
    });

    expect(done.output).toBe('billing here');
    expect(done.finalAgent).toBe('billing');
    expect(done.handoffs).toEqual(paused.handoffs);
    await cog.close();
  });

  it('finds agents across handoff cycles', () => {
    const back: Agent[] = [];
    const b = new Agent({ name: 'b', instructions: 'b', handoffs: back });
    const leaf = new Agent({ name: 'leaf', instructions: 'leaf' });
    const entry = new Agent({ name: 'a', instructions: 'a', handoffs: [b, leaf] });
    back.push(entry);

    expect(b.config.handoffs).toEqual([entry]);
    expect(findHandoffAgent(entry, 'b')).toBe(b);
    expect(findHandoffAgent(entry, 'missing')).toBeUndefined();
  });

  it('names the handoff to an agent with a long name in a form providers accept', () => {
    const long = (suffix: string) =>
      new Agent({
        name: `Enterprise Customer Billing Escalations And Refunds Specialist ${suffix}`,
        model: 'mock/m',
        instructions: 'x',
      });
    const desk = new Agent({
      name: 'desk',
      model: 'mock/m',
      instructions: 'x',
      handoffs: [long('EU'), long('US')],
    });

    const names = handoffTools(desk).tools.map((t) => t.name);

    expect(names).toHaveLength(2);
    expect(names.every(isProviderSafeToolName)).toBe(true);
    expect(names.every((name) => name.startsWith('transfer_to_Enterprise'))).toBe(true);
    expect(new Set(names).size).toBe(2);
  });

  it('keeps handoffs to agents whose names come out the same apart', () => {
    const named = (name: string) => new Agent({ name, model: 'mock/m', instructions: 'x' });
    const desk = new Agent({
      name: 'desk',
      model: 'mock/m',
      instructions: 'x',
      handoffs: [
        named('Анна'),
        named('Олег'),
        named('Billing EU'),
        named('Billing/EU'),
        named('Billing__EU'),
        billing,
      ],
    });

    const { tools, targets } = handoffTools(desk);
    const names = tools.map((t) => t.name);

    expect(new Set(names).size).toBe(6);
    expect(names.every(isProviderSafeToolName)).toBe(true);
    expect(names[5]).toBe('transfer_to_billing');
    expect([...targets.values()].map((agent) => agent.name)).toEqual([
      'Анна',
      'Олег',
      'Billing EU',
      'Billing/EU',
      'Billing__EU',
      'billing',
    ]);
  });

  it('hands over once a step, and tells the model that its other handoff did not happen', async () => {
    const { backend, requests } = inTurn([
      callTools([
        { id: 'c1', name: 'transfer_to_b', arguments: {} },
        { id: 'c2', name: 'transfer_to_c', arguments: {} },
      ]),
      answer('b here'),
    ]);
    const named = (name: string, handoffs: Agent[] = []) =>
      new Agent({ name, model: 'mock/m', instructions: 'x', handoffs });
    const cog = new Cogitator({ llm: { backends: { mock: backend } } });

    const result = await cog.run(named('a', [named('b'), named('c')]), { input: 'go' });

    expect(result).toMatchObject({ output: 'b here', finalAgent: 'b' });
    expect(result.handoffs).toHaveLength(1);
    const told = requests[1].messages.filter((message) => message.role === 'tool');
    expect(told.map((message) => String(message.content))).toEqual([
      expect.stringContaining('"transferred":true'),
      expect.stringContaining('Not handed over'),
    ]);
    await cog.close();
  });

  it('leaves a default name alone when only a handoff with its own toolName looks the same', () => {
    const named = (name: string) => new Agent({ name, model: 'mock/m', instructions: 'x' });
    const desk = new Agent({
      name: 'desk',
      model: 'mock/m',
      instructions: 'x',
      handoffs: [
        { agent: named('Billing EU'), toolName: 'to_eu' },
        named('Billing/EU'),
        named('  (Returns) desk! '),
      ],
    });
    expect(handoffTools(desk).tools.map((t) => t.name)).toEqual([
      'to_eu',
      'transfer_to_Billing_EU',
      'transfer_to_Returns_desk',
    ]);
  });
});
