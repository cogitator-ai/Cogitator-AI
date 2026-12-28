import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type {
  PermissionBehavior,
  PermissionLayerSettings,
  PermissionMode,
  Tool,
  ToolAccess,
} from '@cogitator-ai/types';
import { tool } from '../tool';
import { fileDelete, fileRead, fileWrite } from '../tools/filesystem';
import { restrictFileTools } from '../tools/path-guard';
import { workspaceTools } from '../tools/workspace-tools';
import { LocalWorkspace } from '../workspace/local-workspace';
import {
  PermissionRuleSet,
  compilePathPattern,
  pathMatches,
  resolvePermission,
  ruleAllowsCall,
  suggestRule,
} from '../permissions/index';
import { rememberableRules, ruleMatchesCall } from '../permissions/engine';

type Rules = Omit<PermissionLayerSettings, 'layer'>;

let base: string;
let root: string;
let workspace: LocalWorkspace;

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'permission-decisions-')));
  root = join(base, 'project');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'private'));
  mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
  symlinkSync(join(root, '.git', 'hooks'), join(root, 'hooks'));
  mkdirSync(join(base, 'shared'));
  mkdirSync(join(base, 'outside'));
  writeFileSync(join(root, 'src', 'app.ts'), '');
  symlinkSync(join(base, 'outside'), join(root, 'out'));
  workspace = new LocalWorkspace({ root });
  await workspace.start();
});

afterAll(async () => {
  await workspace.dispose();
  rmSync(base, { recursive: true, force: true });
});

