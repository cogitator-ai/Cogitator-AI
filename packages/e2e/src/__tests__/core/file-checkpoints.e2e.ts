import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, Cogitator, LocalWorkspace, workspaceTools } from '@cogitator-ai/core';
import { MockLLMBackend } from '@cogitator-ai/test-utils';
import { fileCheckpointOf, type MemoryEntry, type ToolCall } from '@cogitator-ai/types';

let base: string;
let workspace: LocalWorkspace;

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'file-checkpoints-e2e-')));
  workspace = new LocalWorkspace({ root: join(base, 'project') });
  await workspace.start();
});

afterEach(async () => {
  await workspace.dispose();
  rmSync(base, { recursive: true, force: true });
});

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, name, arguments: args };
}

/** The file as it is now, undefined when it does not exist */
function fileNow(path: string): string | undefined {
  const full = join(workspace.root, path);
  return existsSync(full) ? readFileSync(full, 'utf8') : undefined;
}

async function activePath(cog: Cogitator, threadId: string): Promise<MemoryEntry[]> {
  const memory = await cog.getMemory();
  const path = await memory!.getPath!({ threadId, types: 'all' });
  if (!path.success) throw new Error(path.error);
  return path.data;
}

describe('File checkpoints: rewind restores conversation and files', () => {
  it('brings back the files and the conversation of an earlier message', async () => {
    const backend = new MockLLMBackend().setResponses([
      {
        toolCalls: [
          call('c1', 'write_file', { path: 'src/app.ts', content: 'export const v = 1;\n' }),
        ],
        finishReason: 'tool_calls',
      },
      { content: 'Wrote v1.' },
      {
        toolCalls: [
          call('c2', 'write_file', { path: 'src/app.ts', content: 'export const v = 2;\n' }),
          call('c3', 'run_command', { command: 'mkdir -p dist && echo built > dist/out.js' }),
        ],
        finishReason: 'tool_calls',
      },
      { content: 'Wrote v2 and built.' },
    ]);
    const cog = new Cogitator({
      llm: { backends: { mock: backend } },
      memory: { adapter: 'memory' },
      checkpoints: true,
    });
    const agent = new Agent({
      id: 'coder',
      name: 'coder',
      model: 'mock/m',
      instructions: 'You edit the project.',
      tools: workspaceTools(undefined, { requireApproval: () => false }),
      workspace,
    });
    try {
      await cog.run(agent, { input: 'Write v1', threadId: 'project' });
      await cog.run(agent, { input: 'Write v2 and build', threadId: 'project' });
      expect(fileNow('src/app.ts')).toBe('export const v = 2;\n');
      expect(fileNow('dist/out.js')).toBe('built\n');

      const before = await activePath(cog, 'project');
      const second = before.findIndex((entry) => entry.message.content === 'Write v2 and build');
      const point = before[second - 1]!;
      const plan = await cog.rewind('project', point.id, {
        files: true,
        dryRun: true,
        agents: [agent],
      });
      expect(plan.files?.restored).toEqual(['src/app.ts']);
      expect(plan.files?.deleted).toEqual(['dist', 'dist/out.js']);
      expect(fileNow('src/app.ts')).toBe('export const v = 2;\n');

      const report = await cog.rewind('project', point.id, { files: true, agents: [agent] });
      expect(report.files?.exact).toBe(true);
      expect(fileNow('src/app.ts')).toBe('export const v = 1;\n');
      expect(fileNow('dist/out.js')).toBeUndefined();
      const after = await activePath(cog, 'project');
      expect(after.at(-1)!.id).toBe(point.id);
      expect(after.some((entry) => entry.message.content === 'Write v2 and build')).toBe(false);
      expect(fileCheckpointOf(after[0]!.metadata)?.root).toBe(workspace.root);
    } finally {
      await cog.close();
    }
  });
});
