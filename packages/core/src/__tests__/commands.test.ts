import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { MockLLMBackend } from '@cogitator-ai/test-utils';
import type { CogitatorConfig } from '@cogitator-ai/types';
import { commandInvocation, expandCommand, splitArguments } from '../commands/expand';
import { Cogitator } from '../cogitator';
import { Agent } from '../agent';
import { tool } from '../tool';

describe('commandInvocation', () => {
  it.each<[string, { name: string; arguments: string } | undefined]>([
    ['/review', { name: 'review', arguments: '' }],
    [
      '/frontend:component Button  blue ',
      { name: 'frontend:component', arguments: 'Button  blue' },
    ],
    ['/fix\nwith details\n', { name: 'fix', arguments: 'with details' }],
    ['/fix\tnow', { name: 'fix', arguments: 'now' }],
    ['/fix\r\nnow', { name: 'fix', arguments: 'now' }],
    ['review this', undefined],
    ['/', undefined],
    ['/usr/bin/env', undefined],
    [' /fix', undefined],
  ])('reads %j', (input, expected) => {
    expect(commandInvocation(input)).toEqual(expected);
  });
});

describe('splitArguments', () => {
  it.each<[string, string[]]>([
    [' a b \t c ', ['a', 'b', 'c']],
    ["'single quoted' x", ['single quoted', 'x']],
    ['escaped\\ space \\"', ['escaped space', '"']],
    [String.raw`"say \"hi\" \\ now" b`, [String.raw`say "hi" \ now`, 'b']],
    [String.raw`'C:\dir' "it's"`, [String.raw`C:\dir`, "it's"]],
    [`--name="a b"'c d'`, ['--name=a bc d']],
    ['"" x', ['', 'x']],
    ['"never closed', ['never closed']],
    ['ends with \\', ['ends', 'with', '\\']],
    ['', []],
  ])('splits %j', (text, expected) => {
    expect(splitArguments(text)).toEqual(expected);
  });
});

describe('expandCommand', () => {
  const expand = (template: string, args: string, names?: string[]) =>
    expandCommand({ template, ...(names && { arguments: names }) }, args);

  it.each<[string, string, string, string[]?]>([
    ['Fix issue $ARGUMENTS now', ' 1  "a b"', 'Fix issue  1  "a b" now'],
    ['Fix$ARGUMENTS.', '', 'Fix.'],
    ['Migrate $ARGUMENTS[0] from $ARGUMENTS[1]', 'A B', 'Migrate A from B'],
    ['Quoted $0 and $1', '"hello world" second', 'Quoted hello world and second'],
    ['Last $10, first $0', 'a b c d e f g h i j k', 'Last k, first a'],
    [
      'Issue $issue_2 on $Branch: $note',
      '7 main',
      'Issue 7 on main: ',
      ['issue_2', 'Branch', 'note'],
    ],
    ['Only $note.', 'x', 'Only .', ['issue', 'note']],
    ['Missing $3 stays', 'a', 'Missing $3 stays\n\nARGUMENTS: a'],
    ['Not one: $ARGUMENTS[x] $ARGUMENTS[] $ARGUMENTS[0', 'a', 'Not one: a[x] a[] a[0'],
    ['Costs \\$1.00 for $0', 'tea', 'Costs $1.00 for tea'],
    ['Keeps \\\\$0 C:\\dir\\', 'x', 'Keeps \\\\x C:\\dir\\'],
    ['Only \\$ARGUMENTS', 'x', 'Only $ARGUMENTS\n\nARGUMENTS: x'],
    ['Unknown $thing and $ stay', 'x', 'Unknown $thing and $ stay\n\nARGUMENTS: x'],
    ['No args', '', 'No args'],
    ['Summarize $0', '"$ARGUMENTS and $0"', 'Summarize $ARGUMENTS and $0'],
  ])('expands %j with %j', (template, args, expected, names) => {
    expect(expand(template, args, names)).toBe(expected);
  });

  it('replaces the variables it is given, never one an argument names', () => {
    expect(
      expandCommand(
        { template: 'Run ${CLAUDE_PROJECT_DIR}/x.sh ${OTHER} ${toString} $0' },
        '${CLAUDE_PROJECT_DIR}',
        { CLAUDE_PROJECT_DIR: '/repo' }
      )
    ).toBe('Run /repo/x.sh ${OTHER} ${toString} ${CLAUDE_PROJECT_DIR}');
  });
});

