import { describe, it, expect } from 'vitest';
import type {
  LanguageModelV2CallOptions,
  LanguageModelV2StreamPart,
  LanguageModelV3CallOptions,
  LanguageModelV3ToolResultPart,
  LanguageModelV4CallOptions,
} from '@ai-sdk/provider';
import { Agent, tool, type Cogitator } from '@cogitator-ai/core';
import type { RunOptions, RunResult } from '@cogitator-ai/types';
import { z } from 'zod';
import { createProviderRegistry, generateText } from 'ai';
import { NoSuchModelError } from '@ai-sdk/provider';
import { createCogitatorProvider, cogitatorModel } from '../provider';
import type { LanguageModelV1CallOptions } from '../v1-types';
import { collect, createAgent, createFakeCogitator, modelOf } from './helpers';

const searchTool = tool({
  name: 'search',
  description: 'Search the web',
  parameters: z.object({ q: z.string() }),
  execute: async ({ q }) => ({ hits: [q] }),
});

function v2Call(overrides: Partial<LanguageModelV2CallOptions> = {}): LanguageModelV2CallOptions {
  return {
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    ...overrides,
  };
}

function v1Call(overrides: Partial<LanguageModelV1CallOptions> = {}): LanguageModelV1CallOptions {
  return {
    inputFormat: 'prompt',
    mode: { type: 'regular' },
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    ...overrides,
  };
}

const V2 = { specificationVersion: 'v2' } as const;

const searchDefinition = { type: 'function' as const, name: 'search', inputSchema: {} };

const searchStep = {
  call: { id: 'call_1', name: 'search', arguments: { q: 'cats' } },
  result: { hits: ['cats'] },
};

