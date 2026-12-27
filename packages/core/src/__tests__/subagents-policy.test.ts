import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { SubagentDefinition, Tool } from '@cogitator-ai/types';
import { tool } from '../tool';
import { markCompanion } from '../subagents/marker';
import { toolPolicy } from '../subagents/tool-policy';

const named = (name: string, extra: Partial<Tool> = {}): Tool => ({
  ...tool({ name, description: name, parameters: z.object({}), execute: async () => null }),
  ...extra,
});

const pool: Tool[] = [
  named('read_file', { access: { kind: 'read' } }),
  named('shell', { access: { kind: 'command' } }),
  named('agent', { access: { kind: 'agent' } }),
  markCompanion(named('send_message'), 'SendMessage'),
  named('github_search', { mcp: { server: 'github', tool: 'search' } }),
  named('github_merge', { mcp: { server: 'github', tool: 'merge' } }),
  named('lookup'),
  named('exit_plan_mode'),
  named('tool_search'),
];

type Lists = Pick<SubagentDefinition, 'tools' | 'disallowedTools'>;

const kept = (lists: Lists) => {
  const policy = toolPolicy(lists)!;
  return pool
    .filter((candidate) => policy.allows(candidate))
    .map(({ name }) => name)
    .filter((name) => name !== 'exit_plan_mode' && name !== 'tool_search');
};

describe('toolPolicy', () => {
  it.each<[Lists, string[]]>([
    [{ tools: ['Agent'] }, ['agent', 'send_message']],
    [
      { tools: ['mcp__github', 'Read'], disallowedTools: ['mcp__github__merge'] },
      ['read_file', 'github_search'],
    ],
    [{ tools: ['Bash', 'Read'], disallowedTools: ['Bash(git push *)'] }, ['read_file']],
    [{ tools: ['lookup'], disallowedTools: ['lookup'] }, []],
    [{ disallowedTools: ['Agent', 'Bash', 'mcp__github'] }, ['read_file', 'lookup']],
  ])('gives a subagent with %j the tools %j', (lists, expected) => {
    expect(kept(lists)).toEqual(expected);
  });

  it('keeps leaving plan mode and searching tools, whatever the lists say', () => {
    const policy = toolPolicy({ tools: [], disallowedTools: ['exit_plan_mode', 'tool_search'] })!;
    expect(pool.filter((candidate) => policy.allows(candidate)).map(({ name }) => name)).toEqual([
      'exit_plan_mode',
      'tool_search',
    ]);
    expect(policy.empty(pool)).toBe(true);
    expect(toolPolicy({ tools: ['lookup'] })!.empty(pool)).toBe(false);
    expect(toolPolicy({ disallowedTools: ['lookup'] })!.empty([])).toBe(false);
  });

  it('names the entries it cannot read, and those that name no tool there is', () => {
    const policy = toolPolicy({
      tools: ['Read', 'lokup'],
      disallowedTools: ['Bash(', 'NotebookEdit'],
    })!;
    expect(policy.invalid).toEqual(['Bash(']);
    expect(policy.unresolved(pool)).toEqual(['lokup', 'Bash(', 'NotebookEdit']);
  });

  it('is no policy without lists', () => {
    expect(toolPolicy({})).toBeUndefined();
  });
});
