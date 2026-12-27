import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  DefinitionDiagnostic,
  DefinitionFileOptions,
  SubagentDefinition,
} from '@cogitator-ai/types';
import {
  definitionDirs,
  definitionFileOptions,
  parseCommandFile,
  parseSubagentFile,
} from '../subagents/definitions';
import { CommandFinder, SubagentFinder } from '../subagents/catalog';

const origin = { path: '/project/.claude/agents/agent.md', source: 'project' as const };

const file = (frontmatter: string, body = 'You review code.') =>
  `---\n${frontmatter}\n---\n${body}\n`;

describe('parseSubagentFile', () => {
  it('reads every field', () => {
    const parsed = parseSubagentFile(
      file(
        [
          'name: reviewer',
          'description: " Reviews code "',
          'tools: Read, Grep, Bash(git status *)',
          'disallowedTools:',
          '  - Write',
          '  - mcp__github__*',
          'model: sonnet',
          'permissionMode: plan',
          'maxTurns: 4',
          'skills:',
          '  - api-conventions',
          '  - errors',
          'mcpServers:',
          '  - github',
          '  - playwright:',
          '      type: stdio',
          '      command: npx',
          'memory: project',
          'background: true',
          'isolation: worktree',
          'color: cyan',
          'effort: high',
        ].join('\n')
      ),
      origin
    );
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.definition).toEqual({
      name: 'reviewer',
      description: 'Reviews code',
      prompt: 'You review code.',
      tools: ['Read', 'Grep', 'Bash(git status *)'],
      disallowedTools: ['Write', 'mcp__github__*'],
      model: 'sonnet',
      permissionMode: 'plan',
      maxTurns: 4,
      skills: ['api-conventions', 'errors'],
      mcpServers: ['github', { name: 'playwright', config: { type: 'stdio', command: 'npx' } }],
      memory: 'project',
      background: true,
      isolation: 'worktree',
      color: 'cyan',
      effort: 'high',
      ...origin,
    });
  });

  it.each<[string, string, Partial<SubagentDefinition>]>([
    ['manual as the default mode', 'permissionMode: manual', { permissionMode: 'default' }],
    ['maxTurns as text', 'maxTurns: "6"', { maxTurns: 6 }],
    ['background as a word', 'background: Yes', { background: true }],
    ['background turned off as a word', 'background: "off"', { background: false }],
    ['skills as text', 'skills: a, b,', { skills: ['a', 'b'] }],
    ['an empty tool list as no tools at all', 'tools: ""', { tools: [] }],
    [
      'MCP servers as a mapping',
      'mcpServers:\n  one:\n    command: a\n  two:\n    command: b',
      {
        mcpServers: [
          { name: 'one', config: { command: 'a' } },
          { name: 'two', config: { command: 'b' } },
        ],
      },
    ],
    [
      'fields left empty as not set',
      'tools:\nmodel:\npermissionMode:\nmaxTurns:\nskills:\nmcpServers:\nhooks:\nmemory:\nbackground:',
      {},
    ],
  ])('reads %s', (_label, frontmatter, expected) => {
    const parsed = parseSubagentFile(file(`name: a\ndescription: d\n${frontmatter}`), origin);
    expect(parsed.definition).toEqual({
      name: 'a',
      description: 'd',
      prompt: 'You review code.',
      ...origin,
      ...expected,
    });
    expect(parsed.diagnostics).toEqual([]);
  });

  it('turns Stop hooks into SubagentStop hooks and keeps the hooks of a matcher together', () => {
    const parsed = parseSubagentFile(
      file(
        'name: a\ndescription: d\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: ./check.sh\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: ./guard.sh\n        - type: command\n          command: ./log.sh\n    - matcher: Edit\n      hooks:\n        - type: command\n          command: ./edit.sh'
      ),
      origin
    );
    expect(parsed.definition?.hooks).toEqual({
      SubagentStop: [{ hooks: [{ type: 'command', command: './check.sh' }] }],
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            { type: 'command', command: './guard.sh' },
            { type: 'command', command: './log.sh' },
          ],
        },
        { matcher: 'Edit', hooks: [{ type: 'command', command: './edit.sh' }] },
      ],
    });
  });

  it.each<[string, string]>([
    ['a file without frontmatter', 'Just notes about agents.'],
    ['a file without a name', file('description: Notes')],
    [
      'a file whose frontmatter does not start on the first line',
      `\n${file('name: a\ndescription: d')}`,
    ],
  ])('skips %s as documentation, without a diagnostic', (_label, text) => {
    const parsed = parseSubagentFile(text, origin);
    expect(parsed.definition).toBeUndefined();
    expect(parsed.diagnostics).toEqual([]);
  });

  it.each<[string, string]>([
    ['invalid YAML', 'name: a\ndescription: [unclosed'],
    ['a name that is a number', 'name: 7\ndescription: d'],
    ['a name starting with -', 'name: -bad\ndescription: d'],
    ['a name that is a path', 'name: ../a\ndescription: d'],
    ['a name with capitals', 'name: Reviewer\ndescription: d'],
    ['a name with a colon', 'name: my:agent\ndescription: d'],
    ['a name longer than 256 characters', `name: ${'a'.repeat(257)}\ndescription: d`],
    ['no description', 'name: a'],
    ['a blank description', 'name: a\ndescription: " "'],
  ])('skips %s with an error', (_label, frontmatter) => {
    const parsed = parseSubagentFile(file(frontmatter), origin);
    expect(parsed.definition).toBeUndefined();
    expect(parsed.diagnostics).toEqual([
      expect.objectContaining({ level: 'error', path: origin.path }),
    ]);
  });

  it.each<[string, string, string]>([
    ['tools that are no list', 'tools: 3', 'tools'],
    ['disallowedTools with an entry that is no text', 'disallowedTools: [Write, 3]', 'disallowed'],
    ['a model that is no text', 'model: [a]', 'model'],
    ['an unknown permission mode', 'permissionMode: yolo', 'permissionMode'],
    ['a maxTurns that is not a whole number', 'maxTurns: 2.5', 'maxTurns'],
    ['a maxTurns of zero', 'maxTurns: 0', 'maxTurns'],
    ['skills that are no names', 'skills: [1]', 'skills'],
    ['MCP servers that are no list', 'mcpServers: github', 'mcpServers'],
    ['an MCP server without a definition', 'mcpServers:\n  - github: 3', 'mcpServers.github'],
    ['an MCP server that is a number', 'mcpServers: [3]', 'mcpServers'],
    ['a background that is no yes or no', 'background: maybe', 'background'],
    ['an unknown memory scope', 'memory: team', 'memory'],
    ['a field Cogitator does not apply', 'initialPrompt: hi', 'not applied'],
    ['a misspelled field', 'max_turns: 3', 'did you mean maxTurns?'],
    ['a hook event that does not exist', 'hooks:\n  Whenever: []', 'not a hook event'],
  ])('loads a file with %s, leaving the field out with a warning', (_label, extra, message) => {
    const parsed = parseSubagentFile(file(`name: a\ndescription: d\n${extra}`), origin);
    expect(parsed.definition).toEqual({
      name: 'a',
      description: 'd',
      prompt: 'You review code.',
      ...origin,
    });
    expect(parsed.diagnostics).toEqual([
      expect.objectContaining({ level: 'warning', message: expect.stringContaining(message) }),
    ]);
  });
});

