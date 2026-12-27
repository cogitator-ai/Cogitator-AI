import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Message, RunOptions } from '@cogitator-ai/types';
import { Agent } from '../agent';
import { Cogitator } from '../cogitator';
import { tool } from '../tool';
import { answer, callTools, scriptedBackend } from './helpers/scripted-backend';

const agent = new Agent({ name: 'helper', model: 'mock/m', instructions: 'You are helpful.' });

describe('the history a run reads and leaves in memory', () => {
  let cog: Cogitator | undefined;

  afterEach(async () => {
    await cog?.close();
  });

  function runtime() {
    const scripted = scriptedBackend([answer('Nice to meet you, Alex!'), answer('Your name?')]);
    cog = new Cogitator({
      llm: { backends: { mock: scripted.backend } },
      memory: { adapter: 'memory' },
    });
    return { cog, requests: scripted.requests };
  }

  const system: Message = { role: 'system', content: 'You are helpful.' };
  const question: Message = { role: 'user', content: "What's my name?" };

  it.each<[string, Partial<RunOptions>, Partial<RunOptions>, Message[]]>([
    [
      'of the thread it names',
      {},
      {},
      [
        { role: 'user', content: 'My name is Alex' },
        { role: 'assistant', content: 'Nice to meet you, Alex!' },
      ],
    ],
    ['of no other thread', {}, { threadId: 'thread_2' }, []],
    ['not at all with useMemory: false', {}, { useMemory: false }, []],
    ['without a run that had saveHistory: false', { saveHistory: false }, {}, []],
  ])('is %s', async (_name, first, second, history) => {
    const { cog, requests } = runtime();
    await cog.run(agent, { input: 'My name is Alex', threadId: 'thread_1', ...first });
    const { messages } = await cog.run(agent, {
      input: "What's my name?",
      threadId: 'thread_1',
      ...second,
    });

    const plain = ({ role, content }: Message) => ({ role, content });
    expect(requests[1].messages.map(plain)).toEqual([system, ...history, question]);
    expect(messages.map(plain)).toEqual([
      system,
      ...history,
      question,
      { role: 'assistant', content: 'Your name?' },
    ]);
  });

  describe('of a thread longer than the 20 entries it reads', () => {
    const look = tool({
      name: 'look',
      description: 'Looks',
      parameters: z.object({ n: z.number() }),
      execute: async ({ n }) => n,
    });
    const looker = new Agent({
      name: 'looker',
      model: 'mock/m',
      instructions: 'You are helpful.',
      tools: [look],
    });

    /** What the model reads after turns that each made `calls[i]` tool calls */
    async function readAfter(calls: number[]) {
      let turn = -1;
      const scripted = scriptedBackend([
        (request) => {
          if (request.messages.at(-1)?.role !== 'user') return answer('done');
          turn++;
          const wanted = Array.from({ length: calls[turn] ?? 0 }, (_, n) => ({
            id: `t${turn}_${n}`,
            name: 'look',
            arguments: { n: turn * 100 + n },
          }));
          return wanted.length > 0 ? callTools(wanted) : answer('done');
        },
      ]);
      cog = new Cogitator({
        llm: { backends: { mock: scripted.backend } },
        memory: { adapter: 'memory' },
      });
      for (let i = 0; i <= calls.length; i++) {
        await cog.run(looker, { input: `turn ${i}`, threadId: 't' });
      }
      return scripted.requests.at(-1)!.messages;
    }

    it('begins with a whole turn, not with the half of one', async () => {
      const [, first, ...rest] = await readAfter([3, 3, 3, 3, 3]);

      expect(first).toMatchObject({ role: 'user', content: 'turn 2' });
      expect(rest.filter((message) => message.role === 'user')).toHaveLength(3);
      expect(rest.filter((message) => message.role === 'tool')).toHaveLength(9);
    });

    it('holds all of a last turn that is longer than that', async () => {
      const [, first, ...rest] = await readAfter([2, 30]);

      expect(first).toMatchObject({ role: 'user', content: 'turn 1' });
      expect(rest.filter((message) => message.role === 'tool')).toHaveLength(30);
    });
  });

  it('is not what a run says that was stopped before its model did', async () => {
    const scripted = scriptedBackend([answer('Hello!'), answer('never asked')]);
    cog = new Cogitator({
      llm: { backends: { mock: scripted.backend } },
      memory: { adapter: 'memory' },
    });
    await cog.run(agent, { input: 'Hi', threadId: 't' });

    const stopped = await cog.run(
      new Agent({
        name: 'helper',
        model: 'mock/m',
        instructions: 'You are helpful.',
        middleware: [
          { name: 'stopper', beforeModel: (_turn, context) => context.stop?.('enough') },
        ],
      }),
      { input: 'And you?', threadId: 't' }
    );

    expect(scripted.requests).toHaveLength(1);
    expect(stopped.output).toBe('');
  });

  it('keeps the images of a user message', async () => {
    const { cog } = runtime();
    const threadId = 'thread_images';
    await cog.run(agent, {
      input: 'Describe this',
      threadId,
      images: ['https://example.com/img.png'],
    });

    const entries = await cog.memory!.getEntries({ threadId });

    expect(entries).toMatchObject({
      success: true,
      data: [
        {
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this' },
              {
                type: 'image_url',
                image_url: { url: 'https://example.com/img.png', detail: 'auto' },
              },
            ],
          },
        },
        { message: { role: 'assistant' } },
      ],
    });
  });

  it('can be closed twice', async () => {
    const { cog } = runtime();
    await cog.run(agent, { input: 'Hi', threadId: 'thread_close' });

    await cog.close();
    await expect(cog.close()).resolves.toBeUndefined();
  });
});
