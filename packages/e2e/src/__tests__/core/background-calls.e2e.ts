import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent, Cogitator, tool, type Tool } from '@cogitator-ai/core';
import { startFakeOllama, type FakeMessage, type FakeOllama } from '../../helpers/fake-ollama';

const MODEL = 'qwen2.5:0.5b';

let fake: FakeOllama | undefined;
let cogitator: Cogitator | undefined;

afterEach(async () => {
  await cogitator?.close();
  await fake?.close();
  cogitator = undefined;
  fake = undefined;
});

const builder = (tools: Tool[]) =>
  new Agent({ name: 'builder', model: `ollama/${MODEL}`, instructions: 'Build.', tools });

async function fakeCogitator(reply: Parameters<typeof startFakeOllama>[0]): Promise<Cogitator> {
  fake = await startFakeOllama(reply, [MODEL]);
  cogitator = new Cogitator({
    llm: { providers: { ollama: { baseUrl: fake.url } } },
    memory: { adapter: 'memory' },
  });
  return cogitator;
}

const notices = (messages: FakeMessage[]) =>
  messages.filter((m) => m.role === 'user' && m.content.startsWith('<task-notification>'));

describe('Core: background tool calls over the Ollama API', () => {
  it('works on while a tool runs and answers with its result', async () => {
    let finish: (value: string) => void = () => undefined;
    const built = new Promise<string>((resolve) => (finish = resolve));
    const build = tool({
      name: 'build',
      description: 'Builds the project',
      parameters: z.object({}),
      background: true,
      execute: () => built,
    });
    const look = tool({
      name: 'look',
      description: 'Looks at the change',
      parameters: z.object({}),
      execute: async () => {
        finish('build 42 is green');
        return 'one file changed';
      },
    });
    const cog = await fakeCogitator((messages) => {
      const [notice] = notices(messages);
      if (notice) return { content: `Report: ${notice.content.split('Result:\n')[1]}` };
      const answers = messages.filter((m) => m.role === 'tool');
      if (answers.length === 0) return { toolCalls: [{ name: 'build', arguments: {} }] };
      if (answers.length === 1) return { toolCalls: [{ name: 'look', arguments: {} }] };
      return { content: 'Waiting for the build' };
    });

    const result = await cog.run(builder([build, look]), { input: 'Build it', threadId: 't' });

    expect(result.output).toContain('build 42 is green');
    expect(fake!.requests[0]?.tools.sort()).toEqual(['build', 'look', 'task_stop', 'wait']);
    expect(fake!.requests[1]?.messages.at(-1)?.content).toContain('still running');

    const next = await cog.run(builder([build, look]), { input: 'And again?', threadId: 't' });
    expect(next.output).toContain('build 42 is green');
    expect(notices(fake!.requests.at(-1)!.messages)).toHaveLength(1);
  });

  it('stops a tool that outlives the run', async () => {
    let signal: AbortSignal | undefined;
    const build = tool({
      name: 'build',
      description: 'Builds the project',
      parameters: z.object({}),
      background: true,
      execute: (_args, context) => {
        signal = context.signal;
        return new Promise<string>(() => undefined);
      },
    });
    const cog = await fakeCogitator((messages) =>
      messages.some((m) => m.role === 'tool')
        ? { content: 'It runs' }
        : { toolCalls: [{ name: 'build', arguments: {} }] }
    );

    await expect(
      cog.run(builder([build]), { input: 'Build it', timeouts: { totalMs: 1_000 } })
    ).rejects.toMatchObject({ code: 'RUN_TIMEOUT' });
    expect(signal?.aborted).toBe(true);
  });
});