describe('commands in a run', () => {
  let base: string;
  let project: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'commands-')));
    project = join(base, 'project');
    mkdirSync(join(project, '.claude', 'commands', 'git'), { recursive: true });
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const setup = (config: CogitatorConfig) => {
    const backend = new MockLLMBackend().setResponses([{ content: 'ok' }]);
    const other = new MockLLMBackend().setResponses([{ content: 'from the other model' }]);
    const cog = new Cogitator({
      ...config,
      llm: { ...config.llm, backends: { mock: backend, other }, retry: false },
    });
    const agent = new Agent({ name: 'coder', model: 'mock/m', instructions: 'You code.' });
    return { cog, backend, other, agent };
  };

  it('expands a project command before the run and reports it', async () => {
    writeFileSync(
      join(project, '.claude', 'commands', 'git', 'commit.md'),
      '---\ndescription: Commit staged changes\nargument-hint: "[message]"\n---\nCommit with the message: $ARGUMENTS\nProject: ${CLAUDE_PROJECT_DIR}\n'
    );
    const { cog, backend, agent } = setup({
      commands: { files: { root: project, trusted: true, userDirs: [], managedDirs: [] } },
    });
    const result = await cog.run(agent, { input: '/git:commit fix the bug' });
    expect(backend.getLastCall()?.messages.at(-1)?.content).toBe(
      `Commit with the message: fix the bug\nProject: ${project}`
    );
    expect(result.command).toMatchObject({
      name: 'git:commit',
      arguments: 'fix the bug',
      source: 'project',
    });
    const listed = await cog.listCommands({ root: project });
    expect(listed.commands.map((command) => [command.name, command.argumentHint])).toEqual([
      ['git:commit', '[message]'],
    ]);
    await cog.close();
  });

  it('leaves an input alone without commands, for an unknown command and from an untrusted project', async () => {
    writeFileSync(join(project, '.claude', 'commands', 'deploy.md'), 'Deploy everything');
    const plain = setup({});
    await plain.cog.run(plain.agent, { input: '/deploy' });
    expect(plain.backend.getLastCall()?.messages.at(-1)?.content).toBe('/deploy');
    await plain.cog.close();

    const untrusted = setup({
      commands: { files: { root: project, userDirs: [], managedDirs: [] } },
    });
    const result = await untrusted.cog.run(untrusted.agent, { input: '/deploy' });
    expect(untrusted.backend.getLastCall()?.messages.at(-1)?.content).toBe('/deploy');
    expect(result.command).toBeUndefined();
    await untrusted.cog.close();
  });

  it('runs a code command on the model it names and allows its tools', async () => {
    const { cog, other, agent } = setup({
      llm: { modelAliases: { fast: 'other/m' } },
      permissions: {},
      commands: {
        commands: {
          tidy: { template: 'Tidy $0', model: 'fast', allowedTools: ['Bash(prettier *)'] },
        },
      },
    });
    const result = await cog.run(agent, { input: '/tidy src' });
    expect(result.output).toBe('from the other model');
    expect(other.getLastCall()?.messages.at(-1)?.content).toBe('Tidy src');
    expect(result.command?.allowedTools).toEqual(['Bash(prettier *)']);
    await cog.close();
  });

  it('allows the tools of allowed-tools for the run the command starts only', async () => {
    const format = tool({
      name: 'format',
      description: 'Formats files',
      parameters: z.object({}),
      requiresApproval: true,
      execute: async () => 'formatted',
    });
    const backend = new MockLLMBackend().setResponses([
      {
        content: '',
        toolCalls: [{ id: 'c1', name: 'format', arguments: {} }],
        finishReason: 'tool_calls',
      },
      { content: 'formatted it' },
      {
        content: '',
        toolCalls: [{ id: 'c2', name: 'format', arguments: {} }],
        finishReason: 'tool_calls',
      },
    ]);
    const cog = new Cogitator({
      permissions: {},
      commands: { commands: { fmt: { template: 'Format the code', allowedTools: ['format'] } } },
      llm: { backends: { mock: backend }, retry: false },
    });
    const agent = new Agent({
      name: 'coder',
      model: 'mock/m',
      instructions: 'You code.',
      tools: [format],
    });
    const expanded = await cog.run(agent, { input: '/fmt' });
    expect(expanded.status).toBe('completed');
    expect(expanded.output).toBe('formatted it');
    const plain = await cog.run(agent, { input: 'format please' });
    expect(plain.status).toBe('paused');
    await cog.close();
  });

  it('takes disallowed-tools away, sets the effort and runs on the model alone, without the agent provider', async () => {
    const format = tool({
      name: 'format',
      description: 'Formats files',
      parameters: z.object({}),
      execute: async () => 'formatted',
    });
    const lint = tool({
      name: 'lint',
      description: 'Lints files',
      parameters: z.object({}),
      execute: async () => 'linted',
    });
    const main = new MockLLMBackend().setResponses([{ content: 'main' }]);
    const other = new MockLLMBackend().setResponses([{ content: 'other' }]);
    const cog = new Cogitator({
      commands: {
        commands: {
          check: {
            template: 'Check it',
            disallowedTools: ['format'],
            effort: 'high',
            model: 'other/m',
          },
        },
      },
      llm: { backends: { main, other }, retry: false },
    });
    const agent = new Agent({
      name: 'coder',
      provider: 'main',
      model: 'main/m',
      instructions: 'You code.',
      tools: [format, lint],
    });
    const result = await cog.run(agent, { input: '/check' });
    expect(result.output).toBe('other');
    expect(other.getLastCall()?.tools?.map((schema) => schema.name)).toEqual(['lint']);
    expect(other.getLastCall()?.reasoning?.effort).toBe('high');
    await cog.run(agent, { input: 'plain' });
    expect(
      main
        .getLastCall()
        ?.tools?.map((schema) => schema.name)
        .sort()
    ).toEqual(['format', 'lint']);
    await cog.close();
  });

  it('keeps the limits of a command when its run resumes', async () => {
    const formatted = vi.fn(async () => 'formatted');
    const format = tool({
      name: 'format',
      description: 'Formats files',
      parameters: z.object({}),
      execute: formatted,
    });
    const deploy = tool({
      name: 'deploy',
      description: 'Deploys',
      parameters: z.object({}),
      requiresApproval: true,
      execute: async () => 'deployed',
    });
    const main = new MockLLMBackend().setResponses([{ content: 'main' }]);
    const other = new MockLLMBackend().setResponses([
      {
        content: '',
        toolCalls: [{ id: 'c1', name: 'deploy', arguments: {} }],
        finishReason: 'tool_calls',
      },
      {
        content: '',
        toolCalls: [{ id: 'c2', name: 'format', arguments: {} }],
        finishReason: 'tool_calls',
      },
      { content: 'finished' },
    ]);
    const cog = new Cogitator({
      memory: { adapter: 'memory' },
      commands: {
        commands: { ship: { template: 'Ship it', disallowedTools: ['format'], model: 'other/m' } },
      },
      llm: { backends: { main, other }, retry: false },
    });
    const agent = new Agent({
      name: 'coder',
      model: 'main/m',
      instructions: 'Code.',
      tools: [format, deploy],
    });
    const paused = await cog.run(agent, { input: '/ship', threadId: 't-ship' });
    expect(paused.status).toBe('paused');
    expect(paused.checkpoint?.command?.disallowedTools).toEqual(['format']);
    const done = await cog.resume(agent, 't-ship', { decisions: { c1: { approved: true } } });
    expect(done.output).toBe('finished');
    expect(done.command?.name).toBe('ship');
    expect(formatted).not.toHaveBeenCalled();
    expect(other.getLastCall()?.tools?.map((schema) => schema.name)).toEqual(['deploy']);
    expect(main.getCallCount()).toBe(0);
    await cog.close();
  });
});
