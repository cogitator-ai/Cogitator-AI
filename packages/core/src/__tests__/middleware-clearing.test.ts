import { describe, expect, it } from 'vitest';
import type {
  ClearToolOutputsConfig,
  Message,
  ModelTurnUpdate,
  RunMiddlewareContext,
  ToolCall,
} from '@cogitator-ai/types';
import {
  PINNED_TOOL_OUTPUTS,
  clearToolOutputsMiddleware,
  clearedOutputNote,
  isClearedArguments,
  requestClearing,
  restoreClearedOutputs,
} from '../middleware/clear-tool-outputs';
import { cacheAttributes } from '../middleware/clear-cache';

const BIG = 'x'.repeat(1_000);

const contextWith = (pinned?: Map<string, number>): RunMiddlewareContext => ({
  runId: 'run_1',
  agentId: 'agent_1',
  agentName: 'agent',
  iteration: 1,
  signal: new AbortController().signal,
  state: new Map<string, unknown>(pinned ? [[PINNED_TOOL_OUTPUTS, pinned]] : []),
});

const asks = (...calls: ToolCall[]): Message => {
  const message: Message & { toolCalls: ToolCall[] } = {
    role: 'assistant',
    content: '',
    toolCalls: calls,
  };
  return message;
};
const call = (id: string, name: string): ToolCall => ({ id, name, arguments: { query: BIG } });
const answer = (toolCallId: string, content: Message['content'] = BIG): Message => ({
  role: 'tool',
  toolCallId,
  content,
});

async function clear(
  messages: Message[],
  context: RunMiddlewareContext,
  config: ClearToolOutputsConfig = {}
) {
  const middleware = clearToolOutputsMiddleware({ trigger: 0, keep: 0, ...config });
  const update = (await middleware.beforeModel!({ messages, model: 'm' }, context)) as
    ModelTurnUpdate | undefined;
  return [...(update?.messages ?? messages)];
}

const clearedIn = (messages: readonly Message[]) =>
  messages.flatMap(({ toolCallId, content }) =>
    toolCallId !== undefined && content === clearedOutputNote(toolCallId) ? [toolCallId] : []
  );

describe('clearing tool outputs', () => {
  it('reports disabled clearing and holds requests below clearAtLeast until they qualify', async () => {
    const messages = [
      asks(call('one', 'fetch'), call('two', 'fetch')),
      answer('one'),
      answer('two'),
    ];
    const context = contextWith();
    const request = (...ids: string[]) => requestClearing(context.state, messages, ids);
    const options = { trigger: 100_000, clearAtLeast: 300 };
    expect(request('one')).toMatchObject({ clearing: 'disabled', requested: [] });
    await clear(messages, context, options);
    expect(request('one')).toMatchObject({
      clearing: 'below_minimum',
      clearAtLeast: 300,
      requested: ['one'],
    });
    expect(await clear(messages, context, options)).toEqual(messages);
    expect(request('two')).toMatchObject({ clearing: 'enabled', requested: ['one', 'two'] });
    expect(clearedIn(await clear(messages, context, options))).toEqual(['one', 'two']);
  });

  it('limits a manual release to the selected outputs when the full batch costs too much', async () => {
    const context = contextWith();
    const messages = [asks(call('a', 'fetch'), call('b', 'fetch')), answer('a'), answer('b')];
    const usage = {
      inputTokens: 2000,
      outputTokens: 5,
      totalTokens: 2005,
      cachedInputTokens: 2000,
    };
    const observe = (next: Message[], route = 'mock/m') =>
      cacheAttributes(context.state, { model: 'm', messages: next }, usage, route, () => ({
        model: 'm',
        price: { input: 1, output: 1, inputCached: 0.001 },
        pressureAt: 100_000,
        remainingTurns: 1,
      }));
    await clear(messages, context, { trigger: 100_000, cacheAware: true });
    observe(messages);
    expect(requestClearing(context.state, messages, ['a']).requested).toEqual(['a']);
    const updated = await clear(messages, context, { cacheAware: true });
    expect(clearedIn(updated)).toEqual(['a']);
    expect(observe(updated)).toMatchObject({
      'context.cache.decision': 'manual',
      'context.cache.changed_index': 1,
    });
    const kept = await clear(updated, context, { cacheAware: true, clearInputs: true });
    expect(kept).toEqual(updated);
    expect(observe(kept)).toMatchObject({
      'context.cache.edit_index': 0,
      'context.cache.decision': 'wait',
    });
    await clear(kept, context, { cacheAware: true });
    expect(observe(kept, 'fallback/m')).toEqual({ 'context.cache.change': 'model' });
  });

  it('keeps the newest outputs of a pinned tool that fit its budget, also of parts', async () => {
    const messages = [
      asks(call('old', 'use_skill'), call('huge', 'use_skill'), call('other', 'fetch')),
      answer('old'),
      answer('huge', 'x'.repeat(2_000)),
      answer('other'),
      asks(call('parts', 'use_skill'), call('new', 'use_skill')),
      answer('parts', [{ type: 'text', text: BIG }]),
      answer('new'),
    ];
    const cleared = async (budget: number) =>
      clearedIn(await clear(messages, contextWith(new Map([['use_skill', budget]]))));
    expect(await cleared(3_000)).toEqual(['huge', 'other']);
    expect(await cleared(2_999)).toEqual(['old', 'huge', 'other']);
    expect(await cleared(999)).toEqual(['old', 'huge', 'other', 'parts', 'new']);
  });

  it('gives back every output and argument it took, of the calls it took them from alone', async () => {
    const messages = [
      { role: 'user', content: 'go' } satisfies Message,
      asks(call('a', 'fetch'), call('b', 'read')),
      answer('a'),
      answer('b'),
    ];
    const context = contextWith();
    const cleared = await clear(messages, context, { clearInputs: true, exclude: ['read'] });
    const { toolCalls } = cleared[1] as Message & { toolCalls: ToolCall[] };
    expect(toolCalls.map(({ arguments: args }) => isClearedArguments(args))).toEqual([true, false]);
    expect(clearedIn(cleared)).toEqual(['a']);
    expect(restoreClearedOutputs(cleared, context.state)).toEqual(messages);
  });

  it('leaves a rewritten output as it is when it gives the others back', async () => {
    const context = contextWith();
    const cleared = await clear([asks(call('a', 'fetch')), answer('a')], context);
    const rewritten = [cleared[0], answer('a', 'summary')];
    expect(restoreClearedOutputs(rewritten, context.state)).toEqual(rewritten);
  });

  it.each([{ cleared: 'Arguments cleared to save context', path: 'a' }, { cleared: 'yes' }])(
    'does not take %j for cleared arguments',
    (args) => {
      expect(isClearedArguments(args)).toBe(false);
    }
  );
});
