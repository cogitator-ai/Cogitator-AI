import { describe, it, expect } from 'vitest';
import type { AddLoopOptions, WorkflowState } from '@cogitator-ai/types';
import { WorkflowBuilder } from '../builder';
import { customNode } from '../nodes';

const noop = async () => ({});

describe('WorkflowBuilder edges', () => {
  it('connects nodes, conditions, loops and fan-outs as declared', () => {
    const condition = () => 'fan';
    const repeat = () => false;
    const workflow = new WorkflowBuilder<{ value: number }>('all kinds')
      .initialState({ value: 1 })
      .addNode('start', noop)
      .addConditional('route', condition, { after: ['start'] })
      .addParallel('fan', ['a'], { after: ['route'] })
      .addNode('a', noop)
      .addNode('b', noop, { after: ['fan'] })
      .addNode('merge', noop, { after: ['a', 'b'] })
      .addLoop('again', { condition: repeat, back: 'start', exit: 'end', after: ['merge'] })
      .addNode('end', noop, { after: ['again'] })
      .build();

    expect(workflow).toMatchObject({
      name: 'all kinds',
      initialState: { value: 1 },
      entryPoint: 'start',
    });
    expect([...workflow.nodes.keys()].sort()).toEqual(
      ['a', 'again', 'b', 'end', 'fan', 'merge', 'route', 'start'].sort()
    );
    expect(workflow.edges).toEqual([
      { type: 'sequential', from: 'a', to: 'merge' },
      { type: 'sequential', from: 'b', to: 'merge' },
      { type: 'sequential', from: 'start', to: 'route' },
      { type: 'sequential', from: 'merge', to: 'again' },
      { type: 'conditional', from: 'route', condition, targets: ['fan'] },
      { type: 'loop', from: 'again', condition: repeat, back: 'start', exit: 'end' },
      { type: 'parallel', from: 'fan', to: ['a', 'b'] },
    ]);
  });

  it('puts the options of addNode over the config a node factory made', () => {
    const node = customNode('made', noop);
    node.config = { retries: 1, timeout: 50 };
    const workflow = new WorkflowBuilder('config')
      .addNode('made', node, { config: { retries: 3 } })
      .build();
    expect(workflow.nodes.get('made')?.config).toEqual({ retries: 3, timeout: 50 });
  });
});

describe('WorkflowBuilder entry point', () => {
  it('is the only node nothing leads to, or the one named', () => {
    const fan = new WorkflowBuilder('fan')
      .addParallel('fan', ['a', 'b'])
      .addNode('a', noop)
      .addNode('b', noop);
    expect(fan.build().entryPoint).toBe('fan');

    const roots = new WorkflowBuilder('two-roots').addNode('a', noop).addNode('b', noop);
    expect(() => roots.build()).toThrow('multiple root nodes: a, b');
    expect(roots.entryPoint('b').build().entryPoint).toBe('b');
  });

  it.each<[string, WorkflowBuilder, string]>([
    ['no nodes', new WorkflowBuilder('empty'), 'Workflow has no nodes'],
    [
      'an entry point that does not exist',
      new WorkflowBuilder('invalid').addNode('start', noop).entryPoint('gone'),
      "Entry point 'gone' not found",
    ],
    [
      'only nodes that wait for each other',
      new WorkflowBuilder('cycle')
        .addNode('a', noop, { after: ['b'] })
        .addNode('b', noop, { after: ['a'] }),
      'no root node',
    ],
  ])('refuses a workflow with %s', (_name, builder, message) => {
    expect(() => builder.build()).toThrow(message);
  });
});

describe('WorkflowBuilder references', () => {
  const start = () => new WorkflowBuilder<WorkflowState>('refs').addNode('start', noop);
  const loop = (overrides: Partial<AddLoopOptions<WorkflowState>>) =>
    start().addLoop('loop', {
      condition: () => false,
      back: 'start',
      exit: 'start',
      after: ['start'],
      ...overrides,
    });

  it.each<[string, WorkflowBuilder, string]>([
    ['node', start().addNode('b', noop, { after: ['gone'] }), "unknown node 'gone'"],
    ['fan-out', start().addParallel('b', ['gone'], { after: ['start'] }), "unknown node 'gone'"],
    ['loop start', loop({ back: 'gone' }), "unknown back node 'gone'"],
    ['loop exit', loop({ exit: 'gone' }), "unknown exit node 'gone'"],
    [
      'loop neighbour',
      loop({}).addNode('orphan', noop, { after: ['loop'] }),
      "'orphan' runs after loop 'loop'",
    ],
  ])('refuses a %s it cannot follow', (_name, builder, message) => {
    expect(() => builder.build()).toThrow(message);
  });

  it('refuses a name that is taken, whatever kind of node has it', () => {
    const again = "Duplicate node name 'start'";
    expect(() => start().addNode('start', noop)).toThrow(again);
    expect(() => start().addConditional('start', () => 'x')).toThrow(again);
    expect(() => start().addParallel('start', [])).toThrow(again);
    expect(() =>
      start().addLoop('start', { condition: () => false, back: 'x', exit: 'y' })
    ).toThrow(again);
  });
});