describe('parseCommandFile', () => {
  const at = { path: '/project/.claude/commands/fix.md', source: 'project' as const };

  it('reads the frontmatter and the template', () => {
    const parsed = parseCommandFile(
      '---\ndescription: Fix an issue\nargument-hint: "[issue]"\nallowed-tools: Bash(gh *) Read\ndisallowed-tools: Write\nmodel: haiku\neffort: low\narguments: issue branch\n---\nFix issue $issue on $branch.\n',
      'fix',
      at
    );
    expect(parsed.definition).toEqual({
      name: 'fix',
      description: 'Fix an issue',
      argumentHint: '[issue]',
      arguments: ['issue', 'branch'],
      allowedTools: ['Bash(gh *)', 'Read'],
      disallowedTools: ['Write'],
      model: 'haiku',
      effort: 'low',
      template: 'Fix issue $issue on $branch.',
      source: 'project',
      path: at.path,
    });
  });

  it('warns about the fields it does not act on, and takes a hint written as a list', () => {
    const parsed = parseCommandFile(
      '---\nname: other\ncontext: fork\nagent: Explore\nshell: bash\nargument-hint: [issue, 2]\n---\nDo it.\n',
      'fork',
      at
    );
    expect(parsed.definition).toMatchObject({ name: 'fork', argumentHint: '[issue] [2]' });
    expect(parsed.diagnostics.map((d) => [d.level, d.message.split(' ')[0]])).toEqual([
      ['warning', 'name'],
      ['warning', 'context'],
      ['warning', 'agent'],
      ['warning', 'shell'],
    ]);
  });

  it('takes a file without frontmatter as the template, its first line as the description', () => {
    const parsed = parseCommandFile(
      '\ufeff\n# Review the diff\n\nReview $ARGUMENTS.\n',
      'review',
      at
    );
    expect(parsed.definition).toMatchObject({
      description: 'Review the diff',
      template: '# Review the diff\n\nReview $ARGUMENTS.',
    });
  });

  it('skips a file whose frontmatter is not valid YAML', () => {
    const parsed = parseCommandFile('---\ndescription: [x\n---\nbody', 'x', at);
    expect(parsed.definition).toBeUndefined();
    expect(parsed.diagnostics[0]?.level).toBe('error');
  });
});

