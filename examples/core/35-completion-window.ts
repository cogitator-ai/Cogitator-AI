import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { header, requireEnv, section } from '../_shared/setup.js';
import { Agent, Cogitator } from '@cogitator-ai/core';

const FEEDBACK = [
  'The export to CSV drops the last row.',
  'Love the new dashboard, but it is slow on my phone.',
  'Please add single sign-on, our IT team asks for it.',
];

async function main() {
  header('35 - Completion windows: 30% less for an answer within two hours');

  const cog = new Cogitator({
    llm: { providers: { openai: { apiKey: requireEnv('OPENAI_API_KEY') } } },
    memory: {
      adapter: 'sqlite',
      sqlite: { path: join(tmpdir(), 'cogitator-completion-window.db') },
    },
    durable: { owner: 'completion-window-example', takeoverOnRestart: true },
  });
  const reporter = new Agent({
    id: 'feedback-report',
    name: 'feedback-report',
    model: 'openai/gpt-6-luna',
    instructions: 'Sort the feedback into bugs, praise and wishes. One line each.',
    completionWindow: '2h',
  });

  section('1. Runs an earlier start of this example left waiting');
  const { resumed } = await cog.recoverRuns({ agents: [reporter] });
  console.log(`  ${resumed.length} to go on with`);

  section(
    '2. The answer, minutes or hours from now. Stop the example and start it again if you like'
  );
  const started = Date.now();
  const result = await (resumed[0]?.handle.result ??
    cog.run(reporter, { input: FEEDBACK.join('\n'), threadId: `feedback-${Date.now()}` }));

  console.log(result.output);
  console.log(`\n  waited ${Math.round((Date.now() - started) / 1000)} s`);
  console.log(`  cost   $${result.usage.cost.toFixed(6)}, the discount included`);

  await cog.close();
}

main();