describe('createCogitatorProvider', () => {
  it('resolves agents from an array, a Map and a Record', () => {
    const { cogitator } = createFakeCogitator();
    const agent = createAgent('writer');

    for (const agents of [[agent], new Map([['writer', agent]]), { writer: agent }]) {
      const provider = createCogitatorProvider(cogitator, { agents });
      const model = provider('writer');
      expect(model.modelId).toBe('writer');
      expect(model.provider).toBe('cogitator');
      expect(model.specificationVersion).toBe('v4');
    }
  });

  it('throws for an unknown agent and lists the available ones', () => {
    const { cogitator } = createFakeCogitator();
    const provider = createCogitatorProvider(cogitator, {
      agents: [createAgent('alpha'), createAgent('beta')],
    });
    expect(() => provider('gamma')).toThrow(
      'Agent "gamma" not found. Available agents: alpha, beta'
    );
    try {
      provider('gamma');
    } catch (error) {
      expect(NoSuchModelError.isInstance(error)).toBe(true);
      expect(error).toMatchObject({ modelId: 'gamma', modelType: 'languageModel' });
    }
  });

  it('carries the members of its specification, serving no embedding or image models', () => {
    const { cogitator } = createFakeCogitator();
    const agents = [createAgent('writer')];
    const v4 = createCogitatorProvider(cogitator, { agents, specificationVersion: 'v4' });
    const v3 = createCogitatorProvider(cogitator, { agents, specificationVersion: 'v3' });
    const v2 = createCogitatorProvider(cogitator, { agents, specificationVersion: 'v2' });
    const v1 = createCogitatorProvider(cogitator, { agents, specificationVersion: 'v1' });

    expect(v4.specificationVersion).toBe('v4');
    expect(v3.specificationVersion).toBe('v3');
    expect(v2).not.toHaveProperty('specificationVersion');
    for (const unserved of [
      () => v4.embeddingModel('e'),
      () => v4.imageModel('i'),
      () => v3.embeddingModel('e'),
      () => v2.textEmbeddingModel('e'),
      () => v2.imageModel('i'),
      () => v1.textEmbeddingModel('e'),
    ]) {
      expect(unserved).toThrow(NoSuchModelError);
    }
  });

  it('serves its agents through an AI SDK provider registry', async () => {
    const { cogitator, run } = createFakeCogitator();
    const registry = createProviderRegistry({
      cogitator: createCogitatorProvider(cogitator, { agents: [createAgent('writer')] }),
    });

    const { text } = await generateText({
      model: registry.languageModel('cogitator:writer'),
      prompt: 'Hi',
    });

    expect(text.length).toBeGreaterThan(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(() => registry.embeddingModel('cogitator:writer')).toThrow(NoSuchModelError);
  });

  it('defaults to the specification of the installed ai package', () => {
    const { cogitator } = createFakeCogitator();
    const agent = createAgent('writer');

    expect(cogitatorModel(cogitator, agent).specificationVersion).toBe('v4');
    expect(cogitatorModel(cogitator, agent, { temperature: 0.2 }).specificationVersion).toBe('v4');
  });
});

describe('LanguageModelV2', () => {
  it('doGenerate runs the agent and returns text content with v2 usage', async () => {
    const { cogitator, run } = createFakeCogitator({ output: 'hello world' });
    const agent = createAgent('test');
    const model = cogitatorModel(cogitator, agent, V2);

    const result = await model.doGenerate(v2Call());

    expect(result.content).toEqual([{ type: 'text', text: 'hello world' }]);
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
    expect(result.warnings).toEqual([]);
    expect(result.response?.id).toBe('run_1');
    expect(result.providerMetadata?.cogitator).toMatchObject({
      runId: 'run_1',
      threadId: 'thread_1',
    });
    expect(run).toHaveBeenCalledWith(
      agent,
      expect.objectContaining({ input: 'Hi', stream: false })
    );
  });

  it('keeps agent tool calls of undeclared tools in provider metadata only', async () => {
    const { cogitator } = createFakeCogitator({ output: 'Found cats', toolSteps: [searchStep] });
    const model = cogitatorModel(cogitator, createAgent('test', [searchTool]), V2);

    const result = await model.doGenerate(v2Call());

    expect(result.content).toEqual([{ type: 'text', text: 'Found cats' }]);
    expect(result.providerMetadata?.cogitator.toolCalls).toEqual([
      {
        id: 'call_1',
        name: 'search',
        arguments: { q: 'cats' },
        result: { hits: ['cats'] },
        isError: false,
      },
    ]);
  });

  it('reports agent tool calls of declared tools as provider-executed calls with results', async () => {
    const { cogitator } = createFakeCogitator({ output: 'Found cats', toolSteps: [searchStep] });
    const model = cogitatorModel(cogitator, createAgent('test', [searchTool]), V2);

    const result = await model.doGenerate(v2Call({ tools: [searchDefinition] }));

    expect(result.finishReason).toBe('stop');
    expect(result.content).toEqual([
      {
        type: 'tool-call',
        toolCallId: 'call_1',
        toolName: 'search',
        input: '{"q":"cats"}',
        providerExecuted: true,
        dynamic: true,
      },
      {
        type: 'tool-result',
        toolCallId: 'call_1',
        toolName: 'search',
        result: { hits: ['cats'] },
        isError: false,
        providerExecuted: true,
        dynamic: true,
      },
      { type: 'text', text: 'Found cats' },
    ]);
  });

  it('marks failed agent tool calls as error results', async () => {
    const { cogitator } = createFakeCogitator({
      toolSteps: [{ call: searchStep.call, error: 'boom' }],
    });
    const model = cogitatorModel(cogitator, createAgent('test', [searchTool]), V2);

    const result = await model.doGenerate(v2Call({ tools: [searchDefinition] }));

    expect(result.content[1]).toMatchObject({ type: 'tool-result', result: 'boom', isError: true });
  });

  it('passes earlier turns as the run history and leaves system messages out', async () => {
    const { cogitator, run } = createFakeCogitator();
    const model = cogitatorModel(cogitator, createAgent('test'), V2);

    const result = await model.doGenerate(
      v2Call({
        prompt: [
          { role: 'system', content: 'Be brief' },
          { role: 'user', content: [{ type: 'text', text: 'What is 2+2?' }] },
          { role: 'assistant', content: [{ type: 'text', text: '4' }] },
          { role: 'user', content: [{ type: 'text', text: 'And 3+3?' }] },
        ],
      })
    );

    expect(run.mock.calls[0][1]).toMatchObject({
      input: 'And 3+3?',
      history: [
        { role: 'user', content: 'What is 2+2?' },
        { role: 'assistant', content: '4' },
      ],
      saveHistory: false,
    });
    expect(run.mock.calls[0][1].threadId).toBeUndefined();
    expect(result.warnings).toEqual([
      { type: 'other', message: expect.stringContaining('System messages are not forwarded') },
    ]);
  });

  it('runs on the thread providerOptions.cogitator names, with its memory as the history', async () => {
    const { cogitator, run } = createFakeCogitator();
    const model = cogitatorModel(cogitator, createAgent('test'), V2);

    await model.doGenerate(
      v2Call({
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'What is 2+2?' }] },
          { role: 'assistant', content: [{ type: 'text', text: '4' }] },
          { role: 'user', content: [{ type: 'text', text: 'And 3+3?' }] },
        ],
        providerOptions: { cogitator: { threadId: 'thread-7', userId: 'ada' } },
      })
    );

    const options = run.mock.calls[0][1];
    expect(options).toMatchObject({
      input: 'And 3+3?',
      threadId: 'thread-7',
      userId: 'ada',
      saveHistory: true,
    });
    expect(options.history).toBeUndefined();
  });

  it('takes saveHistory from providerOptions.cogitator', async () => {
    const { cogitator, run } = createFakeCogitator();
    const model = cogitatorModel(cogitator, createAgent('test'), V2);

    await model.doGenerate(
      v2Call({ providerOptions: { cogitator: { threadId: 't', saveHistory: false } } })
    );
    await model.doGenerate(v2Call({ providerOptions: { cogitator: { saveHistory: true } } }));

    expect(run.mock.calls[0][1].saveHistory).toBe(false);
    expect(run.mock.calls[1][1].saveHistory).toBe(true);
  });

  it('refuses providerOptions.cogitator fields of the wrong type and a prompt without a user turn', async () => {
    const { cogitator, run } = createFakeCogitator();
    const model = cogitatorModel(cogitator, createAgent('test'), V2);

    await expect(
      model.doGenerate(v2Call({ providerOptions: { cogitator: { threadId: '  ' } } }))
    ).rejects.toThrow('threadId must be a non-empty string');
    await expect(
      model.doGenerate(v2Call({ providerOptions: { cogitator: { saveHistory: 'yes' } } }))
    ).rejects.toThrow('saveHistory must be a boolean');
    await expect(
      model.doGenerate(
        v2Call({ prompt: [{ role: 'assistant', content: [{ type: 'text', text: 'Hi' }] }] })
      )
    ).rejects.toThrow('The prompt must end with a user message');
    expect(run).not.toHaveBeenCalled();
  });

  it('reads providerOptions.cogitator from providerMetadata on ai@4', async () => {
    const { cogitator, run } = createFakeCogitator();
    const model = cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v1' });

    await model.doGenerate(
      v1Call({ providerMetadata: { cogitator: { threadId: 'thread-4', userId: 'grace' } } })
    );

    expect(run.mock.calls[0][1]).toMatchObject({ threadId: 'thread-4', userId: 'grace' });
  });

  it('warns about dropped non-text user content', async () => {
    const { cogitator, run } = createFakeCogitator();
    const model = cogitatorModel(cogitator, createAgent('test'), V2);

    const result = await model.doGenerate(
      v2Call({
        prompt: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe' },
              { type: 'file', data: 'aGVsbG8=', mediaType: 'image/png' },
            ],
          },
        ],
      })
    );

    expect(run.mock.calls[0][1].input).toBe('Describe');
    expect(result.warnings).toEqual([
      { type: 'other', message: expect.stringContaining('dropped file content') },
    ]);
  });

  it('applies call settings over provider options and agent config', async () => {
    const { cogitator, run } = createFakeCogitator();
    const agent = createAgent('test');
    const model = cogitatorModel(cogitator, agent, {
      ...V2,
      temperature: 0.1,
      maxTokens: 500,
      topP: 0.5,
    });

    await model.doGenerate(v2Call({ temperature: 0.9, stopSequences: ['END'] }));

    expect(run.mock.calls[0][0].config).toMatchObject({
      temperature: 0.9,
      topP: 0.5,
      maxTokens: 500,
      stopSequences: ['END'],
    });
    expect(agent.config.temperature).toBe(0.7);
    expect(agent.config.maxTokens).toBeUndefined();
  });

  it('maps a JSON response format to agent JSON mode with schema instructions', async () => {
    const { cogitator, run } = createFakeCogitator();
    const agent = createAgent('test');

    await cogitatorModel(cogitator, agent, V2).doGenerate(
      v2Call({ responseFormat: { type: 'json', schema: { type: 'object' } } })
    );

    expect(run.mock.calls[0][0].config.responseFormat).toEqual({ type: 'json' });
    expect(run.mock.calls[0][1].input).toContain('{"type":"object"}');
  });

  it('warns about unsupported settings and foreign tools', async () => {
    const { cogitator } = createFakeCogitator();
    const model = cogitatorModel(cogitator, createAgent('test', [searchTool]), V2);
    const foreignTool = { type: 'function' as const, name: 'weather', inputSchema: {} };

    const result = await model.doGenerate(
      v2Call({
        topK: 3,
        seed: 1,
        tools: [{ type: 'function', name: 'search', inputSchema: {} }, foreignTool],
      })
    );

    expect(result.warnings).toEqual([
      { type: 'unsupported-setting', setting: 'topK', details: undefined },
      { type: 'unsupported-setting', setting: 'seed', details: undefined },
      { type: 'other', message: expect.stringContaining('Unsupported tool "weather"') },
    ]);
  });

  it('forwards the abort signal to the run', async () => {
    const { cogitator, run } = createFakeCogitator();
    const controller = new AbortController();

    await cogitatorModel(cogitator, createAgent('test'), V2).doGenerate(
      v2Call({ abortSignal: controller.signal })
    );

    expect(run.mock.calls[0][1].signal).toBe(controller.signal);
  });

  it('doStream emits v2 stream parts in order', async () => {
    const { cogitator } = createFakeCogitator({
      tokens: ['Hel', 'lo'],
      toolSteps: [searchStep],
    });
    const model = cogitatorModel(cogitator, createAgent('test', [searchTool]), V2);

    const { stream } = await model.doStream(v2Call({ tools: [searchDefinition] }));
    const parts: LanguageModelV2StreamPart[] = await collect(stream);

    expect(parts.map((part) => part.type)).toEqual([
      'stream-start',
      'response-metadata',
      'tool-input-start',
      'tool-input-delta',
      'tool-input-end',
      'tool-call',
      'tool-result',
      'text-start',
      'text-delta',
      'text-delta',
      'text-end',
      'finish',
    ]);
    expect(parts.filter((part) => part.type === 'text-delta')).toEqual([
      { type: 'text-delta', id: 'text-0', delta: 'Hel' },
      { type: 'text-delta', id: 'text-0', delta: 'lo' },
    ]);
    expect(parts.at(-1)).toEqual({
      type: 'finish',
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      providerMetadata: { cogitator: expect.objectContaining({ runId: 'run_1' }) },
    });
  });

  it('doStream reports the calls of undeclared tools in the metadata only', async () => {
    const { cogitator } = createFakeCogitator({ tokens: ['Hi'], toolSteps: [searchStep] });
    const model = cogitatorModel(cogitator, createAgent('test', [searchTool]), V2);

    const { stream } = await model.doStream(
      v2Call({ tools: [{ ...searchDefinition, name: 'a' }] })
    );
    const parts = await collect(stream);

    expect(parts.map((part) => part.type)).toEqual([
      'stream-start',
      'response-metadata',
      'text-start',
      'text-delta',
      'text-end',
      'finish',
    ]);
    expect(parts.at(-1)).toMatchObject({
      providerMetadata: {
        cogitator: { toolCalls: [{ name: 'search', result: { hits: ['cats'] }, isError: false }] },
      },
    });
  });

  it('counts reasoning and cached tokens', async () => {
    const usage = { reasoningTokens: 4, cachedInputTokens: 6 };
    const { cogitator } = createFakeCogitator({ usage });
    const result = await cogitatorModel(cogitator, createAgent('test'), V2).doGenerate(v2Call());
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30, ...usage });
  });

  it('doStream closes the text it began before the error of a run', async () => {
    const run = async (_agent: Agent, options: RunOptions) => {
      options.onToken?.('Hel');
      throw new Error('LLM timeout');
    };
    const failing = { run, resolveModel: modelOf } as unknown as Cogitator;

    const { stream } = await cogitatorModel(failing, createAgent('test'), V2).doStream(v2Call());

    expect((await collect(stream)).slice(1)).toEqual([
      { type: 'text-start', id: 'text-0' },
      { type: 'text-delta', id: 'text-0', delta: 'Hel' },
      { type: 'text-end', id: 'text-0' },
      { type: 'error', error: new Error('LLM timeout') },
    ]);
  });

  it('doStream emits an error part when the run fails', async () => {
    const { cogitator } = createFakeCogitator({ error: new Error('LLM timeout') });
    const model = cogitatorModel(cogitator, createAgent('test'), V2);

    const { stream } = await model.doStream(v2Call());
    const parts = await collect(stream);

    expect(parts.at(-1)).toEqual({ type: 'error', error: new Error('LLM timeout') });
  });
});

