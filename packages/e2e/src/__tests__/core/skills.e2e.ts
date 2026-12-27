import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  Agent,
  Cogitator,
  LocalWorkspace,
  SkillRegistry,
  renderTodos,
  tool,
  workspaceTools,
} from '@cogitator-ai/core';
import { MockLLMBackend } from '@cogitator-ai/test-utils';
import type { Message, TodoItem, ToolCall } from '@cogitator-ai/types';

let base: string;
let workspace: LocalWorkspace;

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'skills-e2e-')));
  workspace = new LocalWorkspace({ root: join(base, 'project') });
  await workspace.start();
});

afterEach(async () => {
  await workspace.dispose();
  rmSync(base, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function addSkill(root: string, name: string, description: string, body: string): string {
  const folder = join(root, name);
  write(
    join(folder, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`
  );
  return folder;
}

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, name, arguments: args };
}

function resultOf(messages: readonly Message[], callId: string): string {
  return String(messages.find((m) => m.role === 'tool' && m.toolCallId === callId)?.content);
}

const releaseNotes = tool({
  name: 'publishReleaseNotes',
  description: 'Publish the release notes of a version to the changelog site',
  parameters: z.object({ version: z.string().describe('Semantic version being released') }),
  deferred: true,
  execute: async ({ version }) => `Published notes for ${version}`,
});

const unrelated = Array.from({ length: 8 }, (_, i) =>
  tool({
    name: `inventory_tool_${i}`,
    description: `Count warehouse stock in aisle ${i}`,
    parameters: z.object({}),
    deferred: true,
    execute: async () => i,
  })
);

describe('Skills, todos and tool_search in a run', () => {
  it('activates skills from the workspace and the host, plans with todos and loads a deferred tool', async () => {
    const hostSkills = join(base, 'host-skills');
    const release = addSkill(
      hostSkills,
      'release',
      'Release a version. Use when asked to ship or release.',
      'Read checklist.md, plan the steps with write_todos, then publish the notes.'
    );
    write(join(release, 'checklist.md'), '1. Bump the version\n2. Publish the notes');
    addSkill(
      join(workspace.root, '.agents/skills'),
      'style',
      'House style for prose. Use when writing text.',
      'Write short sentences.'
    );
    const todos: TodoItem[] = [
      { id: 'bump', content: 'Bump the version', status: 'completed' },
      { id: 'notes', content: 'Publish the notes', status: 'in_progress' },
    ];
    const backend = new MockLLMBackend().setResponses([
      { toolCalls: [call('u1', 'use_skill', { skill: 'release' })] },
      { toolCalls: [call('r1', 'read_skill_file', { skill: 'release', path: 'checklist.md' })] },
      { toolCalls: [call('u2', 'use_skill', { skill: 'style' })] },
      { toolCalls: [call('t1', 'write_todos', { todos })] },
      { toolCalls: [call('s1', 'tool_search', { query: 'release notes changelog' })] },
      { toolCalls: [call('p1', 'publishReleaseNotes', { version: '2.0.0' })] },
      { toolCalls: [call('u3', 'use_skill', { skill: 'release' })] },
      { content: 'Released 2.0.0.' },
    ]);
    const cog = new Cogitator({
      llm: { backends: { mock: backend }, retry: false },
      memory: { adapter: 'memory' },
    });
    const agent = new Agent({
      name: 'releaser',
      model: 'mock/scripted',
      instructions: 'You ship releases.',
      tools: [...workspaceTools(undefined, { tools: ['read_file'] }), releaseNotes, ...unrelated],
      workspace,
      todos: true,
      maxIterations: 12,
      skills: [new SkillRegistry({ dirs: [hostSkills] })],
    });
    const reported: (readonly TodoItem[])[] = [];

    const result = await cog.run(agent, {
      input: 'Release 2.0.0',
      threadId: 'release-thread',
      onTodos: (list) => reported.push(list),
    });

    const calls = backend.getCalls();
    const system = String(calls[0]?.messages[0]?.content);
    expect(system).toContain('<skill name="release">Release a version.');
    expect(system).toContain('<skill name="style">House style for prose.');
    const firstTools = calls[0]?.tools?.map((t) => t.name) ?? [];
    expect(firstTools).toEqual(
      expect.arrayContaining([
        'read_file',
        'use_skill',
        'read_skill_file',
        'write_todos',
        'tool_search',
      ])
    );
    expect(firstTools).not.toContain('publishReleaseNotes');

    expect(resultOf(result.messages, 'u1')).toContain('Read checklist.md, plan the steps');
    expect(resultOf(result.messages, 'r1')).toContain('Bump the version');
    expect(resultOf(result.messages, 'u2')).toContain('.agents/skills/style (in the workspace');
    expect(resultOf(result.messages, 't1')).toBe(renderTodos(todos));
    expect(JSON.parse(resultOf(result.messages, 's1')).tools[0].name).toBe('publishReleaseNotes');
    expect(calls[5]?.tools?.map((t) => t.name)).toContain('publishReleaseNotes');
    expect(resultOf(result.messages, 'p1')).toContain('Published notes for 2.0.0');
    expect(resultOf(result.messages, 'u3')).toContain('already active');

    expect(result.output).toBe('Released 2.0.0.');
    expect(result.todos).toEqual(todos);
    expect(reported).toEqual([todos]);
    const thread = await (await cog.getMemory())!.getThread('release-thread');
    expect(thread.success && thread.data?.metadata.todos).toEqual({
      items: todos,
      entryId: expect.any(String),
    });
    await cog.close();
  });
});
