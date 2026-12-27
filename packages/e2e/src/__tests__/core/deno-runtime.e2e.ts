import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const hasDeno = spawnSync('deno', ['--version']).status === 0;
const MODEL = 'qwen2.5:0.5b';

const SERVER = `
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { cogitatorApp } from '@cogitator-ai/hono';
import { z } from 'zod';

const multiply = tool({
  name: 'multiply',
  description: 'Multiply two numbers',
  parameters: z.object({ a: z.number(), b: z.number() }),
  execute: async ({ a, b }) => ({ product: a * b }),
});
const cogitator = new Cogitator({
  llm: { providers: { ollama: { baseUrl: Deno.env.get('OLLAMA') } } },
});
const assistant = new Agent({
  name: 'assistant',
  model: 'ollama/${MODEL}',
  instructions: 'Calculate.',
  tools: [multiply],
});
Deno.serve(
  { port: 0, hostname: '127.0.0.1', onListen: ({ port }) => console.log('port ' + port) },
  cogitatorApp({ cogitator, agents: { assistant } }).fetch
);
`;

describe.skipIf(!hasDeno)('Core: the runtime and the Hono adapter under Deno', () => {
  let fake: FakeOllama;
  let server: ChildProcess;
  let base: string;

  beforeAll(async () => {
    fake = await startFakeOllama(
      (messages) => {
        const answer = messages.at(-1)!;
        return answer.role === 'tool'
          ? { content: `The answer is ${answer.content}` }
          : { toolCalls: [{ name: 'multiply', arguments: { a: 123, b: 456 } }] };
      },
      [MODEL]
    );
    server = spawn(
      'deno',
      ['run', '--no-prompt', '--allow-net=127.0.0.1', '--allow-env=OLLAMA', '-'],
      {
        cwd: fileURLToPath(new URL('../../../', import.meta.url)),
        env: { ...process.env, OLLAMA: fake.url },
      }
    );
    server.stdin!.end(SERVER);
    base = await new Promise<string>((resolve, reject) => {
      let output = '';
      const read = (chunk: Buffer) => {
        output += chunk.toString();
        const port = /^port (\d+)$/m.exec(output)?.[1];
        if (port) resolve(`http://127.0.0.1:${port}`);
      };
      server.stdout!.on('data', read);
      server.stderr!.on('data', read);
      server.once('exit', () => reject(new Error(`Deno exited early:\n${output}`)));
    });
  });

  afterAll(async () => {
    server?.kill('SIGKILL');
    await fake?.close();
  });

  const post = (path: string) =>
    fetch(`${base}/agents/assistant/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'What is 123 * 456?' }),
    });

  it('run an agent with a tool on network access and one variable alone', async () => {
    const response = await post('run');

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      output: 'The answer is {"product":56088}',
      toolCalls: [{ name: 'multiply', arguments: { a: 123, b: 456 } }],
    });
  });

  it('stream the run as server-sent events', async () => {
    const response = await post('stream');
    const events = await response.text();

    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const text = [...events.matchAll(/^data: (\{.*"type":"text-delta".*\})$/gm)].map(
      ([, data]) => (JSON.parse(data!) as { delta: string }).delta
    );
    expect(text.join('')).toBe('The answer is {"product":56088}');
    expect(events).toContain('"type":"finish"');
  });
});
