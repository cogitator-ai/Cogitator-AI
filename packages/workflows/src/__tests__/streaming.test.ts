import { describe, it, expect } from 'vitest';
import type { Cogitator } from '@cogitator-ai/core';
import type { StreamingWorkflowEvent } from '@cogitator-ai/types';
import { WorkflowExecutor } from '../executor';
import { WorkflowBuilder } from '../builder';

const executor = new WorkflowExecutor({} as Cogitator);

async function eventsOf(workflow: ReturnType<WorkflowBuilder['build']>) {
  const events: StreamingWorkflowEvent[] = [];
  for await (const event of executor.stream(workflow, { from: 'input' })) events.push(event);
  return events;
}

describe('WorkflowExecutor.stream', () => {
  it('tells what every node does and ends with the result', async () => {
    const workflow = new WorkflowBuilder('report')
      .addNode('collect', async (ctx) => {
        ctx.reportProgress?.(-10);
        ctx.reportProgress?.(50);
        ctx.reportProgress?.(150);
        return { output: 'data' };
      })
      .addNode(
        'write',
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { state: { written: true } };
        },
        { after: ['collect'] }
      )
      .build();

    const events = await eventsOf(workflow);

    expect(events).toMatchObject([
      { type: 'workflow_started', workflowName: 'report' },
      { type: 'node_started', nodeName: 'collect' },
      { type: 'node_progress', nodeName: 'collect', progress: 0 },
      { type: 'node_progress', nodeName: 'collect', progress: 50 },
      { type: 'node_progress', nodeName: 'collect', progress: 100 },
      { type: 'node_completed', nodeName: 'collect', output: 'data' },
      { type: 'node_started', nodeName: 'write' },
      { type: 'node_completed', nodeName: 'write' },
      { type: 'workflow_completed', result: { state: { from: 'input', written: true } } },
    ]);
    const [started, completed] = [events[0], events[events.length - 1]];
    if (started.type !== 'workflow_started' || completed.type !== 'workflow_completed') {
      throw new Error('unexpected events');
    }
    expect(started.workflowId).toMatch(/^wf_/);
    expect(completed.workflowId).toBe(started.workflowId);
    expect(completed.result.workflowId).toBe(started.workflowId);
  });

  it('tells which node failed and still ends with the result', async () => {
    const error = new Error('Test error');
    const workflow = new WorkflowBuilder('failing')
      .addNode('failing', () => Promise.reject(error))
      .build();

    expect((await eventsOf(workflow)).slice(1)).toMatchObject([
      { type: 'node_started', nodeName: 'failing' },
      { type: 'node_error', nodeName: 'failing', error },
      { type: 'workflow_completed', result: { error } },
    ]);
  });
});
