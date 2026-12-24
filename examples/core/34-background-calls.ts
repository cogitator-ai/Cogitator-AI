import { createCogitator, DEFAULT_MODEL, header, section } from '../_shared/setup.js';
import { Agent, tool } from '@cogitator-ai/core';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';

const FILES: Record<string, string> = {
  'price.ts': 'export const total = (unit: number, count: number) => unit * count;',
  'price.test.ts': "it('adds up', () => expect(total(8.5, 3)).toBe(25.5));",
};
const started = Date.now();
const at = () => `${String(Date.now() - started).padStart(6)}ms`;

const runTests = tool({
  name: 'run_tests',
  description: 'Runs the test suite. Takes a while, its result comes on its own.',
  parameters: z.object({}),
  background: true,
  execute: async (_args, { signal }) => {
    console.log(`  ${at()} run_tests starts`);
    await sleep(6_000, undefined, { signal });
    console.log(`  ${at()} run_tests is done`);
    return { passed: 12, failed: 0 };
  },
});

const readFile = tool({
  name: 'read_file',
  description: 'Reads a file of the change: price.ts or price.test.ts.',
  parameters: z.object({ path: z.string() }),
  background: { afterMs: 2_000 },
  execute: async ({ path }) => {
    console.log(`  ${at()} read_file(${path})`);
    return FILES[path] ?? 'No such file';
  },
});

async function main() {
  header('34 - Background calls: slow tools that do not hold up the run');

  const cog = createCogitator();
  const agent = new Agent({
    name: 'reviewer',
    model: DEFAULT_MODEL,
    instructions:
      'You review a change. Call run_tests first. While it runs, read price.ts and price.test.ts. Once the test result is there, answer in two sentences: what the change does and whether the tests pass.',
    tools: [runTests, readFile],
    timeouts: { totalMs: 180_000 },
  });

  section('1. The tests go on while the agent reads the files');
  const result = await cog.run(agent, {
    input: 'Review the change.',
    onToolCall: (call) => console.log(`  ${at()} the model calls ${call.name}`),
    onToolResult: (call) => console.log(`  ${at()} result of ${call.name}`),
  });
  console.log(`\n  ${result.output}`);

  section('2. What the model read');
  for (const message of result.messages) {
    const kind = message.running ? 'still running' : message.lateResult ? 'late result' : '';
    if (kind) console.log(`  ${kind}: ${JSON.stringify(message.content).slice(0, 110)}`);
  }

  await cog.close();
}

main();
