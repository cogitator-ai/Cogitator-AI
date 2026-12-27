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
  restoreClearedOutputs,
} from '../middleware/clear-tool-outputs';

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
