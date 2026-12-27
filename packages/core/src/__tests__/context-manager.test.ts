import { describe, expect, it } from 'vitest';
import type { ChatRequest, ContextManagerConfig, LLMBackend, Message } from '@cogitator-ai/types';
import { ContextManager } from '../context/context-manager';

/** A message of exactly `tokens` tokens that starts with `name` */
const message = (tokens: number, name: string, role: 'user' | 'assistant' | 'system' = 'user') =>
  ({ role, content: name.padEnd((tokens - 4) * 4, '.') }) as Message;

/** `count` turns of `tokens` tokens each, named m0, m1 and so on */
const turns = (count: number, tokens: number) =>
  Array.from({ length: count }, (_, i) =>
    message(tokens, `m${i} `, i % 2 === 0 ? 'user' : 'assistant')
  );

const names = (messages: Message[]) => messages.map((m) => String(m.content).split(/[ .]/)[0]);
const text = (m: Message | undefined) => String(m?.content);

const MODEL = 'acme-8k';
const WINDOW = 8192 - 1228;
const THRESHOLD = 5571;

function summarizer(answer: string | Error) {
  const asked: Array<{ model: string; request: ChatRequest }> = [];
  const backend = (model: string): LLMBackend => ({
    provider: 'mock',
    chat: async (request) => {
      asked.push({ model, request });
      if (answer instanceof Error) throw answer;
      return {
        id: 's',
        content: answer,
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
    async *chatStream() {},
  });
  const route = (model: string) => ({ backend: backend(model), model: `routed ${model}` });
  return { asked, route };
}

const manage = (
  config: ContextManagerConfig,
  deps?: { route: ReturnType<typeof summarizer>['route'] }
) => new ContextManager(config, deps);

describe('ContextManager', () => {
  it.each([
    ['openai/gpt-4o', 128_000],
    ['anthropic/claude-haiku-4-5', 200_000],
    ['gpt-6-house', 1_050_000],
    ['gpt-5.4-house', 1_050_000],
    ['gpt-5.4-mini-house', 400_000],
    ['gpt-4o-house', 128_000],
    ['gpt-4.1-house', 1_047_576],
    ['gpt-4-house', 8192],
    ['gpt-3.5-house', 16_385],
    ['claude-sonnet-6-house', 1_000_000],
    ['claude-opus-4-7-house', 1_000_000],
    ['claude-sonnet-4-house', 200_000],
    ['claude-2-house', 100_000],
    ['gemini-pro-house', 1_000_000],
    ['gemini-3.9-house', 1_048_576],
    ['house-llama', 8192],
    ['house-mistral', 32_768],
    ['mystery-model', 8192],
  ])('knows the window of %s, or takes it from the name', (model, window) => {
    expect(manage({}).getModelContextLimit(model)).toBe(window);
  });

  it('compresses past 80% of what the window leaves once room for the answer is set aside', () => {
    const manager = manage({});

    expect(manager.compressionThreshold(MODEL)).toBe(THRESHOLD);
    expect(manager.shouldCompress([message(THRESHOLD, 'm')], MODEL)).toBe(false);
    expect(manager.shouldCompress([message(THRESHOLD + 1, 'm')], MODEL)).toBe(true);
    expect(manager.checkState([message(WINDOW / 2, 'm')], MODEL)).toEqual({
      currentTokens: WINDOW / 2,
      maxTokens: WINDOW,
      availableTokens: WINDOW / 2,
      utilizationPercent: 50,
      needsCompression: false,
    });
  });

  it('takes the threshold and the reserve of the config', () => {
    expect(
      manage({ compressionThreshold: 0.5, outputReserve: 0.5 }).compressionThreshold(MODEL)
    ).toBe(2048);
  });

  it('leaves everything as it is when it is off', async () => {
    const manager = manage({ enabled: false });
    const messages = turns(20, 1000);

    expect(manager.shouldCompress(messages, MODEL)).toBe(false);
    expect(manager.compressionThreshold(MODEL)).toBeUndefined();
    expect(await manager.compress(messages, MODEL)).toMatchObject({
      messages,
      originalTokens: 20_000,
      compressedTokens: 20_000,
    });
  });

  it('leaves a conversation under the threshold as it is, without a model call', async () => {
    const messages = turns(5, 1000);
    const { asked, route } = summarizer('never');

    const result = await manage({ strategy: 'summarize' }, { route }).compress(messages, MODEL);

    expect(result).toMatchObject({ messages, originalTokens: 5000, compressedTokens: 5000 });
    expect(asked).toEqual([]);
  });

  describe('truncate', () => {
    const truncate: ContextManagerConfig = { strategy: 'truncate' };

    it('keeps the system messages and as many of the newest turns as fit', async () => {
      const result = await manage(truncate).compress(
        [message(100, 'system', 'system'), ...turns(10, 1000)],
        MODEL
      );

      expect(names(result.messages)).toEqual(['system', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9']);
      expect(result).toMatchObject({
        originalTokens: 10_100,
        compressedTokens: 6100,
        truncated: 4,
        strategy: 'truncate',
      });
    });

    it('keeps the room the caller asks to reserve free', async () => {
      const result = await manage(truncate).compress(turns(10, 1000), MODEL, 3000);

      expect(names(result.messages)).toEqual(['m8', 'm9']);
    });

    it('cuts the last message when it alone is too long', async () => {
      const result = await manage(truncate).compress([message(20_000, 'long')], MODEL);

      expect(text(result.messages[0]).startsWith('long')).toBe(true);
      expect(text(result.messages[0]).endsWith('...')).toBe(true);
      expect(result.compressedTokens).toBe(WINDOW);
    });

    it('cuts the text of a message too long with an image, and keeps the image', async () => {
      const image = { type: 'image_url' as const, image_url: { url: 'https://example.com/a.png' } };
      const result = await manage(truncate).compress(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'a'.repeat(40_000) },
              { type: 'text', text: 'never read' },
              image,
            ],
          },
        ],
        MODEL
      );

      expect(result.messages).toHaveLength(1);
      const [cut, kept, ...rest] = result.messages[0].content as Array<{ text: string }>;
      expect(cut.text).toHaveLength((WINDOW - 4) * 4);
      expect(kept).toEqual(image);
      expect(rest).toEqual([]);
    });
  });

  describe('sliding-window', () => {
    const config = { strategy: 'sliding-window', windowSize: 5 } as const;

    it('sums up what is older than the window without a model', async () => {
      const result = await manage(config).compress(
        [message(100, 'system', 'system'), ...turns(20, 400)],
        MODEL
      );

      const [system, summary, ...recent] = result.messages;
      expect(names([system, ...recent])).toEqual([
        'system',
        'm14',
        'm15',
        'm16',
        'm17',
        'm18',
        'm19',
      ]);
      expect(summary.role).toBe('system');
      expect(text(summary)).toContain('[Previous conversation summary]');
      expect(text(summary)).toContain('(14 messages)');
      expect(text(summary).match(/User asked: m\d+/g)).toEqual([
        'User asked: m8',
        'User asked: m10',
        'User asked: m12',
      ]);
      expect(text(summary).match(/Assistant responded: m\d+/g)).toEqual([
        'Assistant responded: m11',
        'Assistant responded: m13',
      ]);
      expect(result.summarized).toBe(14);
      expect(result.compressedTokens).toBeLessThan(3000);
    });

    it('has the summary model sum it up, on its own route', async () => {
      const { asked, route } = summarizer('They agreed on blue.');

      const result = await manage({ ...config, summaryModel: 'mock/small' }, { route }).compress(
        turns(20, 400),
        MODEL
      );

      expect(text(result.messages[0])).toBe(
        '[Previous conversation summary]\nThey agreed on blue.'
      );
      expect(asked).toHaveLength(1);
      expect(asked[0].model).toBe('mock/small');
      expect(asked[0].request.model).toBe('routed mock/small');
      const prompt = text(asked[0].request.messages[0]);
      expect(prompt).toContain('assistant: m13');
      expect(prompt).not.toMatch(/m1[4-9]/);
    });

    it('sums it up itself when the summary model fails', async () => {
      const { route } = summarizer(new Error('API error'));

      const result = await manage({ ...config, summaryModel: 'mock/small' }, { route }).compress(
        turns(20, 400),
        MODEL
      );

      expect(text(result.messages[0])).toContain('User asked: m12');
    });

    it('cuts a summary longer than the room left', async () => {
      const { route } = summarizer('s'.repeat(40_000));

      const result = await manage({ ...config, summaryModel: 'mock/small' }, { route }).compress(
        turns(20, 1000),
        MODEL
      );

      expect(text(result.messages[0])).toHaveLength((WINDOW - 6000) * 4 + 35);
    });

    it('drops what is older when the window leaves no room for a summary', async () => {
      const result = await manage(config).compress(turns(20, 1735), MODEL);

      expect(names(result.messages)).toEqual(['m16', 'm17', 'm18', 'm19']);
      expect(result).toMatchObject({ compressedTokens: 6940, summarized: 16 });
    });
  });

  describe('summarize', () => {
    it('has the model of the run sum up all but the last fifth', async () => {
      const { asked, route } = summarizer('They agreed on blue.');

      const result = await manage({ strategy: 'summarize' }, { route }).compress(
        [message(100, 'system', 'system'), ...turns(20, 400)],
        MODEL
      );

      expect(names(result.messages)).toEqual([
        'system',
        '[Conversation',
        'm16',
        'm17',
        'm18',
        'm19',
      ]);
      expect(text(result.messages[1])).toBe(
        '[Conversation Summary - 16 previous messages]\n\nThey agreed on blue.'
      );
      expect(result.summarized).toBe(16);
      expect(asked).toHaveLength(1);
      expect(asked[0].request.model).toBe(`routed ${MODEL}`);
      expect(asked[0].request.maxTokens).toBe(800);
      expect(text(asked[0].request.messages[1])).toContain('Assistant: m15');
      expect(text(asked[0].request.messages[1])).not.toContain('m16');
    });

    it('counts what was said and done itself when the model fails', async () => {
      const { route } = summarizer(new Error('API error'));
      const lookup: Message[] = [
        {
          role: 'assistant',
          content: 'Looking',
          toolCalls: [{ id: 'a', name: 'lookup', arguments: {} }],
        } as Message,
        { role: 'tool', content: 'found', toolCallId: 'a', name: 'lookup' },
      ];

      const result = await manage({ strategy: 'summarize' }, { route }).compress(
        [...lookup, ...turns(20, 400)],
        MODEL
      );

      const summary = text(result.messages[0]);
      expect(summary).toContain('User requests (8 messages):');
      expect(summary).toContain('Assistant responses (9 messages):');
      expect(summary).toContain('Tool interactions: 1 tool calls were made');
      expect(summary).toContain('  - m14');
    });

    it('keeps the start of each of the newest messages in a summary of its own', async () => {
      const { route } = summarizer(new Error('API error'));

      const result = await manage({ strategy: 'summarize' }, { route }).compress(
        turns(20, 400),
        MODEL
      );

      const lines = text(result.messages[0])
        .split('\n')
        .filter((line) => line.startsWith('  - '));
      expect(lines.map((line) => line.split(' ')[3])).toEqual([
        'm6',
        'm8',
        'm10',
        'm12',
        'm14',
        'm11',
        'm13',
        'm15',
      ]);
      expect(lines.map((line) => line.length)).toEqual([
        ...Array<number>(5).fill(157),
        ...Array<number>(3).fill(207),
      ]);
    });

    it('cuts a summary of its own to the room left', async () => {
      const { route } = summarizer(new Error('API error'));

      const result = await manage({ strategy: 'summarize' }, { route }).compress(
        turns(10, (WINDOW - 200) / 2),
        MODEL
      );

      expect(names(result.messages)).toEqual(['[Conversation', 'm8', 'm9']);
      expect(text(result.messages[0])).toMatch(/\[Summary truncated\]$/);
      expect(result.compressedTokens).toBeLessThanOrEqual(WINDOW);
    });
  });

  describe('hybrid', () => {
    it('leaves a conversation past the threshold as it is while it fits the window', async () => {
      const { asked, route } = summarizer('never');
      const messages = turns(12, 580);

      const result = await manage({ summaryModel: 'mock/small' }, { route }).compress(
        messages,
        MODEL
      );

      expect(result).toMatchObject({ messages, compressedTokens: 6960 });
      expect(asked).toEqual([]);
    });

    it.each([
      ['slides the window for a conversation a little too long', 14, 700, true, '[Previous'],
      ['asks for a summary of a much longer one', 25, 500, true, '[Conversation'],
      ['slides the window without a summary model', 25, 500, false, '[Previous'],
      ['truncates what is over twice the window without one', 30, 500, false, 'm18'],
    ])('%s', async (_name, count, tokens, withModel, first) => {
      const { route } = summarizer('Summed up.');

      const result = await manage(
        { windowSize: 5, ...(withModel && { summaryModel: 'mock/small' }) },
        { route }
      ).compress(turns(count, tokens), MODEL);

      expect(result.strategy).toBe('hybrid');
      expect(names(result.messages)[0]).toBe(first);
      expect(result.compressedTokens).toBeLessThanOrEqual(WINDOW);
    });
  });

  it('never leaves a tool result without its assistant call', async () => {
    const calls = ['a', 'b'].map((id) => ({ id, name: 'weather', arguments: { city: id } }));
    const result = await manage({ strategy: 'sliding-window', windowSize: 3 }).compress(
      [
        ...turns(30, 400),
        { role: 'assistant', content: '', toolCalls: calls } as Message,
        { role: 'tool', content: '"sunny"', toolCallId: 'a', name: 'weather' },
        { role: 'tool', content: '"rainy"', toolCallId: 'b', name: 'weather' },
        { role: 'assistant', content: 'Sunny and rainy.' },
        { role: 'user', content: 'And tomorrow?' },
      ],
      MODEL
    );

    expect(names(result.messages.slice(1, 2))).toEqual(['m28']);
    expect(result.messages.slice(2).map((m) => m.role)).toEqual([
      'assistant',
      'tool',
      'tool',
      'assistant',
      'user',
    ]);
    expect(result.compressedTokens).toBeLessThan(WINDOW);
  });

  describe.each(['truncate', 'sliding-window', 'summarize', 'hybrid'] as const)(
    'a turn with many tool calls (%s)',
    (strategy) => {
      const calls = Array.from({ length: 12 }, (_, i) => ({
        id: `c${i}`,
        name: 'w',
        arguments: {},
      }));
      const work = (size: number): Message[] => [
        ...turns(10, 600),
        { role: 'user', content: 'Compare the weather everywhere.' },
        { role: 'assistant', content: '', toolCalls: calls } as Message,
        ...calls.map(({ id }, i): Message => ({
          ...message(size, `r${i} `),
          role: 'tool',
          toolCallId: id,
          name: 'w',
        })),
      ];

      it.each([200, 2000])(
        'keeps the question and every result within the window (%i tokens each)',
        async (size) => {
          const result = await manage({ strategy }).compress(work(size), MODEL);

          const at = result.messages.findIndex((m) => m.role === 'assistant' && 'toolCalls' in m);
          expect(result.messages[at - 1].content).toBe('Compare the weather everywhere.');
          const results = result.messages.slice(at + 1);
          expect(names(results)).toEqual(calls.map((_, i) => `r${i}`));
          expect(new Set(results.map((m) => text(m).length)).size).toBeLessThanOrEqual(2);
          expect(result.compressedTokens).toBeLessThanOrEqual(WINDOW);
        }
      );
    }
  );

  it('cuts only the results longer than their share, whatever order they came in', async () => {
    const calls = ['a', 'b', 'c'].map((id) => ({ id, name: 'look', arguments: {} }));
    const sizes = [8000, 3000, 20];
    const result = await manage({ strategy: 'truncate' }).compress(
      [
        message(20, 'question '),
        { role: 'assistant', content: '', toolCalls: calls } as Message,
        ...calls.map(({ id }, i): Message => ({
          ...message(sizes[i], `r${i} `),
          role: 'tool',
          toolCallId: id,
          name: 'look',
        })),
      ],
      MODEL
    );

    const calling = 4 + 3 * (8 + 1 + 1);
    const left = WINDOW - 20 - calling - 3000 - 20;
    expect(result.messages.map((m) => text(m).length)).toEqual([
      64,
      0,
      (left - 4) * 4,
      (3000 - 4) * 4,
      64,
    ]);
    expect(result.compressedTokens).toBe(WINDOW);
  });

  it('gives up the oldest turns of the window when they are too long for it', async () => {
    const result = await manage({}).compress(turns(11, 940), MODEL);

    expect(names(result.messages)).toEqual([
      '[Previous',
      'm4',
      'm5',
      'm6',
      'm7',
      'm8',
      'm9',
      'm10',
    ]);
    expect(result.compressedTokens).toBeLessThanOrEqual(WINDOW);
  });

  it('keeps the question of a turn longer than the window', async () => {
    const steps = Array.from({ length: 12 }, (_, i): Message[] => [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `s${i}`, name: 'w', arguments: {} }],
      } as Message,
      { ...message(500, `r${i} `), role: 'tool', toolCallId: `s${i}`, name: 'w' },
    ]).flat();
    const result = await manage({ windowSize: 4 }).compress(
      [...turns(4, 400), message(100, 'question'), ...steps],
      MODEL
    );

    expect(names(result.messages)).toEqual(['[Previous', 'question', '', 'r10', '', 'r11']);
  });

  describe.each(['truncate', 'sliding-window', 'summarize', 'hybrid'] as const)(
    'instructions that fill the window (%s)',
    (strategy) => {
      const look = { id: 'a', name: 'look', arguments: {} };
      const compress = (left: number) =>
        manage({ strategy }).compress(
          [
            message(WINDOW - left, 'rules', 'system'),
            message(50, 'question '),
            { role: 'assistant', content: '', toolCalls: [look] } as Message,
            { ...message(50, 'result '), role: 'tool', toolCallId: 'a', name: 'look' },
          ],
          MODEL
        );

      it('keep some text of every message while there is room for it', async () => {
        const result = await compress(40);

        expect(names(result.messages)).toEqual(['rules', 'question', '', 'result']);
        expect(result.compressedTokens).toBeLessThanOrEqual(WINDOW);
      });

      it.each([6, 39])('keep the question alone in the last %i tokens', async (left) => {
        const result = await compress(left);

        expect(result.messages).toHaveLength(2);
        expect(text(result.messages[1])).toMatch(/^q/);
        expect(result.compressedTokens).toBeLessThanOrEqual(WINDOW);
      });
    }
  );

  it.each(['truncate', 'sliding-window', 'summarize', 'hybrid'] as const)(
    'cuts nothing when not even the question fits, for the provider to say so (%s)',
    async (strategy) => {
      for (const system of [WINDOW - 4, WINDOW, 2 * WINDOW]) {
        const conversation = [message(system, 'rules', 'system'), message(50, 'question ')];
        const { messages } = await manage({ strategy }).compress(conversation, MODEL);
        expect(messages).toEqual(conversation);
      }
    }
  );

  it('counts what a tool is called with', () => {
    const wrote = (text: string) =>
      ({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'a', name: 'write_file', arguments: { text } }],
      }) as Message;

    expect(manage({}).checkState([wrote('')], MODEL).currentTokens).toBe(4 + 8 + 3 + 3);
    expect(manage({}).shouldCompress([wrote('x'.repeat(WINDOW * 4))], MODEL)).toBe(true);
  });

  it.each(['summarize', 'sliding-window'] as const)(
    'sums up by itself when the model has nothing to say, and cuts it when it says too much (%s)',
    async (strategy) => {
      const summaryOf = async (content: string) => {
        const { route } = summarizer(content);
        const manager = new ContextManager({ strategy, summaryModel: 'mock/small' }, { route });
        const result = await manager.compress(turns(20, 500), MODEL);
        expect(result.compressedTokens).toBeLessThanOrEqual(WINDOW + 20);
        return text(result.messages[0]);
      };

      expect(await summaryOf(' \n')).toMatch(/m\d+ \.+/);
      expect(await summaryOf('y'.repeat(60_000))).toMatch(/y(\.\.\.|\n\[Summary truncated\])$/);
    }
  );

  it('drops a tool call at the end that never got its result', async () => {
    const calls = [{ id: 'a', name: 'weather', arguments: { city: 'a' } }];
    const result = await manage({ strategy: 'truncate' }).compress(
      [...turns(20, 400), { role: 'assistant', content: '', toolCalls: calls } as Message],
      MODEL
    );

    expect(names(result.messages).at(-1)).toBe('m19');
    expect(result.messages.some((m) => 'toolCalls' in m)).toBe(false);
  });

  it('asks the backend getBackend finds for the summary, by the name of the model alone', async () => {
    const { asked, route } = summarizer('They agreed on blue.');
    const manager = new ContextManager(
      { strategy: 'summarize', windowSize: 5, summaryModel: 'openai/small' },
      { getBackend: (model) => route(model).backend }
    );

    const result = await manager.compress(turns(20, 400), MODEL);

    expect(text(result.messages[0])).toContain('They agreed on blue.');
    expect(asked[0]).toMatchObject({ model: 'openai/small', request: { model: 'small' } });
  });
});