const tools = new Map(workspaceTools().map((entry) => [entry.name, entry]));
const ws = (name: string): Tool => {
  const found = tools.get(name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
};

function custom(name: string, extra: { access?: ToolAccess; mcp?: Tool['mcp'] } = {}): Tool {
  return tool({
    name,
    description: 'A tool of someone else',
    parameters: z.record(z.string(), z.unknown()),
    ...extra,
    execute: async () => 'done',
  }) as Tool;
}

async function verdict(
  target: Tool,
  args: Record<string, unknown>,
  settings: Rules,
  mode: PermissionMode = 'default',
  needsApproval = true
): Promise<PermissionBehavior> {
  const { decision } = await resolvePermission(target, args, {
    mode,
    rules: new PermissionRuleSet([{ layer: 'project', anchor: root, ...settings }]),
    needsApproval,
    workspace,
    projectRoot: root,
  });
  return decision;
}

const command = (line: string, settings: Rules, mode?: PermissionMode) =>
  verdict(ws('run_command'), { command: line }, settings, mode);

describe('path patterns of rules', () => {
  const matches = (spec: string, path: string, behavior: PermissionBehavior = 'deny') => {
    const pattern = compilePathPattern(spec, behavior, { cwd: '/p', source: '/p', home: '/h' });
    if ('error' in pattern) throw new Error(pattern.error);
    return pathMatches(pattern, path);
  };

  it.each([
    ['?.key', '/p/a.key', 'self'],
    ['?.key', '/p/ab.key', undefined],
    ['key[0-9].pem', '/p/key7.pem', 'self'],
    ['key[0-9].pem', '/p/keyx.pem', undefined],
    ['key[!0-9].pem', '/p/keyx.pem', 'self'],
    ['key[^0-9].pem', '/p/key7.pem', undefined],
    ['key[ab].pem', '/p/keyb.pem', 'self'],
    ['key[ab].pem', '/p/keyc.pem', undefined],
    ['key[a-].pem', '/p/key-.pem', 'self'],
    ['key[1.pem', '/p/key[1.pem', 'self'],
    ['key\\[1].pem', '/p/key[1].pem', 'self'],
    ['*.pem', '/p/a.pem.bak', undefined],
    ['a*b*c', '/p/a1b2b3c', 'self'],
    ['a*b*c', '/p/a1b2b3', undefined],
  ])('%s against %s gives %s', (spec, path, expected) => {
    expect(matches(spec, path)).toBe(expected);
  });

  it.each(['', '*', '**'])('%j covers everything', (spec) => {
    expect(matches(spec, '/etc/passwd')).toBe('self');
  });

  it('a pattern of a folder, with or without its slash, covers what it holds', () => {
    expect(matches('./keys/', '/p/keys')).toBe('self');
    expect(matches('./keys/', '/p/keys/a/b.pem')).toBe('parent');
    expect(matches('./keys', '/p/keys2/a.pem')).toBeUndefined();
    expect(matches('//', '/etc/passwd')).toBe('parent');
  });

  it('only a plain folder name with "/**" is looked for at any depth by deny', () => {
    expect(matches('secrets/**', '/p/a/secrets/x')).toBe('self');
    expect(matches('secrets/*', '/p/a/secrets/x')).toBeUndefined();
    expect(matches('s?crets/**', '/p/a/secrets/x')).toBeUndefined();
    expect(matches('a/secrets/**', '/p/b/a/secrets/x')).toBeUndefined();
  });

  it('a folder whose own name holds pattern characters matches only itself', () => {
    const inBrackets = compilePathPattern('./a.ts', 'deny', { cwd: '/p[1]', source: '/p[1]' });
    if ('error' in inBrackets) throw new Error(inBrackets.error);
    expect(pathMatches(inBrackets, '/p[1]/a.ts')).toBe('self');
    expect(pathMatches(inBrackets, '/p1/a.ts')).toBeUndefined();
  });
});

describe('a "!" pattern of a deny list', () => {
  const read = (path: string, deny: string[]) =>
    verdict(ws('read_file'), { path }, { deny }, 'default', false);

  it('lets a file out of the rules before it, never of those after it', async () => {
    expect(await read('sample.env', ['Read(*.env)', 'Read(!sample.env)'])).toBe('allow');
    expect(await read('sample.env', ['Read(!sample.env)', 'Read(*.env)'])).toBe('deny');
    expect(await read('other.env', ['Read(*.env)', 'Read(!sample.env)'])).toBe('deny');
  });

  it('lets nothing out of a folder that is denied itself, nor of an absolute rule', async () => {
    expect(await read('private/a.txt', ['Read(./private)', 'Read(!a.txt)'])).toBe('deny');
    expect(await read('private/a.txt', ['Read(/private/**)', 'Read(!a.txt)'])).toBe('deny');
  });

  it('counts only when its tool covers the call', async () => {
    expect(await read('sample.env', ['Read(*.env)', 'Edit(!sample.env)'])).toBe('deny');
    expect(await read('sample.env', ['Read(*.env)', 'read_file(!sample.env)'])).toBe('allow');
  });

  it('denies nothing by itself', async () => {
    expect(await read('sample.env', ['Read(!sample.env)'])).toBe('allow');
    expect(await command('ls -R .', { deny: ['Read(!sample.env)'], allow: ['Bash'] })).toBe(
      'allow'
    );
  });
});

describe('the layers of a rule set', () => {
  const decided = (layers: PermissionLayerSettings[], line = 'git push origin') =>
    resolvePermission(
      ws('run_command'),
      { command: line },
      {
        mode: 'default',
        rules: new PermissionRuleSet(layers),
        needsApproval: true,
        workspace,
        projectRoot: root,
      }
    );

  it('names the rule of the highest layer that decides, with its file', async () => {
    const rule = 'Bash(git push *)';
    const outcome = await decided([
      { layer: 'user', origin: 'user.json', deny: [rule] },
      { layer: 'project', origin: 'project.json', deny: [rule] },
      { layer: 'managed', origin: 'managed.json', deny: [rule] },
      { layer: 'session', deny: [rule] },
    ]);
    expect(outcome.rule).toEqual({
      rule,
      behavior: 'deny',
      layer: 'managed',
      origin: 'managed.json',
    });
    const session = await decided([
      { layer: 'local', origin: 'local.json', deny: [rule] },
      { layer: 'session', deny: [rule] },
    ]);
    expect(session.rule).toEqual({ rule, behavior: 'deny', layer: 'session' });
  });

  it.each(['user', 'project', 'local', 'session'] as const)(
    'a %s layer cannot claim that only managed rules count',
    async (layer) => {
      const outcome = await decided([
        { layer, allowManagedPermissionRulesOnly: true, allow: ['Bash'] },
        { layer: 'project', deny: ['Bash(git push *)'] },
      ]);
      expect(outcome.decision).toBe('deny');
    }
  );

  it('leaves a rule it cannot read out, says which and where, and keeps the others', () => {
    const set = new PermissionRuleSet([
      {
        layer: 'project',
        origin: 'project.json',
        allow: ['Bash(ls', 'mcp__*', 'Web*', 'Bash(npm test)'],
        deny: ['MultiEdit'],
      },
    ]);
    expect(set.warnings).toHaveLength(4);
    for (const warning of set.warnings) expect(warning).toContain('project.json');
    expect(set.rules('allow').map((rule) => rule.ref.rule)).toEqual(['Bash(npm test)']);
  });

  it('reads the extra folders of acceptEdits from where their layer is', async () => {
    const edit = (path: string, additionalDirectories?: string[]) =>
      verdict(ws('write_file'), { path, content: '' }, { additionalDirectories }, 'acceptEdits');
    const shared = join(base, 'shared', 'a.txt');
    expect(await edit(shared)).toBe('ask');
    expect(await edit(shared, ['../shared'])).toBe('allow');
    expect(await edit(shared, [join(base, 'shared')])).toBe('allow');
    expect(await edit(join(base, 'outside', 'a.txt'), ['../shared'])).toBe('ask');
  });

  it.each([
    ['auto', 'project', undefined],
    ['bypassPermissions', 'project', undefined],
    ['auto', 'local', undefined],
    ['bypassPermissions', 'local', undefined],
    ['plan', 'project', 'plan'],
    ['auto', 'user', 'auto'],
  ] as const)('defaultMode %s of the %s layer gives %s', (defaultMode, layer, expected) => {
    expect(new PermissionRuleSet([{ layer, defaultMode }]).defaultMode()).toBe(expected);
  });

  it('takes the default mode of the highest layer that may set it, past a disabled one', () => {
    const set = (extra: Rules = {}) =>
      new PermissionRuleSet([
        { layer: 'user', defaultMode: 'acceptEdits', ...extra },
        { layer: 'managed', defaultMode: 'auto' },
      ]);
    expect(set().defaultMode()).toBe('auto');
    expect(set({ disableAutoMode: 'disable' }).defaultMode()).toBe('acceptEdits');
    expect(set({ disableAutoMode: 'disable' }).disables('auto')).toBe(true);
    expect(set({ disableAutoMode: 'disable' }).disables('bypassPermissions')).toBe(false);
    expect(set({ disableBypassPermissionsMode: 'disable' }).disables('auto')).toBe(false);
  });

  it('takes a tool from the model only for a deny rule of the whole tool', () => {
    const denies = (rule: string, target = ws('run_command')) =>
      new PermissionRuleSet([{ layer: 'user', deny: [rule] }]).deniesWhole(target);
    expect(denies('Bash')).toBe(true);
    expect(denies('Bash(git push *)')).toBe(false);
    expect(denies('Read')).toBe(false);
  });
});

describe('hosts of WebFetch rules', () => {
  const fetcher = custom('web_fetch', {
    access: { kind: 'fetch', url: (args) => String((args as { url: string }).url) },
  });
  const denied = (url: string, domain: string) =>
    verdict(fetcher, { url }, { deny: [`WebFetch(domain:${domain})`], allow: ['WebFetch'] });

  it.each([
    ['https://evil.com./', 'evil.com', 'deny'],
    ['https://a.evil.com/', 'evil.com.', 'deny'],
    ['https://пример.com/', 'пример.com', 'deny'],
    ['https://a.пример.com/', '*.пример.com', 'deny'],
    ['https://evil.com/', '*', 'deny'],
    ['https://notevil.com/', 'evil.com', 'allow'],
    ['https://evil.com/', '*.evil.com', 'allow'],
  ])('%s against a deny of %s: %s', async (url, domain, expected) => {
    expect(await denied(url, domain)).toBe(expected);
  });
});

describe('rules of tools the runtime does not know', () => {
  it('a rule on the path, url or command of an MCP tool matches the argument', async () => {
    const reader = custom('mcp__fs__read', { mcp: { server: 'fs', tool: 'read' } });
    for (const name of ['path', 'url', 'command']) {
      const rules = { deny: [`mcp__fs__read(${name}:./secret*)`], allow: ['mcp__fs__read'] };
      expect(await verdict(reader, { [name]: './secret/a' }, rules)).toBe('deny');
      expect(await verdict(reader, { [name]: './open' }, rules)).toBe('allow');
    }
  });

  const imported = custom('fs_read', { mcp: { server: 'my fs', tool: 'read.file' } });
  const plain = custom('mcp__fs__read_file');

  it.each([
    ['mcp__my_fs__read_file', imported, 'deny'],
    ['mcp__my_fs__write_*', imported, 'allow'],
    ['mcp__my_fs__read', imported, 'allow'],
    ['mcp__other_*', imported, 'allow'],
    ['fs_*', imported, 'deny'],
    ['mcp__fs', plain, 'deny'],
    ['mcp__fs__*', plain, 'deny'],
    ['mcp__fs__read_file', plain, 'deny'],
    ['mcp__fs__read', plain, 'allow'],
    ['mcp__fs__read_*', plain, 'deny'],
    ['mcp__fs__write_*', plain, 'allow'],
    ['mcp__f', plain, 'allow'],
  ] as const)('deny %s', async (rule, target, expected) => {
    expect(await verdict(target, {}, { deny: [rule] }, 'default', false)).toBe(expected);
  });

  it('an MCP tool named like a built-in one is not that tool', async () => {
    const lookalike = custom('read_file', { mcp: { server: 'x', tool: 'read_file' } });
    expect(await verdict(lookalike, { path: 'a' }, { allow: ['Read'] })).toBe('ask');
    const writer = custom('write_file', { mcp: { server: 'x', tool: 'write_file' } });
    expect(await verdict(writer, { path: 'a' }, { allow: ['Write'] })).toBe('ask');
  });

  it.each([
    ['count:5', { count: 5 }, 'deny'],
    ['to : *@evil.com', { to: 'a@evil.com' }, 'deny'],
    ['to:*@evil.com', { to: null }, 'allow'],
    ['to:*', { to: { name: 'a' } }, 'allow'],
    ['to:*', {}, 'allow'],
  ])('a deny of %s for the arguments %j', async (specifier, args, expected) => {
    const target = custom('mail');
    expect(await verdict(target, args, { deny: [`mail(${specifier})`] }, 'default', false)).toBe(
      expected
    );
  });

  it('finds the path of a file tool without access by its name and argument', async () => {
    for (const name of ['path', 'file_path', 'filePath']) {
      expect(
        await verdict(
          custom('file_read'),
          { [name]: '.env' },
          { deny: ['Read(.env)'] },
          'default',
          false
        ),
        name
      ).toBe('deny');
    }
    const search = custom('grep');
    expect(await verdict(search, {}, { deny: ['Read(//**)'] }, 'default', false)).toBe('deny');
    expect(await verdict(search, {}, { deny: ['Read(./src)'] }, 'default', false)).toBe('allow');
  });

  it('refuses a command it cannot see when a deny rule could name it', async () => {
    const blind = custom('shell', { access: { kind: 'command' } });
    const deny = ['Bash(git push *)'];
    expect(await verdict(blind, { command: 7 }, { deny, allow: ['Bash'] })).toBe('deny');
    expect(await verdict(blind, { command: 'git push x' }, { deny, allow: ['Bash'] })).toBe('deny');
    expect(await verdict(blind, { command: 'git pull' }, { deny, allow: ['Bash'] })).toBe('allow');
  });

  it('a file rule for Write, Glob or Grep matches nothing, as in Claude Code', async () => {
    const args = { path: 'src/app.ts', content: '' };
    expect(await verdict(ws('write_file'), args, { allow: ['Write(src/**)'] })).toBe('ask');
    expect(await verdict(ws('write_file'), args, { allow: ['Write'] })).toBe('allow');
    expect(
      await verdict(ws('glob'), { pattern: '*' }, { deny: ['Glob(src/**)'] }, 'default', false)
    ).toBe('allow');
  });
});

describe('rules on hosts and agents', () => {
  const fetcher = custom('http_request');

  it.each([
    ['example.com', 'https://example.com/a', true],
    ['EXAMPLE.com', 'https://api.example.com/a', true],
    ['example.com', 'https://notexample.com/', false],
    ['example.com', 'https://example.com.evil.io/', false],
    ['example.com', 'https://evil.io/?u=example.com', false],
    ['example.com', 'https://example.com@evil.io/', false],
    ['*.example.com', 'https://api.example.com/', true],
    ['*.example.com', 'https://example.com/', false],
    ['example.com', 'not a url', false],
    ['example.com', undefined, false],
  ])('domain:%s and %s', async (domain, url, covered) => {
    const rule = `WebFetch(domain:${domain})`;
    expect(await verdict(fetcher, { url }, { allow: [rule] })).toBe(covered ? 'allow' : 'ask');
    expect(await verdict(fetcher, { url }, { deny: [rule] }, 'default', false)).toBe(
      covered ? 'deny' : 'allow'
    );
  });

  it('reads the address a tool says it fetches, and allows nothing when it cannot say', async () => {
    const allow = ['WebFetch(domain:example.com)'];
    const reading = (url: ToolAccess['url']) =>
      verdict(
        custom('crawl', { access: { kind: 'fetch', url } }),
        { url: 'https://example.com/' },
        { allow }
      );
    expect(await reading(() => 'https://example.com/')).toBe('allow');
    expect(await reading(() => 'https://evil.io/')).toBe('ask');
    expect(
      await reading(() => {
        throw new Error('cannot say');
      })
    ).toBe('ask');
  });

  it('matches an agent by the name it has or gives for the call', async () => {
    const named = custom('ask_helper', { access: { kind: 'agent', agent: 'helper' } });
    const picked = custom('ask', {
      access: { kind: 'agent', agent: (args) => (args as { who: string }).who },
    });
    expect(await verdict(named, {}, { allow: ['Agent(helper)'] })).toBe('allow');
    expect(await verdict(named, {}, { allow: ['Agent(other)'] })).toBe('ask');
    expect(
      await verdict(picked, { who: 'ops' }, { deny: ['Agent( ops )'], allow: ['Agent'] })
    ).toBe('deny');
    expect(await verdict(picked, { who: 'dev' }, { deny: ['Agent(ops)'], allow: ['Agent'] })).toBe(
      'allow'
    );
  });
});

describe('commands and the files they touch', () => {
  it.each([
    ['echo hi > src/log.txt', 'ask'],
    ['cat < src/app.ts', 'allow'],
  ])('an allowed command with a redirect: %s', async (line, expected) => {
    expect(await command(line, { allow: ['Bash(echo *)', 'Bash(cat *)', 'Bash(cat)'] })).toBe(
      expected
    );
  });

  it('allows no single command by a quoted pattern of several', async () => {
    const allow = ['Bash(git log "--oneline" | head *)'];
    expect(await command('git log --oneline --output=x', { allow })).toBe('ask');
    expect(await command('git log --oneline', { allow })).toBe('ask');
  });

  it('writes by redirect inside the workspace in acceptEdits, never outside of it', async () => {
    const allow = ['Bash(echo *)'];
    expect(await command('echo hi > src/log.txt', { allow }, 'acceptEdits')).toBe('allow');
    expect(await command('echo hi > ../log.txt', { allow }, 'acceptEdits')).toBe('ask');
    expect(await command('echo hi > out/log.txt', { allow }, 'acceptEdits')).toBe('ask');
  });

  it.each([
    ['touch src/a.ts 2> /dev/null', 'allow'],
    ['touch "src/a*.ts"', 'ask'],
    ['EVIL=1 touch src/a.ts', 'ask'],
    ['', 'ask'],
  ])('acceptEdits and %s', async (line, expected) => {
    expect(await command(line, {}, 'acceptEdits')).toBe(expected);
  });

  it('a Read ask covers files a command reads, and an Edit deny only those it writes', async () => {
    const allow = ['Bash'];
    expect(await command('cat private/a', { ask: ['Read(./private/**)'], allow })).toBe('ask');
    expect(await command('cat private/a', { deny: ['Edit(./private/**)'], allow })).toBe('allow');
    expect(await command('cp src/app.ts private/a', { deny: ['Edit(./private/**)'], allow })).toBe(
      'deny'
    );
  });

  it('a Read ask, unlike a Read deny, does not cover an edit of the file', async () => {
    const edit = (settings: Rules) =>
      verdict(ws('write_file'), { path: '.env', content: '' }, { allow: ['Edit'], ...settings });
    expect(await edit({ deny: ['Read(.env)'] })).toBe('deny');
    expect(await edit({ ask: ['Read(.env)'] })).toBe('allow');
    expect(await edit({ deny: ['Read'] })).toBe('allow');
  });
});

describe('links on the way of a command', () => {
  let dir: string;
  let at: LocalWorkspace;

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'permission-links-')));
    for (const folder of ['in/dist/app', 'in/app', 'theirs/deep']) {
      mkdirSync(join(dir, folder), { recursive: true });
    }
    writeFileSync(join(dir, 'in', 'a'), '');
    writeFileSync(join(dir, 'theirs', 'key'), '');
    symlinkSync(join(dir, 'theirs', 'deep'), join(dir, 'in', 'link'));
    symlinkSync(join(dir, 'theirs', 'new'), join(dir, 'in', 'dist', 'a'));
    at = new LocalWorkspace({ root: join(dir, 'in') });
    await at.start();
  });

  afterAll(async () => {
    await at.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const decide = async (
    target: Tool,
    args: Record<string, unknown>,
    extra: Partial<Rules>,
    mode: PermissionMode
  ) =>
    (
      await resolvePermission(target, args, {
        mode,
        rules: new PermissionRuleSet([{ layer: 'project', anchor: at.root, ...extra }]),
        needsApproval: true,
        workspace: at,
      })
    ).decision;

  it('a deny covers a file reached by ".." after a link', async () => {
    const rules = { deny: [`Read(/${dir}/theirs/**)`], allow: ['Bash', 'Read'] };
    for (const line of ['cat link/../key', 'cat < link/../key']) {
      expect(await decide(ws('run_command'), { command: line }, rules, 'default')).toBe('deny');
    }
    expect(await decide(fileRead, { path: `${at.root}/link/../key` }, rules, 'default')).toBe(
      'deny'
    );
  });

  it.each([
    ['cp a link/../key', 'ask'],
    ['touch link/../new', 'ask'],
    ['mkdir app/../made', 'allow'],
    ['cp a dist', 'ask'],
    ['cp -t dist a', 'ask'],
    ['cp a app', 'allow'],
    ['cp -r app dist', 'ask'],
    ['cp -R app/ dist', 'ask'],
    ['cp -a app fresh', 'allow'],
  ])('acceptEdits and %s: %s', async (line, expected) => {
    expect(await decide(ws('run_command'), { command: line }, {}, 'acceptEdits')).toBe(expected);
  });

  it('asks before file_write leaves the workspace through one', async () => {
    const write = (path: string) =>
      decide(fileWrite, { path: `${at.root}/${path}`, content: '' }, {}, 'acceptEdits');
    expect(await write('link/../key')).toBe('ask');
    expect(await write('dist/a')).toBe('ask');
    expect(await write('app/../b')).toBe('allow');
  });
});

