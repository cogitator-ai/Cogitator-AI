import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type {
  AgentConfig,
  ChatRequest,
  ChatResponse,
  CogitatorConfig,
  LLMBackend,
  RunCheckpoint,
} from '@cogitator-ai/types';
import { ErrorCode } from '@cogitator-ai/types';
import { Agent } from '../agent';
import { Cogitator } from '../cogitator';
import { InMemoryDurableRunStore } from '../cogitator/durable-stores';
import { tool } from '../tool';
import { answer, callTools, deferred, scriptedBackend } from './helpers/scripted-backend';
import type { ScriptedTurn } from './helpers/scripted-backend';

const open: Cogitator[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(open.splice(0).map((cog) => cog.close()));
});

const waits = (backend: LLMBackend): LLMBackend =>
  Object.assign(backend, { supportsCompletionWindow: true });

function setup(turns: ScriptedTurn[], config: CogitatorConfig = {}, plain: ScriptedTurn[] = []) {
  const slow = scriptedBackend(turns);
  const usual = scriptedBackend(plain);
  const cog = new Cogitator({
    memory: { adapter: 'memory' },
    ...config,
    llm: {
      backends: { slow: waits(slow.backend), usual: usual.backend },
      pricing: { 'slow/m': { input: 10, output: 100 }, 'usual/m': { input: 10, output: 100 } },
      retry: false,
    },
  });
  open.push(cog);
  return { cog, slow: slow.requests, usual: usual.requests };
}
const agentOf = (config: Partial<AgentConfig> = {}) =>
  new Agent({ id: 'dev', name: 'dev', model: 'slow/m', instructions: 'Work.', ...config });
const discounted = (content: string): ChatResponse => {
  const response = answer(content);
  return { ...response, usage: { ...response.usage, discount: 0.4 } };
};
const look = tool({
  name: 'look',
  description: 'Looks',
  parameters: z.object({}),
  execute: async () => 'seen',
});
const never = () => new Promise<never>(() => undefined);

