import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SessionUpdate, ToolKind } from '@agentclientprotocol/sdk';
import { LocalWorkspace, workspaceTools } from '@cogitator-ai/core';
import type { StreamEvent } from '@cogitator-ai/server-shared';
import { DEFAULT_ACP_EFFORTS, applyConfigOption, configOptions, modeState } from '../agent/config';
import { expandSkill } from '../agent/commands';
import { mcpServerConfigs } from '../agent/mcp-servers';
import { titleOf, toUserInput, withoutResources } from '../agent/prompt';
import { diffOfToolCall, resultContent, viewOfToolCall } from '../agent/tool-calls';
import { TurnUpdates, type PendingUpdate } from '../agent/updates';
import { AcpPermissions, commandLine, commandOf, subjectOf, trimChar } from '../client/permissions';
import {
  fetchAcpRegistry,
  launchOfRegistryAgent,
  resolveAcpAgent,
  splitCommand,
} from '../client/registry';
import { AcpTerminals, DEFAULT_AGENT_TERMINAL_OUTPUT_BYTES, keepLast } from '../client/terminals';
import { AcpStreamMapper } from '../client/updates';
import { sliceLines } from '../client/provider';

let dir: string;
let workspace: LocalWorkspace;

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'acp-mapping-')));
  workspace = new LocalWorkspace({ root: dir });
  await workspace.start();
});