describe('a stream the caller stops', () => {
  function pendingRun() {
    const signals: (AbortSignal | undefined)[] = [];
    const run = (_agent: Agent, options: RunOptions) =>
      new Promise<RunResult>((_resolve, reject) => {
        signals.push(options.signal);
        options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    return { cogitator: { run, resolveModel: modelOf } as unknown as Cogitator, signals };
  }

  const streams = [
    [
      'v1',
      (cogitator: Cogitator, abortSignal: AbortSignal) =>
        cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v1' }).doStream(
          v1Call({ abortSignal })
        ),
    ],
    [
      'v2',
      (cogitator: Cogitator, abortSignal: AbortSignal) =>
        cogitatorModel(cogitator, createAgent('test'), V2).doStream(v2Call({ abortSignal })),
    ],
  ] as const;

  it('aborts the run when it is cancelled', async () => {
    const { cogitator, signals } = pendingRun();
    const { stream } = await cogitatorModel(cogitator, createAgent('test'), {
      specificationVersion: 'v1',
    }).doStream(v1Call({}));
    expect(signals[0]?.aborted).toBe(false);
    await stream.cancel();
    expect(signals[0]?.aborted).toBe(true);
  });

  it.each(streams)('aborts the run with the signal of the call (%s)', async (_version, open) => {
    const { cogitator, signals } = pendingRun();
    const controller = new AbortController();
    const { stream } = await open(cogitator, controller.signal);
    controller.abort();
    expect(signals[0]?.aborted).toBe(true);
    const parts: { type: string }[] = await collect<{ type: string }>(stream);
    expect(parts.at(-1)).toEqual({ type: 'error', error: new Error('aborted') });
  });
});

describe('tool results of earlier turns', () => {
  const outputs: [LanguageModelV3ToolResultPart['output'], string][] = [
    [{ type: 'text', value: 'sunny' }, 'sunny'],
    [{ type: 'json', value: { temp: 4 } }, '{"temp":4}'],
    [{ type: 'error-text', value: 'no such city' }, '{"error":"no such city"}'],
    [{ type: 'error-json', value: { code: 7 } }, JSON.stringify({ error: '{"code":7}' })],
    [{ type: 'execution-denied' }, '{"error":"the user denied the call"}'],
    [
      { type: 'execution-denied', reason: 'too costly' },
      '{"error":"the user denied the call: too costly"}',
    ],
    [
      {
        type: 'content',
        value: [
          { type: 'text', text: 'The map' },
          { type: 'image-data', data: 'AQI=', mediaType: 'image/png' },
          { type: 'image-url', url: 'https://example.com/map.png' },
        ],
      },
      'The map\n[image/png]\n[media]',
    ],
  ];

  it.each(outputs)('reach the agent from the output %j', async (output, content) => {
    const { cogitator, run } = createFakeCogitator();
    const call = { toolCallId: 'c1', toolName: 'weather' };

    await cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v3' }).doGenerate(
      {
        prompt: [
          { role: 'assistant', content: [{ type: 'tool-call', ...call, input: { city: 'Oslo' } }] },
          { role: 'tool', content: [{ type: 'tool-result', ...call, output }] },
          { role: 'user', content: [{ type: 'text', text: 'And now?' }] },
        ],
      }
    );

    expect(run.mock.calls[0][1].history).toEqual([
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'weather', arguments: { city: 'Oslo' } }],
      },
      { role: 'tool', content, toolCallId: 'c1', name: 'weather' },
    ]);
  });

  it('reach the agent from the arguments and results of ai@4', async () => {
    const { cogitator, run } = createFakeCogitator();
    const calls = ['c1', 'c2'].map((toolCallId) => ({ toolCallId, toolName: 'weather' }));

    await cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v1' }).doGenerate(
      v1Call({
        prompt: [
          {
            role: 'assistant',
            content: calls.map((call) => ({ type: 'tool-call', ...call, args: { city: 'Oslo' } })),
          },
          {
            role: 'tool',
            content: [
              { type: 'tool-result', ...calls[0], result: { temp: 4 } },
              { type: 'tool-result', ...calls[1], result: 'timeout', isError: true },
            ],
          },
          { role: 'user', content: [{ type: 'text', text: 'And now?' }] },
        ],
      })
    );

    expect(run.mock.calls[0][1].history).toEqual([
      {
        role: 'assistant',
        content: '',
        toolCalls: calls.map((call) => ({
          id: call.toolCallId,
          name: 'weather',
          arguments: { city: 'Oslo' },
        })),
      },
      { role: 'tool', content: '{"temp":4}', toolCallId: 'c1', name: 'weather' },
      { role: 'tool', content: '{"error":"timeout"}', toolCallId: 'c2', name: 'weather' },
    ]);
  });
});

