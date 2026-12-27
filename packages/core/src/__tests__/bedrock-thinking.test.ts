import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatRequest, Message, ToolCall } from '@cogitator-ai/types';

const mockSend = vi.fn();

class MockClient {
  send = mockSend;
}
class MockCommand {
  constructor(readonly input: Record<string, unknown>) {}
}

vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: MockClient,
  ConverseCommand: MockCommand,
  ConverseStreamCommand: MockCommand,
}));

import { BedrockBackend } from '../llm/bedrock';

const MODEL = 'us.anthropic.claude-opus-4-8-v1:0';
const sent = () => (mockSend.mock.calls.at(-1)?.[0] as MockCommand).input;

const toolTurn = {
  output: {
    message: {
      content: [
        { reasoningContent: { reasoningText: { text: 'Look it up.', signature: 'sig-b' } } },
        { text: 'Checking.' },
        { toolUse: { toolUseId: 't1', name: 'weather', input: { city: 'Oslo' } } },
      ],
    },
  },
  stopReason: 'tool_use',
  usage: {
    inputTokens: 20,
    outputTokens: 10,
    totalTokens: 530,
    cacheReadInputTokens: 500,
    cacheWriteInputTokens: 0,
  },
};

describe('Bedrock thinking and caching', () => {
  let backend: BedrockBackend;

  beforeEach(() => {
    backend = new BedrockBackend({ region: 'us-east-1' });
    mockSend.mockReset();
  });

  it('passes thinking and effort to Claude and marks cache points', async () => {
    mockSend.mockResolvedValue(toolTurn);

    await backend.chat({
      model: MODEL,
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'weather?' },
      ],
      reasoning: { effort: 'high', summary: true },
      cache: {},
      temperature: 0.5,
    });

    expect(sent()).toMatchObject({
      additionalModelRequestFields: {
        thinking: { type: 'adaptive', display: 'summarized' },
        output_config: { effort: 'high' },
      },
      system: [{ text: 'Be brief.' }, { cachePoint: { type: 'default' } }],
      messages: [
        { role: 'user', content: [{ text: 'weather?' }, { cachePoint: { type: 'default' } }] },
      ],
    });
  });

  it('returns reasoning, keeps the signed block and counts cached input', async () => {
    mockSend.mockResolvedValue(toolTurn);

    const response = await backend.chat({
      model: MODEL,
      messages: [{ role: 'user', content: '?' }],
    });

    expect(response.reasoning).toBe('Look it up.');
    expect(response.toolCalls?.[0].replay).toEqual({
      precedingItems: [{ type: 'thinking', thinking: 'Look it up.', signature: 'sig-b' }],
    });
    expect(response.usage).toEqual({
      inputTokens: 520,
      outputTokens: 10,
      totalTokens: 530,
      cachedInputTokens: 500,
    });
  });

  it('thinks within a token budget on older models, but not when a tool is forced', async () => {
    mockSend.mockResolvedValue(toolTurn);
    const request: ChatRequest = {
      model: 'us.anthropic.claude-opus-4-5-20251101-v1:0',
      messages: [{ role: 'user', content: '?' }],
      reasoning: { effort: 'low' },
      temperature: 0.2,
      tools: [
        { name: 'weather', description: 'w', parameters: { type: 'object', properties: {} } },
      ],
    };

    await backend.chat(request);
    expect(sent()).toMatchObject({
      additionalModelRequestFields: { thinking: { type: 'enabled', budget_tokens: 2048 } },
      inferenceConfig: { maxTokens: 6144 },
    });
    expect(sent().inferenceConfig).not.toHaveProperty('temperature');

    await backend.chat({ ...request, toolChoice: 'required' });
    expect(sent()).not.toHaveProperty('additionalModelRequestFields');
    expect(sent().inferenceConfig).toEqual({ temperature: 0.2 });
  });

  it('counts what it wrote to the cache apart', async () => {
    mockSend.mockResolvedValue({
      ...toolTurn,
      usage: { inputTokens: 20, outputTokens: 10, cacheWriteInputTokens: 300 },
    });

    const { usage } = await backend.chat({
      model: MODEL,
      messages: [{ role: 'user', content: '?' }],
    });

    expect(usage).toEqual({
      inputTokens: 320,
      outputTokens: 10,
      totalTokens: 330,
      cacheWriteTokens: 300,
    });
  });

  it('replays reasoning blocks in the current tool loop', async () => {
    mockSend.mockResolvedValueOnce(toolTurn);
    const first = await backend.chat({ model: MODEL, messages: [{ role: 'user', content: '?' }] });
    mockSend.mockResolvedValueOnce({
      ...toolTurn,
      output: { message: { content: [{ text: 'Sunny' }] } },
    });

    await backend.chat({
      model: MODEL,
      messages: [
        { role: 'user', content: '?' },
        { role: 'assistant', content: 'Checking.', toolCalls: first.toolCalls } as Message,
        { role: 'tool', content: '12C', toolCallId: 't1', name: 'weather' } as Message,
      ],
    });

    const assistant = (sent().messages as Array<{ content: Record<string, unknown>[] }>)[1];
    expect(assistant.content.map((block) => Object.keys(block)[0])).toEqual([
      'reasoningContent',
      'text',
      'toolUse',
    ]);
  });

  describe('on a model that binds thinking to the conversation', () => {
    const BOUND = 'us.anthropic.claude-opus-5-6-v1:0';
    const refused = Object.assign(new Error('Invalid `signature` in `thinking` block.'), {
      name: 'ValidationException',
      $metadata: { httpStatusCode: 400 },
    });
    const answer = { ...toolTurn, output: { message: { content: [{ text: 'Sunny' }] } } };
    const streamed = async function* () {
      yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Sunny' } } };
      yield { contentBlockStop: { contentBlockIndex: 0 } };
      yield { messageStop: { stopReason: 'end_turn' } };
    };
    const thinkingSent = () =>
      mockSend.mock.calls.map(
        ([command]) =>
          ((command as MockCommand).input.messages as Array<{ content: object[] }>)
            .flatMap((message) => message.content)
            .filter((block) => 'reasoningContent' in block).length
      );

    async function afterOneTurn(question = '?') {
      mockSend.mockResolvedValueOnce(toolTurn);
      const first = await backend.chat({
        model: BOUND,
        messages: [{ role: 'user', content: '?' }],
      });
      mockSend.mockClear();
      return {
        model: BOUND,
        messages: [
          { role: 'user', content: question },
          { role: 'assistant', content: 'Checking.', toolCalls: first.toolCalls } as Message,
          { role: 'tool', content: '12C', toolCallId: 't1', name: 'weather' } as Message,
        ] satisfies Message[],
      };
    }

    it('sends thinking back while the conversation is unchanged', async () => {
      const request = await afterOneTurn();
      mockSend.mockResolvedValueOnce(answer);

      await backend.chat(request);

      expect(thinkingSent()).toEqual([1]);
    });

    it('leaves out thinking from before a change', async () => {
      const request = await afterOneTurn('Another question');
      mockSend.mockResolvedValueOnce(answer);

      await backend.chat(request);

      expect(thinkingSent()).toEqual([0]);
    });

    it('asks once more without thinking when Bedrock refuses it', async () => {
      const request = await afterOneTurn();
      mockSend.mockRejectedValueOnce(refused).mockResolvedValueOnce(answer);

      expect((await backend.chat(request)).content).toBe('Sunny');
      expect(thinkingSent()).toEqual([1, 0]);

      mockSend.mockClear();
      mockSend.mockRejectedValueOnce(refused).mockResolvedValueOnce({ stream: streamed() });
      const text = [];
      for await (const chunk of backend.chatStream(request)) text.push(chunk.delta.content);

      expect(text.join('')).toBe('Sunny');
      expect(thinkingSent()).toEqual([1, 0]);
    });

    it.each([
      ['streamed thinking goes back on the next turn', false, 2],
      ['thinking after the text stays out, a message does not keep its place', true, 0],
    ])('%s', async (_name, textFirst, kept) => {
      const at = (contentBlockIndex: number, ...deltas: object[]) => [
        ...deltas.map((delta) => ({ contentBlockDelta: { contentBlockIndex, delta } })),
        { contentBlockStop: { contentBlockIndex } },
      ];
      const thinking = (index: number) => [
        ...at(
          index,
          { reasoningContent: { text: 'Look ' } },
          { reasoningContent: { text: 'it up.' } },
          { reasoningContent: { signature: 'sig-b' } }
        ),
        ...at(index + 1, { reasoningContent: { redactedContent: Buffer.from('hidden') } }),
      ];
      const text = (index: number) => at(index, { text: 'Check' }, { text: 'ing.' });
      mockSend.mockResolvedValueOnce({
        stream: (async function* () {
          yield* textFirst ? [...text(0), ...thinking(1)] : [...thinking(0), ...text(2)];
          yield {
            contentBlockStart: {
              contentBlockIndex: 3,
              start: { toolUse: { toolUseId: 't1', name: 'weather' } },
            },
          };
          yield* at(3, { toolUse: { input: '{"city":"Oslo"}' } });
          yield { messageStop: { stopReason: 'tool_use' } };
        })(),
      });
      const question: Message = { role: 'user', content: '?' };
      const reasoning: string[] = [];
      let toolCalls: Array<Partial<ToolCall>> | undefined;
      for await (const chunk of backend.chatStream({ model: BOUND, messages: [question] })) {
        toolCalls = chunk.delta.toolCalls ?? toolCalls;
        if (chunk.delta.reasoning) reasoning.push(chunk.delta.reasoning);
      }
      expect(reasoning).toEqual(['Look ', 'it up.']);
      expect(toolCalls?.[0].replay?.precedingItems).toEqual([
        { type: 'thinking', thinking: 'Look it up.', signature: 'sig-b' },
        { type: 'redacted_thinking', data: Buffer.from('hidden').toString('base64') },
      ]);
      mockSend.mockClear();
      mockSend.mockResolvedValueOnce(answer);

      await backend.chat({
        model: BOUND,
        messages: [
          question,
          { role: 'assistant', content: 'Checking.', toolCalls } as Message,
          { role: 'tool', content: '12C', toolCallId: 't1', name: 'weather' } as Message,
        ],
      });

      expect(thinkingSent()).toEqual([kept]);
    });
  });
});
