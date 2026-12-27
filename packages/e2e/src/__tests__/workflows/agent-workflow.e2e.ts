import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { z } from 'zod';
import { Agent, Cogitator, tool, type Tool } from '@cogitator-ai/core';
import {
  NodeTimeoutError,
  PostgresApprovalStore,
  WorkflowBuilder,
  WorkflowExecutor,
  agentNode,
  createMetricsCollector,
  subworkflowNode,
  subworkflowWorkflowNode,
} from '@cogitator-ai/workflows';
import type { WorkflowState } from '@cogitator-ai/types';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const MODEL = 'qwen2.5:0.5b';

const agentNamed = (name: string, tools: Tool[] = []) =>
  new Agent({ name, model: `ollama/${MODEL}`, instructions: `You are ${name}.`, tools });

const runtimeOn = (baseUrl: string) =>
  new Cogitator({ llm: { providers: { ollama: { baseUrl } }, retry: false } });

interface ReviewState extends WorkflowState {
  topic: string;
  draft?: string;
  facts?: string;
  polished?: string;
  merged?: string;
}

describe('Workflows: agent nodes of a real runtime', () => {
  let fake: FakeOllama;
  let cogitator: Cogitator;

  beforeEach(async () => {
    fake = await startFakeOllama(
      (messages) => {
        const name = /You are (\w+)\./.exec(messages[0]!.content)?.[1];
        const last = messages.at(-1)!;
        if (name === 'clerk' && last.role !== 'tool') {
          return { toolCalls: [{ name: 'refund', arguments: { order: 'A-17' } }] };
        }
        return { content: `${name}(${last.content})` };
      },
      [MODEL]
    );
    cogitator = runtimeOn(fake.url);
  });

  afterEach(async () => {
    await cogitator.close();
    await fake.close();
  });

  it('hand their answers on through branches, a subworkflow and one join', async () => {
    const polish = new WorkflowBuilder<{ text: string; done?: string }>('polish')
      .initialState({ text: '' })
      .addNode(
        'edit',
        agentNode<{ text: string; done?: string }>(agentNamed('editor'), {
          inputMapper: (state) => state.text,
          stateMapper: (result) => ({ done: result.output }),
        })
      )
      .build();
    let joins = 0;
    const workflow = new WorkflowBuilder<ReviewState>('review')
      .initialState({ topic: '' })
      .addParallel('fan', ['write', 'check'])
      .addNode(
        'write',
        agentNode<ReviewState>(agentNamed('writer'), {
          inputMapper: (state) => state.topic,
          stateMapper: (result) => ({ draft: result.output }),
        })
      )
      .addNode(
        'check',
        agentNode<ReviewState>(agentNamed('checker'), {
          inputMapper: (state) => state.topic,
          stateMapper: (result) => ({ facts: result.output }),
        })
      )
      .addNode(
        'polish',
        subworkflowWorkflowNode(
          subworkflowNode<ReviewState, { text: string; done?: string }>('polish', {
            workflow: polish,
            inputMapper: (state) => ({ text: state.draft ?? '' }),
            outputMapper: (result, state) => ({ ...state, polished: result.state.done }),
          })
        ),
        { after: ['write'] }
      )
      .addNode(
        'merge',
        async ({ state }) => {
          joins++;
          return { state: { merged: `${state.polished} + ${state.facts}` } };
        },
        { after: ['polish', 'check'] }
      )
      .build();
    const metricsCollector = createMetricsCollector();

    const result = await new WorkflowExecutor(cogitator).execute(
      workflow,
      { topic: 'Redis' },
      { metricsCollector }
    );

    expect(result.error).toBeUndefined();
    expect(result.state.merged).toBe('editor(writer(Redis)) + checker(Redis)');
    expect(joins).toBe(1);
    expect(fake.requests).toHaveLength(3);
    expect(metricsCollector.getWorkflowMetrics('review')?.successCount).toBe(1);
  });

  it('that time out hang up on the model and fail the run', async () => {
    let closed = false;
    const silent = createServer((_req, res) => {
      res.once('close', () => {
        closed = true;
      });
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const waiting = runtimeOn(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`);
    const after = vi.fn(async () => ({}));
    const workflow = new WorkflowBuilder('slow')
      .addNode('essay', agentNode(agentNamed('writer'), { inputMapper: () => 'Write' }), {
        config: { timeout: 300 },
      })
      .addNode('publish', after, { after: ['essay'] })
      .build();

    try {
      const result = await new WorkflowExecutor(waiting).execute(workflow);

      expect(result.error).toBeInstanceOf(NodeTimeoutError);
      expect(after).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 5_000 });
    } finally {
      await waiting.close();
      silent.closeAllConnections();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });

  const postgresUrl = process.env.TEST_POSTGRES_URL;

  it.skipIf(!postgresUrl)(
    'wait for the approval of a tool call another process gives through Postgres',
    async () => {
      const tablePrefix = `wf_agent_approvals_${Date.now()}`;
      const pools = [0, 1].map(() => new pg.Pool({ connectionString: postgresUrl }));
      const [worker, office] = pools.map(
        (client) => new PostgresApprovalStore({ client, tablePrefix, pollInterval: 50 })
      );
      const refunded: string[] = [];
      const refund = tool({
        name: 'refund',
        description: 'Refund an order by its id',
        parameters: z.object({ order: z.string() }),
        requiresApproval: true,
        execute: async ({ order }) => {
          refunded.push(order);
          return `refunded ${order}`;
        },
      });
      const workflow = new WorkflowBuilder<{ answer?: string }>('refunds')
        .initialState({})
        .addNode(
          'pay',
          agentNode<{ answer?: string }>(agentNamed('clerk', [refund]), {
            inputMapper: () => 'Refund order A-17.',
            stateMapper: (result) => ({ answer: result.output }),
          })
        )
        .build();

      try {
        const running = new WorkflowExecutor(cogitator).execute(workflow, undefined, {
          approvalStore: worker,
        });
        const request = await vi.waitFor(
          async () => {
            const [found] = await office!.getPendingRequests();
            expect(found?.title).toBe('Allow clerk to call refund?');
            return found!;
          },
          { timeout: 5_000 }
        );
        expect(refunded).toEqual([]);
        await office!.submitResponse({
          requestId: request.id,
          decision: true,
          respondedBy: 'manager',
          respondedAt: Date.now(),
        });

        const result = await running;
        expect(result.error).toBeUndefined();
        expect(refunded).toEqual(['A-17']);
        expect(result.state.answer).toContain('refunded A-17');
        expect(fake.requests).toHaveLength(2);
      } finally {
        worker!.dispose();
        office!.dispose();
        await pools[0]!.query(
          `DROP TABLE IF EXISTS ${tablePrefix}_requests, ${tablePrefix}_responses`
        );
        for (const pool of pools) await pool.end();
      }
    }
  );
});
