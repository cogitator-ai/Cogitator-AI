import { describe, it, expect, expectTypeOf, vi } from 'vitest';
import { z } from 'zod';
import { functionNode, customNode, agentNode, toolNode, InMemoryApprovalStore } from '../index';
import type { NodeContext, WorkflowState } from '@cogitator-ai/types';
import type { Agent, Cogitator } from '@cogitator-ai/core';
import { Cogitator as RealCogitator, tool } from '@cogitator-ai/core';

interface TestState extends WorkflowState {
  count: number;
  label?: string;
}

function makeCtx(overrides: Partial<NodeContext<TestState>> = {}): NodeContext<TestState> {
  return {
    state: { count: 0 },
    nodeId: 'test-node',
    workflowId: 'wf-1',
    step: 0,
    ...overrides,
  };
}

describe('functionNode', () => {
  it('gives the function the state and input, and maps what it returns', async () => {
    const add = async (state: TestState, input?: unknown) => state.count + Number(input);
    const ctx = makeCtx({ state: { count: 5 }, input: 2 });

    const plain = functionNode<TestState, number>('add', add);
    expect(plain.name).toBe('add');
    expect(await plain.fn(ctx)).toEqual({ output: 7, state: undefined });

    const mapped = functionNode<TestState, number>('add', add, {
      stateMapper: (output) => {
        expectTypeOf(output).toEqualTypeOf<number>();
        return { count: output };
      },
    });
    expect(await mapped.fn(ctx)).toEqual({ output: 7, state: { count: 7 } });
  });
});

describe('customNode', () => {
  it('gives full control over context and result', async () => {
    const node = customNode<TestState>('custom', async (ctx) => ({
      state: { count: ctx.state.count + 100 },
      output: `step=${ctx.step}`,
    }));

    expect(node.name).toBe('custom');
    expect(await node.fn(makeCtx({ state: { count: 1 }, step: 3 }))).toEqual({
      state: { count: 101 },
      output: 'step=3',
    });
  });
});