afterEach(async () => {
  await workspace.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const tools = new Map(workspaceTools().map((tool) => [tool.name, tool]));

describe('prompts', () => {
  it('turns content blocks into input parts', () => {
    expect(
      toUserInput([
        { type: 'text', text: 'Fix it' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'image', data: '', mimeType: 'image/tiff', uri: 'https://x.dev/a.tiff' },
        { type: 'resource', resource: { uri: 'file:///p/a.ts', text: 'const a = 1' } },
        { type: 'resource_link', uri: 'file:///p/b.ts', name: 'b.ts' },
        { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' },
      ])
    ).toEqual([
      { type: 'text', text: 'Fix it' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'image', url: 'https://x.dev/a.tiff' },
      { type: 'text', text: '<resource uri="file:///p/a.ts">\nconst a = 1\n</resource>' },
      { type: 'text', text: 'Referenced file: /p/b.ts' },
    ]);
  });

  it('titles a session by the first line of its first prompt', () => {
    expect(titleOf('\n  Fix the login bug\nmore')).toBe('Fix the login bug');
    expect(titleOf('x'.repeat(100), 20)).toBe(`${'x'.repeat(17)}...`);
    expect(titleOf('<resource uri="a">\nbody\n</resource>')).toBeUndefined();
  });

  it('spells out a skill request and leaves commands to the runtime', () => {
    const skills = new Set(['deploy-check']);
    expect(expandSkill('/deploy-check staging', skills)).toBe(
      'Use the deploy-check skill (load it with use_skill) to do this: staging'
    );
    expect(expandSkill('/review src', skills)).toBe('/review src');
  });

  it('gives MCP servers in the shape of .mcp.json', () => {
    expect(
      mcpServerConfigs(
        [
          { name: 'fs', command: '/bin/fs', args: ['-v'], env: [{ name: 'A', value: '1' }] },
          {
            type: 'http',
            name: 'api',
            url: 'https://x.dev/mcp',
            headers: [{ name: 'K', value: 'v' }],
          },
        ],
        '/p'
      )
    ).toEqual([
      {
        name: 'fs',
        config: { type: 'stdio', command: '/bin/fs', args: ['-v'], env: { A: '1' }, cwd: '/p' },
      },
      { name: 'api', config: { type: 'http', url: 'https://x.dev/mcp', headers: { K: 'v' } } },
    ]);
  });
});

describe('tool calls', () => {
  it('shows a call by its presentation, kind and locations', () => {
    expect(viewOfToolCall('read_file', { path: 'src/a.ts' }, tools.get('read_file'), dir)).toEqual({
      title: 'Read file: src/a.ts',
      kind: 'read',
      locations: [{ path: join(dir, 'src/a.ts') }],
    });
    expect(
      viewOfToolCall('run_command', { command: 'npm test' }, tools.get('run_command'), dir)
    ).toEqual({
      title: '`npm test`',
      kind: 'execute',
      locations: [],
    });
    expect(viewOfToolCall('delete_file', { path: 'x' }, tools.get('delete_file'), dir).kind).toBe(
      'delete'
    );
    expect(viewOfToolCall('grep', { pattern: 'x' }, tools.get('grep'), dir).kind).toBe('search');
    expect(viewOfToolCall('mystery', {}, undefined, dir)).toEqual({
      title: 'mystery',
      kind: 'other',
      locations: [],
    });
  });

  it('computes the diff of writes and edits', async () => {
    writeFileSync(join(dir, 'a.ts'), 'one two two');
    expect(await diffOfToolCall('write_file', { path: 'new.ts', content: 'x' }, workspace)).toEqual(
      {
        type: 'diff',
        path: join(dir, 'new.ts'),
        newText: 'x',
      }
    );
    expect(
      await diffOfToolCall(
        'edit_file',
        { path: 'a.ts', oldString: 'two', newString: '2', replaceAll: true },
        workspace
      )
    ).toEqual({
      type: 'diff',
      path: join(dir, 'a.ts'),
      oldText: 'one two two',
      newText: 'one 2 2',
    });
    expect(
      await diffOfToolCall(
        'edit_file',
        { path: 'a.ts', oldString: 'zzz', newString: '2' },
        workspace
      )
    ).toBeUndefined();
    expect(await diffOfToolCall('read_file', { path: 'a.ts' }, workspace)).toBeUndefined();
  });

  it('shows results as text, command output and errors', () => {
    expect(resultContent({ stdout: 'ok', stderr: '', exitCode: 0 })).toEqual([
      { type: 'content', content: { type: 'text', text: 'ok\nexit code 0' } },
    ]);
    expect(resultContent(null, 'boom')).toEqual([
      { type: 'content', content: { type: 'text', text: 'Error: boom' } },
    ]);
    expect(resultContent(undefined)).toEqual([]);
    const long = resultContent('x'.repeat(9000))[0];
    expect(long?.type === 'content' && long.content.type === 'text' && long.content.text).toContain(
      '1000 more characters'
    );
  });

  it('maps the stream of a turn to session updates in order', async () => {
    const sent: PendingUpdate[] = [];
    const updates = new TurnUpdates({
      tool: (name) => tools.get(name),
      workspace,
      root: dir,
      send: (update) => sent.push(update),
    });
    const events: StreamEvent[] = [
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Hi' },
      { type: 'reasoning-delta', id: 'r', delta: 'hmm' },
      { type: 'tool-call-start', id: 'c1', toolName: 'read_file' },
      { type: 'tool-call-delta', id: 'c1', argsTextDelta: '{"path":"a.ts"}' },
      { type: 'tool-call-end', id: 'c1' },
      { type: 'tool-result', id: 'r1', toolCallId: 'c1', result: 'text' },
      { type: 'tool-call-start', id: 'c2', toolName: 'write_todos' },
      { type: 'tool-call-end', id: 'c2' },
      { type: 'finish', messageId: 'm', truncated: true },
    ];
    for (const event of events) updates.event(event);
    const resolved = (await Promise.all(sent.map((update) => Promise.resolve(update)))).filter(
      (update): update is SessionUpdate => update !== undefined
    );
    expect(resolved).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi' } },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        title: 'read_file',
        kind: 'read',
        status: 'pending',
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        title: 'Read file: a.ts',
        kind: 'read',
        rawInput: { path: 'a.ts' },
        locations: [{ path: join(dir, 'a.ts') }],
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'text' } }],
        rawOutput: 'text',
      },
    ]);
    expect(updates.finish).toEqual({ truncated: true });
  });
});

