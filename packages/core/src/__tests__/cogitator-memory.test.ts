import { afterEach, describe, expect, it } from 'vitest';
import type { Message, RunOptions } from '@cogitator-ai/types';
import { Agent } from '../agent';
import { Cogitator } from '../cogitator';
import { answer, scriptedBackend } from './helpers/scripted-backend';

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
