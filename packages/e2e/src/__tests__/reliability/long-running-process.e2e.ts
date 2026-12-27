import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';

const PACKAGE = fileURLToPath(new URL('../../../', import.meta.url));

const SCRIPT = `
import { Agent, Cogitator, tool } from '@cogitator-ai/core';
import { z } from 'zod';

const cogitator = new Cogitator({
  llm: { providers: { ollama: { baseUrl: process.env.FAKE_OLLAMA } } },
  memory: { adapter: 'sqlite', sqlite: { path: process.env.MEMORY_FILE } },
});
const agent = new Agent({
  name: 'clock',
  model: 'ollama/qwen2.5:0.5b',
  instructions: 'Use the tool.',
  tools: [tool({
    name: 'blob',
    description: 'Returns a lot of text',
    parameters: z.object({}),
    execute: async () => 'x'.repeat(20_000),
  })],
});
const heap = () => { gc(); return process.memoryUsage().heapUsed; };
const run = async (from, to) => {
  for (let i = from; i < to; i++) {
    await cogitator.run(agent, { input: 'go', threadId: 'thread-' + i, stream: i % 2 === 0, onToken: () => {} });
  }
};
await run(0, 100);
const before = heap();
await run(100, 400);
const grown = heap() - before;
await cogitator.close();
console.log(JSON.stringify({ grown }));
`;

describe('Reliability: a process that keeps running agents', () => {
  let dir: string;
  let fake: FakeOllama;
  let child: ChildProcess | undefined;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cogitator-process-'));
    fake = await startFakeOllama(
      (messages) =>
        messages.at(-1)!.role === 'tool'
          ? { content: 'Done.' }
          : { toolCalls: [{ name: 'blob', arguments: {} }] },
      ['qwen2.5:0.5b']
    );
  });

  afterEach(async () => {
    child?.kill('SIGKILL');
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not keep the runs in memory and exits on its own once closed', async () => {
    const running = spawn(
      process.execPath,
      ['--expose-gc', '--input-type=module', '--eval', SCRIPT],
      {
        cwd: PACKAGE,
        env: { ...process.env, FAKE_OLLAMA: fake.url, MEMORY_FILE: join(dir, 'memory.db') },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    child = running;
    let stdout = '';
    let stderr = '';
    let closedAt = 0;
    running.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      closedAt = Date.now();
    });
    running.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const code = await new Promise<number | null>((resolve) => {
      running.once('exit', resolve);
    });

    expect(code, stderr).toBe(0);
    expect(Date.now() - closedAt).toBeLessThan(5_000);
    expect(fake.requests).toHaveLength(800);

    const { grown } = JSON.parse(stdout) as { grown: number };
    expect(grown).toBeLessThan(300 * 20_000);
  });
});
