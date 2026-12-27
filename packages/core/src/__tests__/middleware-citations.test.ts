import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ChatResponse, Message, RunMiddlewareContext, ToolResult } from '@cogitator-ai/types';
import { memoryCitations } from '../middleware/memory-citations';
import { tool } from '../tool';

const newContext = (): RunMiddlewareContext => ({
  runId: 'run_1',
  agentId: 'agent_1',
  agentName: 'agent',
  iteration: 1,
  signal: new AbortController().signal,
  state: new Map(),
});

/** What is left of `content` after a run whose tools returned `results` and whose history is `messages` */
async function locked(
  content: string,
  {
    results = [],
    messages = [],
    extra = {},
  }: {
    results?: Array<Partial<ToolResult> & { name: string }>;
    messages?: Message[];
    extra?: Partial<ChatResponse>;
  } = {}
) {
  const uncited: string[][] = [];
  const middleware = memoryCitations({ onUncited: (references) => uncited.push(references) });
  const context = newContext();
  for (const result of results) {
    await middleware.wrapToolCall!(
      {
        toolCall: { id: 'c', name: result.name, arguments: {} },
        tool: tool({
          name: result.name,
          description: 'x',
          parameters: z.object({}),
          execute: async () => null,
        }),
        args: {},
        approved: false,
      },
      async () => ({ callId: 'c', result: null, ...result }),
      context
    );
  }
  const response: ChatResponse = {
    id: 'r',
    content,
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    ...extra,
  };
  const change = await middleware.afterModel!({ response, messages, model: 'm' }, context);
  return { content: change ? change.content : content, uncited };
}

const found = { name: 'search_memory', result: { results: [{ ref: 'item:mem_1' }] } };

describe('memoryCitations', () => {
  it.each([
    ['You live in Porto [item:mem_1].', 'You live in Porto [item:mem_1].', []],
    ['You live in Porto [item:mem_2].', 'You live in Porto.', ['item:mem_2']],
    ['Porto [item:mem_1; item:mem_2] it is', 'Porto [item:mem_1] it is', ['item:mem_2']],
    ['Porto [ITEM: mem_1]', 'Porto [ITEM: mem_1]', []],
    ['Porto ［item:mem_2］', 'Porto', ['item:mem_2']],
    ['See [the docs] and [item: string]', 'See [the docs] and [item: string]', []],
    ['Porto [see note, item:mem_2]', 'Porto [see note]', ['item:mem_2']],
    ['Write `[item:mem_2]` and [item:mem_3]', 'Write `[item:mem_2]` and', ['item:mem_3']],
    ['```\n[item:mem_2]\n```', '```\n[item:mem_2]\n```', []],
  ])('turns %j into %j', async (answer, expected, dropped) => {
    const { content, uncited } = await locked(answer, { results: [found] });
    expect(content).toBe(expected);
    expect(uncited).toEqual(dropped.length > 0 ? [dropped] : []);
  });

  it.each<[string, Partial<ToolResult> & { name: string }]>([
    ['another tool', { ...found, name: 'web_search' }],
    ['a search that failed', { ...found, error: 'down' }],
    ['text inside a result', { ...found, result: { results: [{ text: '[item:mem_1]' }] } }],
  ])('takes no reference from %s', async (_label, result) => {
    expect((await locked('Porto [item:mem_1]', { results: [result] })).content).toBe('Porto');
  });

  it('still knows what a run opened before it was resumed, also from an output cut short', async () => {
    const message = (name: string, content: string): Message => ({
      role: 'tool',
      name,
      content,
      toolCallId: 'c',
    });
    const answer = 'Porto [turn:e_1] [turn:e_2]';
    const opened = '{"turns":[{"ref":"turn:e_1","text":"I moved \\"ref\\":\\"turn:e_2\\"';
    expect((await locked(answer, { messages: [message('open_turns', opened)] })).content).toBe(
      'Porto [turn:e_1]'
    );
    expect((await locked(answer, { messages: [message('read', opened)] })).content).toBe('Porto');
    expect((await locked(answer, { messages: [{ role: 'user', content: opened }] })).content).toBe(
      'Porto'
    );
  });

  it('leaves a turn that calls tools as it is', async () => {
    const { content, uncited } = await locked('Looking [item:mem_2]', {
      extra: { toolCalls: [{ id: 'c', name: 'search_memory', arguments: {} }] },
    });
    expect([content, uncited]).toEqual(['Looking [item:mem_2]', []]);
  });
});
