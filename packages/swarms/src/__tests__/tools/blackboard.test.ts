import { describe, it, expect } from 'vitest';
import type { ToolContext } from '@cogitator-ai/types';
import { createBlackboardTools } from '../../tools/blackboard';
import { InMemoryBlackboard } from '../../communication/blackboard';

const ctx: ToolContext = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

function setup(sections: Record<string, unknown> = {}) {
  const board = new InMemoryBlackboard({ enabled: true, sections, trackHistory: true });
  return { board, tools: createBlackboardTools(board, 'agent') };
}

describe('blackboard tools', () => {
  it('reads a section or one key of it, and says when there is none', async () => {
    const { tools } = setup({ plan: { goal: 'ship', empty: null }, count: 3, none: null });
    const read = (section: string, key?: string) =>
      tools.readBlackboard.execute({ section, key }, ctx);

    expect(await read('count')).toEqual({ found: true, section: 'count', data: 3 });
    expect(await read('plan', 'goal')).toMatchObject({ found: true, key: 'goal', data: 'ship' });
    expect(await read('nope')).toEqual({ found: false, section: 'nope', data: null });
    for (const [section, key] of [
      ['plan', 'owner'],
      ['count', 'value'],
      ['none', 'value'],
    ]) {
      expect(await read(section, key)).toEqual({ found: false, section, key, data: null });
    }
  });

  it('replaces a section under the name of the agent', async () => {
    const { board, tools } = setup({ obj: { a: 1 } });

    const result = await tools.writeBlackboard.execute({ section: 'obj', data: { b: 2 } }, ctx);

    expect(result).toEqual({ written: true, section: 'obj', merged: false });
    expect(board.getSection('obj')).toMatchObject({ data: { b: 2 }, modifiedBy: 'agent' });
  });

  it.each([
    ['an object into an object', { a: 1, b: 1 }, { b: 2 }, { a: 1, b: 2 }, true],
    ['a list into a list', [1], [2, 3], [1, 2, 3], true],
    ['any other value into a list', [1], { item: 2 }, [1, { item: 2 }], true],
    ['nothing but replaces a primitive', 3, { x: 1 }, { x: 1 }, false],
    ['nothing but replaces an object by a list', { a: 1 }, [1], [1], false],
  ])('merges %s', async (_name, existing, data, expected, merged) => {
    const { board, tools } = setup({ section: existing });

    const result = await tools.writeBlackboard.execute(
      { section: 'section', data, merge: true },
      ctx
    );

    expect(board.read('section')).toEqual(expected);
    expect(result).toMatchObject({ written: true, merged });
  });

  it('merges into a missing section by creating it', async () => {
    const { board, tools } = setup();

    await tools.writeBlackboard.execute({ section: 'fresh', data: { x: 1 }, merge: true }, ctx);

    expect(board.read('fresh')).toEqual({ x: 1 });
  });

  it('appends to a list and tells the agent when a section is none', async () => {
    const { board, tools } = setup({ list: [1], text: 'x' });

    expect(await tools.appendBlackboard.execute({ section: 'list', item: 2 }, ctx)).toEqual({
      appended: true,
      section: 'list',
    });
    expect(await tools.appendBlackboard.execute({ section: 'text', item: 2 }, ctx)).toEqual({
      appended: false,
      error: "Section 'text' is not an array, cannot append",
    });
    expect(board.read('list')).toEqual([1, 2]);
  });

  it('lists the sections, all or by prefix', async () => {
    const { tools } = setup({ 'plan.a': 1, 'plan.b': 2, notes: 3 });

    expect(await tools.listBlackboardSections.execute({}, ctx)).toMatchObject({ count: 3 });
    expect(await tools.listBlackboardSections.execute({ prefix: 'plan' }, ctx)).toEqual({
      sections: ['plan.a', 'plan.b'],
      count: 2,
    });
  });

  it('shows who changed a section, the latest entries up to a limit', async () => {
    const { board, tools } = setup();
    for (const name of ['a', 'b', 'c']) board.write('plan', name, name);

    const history = await tools.getBlackboardHistory.execute({ section: 'plan', limit: 2 }, ctx);

    expect(history).toMatchObject({
      history: [
        { version: 2, writtenBy: 'b', hasValue: true },
        { version: 3, writtenBy: 'c', hasValue: true },
      ],
      count: 2,
      totalHistory: 3,
    });
    expect(
      await tools.getBlackboardHistory.execute({ section: 'plan', limit: 0 }, ctx)
    ).toMatchObject({ history: [], count: 0, totalHistory: 3 });
    expect(await tools.getBlackboardHistory.execute({ section: 'nope' }, ctx)).toEqual({
      section: 'nope',
      history: [],
      count: 0,
    });
  });
});