describe('linear scans', () => {
  const within = (work: () => void, ms = 500) => {
    const started = performance.now();
    work();
    expect(performance.now() - started).toBeLessThan(ms);
  };

  it('strips resources, trims and splits long adversarial input in linear time', () => {
    within(() =>
      expect(titleOf('<resource'.repeat(100_000))).toBe(
        '<resource'.repeat(100_000).slice(0, 77) + '...'
      )
    );
    expect(withoutResources('a<resource uri="x">\nbody\n</resource>b<resource')).toBe(
      'ab<resource'
    );
    within(() => expect(trimChar(`${'_'.repeat(200_000)}x${'_'.repeat(200_000)}`, '_')).toBe('x'));
    within(() =>
      expect(
        subjectOf({ kind: 'other', name: `${'!'.repeat(200_000)}x` }, 'a', dir).tool.name
      ).toBe('acp__a__x')
    );
    within(() =>
      expect(commandOf({ title: `${'`'.repeat(200_000)}ls${'`'.repeat(200_000)}` })).toBe('ls')
    );
    within(() => expect(splitCommand(`"${'\\"!'.repeat(100_000)}`)).toHaveLength(1));
    expect(splitCommand(`a"b c"d 'e'"f" "unclosed x`)).toEqual(['ab cd', 'ef', 'unclosed x']);
  });
});

describe('configuration options', () => {
  const choices = {
    modes: ['default', 'plan'] as const,
    models: ['a/x'],
    efforts: DEFAULT_ACP_EFFORTS,
  };

  it('offers mode, model and reasoning effort', () => {
    const options = configOptions({ mode: 'plan', model: 'b/y', effort: 'high' }, choices);
    expect(options.map((o) => [o.id, o.type === 'select' && o.currentValue])).toEqual([
      ['mode', 'plan'],
      ['model', 'b/y'],
      ['reasoning_effort', 'high'],
    ]);
    const models = options[1];
    expect(models?.type === 'select' && models.options).toEqual([
      { value: 'b/y', name: 'b/y' },
      { value: 'a/x', name: 'a/x' },
    ]);
    expect(modeState(choices.modes, 'plan')).toMatchObject({
      currentModeId: 'plan',
      availableModes: [
        { id: 'default', name: 'Ask' },
        { id: 'plan', name: 'Plan' },
      ],
    });
  });

  it('sets an offered value and refuses others', () => {
    const settings = { mode: 'default' as const, model: 'a/x', effort: 'default' as const };
    expect(applyConfigOption(settings, 'mode', 'plan', choices).mode).toBe('plan');
    expect(applyConfigOption(settings, 'reasoning_effort', 'max', choices).effort).toBe('max');
    expect(() => applyConfigOption(settings, 'mode', 'auto', choices)).toThrow(/Unknown mode/);
    expect(() => applyConfigOption(settings, 'model', 'z/z', choices)).toThrow(/Unknown model/);
    expect(() => applyConfigOption(settings, 'mode', true, choices)).toThrow();
    expect(() => applyConfigOption(settings, 'nope', 'x', choices)).toThrow(
      /Unknown configuration/
    );
  });
});