describe('files that would let an agent run more than it may', () => {
  const write = (path: string, mode: PermissionMode = 'acceptEdits') =>
    verdict(ws('write_file'), { path, content: '' }, {}, mode);

  it.each([
    '.cogitator/settings.local.json',
    '.claude/hooks/a.sh',
    '.git/hooks/pre-commit',
    'src/.git/config',
    '.vscode/tasks.json',
    '.mcp.json',
    'src/.zshrc',
    'hooks/pre-commit',
  ])('acceptEdits asks before %s', async (path) => {
    expect(await write(path)).toBe('ask');
    expect(await command(`cp src/app.ts ${path}`, {}, 'acceptEdits')).toBe('ask');
    expect(await command(`echo x > ${path}`, { allow: ['Bash(echo *)'] }, 'acceptEdits')).toBe(
      'ask'
    );
  });

  it('leaves other files and other modes alone', async () => {
    for (const path of ['.gitignore', '.github/ci.yml', '.env', 'src/git/config']) {
      expect(await write(path)).toBe('allow');
    }
    expect(await write('.git/hooks/pre-commit', 'bypassPermissions')).toBe('allow');
    expect(
      await verdict(
        ws('write_file'),
        { path: '.git/hooks/pre-commit', content: '' },
        { allow: ['Edit(./.git/hooks/**)'] },
        'acceptEdits'
      )
    ).toBe('allow');
  });

  it('counts only folders inside the workspace, which may be a worktree of an agent', async () => {
    const worktree = new LocalWorkspace({ root: join(root, '.claude', 'worktrees', 'a') });
    await worktree.start();
    const { decision } = await resolvePermission(
      ws('write_file'),
      { path: 'src/a.ts', content: '' },
      {
        mode: 'acceptEdits',
        rules: new PermissionRuleSet([]),
        needsApproval: true,
        workspace: worktree,
      }
    );
    await worktree.dispose();
    expect(decision).toBe('allow');
  });
});