describe('agentNode', () => {
  const mockAgent = { name: 'test-agent', instructions: 'do stuff', tools: [] } as unknown as Agent;

  it('throws when cogitator is not injected', async () => {
    await expect(agentNode(mockAgent).fn(makeCtx())).rejects.toThrow(
      'agentNode "test-agent" requires a Cogitator instance'
    );
  });

  it.each<[string, Parameters<typeof agentNode<TestState>>[1], unknown, object]>([
    ['the text it was handed', undefined, 'hello', { input: 'hello' }],
    ['other input as JSON', undefined, { foo: 'bar' }, { input: '{"foo":"bar"}' }],
    ['the state as JSON without input', undefined, undefined, { input: '{"count":42}' }],
    [
      'what inputMapper makes',
      { inputMapper: (state, input) => `${state.count} ${String(input)}` },
      'x',
      { input: '42 x' },
    ],
    ['its runOptions too', { runOptions: { timeout: 3000 } }, 'go', { input: 'go', timeout: 3000 }],
  ])('runs the agent with %s', async (_name, options, input, expected) => {
    const run = vi.fn().mockResolvedValue({ output: 'ok' });
    const ctx = { ...makeCtx({ state: { count: 42 }, input }), cogitator: { run } };

    await agentNode<TestState>(mockAgent, options).fn(ctx);
    expect(run).toHaveBeenCalledExactlyOnceWith(mockAgent, expected);
  });

  it('returns the answer, mapped into the state on request', async () => {
    const cogitator = { run: async () => ({ output: 'agent said hi' }) };
    const node = agentNode<TestState>(mockAgent, {
      stateMapper: (result) => ({ label: result.output }),
    });

    expect(await node.fn({ ...makeCtx(), cogitator } as NodeContext<TestState>)).toEqual({
      output: 'agent said hi',
      state: { label: 'agent said hi' },
    });
  });

  it('names the agent, workflow and node when the run fails, and keeps the cause', async () => {
    const cause = new Error('rate limited');
    const cogitator = { run: () => Promise.reject(cause) };

    await expect(
      agentNode(mockAgent).fn({ ...makeCtx(), cogitator } as NodeContext)
    ).rejects.toMatchObject({
      message: 'agentNode "test-agent" failed in workflow "wf-1", node "test-node": rate limited',
      cause,
    });
  });

  describe('cancellation with runOptions.signal', () => {
    function runCapturingSignal() {
      let received: AbortSignal | undefined;
      const cogitator = {
        run: vi.fn((_agent: Agent, options: { signal?: AbortSignal }) => {
          received = options.signal;
          return new Promise((resolve) => setTimeout(() => resolve({ output: 'ok' }), 0));
        }),
      } as unknown as Cogitator;
      return { cogitator, signal: () => received };
    }

    it.each(['node', 'caller'] as const)(
      'aborts the agent run when the %s signal aborts',
      async (which) => {
        const nodeController = new AbortController();
        const callerController = new AbortController();
        const { cogitator, signal } = runCapturingSignal();
        const node = agentNode(mockAgent, { runOptions: { signal: callerController.signal } });

        const running = node.fn({
          ...makeCtx({ input: 'go' }),
          cogitator,
          signal: nodeController.signal,
        } as NodeContext<TestState>);
        const reason = new Error('timed out');
        (which === 'node' ? nodeController : callerController).abort(reason);
        await running;

        expect(signal()?.reason).toBe(reason);
      }
    );

    it('aborts the resumed run when either signal aborts', async () => {
      for (const which of ['node', 'caller'] as const) {
        const nodeController = new AbortController();
        const callerController = new AbortController();
        const approvalStore = new InMemoryApprovalStore();
        let resumed: AbortSignal | undefined;
        const cogitator = {
          run: vi.fn().mockResolvedValue({
            output: '',
            status: 'paused',
            checkpoint: { id: 'cp-1' },
            pendingApprovals: [
              { toolCallId: 'c1', toolName: 'refund', arguments: {}, description: 'Refund' },
            ],
          }),
          resume: vi.fn(
            (_agent: Agent, _checkpoint: unknown, options: { signal?: AbortSignal }) => {
              resumed = options.signal;
              return new Promise((resolve) => setTimeout(() => resolve({ output: 'done' }), 0));
            }
          ),
        } as unknown as Cogitator;
        const node = agentNode(mockAgent, { runOptions: { signal: callerController.signal } });

        const running = node.fn({
          ...makeCtx({ input: 'go' }),
          cogitator,
          approvalStore,
          signal: nodeController.signal,
        } as NodeContext<TestState>);
        const request = await vi.waitFor(async () => {
          const [pending] = await approvalStore.getPendingRequests();
          if (!pending) throw new Error('no request yet');
          return pending;
        });
        await approvalStore.submitResponse({
          requestId: request.id,
          decision: true,
          respondedBy: 'manager',
          respondedAt: Date.now(),
        });
        await vi.waitFor(() => {
          if (!resumed) throw new Error('not resumed yet');
        });
        (which === 'node' ? nodeController : callerController).abort();
        await running;

        expect(resumed?.aborted, which).toBe(true);
      }
    });
  });
});

describe('toolNode', () => {
  it('runs the tool on the mapped arguments under the ids of the workflow and node', async () => {
    const seen: unknown[] = [];
    const multiply = tool({
      name: 'multiply',
      description: 'multiply',
      parameters: z.object({ x: z.number(), by: z.number() }),
      execute: async ({ x, by }, { runId, agentId }) => {
        seen.push({ runId, agentId });
        return x * by;
      },
    });
    const node = toolNode<TestState, { x: number; by: number }>(multiply, {
      argsMapper: (state, input) => ({ x: state.count, by: Number(input) }),
      stateMapper: (result) => ({ count: result as number }),
    });
    const ctx = { ...makeCtx({ state: { count: 7 }, input: 3 }), cogitator: new RealCogitator() };

    expect(node.name).toBe('multiply');
    expect(await node.fn(ctx)).toEqual({ output: 21, state: { count: 21 } });
    expect(seen).toEqual([{ runId: 'wf-1', agentId: 'workflow:wf-1:test-node' }]);
  });
});
