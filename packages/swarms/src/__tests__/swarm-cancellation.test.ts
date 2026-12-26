import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent } from '@cogitator-ai/core';
import type { SwarmConfig } from '@cogitator-ai/types';
import { Swarm, SwarmTimeoutError } from '../swarm';
import {
  createMockAgent,
  createMockCogitator,
  sleep,
  untilAborted,
} from './strategies/__mocks__/mock-helpers';

const roundRobin: SwarmConfig = {
  name: 'one-agent',
  strategy: 'round-robin',
  agents: [createMockAgent('a')],
};

const pipeline: SwarmConfig = {
  name: 'two-stages',
  strategy: 'pipeline',
  stages: [
    { name: 'draft', agent: createMockAgent('writer') },
    { name: 'review', agent: createMockAgent('editor') },
  ],
};

describe('ending a swarm run early', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('timeout', () => {
    it('should reject with SwarmTimeoutError, cancel the turn and leave the swarm usable', async () => {
      const { cogitator, run } = createMockCogitator((agent, options) =>
        options.input === 'slow' ? untilAborted(agent, options) : 'quick'
      );
      const swarm = new Swarm(cogitator, roundRobin);
      const failed = swarm.run({ input: 'slow', timeout: 20 }).catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(19);
      expect(run.mock.calls[0][1].signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      const error = await failed;
      expect(error).toBeInstanceOf(SwarmTimeoutError);
      expect(error).toMatchObject({
        message: "Swarm 'one-agent' timed out after 20ms",
        swarmName: 'one-agent',
        timeoutMs: 20,
      });
      expect(run.mock.calls[0][1].signal?.aborted).toBe(true);
      expect(swarm.isAborted()).toBe(false);
      expect((await swarm.run({ input: 'fast', timeout: 20 })).output).toBe('quick');
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([3_000_000_000, 0])('should take a timeout of %s as none', async (timeout) => {
      const { cogitator } = createMockCogitator(async () => {
        await sleep(10);
        return 'ok';
      });

      const pending = new Swarm(cogitator, roundRobin).run({ input: 'go', timeout });
      await vi.runAllTimersAsync();

      expect((await pending).output).toBe('ok');
    });

    it('should start no more agents once it has rejected', async () => {
      const { cogitator, run } = createMockCogitator(async () => {
        await sleep(60);
        return 'late';
      });
      const failed = expect(
        new Swarm(cogitator, pipeline).run({ input: 'go', timeout: 20 })
      ).rejects.toBeInstanceOf(SwarmTimeoutError);

      await vi.runAllTimersAsync();

      await failed;
      expect(run.mock.calls.map(([agent]) => agent.name)).toEqual(['writer']);
    });

    it('should not retry the turn it cancelled', async () => {
      const { cogitator, run } = createMockCogitator(untilAborted);
      const failed = expect(
        new Swarm(cogitator, {
          ...roundRobin,
          errorHandling: {
            onAgentFailure: 'retry',
            retry: { maxRetries: 3, backoff: 'constant', initialDelay: 1 },
          },
        }).run({ input: 'go', timeout: 20 })
      ).rejects.toBeInstanceOf(SwarmTimeoutError);

      await vi.runAllTimersAsync();

      await failed;
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('should not let the agents of the old run into the next one', async () => {
      const { cogitator, run } = createMockCogitator(async (agent, options) => {
        if (agent.name !== 'writer') return 'reviewed';
        if (options.input !== 'slow') return 'fast draft';
        await sleep(60);
        return 'slow draft';
      });
      const swarm = new Swarm(cogitator, pipeline);
      const failed = expect(swarm.run({ input: 'slow', timeout: 20 })).rejects.toBeInstanceOf(
        SwarmTimeoutError
      );
      await vi.advanceTimersByTimeAsync(20);
      await failed;

      const next = swarm.run({ input: 'fast' });
      await vi.runAllTimersAsync();
      await next;

      const reviews = run.mock.calls.filter(([agent]) => agent.name === 'editor');
      expect(reviews).toHaveLength(1);
      expect(reviews[0][1].input).toContain('fast draft');
    });
  });

  describe('signal of the caller', () => {
    it('should end the run with the reason of the caller and cancel the turn', async () => {
      const { cogitator, run } = createMockCogitator(untilAborted);
      const controller = new AbortController();
      const failed = expect(
        new Swarm(cogitator, roundRobin).run({ input: 'go', signal: controller.signal })
      ).rejects.toThrow('caller gave up');
      await vi.advanceTimersByTimeAsync(0);

      controller.abort(new Error('caller gave up'));

      await failed;
      expect(run.mock.calls[0][1].signal?.aborted).toBe(true);
    });

    it('should not start with a signal that is already aborted', async () => {
      const { cogitator, run } = createMockCogitator();
      const swarm = new Swarm(cogitator, roundRobin);

      await expect(
        swarm.run({ input: 'go', signal: AbortSignal.abort(new Error('too late')) })
      ).rejects.toThrow('too late');
      await expect(
        swarm.run({ input: 'go', signal: AbortSignal.abort('no error') })
      ).rejects.toThrow('Swarm run aborted');
      expect(run).not.toHaveBeenCalled();
      await expect(swarm.run({ input: 'go' })).resolves.toBeDefined();
    });
  });

  it('should cancel the agents a failed run left working', async () => {
    const agent = (name: string) =>
      new Agent({ name, model: 'ollama/test', instructions: name, tools: [] });
    const { cogitator, run } = createMockCogitator((who, options) => {
      if (who.name === 'worker') return untilAborted(who, options);
      const delegate = who.tools.find((t) => t.name === 'delegate_task');
      void Promise.resolve(
        delegate?.execute(
          { worker: 'worker', task: 'long work' },
          { agentId: 'boss', runId: 'r', signal: new AbortController().signal }
        )
      ).catch(() => {});
      return sleep(10).then(() => Promise.reject(new Error('boss broke')));
    });
    const swarm = new Swarm(cogitator, {
      name: 'left-behind',
      strategy: 'hierarchical',
      supervisor: agent('boss'),
      workers: [agent('worker')],
    });
    const failed = expect(swarm.run({ input: 'go' })).rejects.toThrow('boss broke');

    await vi.runAllTimersAsync();

    await failed;
    const worker = run.mock.calls.find(([who]) => who.name === 'worker');
    expect(worker?.[1].signal?.aborted).toBe(true);
  });

  it('should stop a run on abort and announce it, until a reset', async () => {
    const { cogitator } = createMockCogitator(untilAborted);
    const swarm = new Swarm(cogitator, roundRobin);
    const types: string[] = [];
    swarm.on('*', (e) => {
      types.push(e.type);
    });
    const failed = expect(swarm.run({ input: 'go' })).rejects.toThrow('run cancelled');
    await vi.advanceTimersByTimeAsync(0);

    swarm.abort();
    await failed;

    expect(swarm.isAborted()).toBe(true);
    await expect(swarm.run({ input: 'go' })).rejects.toThrow('Swarm execution aborted');
    await swarm.reset();
    expect(swarm.isAborted()).toBe(false);
    expect(types.filter((t) => t.startsWith('swarm:'))).toEqual([
      'swarm:start',
      'swarm:aborted',
      'swarm:error',
      'swarm:start',
      'swarm:error',
      'swarm:reset',
    ]);
  });

  it('should hold the next agent back while paused', async () => {
    const { cogitator, run } = createMockCogitator((agent) => {
      if (agent.name === 'writer') swarm.pause();
      return 'ok';
    });
    const swarm = new Swarm(cogitator, pipeline);
    const types: string[] = [];
    swarm.on('*', (e) => {
      if (e.type === 'swarm:paused' || e.type === 'swarm:resumed') types.push(e.type);
    });

    const pending = swarm.run({ input: 'go' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(swarm.isPaused()).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);

    swarm.resume();
    await vi.advanceTimersByTimeAsync(100);
    await pending;
    expect(swarm.isPaused()).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
    expect(types).toEqual(['swarm:paused', 'swarm:resumed']);
  });
});
