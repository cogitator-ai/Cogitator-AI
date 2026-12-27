import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode, type ChatRequest, type LLMBackend, type Message } from '@cogitator-ai/types';
import {
  anthropicWire,
  bedrockConverseWire,
  geminiWire,
  ollamaWire,
  openAIChatWire,
  startFakeProvider,
  type FakeProvider,
} from '@cogitator-ai/test-utils';
import { AnthropicBackend } from '../llm/anthropic';
import { BedrockBackend } from '../llm/bedrock';
import { GoogleBackend } from '../llm/google';
import { OllamaBackend } from '../llm/ollama';
import { OpenAIBackend } from '../llm/openai';

const compatible = (url: string) =>
  new OpenAIBackend({ apiKey: 'k', baseUrl: `${url}/v1`, provider: 'vllm', maxRetries: 0 });
const anthropic = (url: string) =>
  new AnthropicBackend({ apiKey: 'k', baseUrl: url, maxRetries: 0 });
const gemini = (url: string) => new GoogleBackend({ apiKey: 'k', baseUrl: `${url}/v1beta` });
const ollama = (url: string) => new OllamaBackend({ baseUrl: url });
const bedrock = (endpoint: string) =>
  new BedrockBackend({
    region: 'us-east-1',
    accessKeyId: 'A',
    secretAccessKey: 's',
    endpoint,
    maxRetries: 0,
  });

const ask = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'm',
  messages: [{ role: 'user', content: 'Hi' }],
  ...extra,
});

let provider: FakeProvider | undefined;
const start = async (options?: { http2: boolean }) => (provider = await startFakeProvider(options));
afterEach(async () => {
  await provider?.close();
  provider = undefined;
});

async function read(backend: LLMBackend, request = ask()) {
  let text = '';
  let finishReason: string | undefined;
  let toolCalls: unknown[] = [];
  try {
    for await (const chunk of backend.chatStream(request)) {
      text += chunk.delta.content ?? '';
      finishReason = chunk.finishReason ?? finishReason;
      if (chunk.delta.toolCalls) toolCalls = chunk.delta.toolCalls;
    }
  } catch (error) {
    return { text, finishReason, toolCalls, error };
  }
  return { text, finishReason, toolCalls };
}

describe.each([
  ['an OpenAI-compatible server', openAIChatWire, compatible, false],
  ['Anthropic', anthropicWire, anthropic, false],
  ['Gemini', geminiWire, gemini, false],
  ['Ollama', ollamaWire, ollama, false],
  ['Bedrock', bedrockConverseWire, bedrock, true],
] as const)('a stream of %s', (_name, wire, make, http2) => {
  async function streamed(share: number) {
    const server = await start({ http2 });
    server.reply((request) => {
      const reply = wire.reply('text', 'stream', request);
      if (reply?.type !== 'stream') throw new Error('The wire has no stream');
      return { ...reply, chunks: reply.chunks.slice(0, Math.ceil(reply.chunks.length * share)) };
    });
    return read(make(server.url));
  }

  it('is a whole answer once the provider said it ended', async () => {
    expect(await streamed(1)).toEqual({ text: 'Hello there', finishReason: 'stop', toolCalls: [] });
  });

  it.each([0, 0.5])('fails, to be tried again, when it ends after %d of it', async (share) => {
    const { error } = await streamed(share);

    expect(error).toMatchObject({
      code: ErrorCode.LLM_UNAVAILABLE,
      retryable: true,
      message: expect.stringMatching(/ended (before the answer was complete|without sending)/),
    });
  });
});

it('takes the usage that closes a stream for its end on a server that sends no finish_reason', async () => {
  const server = await start();
  const call = { index: 0, id: 'c1', function: { name: 'pay', arguments: '{"sum":5}' } };
  const events = [
    { id: 'x', choices: [{ index: 0, delta: { tool_calls: [call] } }] },
    { id: 'x', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ];
  server.reply(() => ({
    type: 'stream',
    contentType: 'text/event-stream',
    chunks: events.map((event) => `data: ${JSON.stringify(event)}\n\n`),
  }));

  expect(await read(compatible(server.url))).toEqual({
    text: '',
    finishReason: 'tool_calls',
    toolCalls: [{ id: 'c1', name: 'pay', arguments: { sum: 5 } }],
  });
});

it('reads the last line of an Ollama stream that ends without a line break', async () => {
  const server = await start();
  const lines = [
    { message: { role: 'assistant', content: 'Hel' }, done: false },
    { message: { role: 'assistant', content: 'lo' }, done: true, done_reason: 'stop' },
  ];
  server.reply(() => ({
    type: 'stream',
    contentType: 'application/x-ndjson',
    chunks: [lines.map((line) => JSON.stringify(line)).join('\n')],
  }));

  expect(await read(ollama(server.url))).toMatchObject({ text: 'Hello', finishReason: 'stop' });
});

it.each([
  ['an OpenAI-compatible server', compatible],
  ['Gemini', gemini],
  ['Ollama', ollama],
])('fails, to be tried again, on an answer of %s cut off on the way', async (_name, make) => {
  const server = await start();
  server.reply(() => ({
    type: 'stream',
    contentType: 'application/json',
    chunks: ['{"id":"x","mess'],
  }));

  await expect(make(server.url).chat(ask())).rejects.toMatchObject({
    code: ErrorCode.LLM_UNAVAILABLE,
    retryable: true,
  });
});

describe('an answer that said nothing', () => {
  const messages: Message[] = [
    { role: 'user', content: 'one' },
    { role: 'assistant', content: ' ' },
    { role: 'user', content: 'two' },
    { role: 'assistant', content: 'Two it is.' },
    { role: 'user', content: 'three' },
  ];

  it.each([
    ['Anthropic', anthropicWire, anthropic, false, 'messages', 'assistant'],
    ['Bedrock', bedrockConverseWire, bedrock, true, 'messages', 'assistant'],
    ['Gemini', geminiWire, gemini, false, 'contents', 'model'],
  ] as const)(
    'is left out of the conversation %s gets, which refuses an empty turn',
    async (_name, wire, make, http2, field, role) => {
      const server = await start({ http2 });
      server.reply((request) => wire.reply('text', 'chat', request)!);

      await make(server.url).chat(ask({ messages }));

      const sent = (server.requests[0].body as Record<string, Array<{ role: string }>>)[field];
      expect(sent.map((message) => message.role)).toEqual(['user', 'user', role, 'user']);
      expect(JSON.stringify(sent)).toContain('Two it is.');
    }
  );
});