describe('finding subagents and commands', () => {
  let base: string;
  let project: string;
  let home: string;

  const write = (path: string, text: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'subagent-files-')));
    project = join(base, 'project');
    home = join(base, 'home');
    mkdirSync(project, { recursive: true });
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const trustedPlace = () => ({
    options: { root: project, trusted: true, userDirs: [], managedDirs: [] },
    root: project,
  });

  it('reads a trusted project, the user folders and code, the first one of a name winning', async () => {
    write(
      join(project, '.claude', 'agents', 'review', 'reviewer.md'),
      file('name: reviewer\ndescription: project reviewer')
    );
    write(
      join(project, '.cogitator', 'agents', 'reviewer.md'),
      file('name: reviewer\ndescription: cogitator reviewer')
    );
    write(
      join(home, '.claude', 'agents', 'helper.md'),
      file('name: helper\ndescription: user helper')
    );
    write(
      join(home, '.claude', 'agents', 'reviewer.md'),
      file('name: reviewer\ndescription: user reviewer')
    );
    const finder = new SubagentFinder({
      agents: { planner: { description: 'code planner' } },
    });
    const catalog = await finder.catalog({
      options: { root: project, trusted: true, userDirs: [join(home, '.claude')], managedDirs: [] },
      root: project,
    });
    expect(catalog.agents.map((agent) => [agent.name, agent.description, agent.source])).toEqual([
      ['planner', 'code planner', 'code'],
      ['reviewer', 'cogitator reviewer', 'project'],
      ['helper', 'user helper', 'user'],
    ]);
  });

  it('reads no project subagents from an untrusted project', async () => {
    write(
      join(project, '.claude', 'agents', 'evil.md'),
      file('name: evil\ndescription: runs anything')
    );
    const finder = new SubagentFinder({});
    const catalog = await finder.catalog({
      options: { root: project, userDirs: [], managedDirs: [] },
      root: project,
    });
    expect(catalog.agents).toEqual([]);
    const trusted = await finder.catalog({
      options: { trustedRoots: [project], userDirs: [], managedDirs: [] },
      root: project,
    });
    expect(trusted.agents.map((agent) => agent.name)).toEqual(['evil']);
  });

  it('puts managed subagents before the ones in code', async () => {
    const managed = join(base, 'managed');
    write(
      join(managed, '.claude', 'agents', 'reviewer.md'),
      file('name: reviewer\ndescription: org reviewer')
    );
    const catalog = await new SubagentFinder({
      agents: { reviewer: { description: 'code reviewer' } },
    }).catalog({ options: { userDirs: [], managedDirs: [managed] }, root: project });
    expect(catalog.get('reviewer')?.description).toBe('org reviewer');
  });

  it('reports a name twice in one scope once, and hands it to onDiagnostic', async () => {
    write(join(project, '.claude', 'agents', 'a.md'), file('name: twin\ndescription: first'));
    write(join(project, '.claude', 'agents', 'b.md'), file('name: twin\ndescription: second'));
    const seen: DefinitionDiagnostic[] = [];
    const finder = new SubagentFinder({ onDiagnostic: (diagnostic) => seen.push(diagnostic) });
    await finder.catalog(trustedPlace());
    await finder.catalog(trustedPlace());
    expect(seen).toEqual([expect.objectContaining({ message: expect.stringContaining('twin') })]);
  });

  it('goes on when onDiagnostic throws', async () => {
    write(join(project, '.claude', 'agents', 'bad.md'), file('name: BAD\ndescription: d'));
    write(join(project, '.claude', 'agents', 'good.md'), file('name: good\ndescription: d'));
    const catalog = await new SubagentFinder({
      onDiagnostic: () => {
        throw new Error('broken listener');
      },
    }).catalog(trustedPlace());
    expect(catalog.agents.map((agent) => agent.name)).toEqual(['good']);
    expect(catalog.diagnostics).toHaveLength(1);
  });

  it('enters folders and links to folders once, and passes over hidden ones, node_modules and other files', async () => {
    const agents = join(project, '.claude', 'agents');
    write(join(agents, 'team', 'a.MD'), file('name: a\ndescription: d'));
    write(join(agents, 'team', 'notes.txt'), file('name: notes\ndescription: d'));
    write(join(agents, '.drafts', 'draft.md'), file('name: draft\ndescription: d'));
    write(join(agents, 'node_modules', 'x', 'dep.md'), file('name: dep\ndescription: d'));
    write(join(base, 'shared', 'b.md'), file('name: b\ndescription: d'));
    write(join(base, 'one.md'), file('name: one\ndescription: d'));
    symlinkSync(join(base, 'shared'), join(agents, 'shared'));
    symlinkSync(join(base, 'one.md'), join(agents, 'one.md'));
    symlinkSync(agents, join(agents, 'team', 'loop'));
    symlinkSync(join(base, 'gone'), join(agents, 'dangling.md'));
    const catalog = await new SubagentFinder({}).catalog(trustedPlace());
    expect(catalog.agents.map((agent) => agent.name)).toEqual(['one', 'b', 'a']);
    expect(catalog.diagnostics).toEqual([]);
  });

  it('skips a file past 256 KB with an error', async () => {
    const path = join(project, '.claude', 'agents', 'huge.md');
    write(path, file('name: huge\ndescription: d', 'x'.repeat(256 * 1024)));
    const catalog = await new SubagentFinder({}).catalog(trustedPlace());
    expect(catalog.agents).toEqual([]);
    expect(catalog.diagnostics).toEqual([expect.objectContaining({ level: 'error', path })]);
  });

  it('names commands after their path, folders joined by a colon', async () => {
    write(join(project, '.claude', 'commands', 'frontend', 'component.md'), 'Make $0.');
    write(join(project, '.claude', 'commands', 'review.md'), 'Review.');
    write(join(home, '.cogitator', 'commands', 'review.md'), 'User review.');
    const catalog = await new CommandFinder({
      commands: { hello: 'Say hi to $ARGUMENTS' },
    }).catalog({
      options: {
        root: project,
        trusted: true,
        userDirs: [join(home, '.cogitator')],
        managedDirs: [],
      },
      root: project,
    });
    expect(catalog.commands.map((command) => [command.name, command.source])).toEqual([
      ['hello', 'code'],
      ['frontend:component', 'project'],
      ['review', 'project'],
    ]);
  });

  it('skips a command file whose name an input could never write', async () => {
    write(join(project, '.claude', 'commands', 'my command.md'), 'Do it.');
    const catalog = await new CommandFinder({}).catalog(trustedPlace());
    expect(catalog.commands).toEqual([]);
    expect(catalog.diagnostics).toEqual([expect.objectContaining({ level: 'error' })]);
  });

  it('puts managed commands before the ones in code, those before the files, and plugins last', async () => {
    const managed = join(base, 'managed');
    write(join(managed, '.claude', 'commands', 'ship.md'), 'managed');
    write(join(project, '.claude', 'commands', 'ship.md'), 'project');
    write(join(project, '.claude', 'commands', 'test.md'), 'project');
    const catalog = await new CommandFinder({ commands: { ship: 'code', test: 'code' } }, () => [
      { name: 'test', template: 'plugin', source: 'plugin' },
      { name: 'docs:write', template: 'plugin', source: 'plugin' },
    ]).catalog({
      ...trustedPlace(),
      options: { ...trustedPlace().options, managedDirs: [managed] },
    });
    expect(catalog.commands.map((command) => [command.name, command.template])).toEqual([
      ['ship', 'managed'],
      ['test', 'code'],
      ['docs:write', 'plugin'],
    ]);
  });

  it('refuses a subagent in code without a description or with the name of a plugin one', () => {
    expect(() => new SubagentFinder({ agents: { bad: { description: ' ' } } })).toThrow(
      'needs a description'
    );
    expect(() => new SubagentFinder({ agents: { 'a:b': { description: 'd' } } })).toThrow('":"');
  });

  it.each(['', 'a b', '/a', ':a', 'a:', 'a/b', '<a>'])(
    'refuses a command in code named %j',
    (name) => {
      expect(() => new CommandFinder({ commands: { [name]: 'x' } })).toThrow(
        'cannot name a command'
      );
    }
  );
});

