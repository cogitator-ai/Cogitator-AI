import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { Agent, Cogitator, tool, toolContent } from '@cogitator-ai/core';
import type { ToolResult } from '@cogitator-ai/types';
import { startFakeOllama, type FakeMessage, type FakeOllama } from '../../helpers/fake-ollama';

const MODEL = 'qwen3.5:4b';

let fake: FakeOllama | undefined;
let cogitator: Cogitator | undefined;

afterEach(async () => {
  await cogitator?.close();
  await fake?.close();
  cogitator = undefined;
  fake = undefined;
});

function callsToolOnce(name: string, args: Record<string, unknown> = {}) {
  return (messages: FakeMessage[]) =>
    messages.some((m) => m.role === 'tool')
      ? { content: 'Done.' }
      : { toolCalls: [{ name, arguments: args }] };
}

async function fakeCogitator(
  reply: Parameters<typeof startFakeOllama>[0],
  extra: Partial<ConstructorParameters<typeof Cogitator>[0]> = {}
): Promise<Cogitator> {
  fake = await startFakeOllama(reply, [MODEL]);
  cogitator = new Cogitator({
    llm: { defaultModel: `ollama/${MODEL}`, providers: { ollama: { baseUrl: fake.url } } },
    ...extra,
  });
  return cogitator;
}

const agentWith = (...tools: ReturnType<typeof tool>[]) =>
  new Agent({ name: 'worker', model: `ollama/${MODEL}`, instructions: 'Use your tools.', tools });

const toolMessageSent = () =>
  fake!.requests[1]!.messages.find((message) => message.role === 'tool')!.content;

describe('Core: tool contract', () => {
  it('sends json and resource parts to the model as text over the Ollama API', async () => {
    const cog = await fakeCogitator(callsToolOnce('read_order'));
    const readOrder = tool({
      name: 'read_order',
      description: 'Read an order',
      parameters: z.object({}),
      execute: async () =>
        toolContent(
          { type: 'json', value: { id: 'A-17', carrier: 'DHL' } },
          {
            type: 'resource',
            uri: 'file:///orders/A-17.md',
            mediaType: 'text/markdown',
            text: 'Fragile',
          }
        ),
    });

    const results: ToolResult[] = [];
    await cog.run(agentWith(readOrder), {
      input: 'Read the order',
      onToolResult: (result) => results.push(result),
    });

    expect(toolMessageSent()).toBe(
      '{"id":"A-17","carrier":"DHL"}\n[resource file:///orders/A-17.md (text/markdown)]\nFragile'
    );
    expect(results[0]?.result).toEqual({
      type: 'tool-content',
      content: [
        { type: 'json', value: { id: 'A-17', carrier: 'DHL' } },
        {
          type: 'resource',
          uri: 'file:///orders/A-17.md',
          mediaType: 'text/markdown',
          text: 'Fragile',
        },
      ],
    });
  });

  it('kills a sandboxed command with everything it started when the run is cancelled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogitator-abort-'));
    const pids = join(dir, 'pids');
    const cog = await fakeCogitator(
      callsToolOnce('shell', { command: `sleep 60 & echo "$$ $!" > ${pids}; wait` }),
      { sandbox: { docker: { socketPath: join(dir, 'no-docker-here.sock') } } }
    );
    const shell = tool({
      name: 'shell',
      description: 'Run a shell command',
      parameters: z.object({ command: z.string() }),
      sandbox: { type: 'docker', image: 'alpine:3.19' },
      execute: async () => ({ unreachable: true }),
    });
    const alive = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };

    try {
      const controller = new AbortController();
      const run = cog.run(agentWith(shell), { input: 'Run it', signal: controller.signal });
      run.catch(() => undefined);
      const started = await vi.waitFor(
        () => {
          const found = readFileSync(pids, 'utf8').trim().split(' ').map(Number);
          expect(found).toHaveLength(2);
          return found;
        },
        { timeout: 5_000 }
      );
      expect(started.map(alive)).toEqual([true, true]);

      controller.abort(new Error('user cancelled'));

      await expect(run).rejects.toThrow('user cancelled');
      await vi.waitFor(() => expect(started.map(alive)).toEqual([false, false]), {
        timeout: 5_000,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
