import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCogitator, header, section } from '../_shared/setup.js';
import { createHarnessAgent } from '@cogitator-ai/core';

const MODEL = process.env.EXAMPLE_MODEL ?? `ollama/${process.env.OLLAMA_MODEL ?? 'qwen3.5:0.8b'}`;

async function compare(preset: 'coding' | 'adaptive') {
  section(preset);
  const root = mkdtempSync(join(tmpdir(), 'cogitator-harness-'));
  writeFileSync(join(root, 'AGENTS.md'), 'Keep every change small and say what you changed.\n');
  writeFileSync(join(root, 'math.ts'), 'export const add = (a: number, b: number) => a - b;\n');

  const harness = createHarnessAgent({
    preset,
    model: MODEL,
    workspace: root,
    workspaceTools: { tools: ['read_file', 'edit_file'] },
    subagents: false,
    commands: false,
    skills: false,
    maxIterations: 8,
    agent: { temperature: 0 },
    compaction: { clearToolOutputs: { cacheAware: true } },
  });

  const cog = createCogitator(harness.mergeConfig({ memory: { adapter: 'memory' } }));
  try {
    section('What the harness assembled');
    console.log(
      `  agent: ${harness.agent.name}, tools: ${harness.agent.tools.map((t) => t.name).join(', ')}`
    );
    console.log(`  runtime: ${Object.keys(harness.config).join(', ')}`);
    console.log(`  run options: ${JSON.stringify(harness.runOptions)}`);
    console.log(
      `  prompt sections: ${harness.agent.instructions.match(/^## .+$/gm)?.join(', ') ?? 'none'}`
    );

    section('A task in the workspace, approvals asked of the user');
    const result = await cog.run(harness.agent, {
      input:
        'Fix add in math.ts. Use edit_file with oldString "a - b" and newString "a + b", then read the file back.',
      ...harness.runOptions,
      onApproval: (request) => {
        const approved = request.toolName === 'edit_file';
        console.log(`  approve ${request.toolName}? ${approved}`);
        return { approved };
      },
      onToolCall: (call) => console.log(`  > ${call.name} ${JSON.stringify(call.arguments)}`),
    });
    console.log(`  answer: ${result.output.slice(0, 240)}`);
    console.log(
      `  project instructions read: ${result.instructions?.map((f) => f.path).join(', ')}`
    );
    const edited = readFileSync(join(root, 'math.ts'), 'utf8').trim();
    console.log(`  math.ts now: ${edited}`);
    if (result.todos?.length)
      console.log(`  todos: ${result.todos.map((t) => t.content).join('; ')}`);

    return {
      preset,
      exactFix: edited === 'export const add = (a: number, b: number) => a + b;',
      calls: result.toolCalls.length,
      tokens: result.usage.totalTokens,
      cached: result.usage.cachedInputTokens ?? 0,
      usd: result.usage.cost,
      ms: result.usage.duration,
    };
  } finally {
    await cog.close();
    await harness.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  header('29 - Harness agent: same model, task and permissions, separate workspaces');
  console.table([await compare('coding'), await compare('adaptive')]);
  section('The assistant preset: files without a shell');
  const assistant = createHarnessAgent({ preset: 'assistant', workspace: false });
  console.log(`  tools: ${assistant.agent.tools.map((t) => t.name).join(', ')}`);
  await assistant.dispose();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
