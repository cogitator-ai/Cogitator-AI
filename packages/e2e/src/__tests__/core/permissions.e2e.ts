import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Agent,
  Cogitator,
  EXIT_PLAN_MODE,
  LocalWorkspace,
  workspaceTools,
} from '@cogitator-ai/core';
import { MockLLMBackend, type MockChatResponse } from '@cogitator-ai/test-utils';
import type { MemoryEntry, Message, ToolCall } from '@cogitator-ai/types';

const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
  id,
  name,
  arguments: args,
});

const turn = (...calls: ToolCall[]): MockChatResponse => ({
  content: '',
  toolCalls: calls,
  finishReason: 'tool_calls',
});

const toolTexts = (messages: readonly Message[]): string[] =>
  messages.filter((m) => m.role === 'tool').map((m) => String(m.content));

async function approvalEntries(cogitator: Cogitator, threadId: string): Promise<MemoryEntry[]> {
  const memory = await cogitator.getMemory();
  const entries = await memory!.getEntries({ threadId, types: 'all' });
  if (!entries.success) throw new Error(entries.error);
  return entries.data.filter((entry) => entry.type === 'approval');
}

describe('Core: permission engine with settings files on disk', () => {
  let base: string;
  let root: string;
  let workspace: LocalWorkspace;

  beforeEach(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'e2e-permissions-')));
    root = join(base, 'repo');
    mkdirSync(join(root, '.claude'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'index.ts'), 'export const a = 1;\n');
    writeFileSync(join(root, '.env'), 'SECRET=1\n');
    writeFileSync(
      join(root, '.claude', 'settings.json'),
      JSON.stringify({
        permissions: {
          allow: ['Bash(echo *)', 'Edit(src/**)'],
          deny: ['Read(.env)', 'Bash(git push *)'],
        },
      })
    );
    workspace = new LocalWorkspace({ root });
    await workspace.start();
  });

  afterEach(async () => {
    await workspace.dispose();
    rmSync(base, { recursive: true, force: true });
  });

  function runtime(responses: MockChatResponse[]) {
    const backend = new MockLLMBackend().setResponses([...responses, { content: 'done' }]);
    const cogitator = new Cogitator({
      llm: { backends: { mock: backend }, retry: false },
      memory: { adapter: 'memory' },
      permissions: { settings: { root, userDirs: [join(base, 'home')], managedDirs: [] } },
    });
    const agent = new Agent({
      name: 'repo-agent',
      model: 'mock/m',
      instructions: 'Work in the repository.',
      tools: workspaceTools(),
      workspace,
    });
    return { cogitator, agent, backend };
  }

  it('applies the Claude Code rules of .claude/settings.json and logs each decision', async () => {
    const { cogitator, agent } = runtime([
      turn(
        call('c1', 'run_command', { command: 'echo hello' }),
        call('c2', 'read_file', { path: '.env' }),
        call('c3', 'run_command', { command: 'git push origin main' }),
        call('c4', 'write_file', { path: 'src/new.ts', content: 'export {};\n' })
      ),
    ]);

    const result = await cogitator.run(agent, { input: 'go', threadId: 'e2e-settings' });

    expect(result.status).toBe('completed');
    const texts = toolTexts(result.messages);
    expect(texts[0]).toContain('hello');
    expect(texts[1]).toContain('Permission denied');
    expect(texts[2]).toContain('Permission denied');
    expect(readFileSync(join(root, 'src', 'new.ts'), 'utf8')).toBe('export {};\n');
    const decisions = (await approvalEntries(cogitator, 'e2e-settings')).map(
      (entry) => entry.event
    );
    expect(decisions).toEqual([
      expect.objectContaining({
        toolCallId: 'c1',
        decision: 'allow',
        rule: expect.objectContaining({ rule: 'Bash(echo *)', layer: 'project' }),
      }),
      expect.objectContaining({
        toolCallId: 'c2',
        decision: 'deny',
        rule: expect.objectContaining({ rule: 'Read(.env)' }),
      }),
      expect.objectContaining({ toolCallId: 'c3', decision: 'deny' }),
      expect.objectContaining({
        toolCallId: 'c4',
        decision: 'allow',
        rule: expect.objectContaining({ rule: 'Edit(src/**)' }),
      }),
    ]);
    await cogitator.close();
  });

  it('plans read-only, then carries the approved plan out in acceptEdits mode', async () => {
    const { cogitator, agent } = runtime([
      turn(call('c1', 'write_file', { path: 'src/index.ts', content: 'export const a = 2;\n' })),
      turn(call('c2', EXIT_PLAN_MODE, { plan: 'Set a to 2 in src/index.ts' })),
      turn(call('c3', 'edit_file', { path: 'src/index.ts', oldString: '1', newString: '2' })),
    ]);
    const paused = await cogitator.run(agent, {
      input: 'set a to 2',
      threadId: 'e2e-plan',
      permissions: { mode: 'plan' },
    });
    expect(paused.interrupts?.[0]).toMatchObject({
      kind: 'plan',
      details: { plan: 'Set a to 2 in src/index.ts' },
    });
    expect(readFileSync(join(root, 'src', 'index.ts'), 'utf8')).toBe('export const a = 1;\n');

    const done = await cogitator.resume(agent, 'e2e-plan', {
      responses: { [paused.interrupts![0].id]: { approved: true, mode: 'acceptEdits' } },
    });
    expect(done.status).toBe('completed');
    expect(readFileSync(join(root, 'src', 'index.ts'), 'utf8')).toBe('export const a = 2;\n');
    await cogitator.close();
  });
});