describe('external agents', () => {
  it('reads the calls of an agent as calls the rules name', () => {
    expect(subjectOf({ kind: 'execute', title: '`npm test`' }, 'claude', dir)).toMatchObject({
      tool: { name: 'run_command' },
      args: { command: 'npm test' },
      needsApproval: true,
    });
    expect(
      subjectOf({ kind: 'edit', rawInput: { file_path: 'src/a.ts' } }, 'claude', dir)
    ).toMatchObject({ tool: { name: 'edit_file' }, args: { paths: [join(dir, 'src/a.ts')] } });
    expect(
      subjectOf({ kind: 'fetch', rawInput: { url: 'https://x.dev' } }, 'c', dir).tool.name
    ).toBe('web_fetch');
    expect(subjectOf({ kind: 'think' }, 'c', dir)).toMatchObject({ needsApproval: false });
    expect(subjectOf({ kind: 'other', name: 'Web Search!' }, 'my agent', dir).tool.name).toBe(
      'acp__my_agent__Web_Search'
    );
    expect(commandOf({ rawInput: { command: ['git', 'commit', '-m', 'a b'] } })).toBe(
      "git commit -m 'a b'"
    );
    expect(commandLine('/bin/bash', ['-lc', 'npm test'])).toBe('npm test');
  });

  it.each([
    ['a program and its arguments', { command: 'git', args: ['push', 'a b'] }, "git push 'a b'"],
    ['a shell given a script', { command: 'sh', args: ['-c', 'npm test'] }, 'npm test'],
    ['a shell named by its path', { command: ['/usr/bin/zsh', '-lc', 'npm test'] }, 'npm test'],
    [
      'a program of the workspace called bash',
      { command: ['./bash', '-c', 'npm test'] },
      "./bash -c 'npm test'",
    ],
    [
      'a program of another folder called sh',
      { command: '/tmp/bin/sh', args: ['-c', 'ls'] },
      '/tmp/bin/sh -c ls',
    ],
    ['a shell given more than a script', { command: ['bash', '-c', 'ls', 'x'] }, 'bash -c ls x'],
  ])('reads the command of %s', (_, rawInput, command) => {
    expect(commandOf({ rawInput })).toBe(command);
  });

  it('asks about a call whose paths, address or command it cannot see', () => {
    const seen = (kind: ToolKind, rawInput?: unknown) => subjectOf({ kind, rawInput }, 'a', dir);
    expect(seen('read', { paths: ['x', 1, 'y'] }).args).toEqual({
      paths: [join(dir, 'x'), join(dir, 'y')],
    });
    expect(seen('search')).toMatchObject({ needsApproval: false, rememberable: false });
    for (const kind of ['read', 'edit', 'delete', 'move', 'fetch', 'execute'] as const) {
      expect(seen(kind)).toMatchObject({
        tool: { name: `acp__a__${kind}` },
        needsApproval: true,
        rememberable: false,
      });
    }
    expect(seen('execute', { command: 'ls', env: { A: '1', B: 2 } }).args).toMatchObject({
      env: { A: '1' },
    });
  });

  it('reads the environment and directory of a command, and knows what it may remember', async () => {
    const run = subjectOf(
      {
        kind: 'execute',
        rawInput: { command: 'npm test', cwd: 'pkg', env: [{ name: 'BASH_ENV', value: 'x' }] },
      },
      'a',
      dir
    );
    expect(run.args).toEqual({
      command: 'npm test',
      cwd: join(dir, 'pkg'),
      env: { BASH_ENV: 'x' },
    });
    const permissions = new AcpPermissions(workspace, { rules: { allow: ['Bash(npm test *)'] } });
    expect((await permissions.decide(run, 'default', 't')).decision).toBe('ask');
    const plain = subjectOf({ kind: 'execute', rawInput: { command: 'npm test' } }, 'a', dir);
    expect((await permissions.decide(plain, 'default', 't')).decision).toBe('allow');

    const unnamed = subjectOf({ kind: 'other' }, 'a', dir);
    expect(unnamed.rememberable).toBe(false);
    expect(permissions.suggest(unnamed)).toBeUndefined();
    expect(await permissions.remember(unnamed, 'allow', 't')).toBeUndefined();
    expect(subjectOf({ kind: 'execute' }, 'a', dir).rememberable).toBe(false);
    const named = subjectOf({ kind: 'other', name: 'deploy' }, 'a', dir);
    expect(permissions.suggest(named)).toBe('acp__a__deploy');

    const leave = subjectOf({ kind: 'switch_mode' }, 'a', dir);
    expect((await permissions.decide(leave, 'plan', 't')).decision).toBe('ask');
  });

  it('decides with rules and the mode, and remembers always answers', async () => {
    const permissions = new AcpPermissions(workspace, { rules: { deny: ['Bash(rm *)'] } });
    const run = (command: string) =>
      subjectOf({ kind: 'execute', rawInput: { command } }, 'a', dir);
    const edit = subjectOf({ kind: 'edit', locations: [{ path: join(dir, 'x.ts') }] }, 'a', dir);
    expect((await permissions.decide(run('rm -rf build'), 'default', 't')).decision).toBe('deny');
    expect((await permissions.decide(run('npm test'), 'default', 't')).decision).toBe('ask');
    expect((await permissions.decide(edit, 'acceptEdits', 't')).decision).toBe('allow');
    expect((await permissions.decide(edit, 'plan', 't')).decision).toBe('deny');
    expect(await permissions.remember(run('npm test'), 'allow', 't')).toEqual({
      rule: 'run_command(npm test *)',
      layer: 'session',
    });
    expect((await permissions.decide(run('npm test --watch'), 'default', 't')).decision).toBe(
      'allow'
    );
    expect((await permissions.decide(run('npm test'), 'default', 'other')).decision).toBe('ask');
  });

  it('saves always answers to the local settings file when it reads settings', async () => {
    const permissions = new AcpPermissions(workspace, {
      settings: { root: dir, userDirs: [join(dir, 'home')], managedDirs: [] },
      rememberIn: 'local',
    });
    const run = subjectOf({ kind: 'execute', rawInput: { command: 'make deploy' } }, 'a', dir);
    await permissions.remember(run, 'deny', 't');
    const { readFileSync } = await import('node:fs');
    expect(
      JSON.parse(readFileSync(join(dir, '.cogitator', 'settings.local.json'), 'utf8'))
    ).toEqual({
      permissions: { deny: ['run_command(make deploy *)'] },
    });
    expect((await permissions.decide(run, 'bypassPermissions', 'other')).decision).toBe('deny');
  });

  it('falls back to default for a mode the settings files disable', async () => {
    const { mkdirSync, writeFileSync: write } = await import('node:fs');
    mkdirSync(join(dir, 'home'), { recursive: true });
    write(
      join(dir, 'home', 'settings.json'),
      JSON.stringify({ permissions: { disableBypassPermissionsMode: 'disable' } })
    );
    const permissions = new AcpPermissions(workspace, {
      settings: { root: dir, userDirs: [join(dir, 'home')], managedDirs: [] },
    });
    const run = subjectOf({ kind: 'execute', rawInput: { command: 'npm test' } }, 'a', dir);
    const decision = await permissions.decide(run, 'bypassPermissions', 't');
    expect(decision).toMatchObject({ decision: 'ask', mode: 'default' });
    expect(await permissions.effectiveMode('bypassPermissions', 't')).toBe('default');
    expect(await permissions.effectiveMode('acceptEdits', 't')).toBe('acceptEdits');
    expect(await permissions.effectiveMode('auto', 't')).toBe('default');
  });

  it('stops applying a saved rule once it is removed from its file', async () => {
    const { utimesSync, writeFileSync: write } = await import('node:fs');
    const permissions = new AcpPermissions(workspace, {
      settings: { root: dir, userDirs: [join(dir, 'home')], managedDirs: [] },
      rememberIn: 'local',
    });
    const run = subjectOf({ kind: 'execute', rawInput: { command: 'make deploy' } }, 'a', dir);
    await permissions.remember(run, 'allow', 't');
    expect((await permissions.decide(run, 'default', 'other')).decision).toBe('allow');
    const file = join(dir, '.cogitator', 'settings.local.json');
    write(file, JSON.stringify({ permissions: { allow: [] } }));
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);
    expect((await permissions.decide(run, 'default', 'other')).decision).toBe('ask');
  });

  it('maps the updates of an agent to stream events', () => {
    const events: StreamEvent[] = [];
    const mapper = new AcpStreamMapper((event) => events.push(event));
    const updates: SessionUpdate[] = [
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi' } },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'k',
        title: 'Run',
        kind: 'execute',
        rawInput: { command: 'ls' },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'k',
        content: [{ type: 'content', content: { type: 'text', text: 'partial' } }],
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'k',
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: 'nope' } }],
      },
      { sessionUpdate: 'available_commands_update', availableCommands: [] },
    ];
    for (const update of updates) mapper.update(update);
    mapper.end();
    expect(events.map((e) => e.type)).toEqual([
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
      'text-end',
      'tool-call-start',
      'tool-call-delta',
      'tool-call-end',
      'tool-update',
      'tool-result',
    ]);
    expect(events.at(-1)).toMatchObject({ toolCallId: 'k', result: { error: 'nope' } });
    expect(mapper.output).toBe('Hi');
  });

  it('runs the commands of terminals in the workspace and keeps their newest output', async () => {
    const terminals = new AcpTerminals(workspace);
    const id = terminals.create(
      { sessionId: 's', command: 'sh', outputByteLimit: 5 },
      'printf hello-world'
    );
    expect(await terminals.waitForExit('s', id)).toEqual({ exitCode: 0, signal: null });
    expect(terminals.output('s', id)).toEqual({
      output: 'world',
      truncated: true,
      exitStatus: { exitCode: 0, signal: null },
    });
    expect(() => terminals.output('other', id)).toThrow();
    const slow = terminals.create({ sessionId: 's', command: 'sh' }, 'sleep 5');
    terminals.kill('s', slow);
    expect((await terminals.waitForExit('s', slow)).signal).toBe('SIGTERM');
    terminals.release('s', slow);
    expect(keepLast('héllo', 4)).toEqual({ text: 'llo', cut: true });
    const big = terminals.create(
      { sessionId: 's', command: 'sh' },
      "head -c 3000000 /dev/zero | tr '\\0' a"
    );
    await terminals.waitForExit('s', big);
    const output = terminals.output('s', big);
    expect(output.truncated).toBe(true);
    expect(output.output.length).toBe(DEFAULT_AGENT_TERMINAL_OUTPUT_BYTES);
    expect(sliceLines('a\nb\nc', 2, 1)).toBe('b');
  });

  it('resolves presets, registry agents and command lines', async () => {
    expect(await resolveAcpAgent('gemini')).toMatchObject({
      command: 'npx',
      args: ['-y', '@google/gemini-cli', '--acp'],
    });
    expect(await resolveAcpAgent('my-agent --acp "a b"')).toEqual({
      name: 'my-agent',
      command: 'my-agent',
      args: ['--acp', 'a b'],
    });
    const registry = {
      agents: [
        {
          id: 'codex-acp',
          name: 'Codex',
          version: '1.0.0',
          distribution: { npx: { package: '@x/codex@1.0.0' } },
        },
        { id: 'bin', name: 'Bin', version: '1.0.0', distribution: { binary: {} } },
      ],
    };
    const fetchStub = (async () => new Response(JSON.stringify(registry))) as typeof fetch;
    expect(await resolveAcpAgent('registry:codex-acp', { fetch: fetchStub })).toEqual({
      name: 'Codex',
      command: 'npx',
      args: ['-y', '@x/codex@1.0.0'],
    });
    await expect(resolveAcpAgent('registry:bin', { fetch: fetchStub })).rejects.toThrow(/binaries/);
    await expect(resolveAcpAgent('registry:none', { fetch: fetchStub })).rejects.toThrow(
      /no agent/
    );
    expect(
      launchOfRegistryAgent({
        id: 'u',
        name: 'U',
        version: '1.0.0',
        distribution: { uvx: { package: 'u-acp', args: ['serve'], env: { A: '1' } } },
      })
    ).toEqual({ command: 'uvx', args: ['u-acp', 'serve'], env: { A: '1' } });
    expect(splitCommand(`a 'b c' "d \\"e\\""`)).toEqual(['a', 'b c', 'd "e"']);
    expect(splitCommand('a "b\\')).toEqual(['a', 'b\\']);
  });

  it('reads the registry past an entry it cannot launch, and says when it is down', async () => {
    const good = {
      id: 'good',
      name: 'Good',
      version: '1.0.0',
      distribution: { npx: { package: 'good-acp' } },
    };
    const body = JSON.stringify({ agents: [{ id: 'broken' }, null, good] });
    const up = (async () => new Response(body)) as typeof fetch;
    expect((await fetchAcpRegistry({ fetch: up })).map((agent) => agent.id)).toEqual(['good']);
    const down = (async () => new Response(body, { status: 503 })) as typeof fetch;
    await expect(fetchAcpRegistry({ fetch: down })).rejects.toThrow(/503/);
    await expect(resolveAcpAgent('  ')).rejects.toThrow(/Name an ACP agent/);
  });

  it('ends a terminal command past the timeout, and those of one session when it goes', async () => {
    const hasty = new AcpTerminals(workspace, 50);
    const stuck = hasty.create({ sessionId: 's', command: 'sh' }, 'sleep 30');
    const late = await hasty.waitForExit('s', stuck);
    expect(late).not.toEqual({ exitCode: 0, signal: null });

    const terminals = new AcpTerminals(workspace);
    const mine = terminals.create({ sessionId: 'mine', command: 'sh' }, 'sleep 30');
    const other = terminals.create({ sessionId: 'other', command: 'sh' }, 'sleep 30');
    const ended = terminals.waitForExit('mine', mine);
    await terminals.releaseAll('mine');
    expect(await ended).toEqual({ exitCode: null, signal: 'SIGTERM' });
    expect(() => terminals.output('mine', mine)).toThrow(/No terminal/);
    expect(terminals.output('other', other).exitStatus).toBeUndefined();
    await terminals.releaseAll();
  });
});
