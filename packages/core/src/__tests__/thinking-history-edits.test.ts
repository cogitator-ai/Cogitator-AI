import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ChatRequest, ChatResponse, Message, ToolCall } from '@cogitator-ai/types';
import { Agent } from '../agent';
import { Cogitator } from '../cogitator';
import { AnthropicBackend } from '../llm/anthropic';
import { tool } from '../tool';
import {
  PreservedThinkingApi,
  ThinkingRejected,
  type PreservedThinkingRequest,
} from './helpers/preserved-thinking-api';

const mockCreate = vi.fn();
const mockStream = vi.fn();

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    messages = { create: mockCreate, stream: mockStream };
  }
  return { default: MockAnthropic };
});

const PAGES = 6;
const usage = { input_tokens: 100, output_tokens: 40 };

const readPage = tool({
  name: 'read_page',
  description: 'Reads a page',
  parameters: z.object({ page: z.number() }),
  execute: async ({ page }) => `page ${page} ${'x'.repeat(4_000)}`,
});

/** The next turn of a model that thinks, then reads the next page, until it read them all */
function nextTurn(api: PreservedThinkingApi, request: PreservedThinkingRequest) {
  const page = request.messages.filter((turn) => turn.role === 'assistant').length + 1;
  if (page > PAGES) {
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'All read.' }] };
  }
  return {
    stop_reason: 'tool_use',
    content: [
      { type: 'thinking', thinking: `Page ${page} next.`, signature: api.sign(request) },
      { type: 'text', text: `Reading page ${page}.` },
      { type: 'tool_use', id: `call_${page}`, name: 'read_page', input: { page } },
    ],
  };
}

async function* eventsOf(turn: ReturnType<typeof nextTurn>) {
  yield { type: 'message_start', message: { usage } };
  for (const block of turn.content as Array<Record<string, unknown>>) {
    if (block.type === 'tool_use') {
      yield { type: 'content_block_start', content_block: { ...block, input: {} } };
      const partial_json = JSON.stringify(block.input);
      yield { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json } };
    } else if (block.type === 'thinking') {
      const { thinking, signature } = block;
      const content_block = { type: 'thinking', thinking: '', signature: '' };
      yield { type: 'content_block_start', content_block };
      yield { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking } };
      yield { type: 'content_block_delta', delta: { type: 'signature_delta', signature } };
    } else {
      yield { type: 'content_block_start', content_block: { type: 'text', text: '' } };
      yield { type: 'content_block_delta', delta: { type: 'text_delta', text: block.text } };
    }
    yield { type: 'content_block_stop' };
  }
  yield { type: 'message_delta', usage, delta: { stop_reason: turn.stop_reason } };
  yield { type: 'message_stop' };
}

describe('thinking across history edits in a run', () => {
  let api: PreservedThinkingApi;

  beforeEach(() => {
    api = new PreservedThinkingApi();
    mockCreate.mockReset();
    mockStream.mockReset();
    mockCreate.mockImplementation(async (request: PreservedThinkingRequest) => {
      api.accept(request);
      return { id: 'msg', usage, ...nextTurn(api, request) };
    });
    mockStream.mockImplementation((request: PreservedThinkingRequest) =>
      (async function* () {
        api.accept(request);
        yield* eventsOf(nextTurn(api, request));
      })()
    );
  });

  async function run(options: { clear: boolean; stream: boolean }) {
    const cogitator = new Cogitator({
      llm: {
        defaultModel: 'anthropic/claude-opus-5-6',
        providers: { anthropic: { apiKey: 'test' } },
      },
      ...(options.clear && { context: { clearToolOutputs: { trigger: 1_500, keep: 1 } } }),
    });
    const agent = new Agent({
      name: 'reader',
      instructions: 'Read every page.',
      model: 'anthropic/claude-opus-5-6',
      tools: [readPage],
      maxIterations: 20,
    });
    try {
      return await cogitator.run(agent, {
        input: 'Read the book.',
        ...(options.stream && { stream: true, onToken: () => undefined }),
      });
    } finally {
      await cogitator.close();
    }
  }

  it.each([{ stream: false }, { stream: true }])(
    'replays all thinking while nothing is edited (stream: $stream)',
    async ({ stream }) => {
      const result = await run({ clear: false, stream });

      expect(result.output).toBe('All read.');
      expect(api.rejected).toBe(0);
      expect(api.requests.map((r) => PreservedThinkingApi.thinkingIn(r))).toEqual([
        0, 1, 2, 3, 4, 5, 6,
      ]);
    }
  );

  it.each([{ stream: false }, { stream: true }])(
    'sends one request a turn after tool outputs are cleared (stream: $stream)',
    async ({ stream }) => {
      const result = await run({ clear: true, stream });

      expect(result.output).toBe('All read.');
      expect(JSON.stringify(api.requests.at(-1))).toContain('Output cleared to save context');
      expect({ requests: api.requests.length, rejected: api.rejected }).toEqual({
        requests: PAGES + 1,
        rejected: 0,
      });
      expect(PreservedThinkingApi.thinkingIn(api.requests.at(-1)!)).toBeGreaterThan(0);
    }
  );
});