describe('LanguageModelV3 and LanguageModelV4', () => {
  it('v3 returns structured finish reason, usage and warnings', async () => {
    const { cogitator } = createFakeCogitator({ output: 'ok' });
    const model = cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v3' });
    const options: LanguageModelV3CallOptions = {
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      topK: 2,
    };

    const result = await model.doGenerate(options);

    expect(model.specificationVersion).toBe('v3');
    expect(result.finishReason).toEqual({ unified: 'stop', raw: 'stop' });
    expect(result.usage).toEqual({
      inputTokens: { total: 10, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 20, text: undefined, reasoning: undefined },
    });
    expect(result.warnings).toEqual([{ type: 'unsupported', feature: 'topK', details: undefined }]);
  });

  it('v4 runs the agent with the requested reasoning effort and streams', async () => {
    const { cogitator, run } = createFakeCogitator({ tokens: ['a', 'b'] });
    const agent = new Agent({
      name: 'thinker',
      model: 'test/model',
      instructions: 'Think.',
      reasoning: { effort: 'low', summary: true },
    });
    const model = cogitatorModel(cogitator, agent, { specificationVersion: 'v4' });
    const options: LanguageModelV4CallOptions = {
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      reasoning: 'high',
    };

    const { stream } = await model.doStream(options);
    const parts = await collect(stream);

    expect(model.specificationVersion).toBe('v4');
    expect(parts[0]).toEqual({ type: 'stream-start', warnings: [] });
    expect(run.mock.calls[0][0].config.reasoning).toEqual({ effort: 'high', summary: true });
    expect(agent.config.reasoning).toEqual({ effort: 'low', summary: true });
    expect(parts.at(-1)).toMatchObject({
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
    });
  });

  it('v4 keeps the agent reasoning for the provider default', async () => {
    const { cogitator, run } = createFakeCogitator();
    const agent = createAgent('test');
    const model = cogitatorModel(cogitator, agent, { specificationVersion: 'v4' });

    await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      reasoning: 'provider-default',
    });

    expect(run.mock.calls[0][0]).toBe(agent);
  });

  it('v3 streams reasoning parts, closed before text and finish', async () => {
    const { cogitator } = createFakeCogitator({
      reasoning: ['Let me ', 'think'],
      tokens: ['Hi'],
      usage: { reasoningTokens: 4, cachedInputTokens: 6, cacheWriteTokens: 1 },
    });
    const model = cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v3' });

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    });
    const parts = await collect(stream);

    expect(parts.map((part) => part.type)).toEqual([
      'stream-start',
      'response-metadata',
      'reasoning-start',
      'reasoning-delta',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
      'text-end',
      'finish',
    ]);
    expect(parts.filter((part) => part.type === 'reasoning-delta')).toEqual([
      { type: 'reasoning-delta', id: 'reasoning-0', delta: 'Let me ' },
      { type: 'reasoning-delta', id: 'reasoning-0', delta: 'think' },
    ]);
    expect(parts.find((part) => part.type === 'text-start')).toEqual({
      type: 'text-start',
      id: 'text-1',
    });
    expect(parts.at(-1)).toMatchObject({
      usage: {
        inputTokens: { total: 10, noCache: 3, cacheRead: 6, cacheWrite: 1 },
        outputTokens: { total: 20, text: 16, reasoning: 4 },
      },
    });
  });

  it('v3 closes reasoning before agent tool calls and reopens it after', async () => {
    const { cogitator: base } = createFakeCogitator();
    const cogitator = {
      ...base,
      resolveModel: modelOf,
      run: async (agent: Agent, options: RunOptions) => {
        options.onRunStart?.({
          runId: 'run_1',
          agentId: agent.id,
          input: options.input,
          threadId: 'thread_1',
        });
        options.onReasoning?.('plan');
        options.onToolCall?.(searchStep.call);
        options.onToolResult?.({ callId: 'call_1', name: 'search', result: searchStep.result });
        options.onReasoning?.('review');
        options.onToken?.('Found cats');
        return base.run(agent, { input: options.input });
      },
    } as unknown as Cogitator;
    const model = cogitatorModel(cogitator, createAgent('test', [searchTool]), {
      specificationVersion: 'v3',
    });

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    });
    const parts = await collect(stream);

    expect(parts.map((part) => part.type)).toEqual([
      'stream-start',
      'response-metadata',
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'tool-input-start',
      'tool-input-delta',
      'tool-input-end',
      'tool-call',
      'tool-result',
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
      'text-end',
      'finish',
    ]);
    const starts = parts.filter((part) => part.type === 'reasoning-start');
    expect(starts).toEqual([
      { type: 'reasoning-start', id: 'reasoning-0' },
      { type: 'reasoning-start', id: 'reasoning-1' },
    ]);
  });

  it('v3 returns the reasoning summary before the text', async () => {
    const { cogitator } = createFakeCogitator({ output: 'Answer', reasoning: ['Thought it over'] });
    const model = cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v3' });

    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    });

    expect(result.content).toEqual([
      { type: 'reasoning', text: 'Thought it over' },
      { type: 'text', text: 'Answer' },
    ]);
  });
});