describe('a tool that fails to say what it touches', () => {
  const unsure = (kind: 'read' | 'edit' | 'fetch' | 'agent') => {
    const fail = () => {
      throw new Error('cannot tell');
    };
    return custom('unsure', { access: { kind, paths: fail, url: fail, agent: fail } });
  };

  it.each([
    ['read', 'Read', 'Read(.env)'],
    ['edit', 'Edit', 'Read(.env)'],
    ['fetch', 'WebFetch', 'WebFetch(domain:evil.com)'],
    ['agent', 'Agent', 'Agent(ops)'],
  ] as const)('of kind %s meets every rule that may be about it', async (kind, whole, rule) => {
    expect(await verdict(unsure(kind), {}, { deny: [rule], allow: [whole] })).toBe('deny');
    expect(await verdict(unsure(kind), {}, { allow: [rule] })).toBe('ask');
  });
});

describe('a deleting tool', () => {
  it('asks for a file outside the workspace unless every call runs', async () => {
    const remove = (path: string, mode?: PermissionMode) =>
      verdict(fileDelete, { path: join(root, path) }, { allow: ['file_delete'] }, mode);
    expect(await remove('src/app.ts')).toBe('allow');
    expect(await remove('../outside/a')).toBe('ask');
    expect(await remove('out/a')).toBe('ask');
    expect(await remove('../outside/a', 'bypassPermissions')).toBe('allow');
  });

  it('is denied for a folder that holds a denied file only when it takes all of it', async () => {
    const [guarded] = restrictFileTools([fileDelete], [root], { base: root });
    const remove = (args: Record<string, unknown>) =>
      verdict(guarded, args, { deny: ['Edit(./private/key)'], allow: ['file_delete'] });
    expect(await remove({ path: 'private', recursive: true })).toBe('deny');
    expect(await remove({ path: 'private' })).toBe('allow');
    expect(await remove({ path: 'src', recursive: true })).toBe('allow');
  });

  it('counts as taking everything when it cannot say', async () => {
    const unsure = custom('wipe', {
      access: {
        kind: 'edit',
        paths: () => ['private'],
        subtree: () => {
          throw new Error('cannot say');
        },
      },
    });
    expect(await verdict(unsure, {}, { deny: ['Edit(./private/key)'], allow: ['wipe'] })).toBe(
      'deny'
    );
  });
});

