import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import type { Message, MessageContent, ToolCall, ToolSchema } from '@cogitator-ai/types';
import { Agent } from '../agent';
import { Cogitator } from '../cogitator';
import { waitTool, BackgroundCalls } from '../cogitator/background-calls';
import { AnthropicBackend } from '../llm/anthropic';
import { supportsAsyncTools } from '../llm/claude-models';
import { tool } from '../tool';
import { lateContentOf, lateResultMessage, runningMessage } from '../utils/late-results';
import { deferred } from './helpers/scripted-backend';

interface Block {
  type: string;
  text?: string;
  tool_use_id?: string;
  status?: string;
  content?: unknown;
}
interface Body {
  tools?: Array<Record<string, unknown>>;
  messages: Array<{ role: string; content: string | Block[] }>;
}

const build: ToolSchema = {
  name: 'build',
  description: 'Builds',
  parameters: { type: 'object', properties: {} },
};
const wait = waitTool(new BackgroundCalls(() => undefined)).toJSON();
const calls: ToolCall[] = [{ id: 'b1', name: 'build', arguments: {} }];
const asked: Message & { toolCalls: ToolCall[] } = {
  role: 'assistant',
  content: '',
  toolCalls: calls,
};
const said: Message = { role: 'assistant', content: 'The build runs' };
const user = (content: MessageContent): Message => ({ role: 'user', content });
const result = lateResultMessage(calls[0]!, '"ok"');

describe('late tool results of the Anthropic backend', () => {
  let server: Server;
  let baseUrl: string;
  let sent: Body[] = [];
  let answers: Array<Record<string, unknown>[]> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        sent.push(JSON.parse(raw) as Body);
        const content = answers.shift() ?? [{ type: 'text', text: 'done' }];
        const calls = content.some((block) => block.type === 'tool_use');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude',
            content,
            stop_reason: calls ? 'tool_use' : 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    sent = [];
    answers = [];
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const send = async (
    messages: Message[],
    model = 'claude-opus-5-6',
    tools: ToolSchema[] = [build, wait]
  ): Promise<Body> => {
    const backend = new AnthropicBackend({ apiKey: 'test', baseUrl, maxRetries: 0 });
    await backend.chat({ model, messages, tools });
    return sent.at(-1)!;
  };

  it.each([
    ['claude-fable-5-2', true],
    ['claude-opus-5-6', true],
    ['claude-opus-4-8', true],
    ['claude-sonnet-5', true],
    ['claude-haiku-5-5', true],
    ['claude-opus-4-7', false],
    ['claude-sonnet-4-6', false],
    ['claude-haiku-4-5', false],
    ['claude-mythos-preview', false],
    ['gpt-6.2-sol', false],
  ])('%s takes late results: %s', (model, expected) => {
    expect(supportsAsyncTools(model)).toBe(expected);
  });

  it('sends a running answer and its result as tool results, before the text of the turn', async () => {
    const body = await send([
      user('Go'),
      asked,
      runningMessage(calls[0]!),
      said,
      user('Hurry'),
      result,
    ]);

    expect(body.tools?.[1]).toEqual({ type: 'wait_20261101', name: 'wait' });
    const blocks = body.messages.slice(2).map((message) => message.content);
    expect(blocks[0]).toEqual([
      expect.objectContaining({ type: 'tool_result', tool_use_id: 'b1', status: 'running' }),
    ]);
    expect(blocks[2]).toEqual([{ type: 'tool_result', tool_use_id: 'b1', content: '"ok"' }]);
    expect(blocks[3]).toBe('Hurry');
  });

  it('marks a failed call', async () => {
    const failed = lateResultMessage(calls[0]!, '{"error":"broke"}', true);
    const body = await send([user('Go'), asked, runningMessage(calls[0]!), said, failed]);
    expect(body.messages.at(-1)?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'b1', content: '{"error":"broke"}', status: 'failed' },
    ]);
  });

  it('sends one result when it came before the model answered', async () => {
    const body = await send([user('Go'), asked, runningMessage(calls[0]!), result]);
    expect(body.messages).toHaveLength(3);
    expect(body.messages.at(-1)?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'b1', content: '"ok"' },
    ]);
  });

  it.each<[string, string, ToolSchema[]]>([
    ['a model without late results', 'claude-sonnet-4-6', [build, wait]],
    ['a request without the wait tool', 'claude-opus-5-6', [build]],
    ['a tool that is gone', 'claude-opus-5-6', [wait]],
  ])('keeps the notice for %s', async (_name, model, tools) => {
    const body = await send(
      [user('Go'), asked, runningMessage(calls[0]!), said, result],
      model,
      tools
    );
    expect(body.messages.at(-1)?.content).toBe(result.content);
    expect(JSON.stringify(body.messages)).not.toContain('"status"');
  });

  it('keeps an image of a result', async () => {
    const image = {
      type: 'image_base64' as const,
      image_base64: { data: 'aGk=', media_type: 'image/png' as const },
    };
    const shot = lateResultMessage(calls[0]!, [{ type: 'text', text: 'shot' }, image]);
    expect(lateContentOf(shot)).toEqual([{ type: 'text', text: 'shot' }, image]);
    const body = await send([user('Go'), asked, runningMessage(calls[0]!), said, shot]);
    const [block] = body.messages.at(-1)?.content as Block[];
    expect(block?.content).toEqual([
      { type: 'text', text: 'shot' },
      expect.objectContaining({ type: 'image' }),
    ]);
  });

  it('sends the thinking of a turn back after a late result', async () => {
    const thinking = { type: 'thinking', thinking: 'hm', signature: 'sig' };
    const release = deferred<string>();
    const slow = tool({
      name: 'build',
      description: 'Builds',
      parameters: z.object({}),
      background: true,
      execute: () => release.promise,
    });
    const look = tool({
      name: 'look',
      description: 'Looks',
      parameters: z.object({}),
      execute: async () => {
        release.resolve('built');
        await new Promise((resolve) => setTimeout(resolve, 20));
        return 'seen';
      },
    });
    answers = [
      [thinking, { type: 'tool_use', id: 'b1', name: 'build', input: {} }],
      [
        { ...thinking, signature: 'two' },
        { type: 'tool_use', id: 'l1', name: 'look', input: {} },
      ],
    ];
    const cog = new Cogitator({
      llm: { providers: { anthropic: { apiKey: 'test', baseUrl } }, retry: false },
    });
    const run = await cog.run(
      new Agent({
        name: 'dev',
        model: 'anthropic/claude-opus-5-6',
        instructions: 'Work.',
        tools: [slow, look],
      }),
      { input: 'Go' }
    );
    await cog.close();

    expect(run.output).toBe('done');
    const last = sent.at(-1)!;
    const blocks = last.messages.flatMap((message) =>
      typeof message.content === 'string' ? [] : message.content
    );
    expect(blocks.filter((block) => block.type === 'thinking')).toHaveLength(2);
    expect(last.messages.at(-1)?.content).toEqual([
      expect.objectContaining({ tool_use_id: 'l1', content: '"seen"' }),
      { type: 'tool_result', tool_use_id: 'b1', content: '"built"' },
    ]);
  });
});