describe('LanguageModelV1 (ai@4)', () => {
  it('doGenerate returns text, v1 usage and tool calls in provider metadata', async () => {
    const { cogitator } = createFakeCogitator({ output: 'Found cats', toolSteps: [searchStep] });
    const model = cogitatorModel(cogitator, createAgent('test', [searchTool]), {
      specificationVersion: 'v1',
    });

    const result = await model.doGenerate(v1Call());

    expect(model.specificationVersion).toBe('v1');
    expect(model.defaultObjectGenerationMode).toBe('json');
    expect(result.text).toBe('Found cats');
    expect(result.toolCalls).toBeUndefined();
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 20 });
    expect(result.providerMetadata?.cogitator.toolCalls).toEqual([
      {
        id: 'call_1',
        name: 'search',
        arguments: { q: 'cats' },
        result: { hits: ['cats'] },
        isError: false,
      },
    ]);
  });

  it('honours maxTokens and warns about unsupported v1 settings', async () => {
    const { cogitator, run } = createFakeCogitator();
    const agent = createAgent('test');
    const model = cogitatorModel(cogitator, agent, { specificationVersion: 'v1' });

    const result = await model.doGenerate(v1Call({ maxTokens: 64, presencePenalty: 1 }));

    expect(run.mock.calls[0][0].config.maxTokens).toBe(64);
    expect(result.warnings).toEqual([
      { type: 'unsupported-setting', setting: 'presencePenalty', details: undefined },
    ]);
  });

  it('object-tool mode returns the JSON output as a tool call', async () => {
    const { cogitator, run } = createFakeCogitator({ output: '{"name":"Ada"}' });
    const model = cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v1' });

    const result = await model.doGenerate(
      v1Call({
        mode: {
          type: 'object-tool',
          tool: { type: 'function', name: 'json', parameters: { type: 'object' } },
        },
      })
    );

    expect(result.text).toBeUndefined();
    expect(result.toolCalls).toEqual([
      { toolCallType: 'function', toolCallId: 'run_1', toolName: 'json', args: '{"name":"Ada"}' },
    ]);
    expect(run.mock.calls[0][1].input).toContain('JSON schema');
  });

  it('object modes stream only the final JSON, as a tool call when asked for one', async () => {
    const { cogitator } = createFakeCogitator({ tokens: ['{"name":', '"Ada"}'] });
    const model = cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v1' });
    const json = '{"name":"Ada"}';
    const schema = { type: 'object' as const };
    const streamed = async (mode: LanguageModelV1CallOptions['mode']) =>
      (await collect((await model.doStream(v1Call({ mode }))).stream)).slice(1, -1);

    expect(await streamed({ type: 'object-json', schema })).toEqual([
      { type: 'text-delta', textDelta: json },
    ]);
    const call = { toolCallType: 'function', toolCallId: 'run_1', toolName: 'json' };
    expect(
      await streamed({
        type: 'object-tool',
        tool: { type: 'function', name: 'json', parameters: schema },
      })
    ).toEqual([
      { type: 'tool-call-delta', ...call, argsTextDelta: json },
      { type: 'tool-call', ...call, args: json },
    ]);
  });

  it('forces a tool of the agent and warns about a tool it does not have', async () => {
    const { cogitator, run } = createFakeCogitator();
    const model = cogitatorModel(cogitator, createAgent('test', [searchTool]), {
      specificationVersion: 'v1',
    });
    const [search, weather] = ['search', 'weather'].map((name) => ({
      type: 'function' as const,
      name,
      parameters: {},
    }));

    const { warnings } = await model.doGenerate(
      v1Call({
        mode: {
          type: 'regular',
          tools: [search, weather],
          toolChoice: { type: 'tool', toolName: 'search' },
        },
      })
    );

    expect(run.mock.calls[0][1].toolChoice).toEqual({
      type: 'function',
      function: { name: 'search' },
    });
    expect(warnings).toEqual([
      { type: 'unsupported-tool', tool: weather, details: expect.any(String) },
    ]);
  });

  it('returns and streams the reasoning summary', async () => {
    const { cogitator } = createFakeCogitator({ reasoning: ['Think', 'ing'], tokens: ['ok'] });
    const model = cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v1' });

    expect((await model.doGenerate(v1Call())).reasoning).toBe('Thinking');
    const { stream } = await model.doStream(v1Call());
    const parts = await collect(stream);
    expect(parts.filter((part) => part.type !== 'response-metadata').slice(0, 3)).toEqual([
      { type: 'reasoning', textDelta: 'Think' },
      { type: 'reasoning', textDelta: 'ing' },
      { type: 'text-delta', textDelta: 'ok' },
    ]);
  });

  it('doStream emits text deltas and a finish part', async () => {
    const { cogitator } = createFakeCogitator({ tokens: ['Hel', 'lo'] });
    const model = cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v1' });

    const { stream } = await model.doStream(v1Call());
    const parts = await collect(stream);

    expect(parts.map((part) => part.type)).toEqual([
      'response-metadata',
      'text-delta',
      'text-delta',
      'finish',
    ]);
    expect(parts.at(-1)).toMatchObject({
      type: 'finish',
      finishReason: 'stop',
      usage: { promptTokens: 10, completionTokens: 20 },
    });
  });

  it('doStream emits an error part when the run fails', async () => {
    const { cogitator } = createFakeCogitator({ error: new Error('LLM timeout') });
    const model = cogitatorModel(cogitator, createAgent('test'), { specificationVersion: 'v1' });

    const { stream } = await model.doStream(v1Call());
    const parts = await collect(stream);

    expect(parts).toEqual([
      expect.objectContaining({ type: 'response-metadata' }),
      { type: 'error', error: new Error('LLM timeout') },
    ]);
  });
});