describe('a file tool kept to some folders', () => {
  it('is judged by the path it opens, relative to its own folder', async () => {
    const [read, write] = restrictFileTools([fileRead, fileWrite], [root], {
      base: join(root, 'private'),
    });
    const deny = ['Read(./private/key)', 'Edit(./private/key)'];
    expect(await verdict(read, { path: 'key' }, { deny }, 'default', false)).toBe('deny');
    expect(await verdict(write, { path: 'key', content: '' }, { deny })).toBe('deny');
    expect(await verdict(read, { path: '../key' }, { deny }, 'default', false)).toBe('allow');
  });
});

describe('plan mode', () => {
  const hinted = (mcp?: Tool['mcp']): Tool => ({
    ...custom('peek', { mcp }),
    annotations: { readOnlyHint: true },
  });

  it('runs what says it only reads, unless an MCP server says so, and what the run names', async () => {
    const plan = (target: Tool, planTools?: ReadonlySet<Tool>) =>
      resolvePermission(
        target,
        {},
        {
          mode: 'plan',
          rules: new PermissionRuleSet([]),
          needsApproval: false,
          workspace,
          planTools,
        }
      ).then((outcome) => outcome.decision);
    const claimed = hinted({ server: 'x', tool: 'peek' });
    expect(await plan(hinted())).toBe('allow');
    expect(await plan(claimed)).toBe('deny');
    expect(await plan(claimed, new Set([claimed]))).toBe('allow');
    expect(await plan(custom('peek'))).toBe('deny');
  });

  it('refuses a line with one command that writes among readers', async () => {
    expect(await command('ls && cat src/app.ts', {}, 'plan')).toBe('allow');
    expect(await command('ls && touch src/a.ts', {}, 'plan')).toBe('deny');
    expect(await command('', {}, 'plan')).toBe('deny');
  });
});