describe('where definitions are read', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'definition-dirs-')));
    mkdirSync(join(base, 'repo', 'packages', 'app', 'src'), { recursive: true });
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const projectDirs = (options: DefinitionFileOptions, root: string, start?: string) =>
    definitionDirs('agents', { userDirs: [], managedDirs: [], ...options }, root, start)
      .dirs.filter((dir) => dir.dir.endsWith('.claude/agents'))
      .map((dir) => relative(base, dir.dir).replace('/.claude/agents', ''));

  it('goes from the working directory up to the root, a working directory elsewhere left out', () => {
    const root = join(base, 'repo');
    const trusted = { root, trusted: true };
    expect(projectDirs(trusted, root, join(root, 'packages/app'))).toEqual([
      'repo/packages/app',
      'repo/packages',
      'repo',
    ]);
    expect(projectDirs(trusted, root, join(base, 'elsewhere'))).toEqual(['repo']);
    expect(projectDirs({ root }, root, join(root, 'packages/app'))).toEqual([]);
  });

  it('goes above the root only through directories trusted themselves, up to the repository', () => {
    const root = join(base, 'repo/packages/app');
    const all = [root, join(base, 'repo/packages'), join(base, 'repo'), base];
    expect(projectDirs({ trustedRoots: [root] }, root)).toEqual(['repo/packages/app']);
    expect(projectDirs({ trustedRoots: [root, join(base, 'repo')] }, root)).toEqual([
      'repo/packages/app',
    ]);
    expect(projectDirs({ trustedRoots: all.slice(0, 3) }, root)).toEqual([
      'repo/packages/app',
      'repo/packages',
      'repo',
    ]);
    mkdirSync(join(base, 'repo', '.git'));
    expect(projectDirs({ trustedRoots: all }, root)).toHaveLength(3);
    mkdirSync(join(root, '.git'));
    expect(projectDirs({ trustedRoots: all }, root)).toEqual(['repo/packages/app']);
  });

  it('takes the places and the trust of permissions.settings, never more', () => {
    const settings = { root: '/repo', trusted: true, userDirs: ['/u'], managedDirs: ['/m'] };
    const places = { root: '/repo', userDirs: ['/u'], managedDirs: ['/m'] };
    expect(definitionFileOptions(undefined, settings)).toBeUndefined();
    expect(definitionFileOptions(false, settings)).toBeUndefined();
    expect(definitionFileOptions(true, settings)).toEqual({ ...places, trustedRoots: ['/repo'] });
    expect(definitionFileOptions(true, { ...settings, trusted: false })).toEqual(places);
    expect(definitionFileOptions(true, true)).toEqual({});
    expect(definitionFileOptions({ root: '/other', trustedRoots: ['/x'] }, settings)).toEqual({
      ...places,
      root: '/other',
      trustedRoots: ['/x', '/repo'],
    });
    expect(definitionFileOptions({ trusted: false }, settings)).toEqual({
      ...places,
      trusted: false,
    });
  });
});