describe('completionWindow', () => {
  it('sends every turn of the run to the queue under the id of the run', async () => {
    const { cog, slow } = setup([
      callTools([{ id: 'l1', name: 'look', arguments: {} }]),
      answer('done'),
    ]);
    const result = await cog.run(agentOf({ tools: [look] }), {
      input: 'Go',
      completionWindow: '8h',
    });

    const order = { window: '8h', continuationId: result.runId };
    expect(slow.map((request) => request.queued)).toMatchObject([order, order]);
    expect(slow[0]?.queued?.store).toBeUndefined();
  });

  it('takes the setting of the agent, which a run turns off', async () => {
    const { cog, slow } = setup([answer('done')]);
    const agent = agentOf({ completionWindow: '2h' });
    await cog.run(agent, { input: 'Go' });
    await cog.run(agent, { input: 'Go', completionWindow: false });
    expect(slow.map((request) => request.queued?.window)).toEqual(['2h', undefined]);
  });

  it('counts the discount in the cost of the run', async () => {
    const { cog } = setup([discounted('done')]);
    const result = await cog.run(agentOf(), { input: 'Go', completionWindow: '8h' });
    expect(result.usage.cost).toBeCloseTo(((10 * 10 + 5 * 100) / 1_000_000) * 0.6, 12);
  });

  it('fails before it asks a model without windows', async () => {
    const { cog, usual } = setup([], {}, [answer('at full price')]);
    await expect(
      cog.run(agentOf({ model: 'usual/m' }), { input: 'Go', completionWindow: '2h' })
    ).rejects.toMatchObject({
      code: ErrorCode.CONFIGURATION_ERROR,
      message: expect.stringContaining('usual/m has no completion window') as string,
    });
    expect(usual).toHaveLength(0);
  });

  it('asks fallback models at once', async () => {
    const broken = () => {
      throw Object.assign(new Error('ECONNRESET timeout'), { code: 'ECONNRESET' });
    };
    const { cog, slow, usual } = setup([broken], {}, [answer('from the other')]);
    const result = await cog.run(agentOf({ fallbackModels: ['usual/m'] }), {
      input: 'Go',
      completionWindow: '2h',
    });
    expect(result.output).toBe('from the other');
    expect(usual[0]?.queued).toBeUndefined();
    expect(slow[0]?.queued?.abandoned?.aborted).toBe(true);
  });

  it('has no default, step or chunk timeout, and keeps the one it was given', async () => {
    vi.useFakeTimers();
    const late = (ms: number) => () =>
      new Promise<ChatResponse>((resolve) => setTimeout(() => resolve(answer('late')), ms));
    const { cog } = setup([late(5 * 3_600_000)], { limits: { defaultTimeout: 1_000 } });
    const waiting = cog.run(agentOf(), {
      input: 'Go',
      completionWindow: '8h',
      stream: true,
      onToken: () => undefined,
      timeouts: { stepMs: 1_000, chunkMs: 1_000 },
    });
    await vi.advanceTimersByTimeAsync(6 * 3_600_000);
    expect((await waiting).output).toBe('late');

    const bounded = cog.run(agentOf(), {
      input: 'Go',
      completionWindow: '8h',
      timeouts: { totalMs: 60_000 },
    });
    bounded.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(61_000);
    await expect(bounded).rejects.toMatchObject({ code: ErrorCode.RUN_TIMEOUT });
  });

  it('outlasts the default timeout after a handoff to an agent with a window', async () => {
    vi.useFakeTimers();
    const hours = () =>
      new Promise<ChatResponse>((resolve) =>
        setTimeout(() => resolve(answer('from the night shift')), 3 * 3_600_000)
      );
    const { cog } = setup([hours], { limits: { defaultTimeout: 60_000 } }, [
      callTools([{ id: 'h1', name: 'transfer_to_night', arguments: {} }]),
    ]);
    const night = agentOf({ id: 'night', name: 'night', completionWindow: '8h' });
    const waiting = cog.run(agentOf({ model: 'usual/m', handoffs: [night] }), { input: 'Go' });
    waiting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(4 * 3_600_000);
    expect((await waiting).output).toBe('from the night shift');
  });

  it('keeps its window over a pause', async () => {
    const ask = tool({ ...look, name: 'ask', requiresApproval: true });
    const { cog, slow } = setup([
      callTools([{ id: 'a1', name: 'ask', arguments: {} }]),
      answer('done'),
    ]);
    const agent = agentOf({ tools: [ask] });
    const paused = await cog.run(agent, { input: 'Go', completionWindow: '2h' });
    const checkpoint = JSON.parse(JSON.stringify(paused.checkpoint)) as RunCheckpoint;
    await cog.resume(agent, checkpoint, { decisions: { a1: { approved: true } } });
    expect(slow.map((request) => request.queued?.window)).toEqual(['2h', '2h']);
  });

  describe('of a durable run', () => {
    const durable = (store: InMemoryDurableRunStore): CogitatorConfig => ({
      memory: undefined,
      durable: { store, owner: 'host-a', takeoverOnRestart: true },
    });
    const ordering =
      (id: string, then: () => Promise<ChatResponse> = never) =>
      async (request: ChatRequest) => {
        await request.queued?.onQueued?.(id);
        return then();
      };

    it('stores the answer and fetches the same one after a restart', async () => {
      const store = new InMemoryDurableRunStore();
      const agent = agentOf({ tools: [look] });
      const first = setup(
        [callTools([{ id: 'l1', name: 'look', arguments: {} }]), ordering('resp_7')],
        durable(store)
      );
      first.cog
        .run(agent, { input: 'Go', threadId: 't', completionWindow: '8h' })
        .catch(() => undefined);
      await vi.waitFor(() => expect(first.slow).toHaveLength(2));
      expect(first.slow[1]?.queued).toMatchObject({ store: true });
      expect(first.slow[1]?.queued?.responseId).toBeUndefined();
      await first.cog.close();

      const second = setup([ordering('resp_7')], durable(store));
      const again = await second.cog.recoverRuns({ agents: [agent] });
      again.resumed[0]?.handle.result.catch(() => undefined);
      await vi.waitFor(() => expect(second.slow).toHaveLength(1));
      expect(second.slow[0]?.queued).toMatchObject({ window: '8h', responseId: 'resp_7' });
      await second.cog.close();

      const third = setup(
        [callTools([{ id: 'l2', name: 'look', arguments: { again: true } }]), answer('done')],
        durable(store)
      );
      const { resumed } = await third.cog.recoverRuns({ agents: [agent] });
      const result = await resumed[0]!.handle.result;
      expect(result.output).toBe('done');
      expect(third.slow.map((request) => request.queued?.responseId)).toEqual([
        'resp_7',
        undefined,
      ]);
      expect(third.slow[0]?.messages.map((message) => message.role)).toEqual(
        first.slow[1]?.messages.map((message) => message.role)
      );
    });

    it('takes the answer before the messages that came while it waited', async () => {
      const store = new InMemoryDurableRunStore();
      const agent = agentOf();
      const first = setup([ordering('resp_1')], durable(store));
      const handle = first.cog.start(agent, { input: 'Go', threadId: 't', completionWindow: '2h' });
      handle.result.catch(() => undefined);
      await vi.waitFor(() => expect(first.slow).toHaveLength(1));
      handle.steer('And the tests?');
      await new Promise((resolve) => setTimeout(resolve, 20));
      await first.cog.close();

      const second = setup([answer('first answer'), answer('and the tests')], durable(store));
      const { resumed } = await second.cog.recoverRuns({ agents: [agent] });
      expect((await resumed[0]!.handle.result).output).toBe('and the tests');
      expect(second.slow[0]?.messages.at(-1)?.content).toBe('Go');
      expect(second.slow[1]?.messages.slice(-2).map((message) => message.content)).toEqual([
        'first answer',
        'And the tests?',
      ]);
    });

    it('does not take an answer it had already', async () => {
      const store = new InMemoryDurableRunStore();
      const hanging = deferred<string>();
      const agent = agentOf({ tools: [{ ...look, execute: () => hanging.promise }] });
      const first = setup(
        [ordering('resp_1', async () => callTools([{ id: 'l1', name: 'look', arguments: {} }]))],
        durable(store)
      );
      const calls: string[] = [];
      first.cog
        .run(agent, {
          input: 'Go',
          threadId: 't',
          completionWindow: '2h',
          onToolCall: (call) => calls.push(call.id),
        })
        .catch(() => undefined);
      await vi.waitFor(() => expect(calls).toEqual(['l1']));
      await first.cog.close();

      const second = setup([answer('done')], durable(store));
      const { resumed } = await second.cog.recoverRuns({ agents: [agent] });
      expect((await resumed[0]!.handle.result).output).toBe('done');
      expect(second.slow[0]?.queued?.responseId).toBeUndefined();
    });

    it('leaves the answer in the queue when the run is suspended', async () => {
      const store = new InMemoryDurableRunStore();
      const { cog, slow } = setup([ordering('resp_1')], {
        durable: { store, owner: 'host-a', storeRetries: 0 },
      });
      vi.spyOn(store, 'append').mockRejectedValue(new Error('the store is down'));
      await expect(
        cog.run(agentOf(), { input: 'Go', completionWindow: '2h' })
      ).rejects.toMatchObject({ code: ErrorCode.RUN_SUSPENDED });
      expect(slow[0]?.queued?.keepOnAbort?.()).toBe(true);
      expect(slow[0]?.queued?.abandoned?.aborted).toBe(false);
    });

    it('has the answer cancelled when the run is, not only its process', async () => {
      const { cog, slow } = setup([ordering('resp_1')], durable(new InMemoryDurableRunStore()));
      const handle = cog.start(agentOf(), { input: 'Go', completionWindow: '2h' });
      await vi.waitFor(() => expect(slow).toHaveLength(1));
      handle.abort('enough');
      await expect(handle.result).rejects.toThrow('enough');
      expect(slow[0]?.queued?.keepOnAbort?.()).toBe(false);
    });
  });
});