describe('what answers a call no rule decides', () => {
  const guarded = { deny: ['Bash(git push *)'] };
  const ask = (
    context: Partial<Parameters<typeof resolvePermission>[2]>,
    settings: Rules = {},
    line = 'npm test'
  ) =>
    resolvePermission(
      ws('run_command'),
      { command: line },
      {
        mode: 'default',
        rules: new PermissionRuleSet([{ layer: 'project', anchor: root, ...settings }]),
        needsApproval: true,
        workspace,
        projectRoot: root,
        ...context,
      }
    );

  it('a hook may allow it, but not a line that may hide a denied command', async () => {
    expect(await ask({ allowedByHook: true }, guarded)).toMatchObject({
      decision: 'allow',
      decidedBy: 'hook',
    });
    expect((await ask({ allowedByHook: true }, guarded, '$TOOL push')).decision).toBe('ask');
  });

  it('the classifier is asked in auto mode only, and never about such a line', async () => {
    const classify = async () => ({ decision: 'allow' as const, reason: 'fine' });
    expect(await ask({ mode: 'auto', classify }, guarded)).toMatchObject({
      decision: 'allow',
      decidedBy: 'classifier',
    });
    expect((await ask({ mode: 'default', classify })).decision).toBe('ask');
    expect((await ask({ mode: 'auto', classify }, guarded, '$TOOL push')).decision).toBe('ask');
  });

  it('dontAsk tells a rule that asks from a mode that does', async () => {
    expect(await ask({ mode: 'dontAsk' }, { ask: ['Bash'] })).toMatchObject({
      decision: 'deny',
      decidedBy: 'rule',
    });
    expect(await ask({ mode: 'dontAsk' })).toMatchObject({ decision: 'deny', decidedBy: 'mode' });
  });
});