describe('thinking blocks a request sends back', () => {
  const MODEL = 'claude-opus-5-6';
  const tools = [
    { name: 'read_page', description: 'Reads a page', parameters: { type: 'object' as const } },
  ] as ChatRequest['tools'];
  type AssistantMessage = Message & { toolCalls: ToolCall[] };

  let api: PreservedThinkingApi;
  let backend: AnthropicBackend;

  beforeEach(() => {
    api = new PreservedThinkingApi();
    backend = new AnthropicBackend({ apiKey: 'test' });
    mockCreate.mockReset();
    mockStream.mockReset();
    mockCreate.mockImplementation(async (request: PreservedThinkingRequest) => {
      api.accept(request);
      return { id: 'msg', usage, ...nextTurn(api, request) };
    });
  });

  const answered = (response: ChatResponse): Message[] => {
    const calls = response.toolCalls ?? [];
    const assistant: AssistantMessage = {
      role: 'assistant',
      content: response.content,
      toolCalls: calls,
    };
    return [
      assistant,
      ...calls.map((call): Message => ({
        role: 'tool',
        content: `text of ${call.id}`,
        toolCallId: call.id,
        name: call.name,
      })),
    ];
  };

  /** A request in the middle of a tool loop, three turns in, each with one thinking block */
  async function threeTurnsIn(model = MODEL): Promise<ChatRequest> {
    const messages: Message[] = [
      { role: 'system', content: 'Read every page.' },
      { role: 'user', content: 'Read the book.' },
    ];
    for (let turn = 0; turn < 3; turn++) {
      messages.push(...answered(await backend.chat({ model, tools, messages: [...messages] })));
    }
    return { model, tools, messages };
  }

  const clearOutput = (at: number) => (request: ChatRequest) => ({
    ...request,
    messages: request.messages.map((m, i) => (i === at ? { ...m, content: '[cleared]' } : m)),
  });

  it.each<{ edit: string; apply: (request: ChatRequest) => ChatRequest; kept: number }>([
    { edit: 'nothing', apply: (request) => request, kept: 3 },
    { edit: 'the first tool output', apply: clearOutput(3), kept: 1 },
    { edit: 'the second tool output', apply: clearOutput(5), kept: 2 },
    { edit: 'the last tool output, after all thinking', apply: clearOutput(7), kept: 3 },
    { edit: 'the system prompt', apply: clearOutput(0), kept: 0 },
    {
      edit: 'the tools',
      apply: (request) => ({ ...request, tools: [...tools!, { ...tools![0], name: 'other' }] }),
      kept: 0,
    },
    {
      edit: 'the arguments of the first call',
      apply: (request) => ({
        ...request,
        messages: request.messages.map((message, at) =>
          at === 2
            ? {
                ...message,
                toolCalls: (message as AssistantMessage).toolCalls.map((call) => ({
                  ...call,
                  arguments: { cleared: true },
                })),
              }
            : message
        ),
      }),
      kept: 1,
    },
    {
      edit: 'cache settings only',
      apply: (request) => ({ ...request, cache: { ttl: '1h' }, cachePrefix: 'Read every' }),
      kept: 3,
    },
    {
      edit: 'nothing, but storage reordered the keys',
      apply: (request) => ({
        ...request,
        messages: JSON.parse(JSON.stringify(request.messages), (_key, value: unknown) =>
          value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).reverse())
            : value
        ) as Message[],
      }),
      kept: 3,
    },
  ])('keeps $kept of 3 after a change of $edit', async ({ apply, kept }) => {
    const request = apply(await threeTurnsIn());

    await backend.chat(request);

    expect(api.rejected).toBe(0);
    expect(PreservedThinkingApi.thinkingIn(api.requests.at(-1)!)).toBe(kept);
  });

  it('goes on sending the thinking written after an edit', async () => {
    const edited = clearOutput(3)(await threeTurnsIn());
    const next = answered(await backend.chat(edited));

    await backend.chat({ ...edited, messages: [...edited.messages, ...next] });

    expect(api.rejected).toBe(0);
    expect(PreservedThinkingApi.thinkingIn(api.requests.at(-1)!)).toBe(2);
  });

  it('leaves out thinking kept without its prefix, from before an upgrade', async () => {
    const request = await threeTurnsIn();
    for (const call of request.messages.flatMap((m) => (m as AssistantMessage).toolCalls ?? [])) {
      delete call.replay?.prefix;
    }

    await backend.chat(request);

    expect(api.rejected).toBe(0);
    expect(PreservedThinkingApi.thinkingIn(api.requests.at(-1)!)).toBe(0);
  });

  it('sends all thinking to a model that does not bind it', async () => {
    mockCreate.mockImplementation(async (request: PreservedThinkingRequest) => {
      api.requests.push(structuredClone(request));
      return { id: 'msg', usage, ...nextTurn(api, request) };
    });
    const request = clearOutput(3)(await threeTurnsIn('claude-opus-5'));

    await backend.chat(request);

    expect(PreservedThinkingApi.thinkingIn(api.requests.at(-1)!)).toBe(3);
    expect(JSON.stringify(request)).not.toContain('"prefix"');
  });

  it('streams once more without thinking when the API refuses it for its own reasons', async () => {
    const request = await threeTurnsIn();
    const sent: number[] = [];
    mockStream.mockImplementation((params: PreservedThinkingRequest) =>
      (async function* () {
        sent.push(PreservedThinkingApi.thinkingIn(params));
        if (sent.length === 1) {
          throw new ThinkingRejected('400 Invalid `signature` in `thinking` block.');
        }
        yield* eventsOf(nextTurn(api, params));
      })()
    );

    const chunks = [];
    for await (const chunk of backend.chatStream(request)) chunks.push(chunk);

    expect(sent).toEqual([3, 0]);
    expect(chunks.at(-1)?.finishReason).toBe('tool_calls');
  });

  it('does not start a stream over once it has begun', async () => {
    const request = await threeTurnsIn();
    mockStream.mockImplementation(() =>
      (async function* () {
        yield { type: 'message_start', message: { usage } };
        throw new ThinkingRejected('400 Invalid `signature` in `thinking` block.');
      })()
    );

    await expect(async () => {
      for await (const _chunk of backend.chatStream(request)) continue;
    }).rejects.toThrow('signature');
    expect(mockStream).toHaveBeenCalledTimes(1);
  });
});
