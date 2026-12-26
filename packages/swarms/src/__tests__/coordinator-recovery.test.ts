import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AgentRunPausedError } from '@cogitator-ai/core';
import type { RunResult, SwarmConfig } from '@cogitator-ai/types';
import { SwarmCoordinator, computeBackoffDelay } from '../coordinator';
import {
  createMockAgent,
  createMockCogitator,
  createMockRunResult,
} from './strategies/__mocks__/mock-helpers';

type ErrorHandling = NonNullable<SwarmConfig['errorHandling']>;

function coordinate(
  errorHandling: ErrorHandling,
  answer: Parameters<typeof createMockCogitator>[0],
  names = ['a', 'b', 'c']
) {
  const { cogitator, run } = createMockCogitator(answer);
  const coordinator = new SwarmCoordinator(cogitator, {
    name: 'recovery-swarm',
    strategy: 'round-robin',
    agents: names.map((name) => createMockAgent(name)),
    errorHandling,
  });
  return { coordinator, run };
}

const fails = (message = 'down') => Promise.reject<RunResult>(new Error(message));

describe('SwarmCoordinator error recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('retry', () => {
    const retry = (over: Partial<NonNullable<ErrorHandling['retry']>> = {}): ErrorHandling => ({
      onAgentFailure: 'retry',
      retry: { maxRetries: 2, backoff: 'constant', initialDelay: 1000, ...over },
    });

    it('should give up after maxRetries more turns, keeping the last error', async () => {
      const { coordinator, run } = coordinate(retry(), () =>
        fails(`down ${run.mock.calls.length}`)
      );

      const failed = coordinator.runAgent('a', 'go').catch((e: Error) => e);
      await vi.runAllTimersAsync();

      expect(await failed).toMatchObject({
        message: "Agent 'a' failed after 2 retries: down 3",
        cause: { message: 'down 3' },
      });
      expect(run).toHaveBeenCalledTimes(3);
    });

    it('should wait longer before every retry and return the first success', async () => {
      const at: number[] = [];
      const start = Date.now();
      const { coordinator } = coordinate(retry({ maxRetries: 9, backoff: 'exponential' }), () => {
        at.push(Date.now() - start);
        return at.length < 4 ? fails() : 'recovered';
      });

      const pending = coordinator.runAgent('a', 'go');
      await vi.runAllTimersAsync();

      expect((await pending).output).toBe('recovered');
      expect(at).toEqual([0, 1000, 3000, 7000]);
      expect(coordinator.getAgent('a')?.state).toBe('completed');
    });

    it('should not retry a turn that waits for an approval', async () => {
      const { coordinator, run } = coordinate(retry(), () =>
        run.mock.calls.length === 1
          ? fails()
          : createMockRunResult('', { status: 'paused' } as Partial<RunResult>)
      );

      const failed = coordinator.runAgent('a', 'go').catch((e: unknown) => e);
      await vi.runAllTimersAsync();

      expect(await failed).toBeInstanceOf(AgentRunPausedError);
      expect(run).toHaveBeenCalledTimes(2);
      expect(coordinator.getAgent('a')?.tokenCount).toBe(150);
    });

    it.each([
      ['exponential', [100, 200, 400, 500]],
      ['linear', [100, 200, 300, 400, 500, 500]],
      ['constant', [100, 100]],
    ] as const)('should delay with the backoff %s by %j', (backoff, delays) => {
      expect(delays.map((_, i) => computeBackoffDelay(backoff, i + 1, 100, 500))).toEqual(delays);
    });

    it('should not retry with maxRetries of 0', async () => {
      const { coordinator, run } = coordinate(retry({ maxRetries: 0 }), () => fails());

      await expect(coordinator.runAgent('a', 'go')).rejects.toThrow(/^down$/);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it.each(['during the turn', 'during the wait'])(
      'should not retry once the swarm is aborted %s',
      async (when) => {
        const { coordinator, run } = coordinate(retry(), () => {
          if (when === 'during the turn') coordinator.abort();
          return fails();
        });
        const failed = expect(coordinator.runAgent('a', 'go')).rejects.toThrow(
          when === 'during the turn' ? 'down' : 'Swarm execution aborted'
        );

        await vi.advanceTimersByTimeAsync(500);
        coordinator.abort();
        await failed;
        expect(vi.getTimerCount()).toBe(0);
        expect(run).toHaveBeenCalledTimes(1);
      }
    );
  });

  describe('failover', () => {
    it('should follow the chain to the first agent that answers', async () => {
      const { coordinator, run } = coordinate(
        { onAgentFailure: 'failover', failover: { a: 'b', b: 'c' } },
        (agent) => (agent.name === 'c' ? 'from c' : fails())
      );

      const result = await coordinator.runAgent('a', 'go', { extra: 1 });

      expect(result.output).toBe('from c');
      expect(run.mock.calls.map(([agent, options]) => [agent.name, options.input])).toEqual([
        ['a', 'go'],
        ['b', 'go'],
        ['c', 'go'],
      ]);
      expect(run.mock.calls[2][1].context).toMatchObject({ extra: 1 });
    });

    it('should fail when the chain ends or comes back to an agent that failed', async () => {
      const { coordinator, run } = coordinate(
        { onAgentFailure: 'failover', failover: { a: 'b', b: 'a' } },
        (agent) => fails(`${agent.name} down`)
      );

      await expect(coordinator.runAgent('a', 'go')).rejects.toThrow('b down');
      expect(run).toHaveBeenCalledTimes(2);
      await expect(coordinator.runAgent('c', 'go')).rejects.toThrow('c down');
    });
  });

  it('should answer for a failed agent with an empty result on skip, unless told to rethrow', async () => {
    const { coordinator } = coordinate({ onAgentFailure: 'skip' }, () => fails());

    expect(await coordinator.runAgent('a', 'go')).toMatchObject({
      output: '',
      runId: expect.stringMatching(/^run_skipped_/),
      agentId: coordinator.getAgent('a')?.agent.id,
      usage: { totalTokens: 0, cost: 0 },
      toolCalls: [],
    });
    expect(coordinator.getAgent('a')?.state).toBe('failed');
    await expect(coordinator.runAgent('a', 'go', undefined, { rethrow: true })).rejects.toThrow(
      'down'
    );
  });

  describe('circuit breaker', () => {
    const breaker: ErrorHandling = {
      onAgentFailure: 'abort',
      circuitBreaker: { enabled: true, threshold: 2, resetTimeout: 60_000 },
    };

    it('should stop all agents after failures of any, until the timeout or a reset', async () => {
      let healthy = false;
      const { coordinator, run } = coordinate(breaker, () =>
        healthy ? createMockRunResult('ok') : fails()
      );
      const open = "Circuit breaker is open for swarm 'recovery-swarm'";

      await expect(coordinator.runAgent('a', 'x')).rejects.toThrow('down');
      await expect(coordinator.runAgent('b', 'x')).rejects.toThrow('down');
      await expect(coordinator.runAgent('c', 'x')).rejects.toThrow(open);
      expect(run).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(60_000);
      await expect(coordinator.runAgent('c', 'x')).rejects.toThrow('down');
      await expect(coordinator.runAgent('c', 'x')).rejects.toThrow(open);

      healthy = true;
      coordinator.reset();
      await expect(coordinator.runAgent('c', 'x')).resolves.toBeDefined();
    });

    it('should count only failures in a row', async () => {
      let turn = 0;
      const { coordinator } = coordinate(breaker, () => (turn++ % 2 === 0 ? fails() : 'ok'));

      for (let i = 0; i < 3; i++) {
        await expect(coordinator.runAgent('a', 'x')).rejects.toThrow('down');
        await expect(coordinator.runAgent('a', 'x')).resolves.toBeDefined();
      }
    });

    it('should not break anything when it is not enabled', async () => {
      const { coordinator } = coordinate(
        {
          onAgentFailure: 'abort',
          circuitBreaker: { enabled: false, threshold: 1, resetTimeout: 60_000 },
        },
        () => fails()
      );

      await expect(coordinator.runAgent('a', 'x')).rejects.toThrow('down');
      await expect(coordinator.runAgent('a', 'x')).rejects.toThrow('down');
    });
  });
});