describe('rules an "always allow" answer may save', () => {
  const saved = (target: Tool, args: Record<string, unknown>) =>
    rememberableRules(target, args, { workspace, projectRoot: root });

  it.each([
    ['ls -la', ['run_command(ls *)', 'run_command(ls -la)']],
    ['./run.sh now', ['run_command(./run.sh now)']],
    ['npm test > log.txt', []],
    ['npm run "a b"', []],
    ['npm run "a*"', []],
    ['LD_PRELOAD=x npm test', []],
  ])('for the command %j', (text, expected) => {
    expect(saved(ws('run_command'), { command: text })).toEqual(expected);
  });

  it('names a file by its path, its pattern characters escaped, so it covers that file only', async () => {
    const [rule] = saved(ws('write_file'), { path: 'src/[a]*.ts', content: '' });
    expect(rule).toBe('write_file(./src/\\[a\\]\\*.ts)');
    const covers = (path: string) =>
      ruleAllowsCall(rule, ws('write_file'), { path, content: '' }, { workspace }, root);
    expect(await covers('src/[a]*.ts')).toBe(true);
    expect(await covers('src/ab.ts')).toBe(false);
  });

  it('gives none for a call without a path, and the tool name for another kind of call', () => {
    const none = custom('peek', { access: { kind: 'read', paths: () => [] } });
    expect(saved(none, {})).toEqual([]);
    expect(suggestRule(custom('mail'), { to: 'a' }, { workspace })).toBe('mail');
  });

  it('a rule that cannot be read allows no call', async () => {
    const context = { workspace };
    expect(await ruleAllowsCall('Bash(ls', ws('run_command'), { command: 'ls' }, context)).toBe(
      false
    );
    expect(await ruleAllowsCall('mcp__*', custom('mcp__fs__read'), {}, context)).toBe(false);
  });
});

describe('ruleMatchesCall, the "if" of a hook', () => {
  const matches = (rule: string, text: string) =>
    ruleMatchesCall(rule, ws('run_command'), { command: text }, { workspace }, root);

  it('matches any command of a line and any file it touches', async () => {
    expect(await matches('Bash(git push *)', 'ls && git push origin')).toBe(true);
    expect(await matches('Bash(git push *)', 'git pull')).toBe(false);
    expect(await matches('Read(./private/**)', 'cat private/key')).toBe(true);
    const edit = { path: 'src/a', content: '' };
    expect(
      await ruleMatchesCall('Edit(/src/**)', ws('write_file'), edit, { workspace }, root)
    ).toBe(true);
  });

  it('says why a rule cannot be read', async () => {
    expect(await matches('Bash(ls', 'ls')).toEqual({ error: expect.stringContaining('Bash(ls') });
  });
});
