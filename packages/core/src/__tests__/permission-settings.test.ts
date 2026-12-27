import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PermissionRuleSet,
  addAllowRule,
  loadPermissionSettings,
  readPermissionLayer,
  rememberFile,
  settingsChanged,
} from '../permissions/index';
import { addPermissionRule, defaultManagedDirs, defaultUserDirs } from '../permissions/settings';

let base: string;
let root: string;
let user: string;
let managed: string;

function write(path: string, json: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof json === 'string' ? json : JSON.stringify(json));
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'permission-settings-')));
  root = join(base, 'project');
  user = join(base, 'home', '.claude');
  managed = join(base, 'etc', 'claude-code');
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const load = (options: Parameters<typeof loadPermissionSettings>[1] = {}) =>
  loadPermissionSettings(root, { userDirs: [user], managedDirs: [managed], ...options });

describe('loadPermissionSettings', () => {
  it('reads every layer, each file on its own, Claude Code and Cogitator files alike', async () => {
    write(join(managed, 'managed-settings.json'), { permissions: { deny: ['Bash(curl *)'] } });
    write(join(managed, 'managed-settings.d', '20-b.json'), {
      permissions: { deny: ['Read(//etc/**)'] },
    });
    write(join(managed, 'managed-settings.d', '10-a.json'), {
      permissions: { ask: ['Bash(git push *)'] },
    });
    write(join(user, 'settings.json'), {
      permissions: { allow: ['Bash(npm test *)'], defaultMode: 'acceptEdits' },
    });
    write(join(root, '.claude', 'settings.json'), {
      permissions: { allow: ['Edit(src/**)'] },
      model: 'x',
    });
    write(join(root, '.cogitator', 'settings.local.json'), {
      permissions: { deny: ['Edit(.env)'] },
    });

    const { layers, warnings } = await load();

    expect(warnings).toEqual([]);
    expect(layers.map((layer) => [layer.layer, layer.origin?.slice(base.length)])).toEqual([
      ['managed', '/etc/claude-code/managed-settings.json'],
      ['managed', '/etc/claude-code/managed-settings.d/10-a.json'],
      ['managed', '/etc/claude-code/managed-settings.d/20-b.json'],
      ['local', '/project/.cogitator/settings.local.json'],
      ['project', '/project/.claude/settings.json'],
      ['user', '/home/.claude/settings.json'],
    ]);
    expect(layers.find((layer) => layer.layer === 'project')?.anchor).toBe(root);
    expect(layers.find((layer) => layer.layer === 'user')?.anchor).toBe(user);
    expect(new PermissionRuleSet(layers).defaultMode()).toBe('acceptEdits');
  });

  it('skips broken files and entries with a warning', async () => {
    write(join(root, '.claude', 'settings.json'), '{ not json');
    write(join(root, '.claude', 'settings.local.json'), {
      permissions: { allow: ['Read', 42], defaultMode: 'yolo' },
    });
    const { layers, warnings } = await load();
    expect(layers).toHaveLength(1);
    expect(layers[0].allow).toEqual(['Read']);
    expect(warnings.join('\n')).toMatch(/not valid JSON/);
    expect(warnings.join('\n')).toMatch(/not a string/);
    expect(warnings.join('\n')).toMatch(/"yolo"/);
  });

  it('says so when a file with rules is there and does not open', async () => {
    mkdirSync(join(root, '.claude', 'settings.json'), { recursive: true });
    const { layers, warnings } = await load();
    expect(layers).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/settings\.json: could not be read/)]);
  });

  it('keeps a repository from turning prompts off, and an untrusted one from granting', async () => {
    write(join(root, '.claude', 'settings.json'), {
      permissions: {
        defaultMode: 'bypassPermissions',
        allow: ['Bash'],
        deny: ['Bash(rm *)'],
        additionalDirectories: ['../x'],
      },
    });
    const trusted = await load();
    expect(trusted.layers[0].defaultMode).toBeUndefined();
    expect(trusted.warnings.join('\n')).toMatch(/only from user or managed settings/);
    write(join(root, '.claude', 'settings.local.json'), {
      permissions: { allow: ['Read'], deny: ['Read(.env)'], additionalDirectories: ['/'] },
    });
    const untrusted = await load({ trusted: false });
    const local = untrusted.layers.find((layer) => layer.layer === 'local');
    expect(local).toMatchObject({ deny: ['Read(.env)'] });
    expect(local?.allow).toBeUndefined();
    expect(local?.additionalDirectories).toBeUndefined();
    const project = untrusted.layers.find((layer) => layer.layer === 'project');
    expect(project).toMatchObject({ deny: ['Bash(rm *)'] });
    expect(project?.allow).toBeUndefined();
    expect(project?.additionalDirectories).toBeUndefined();
  });

  it('reads only the layers asked for, and lets any layer disable a mode', async () => {
    write(join(user, 'settings.json'), { permissions: { defaultMode: 'bypassPermissions' } });
    write(join(root, '.claude', 'settings.json'), {
      permissions: { disableBypassPermissionsMode: 'disable' },
    });
    const all = new PermissionRuleSet((await load()).layers);
    expect(all.disables('bypassPermissions')).toBe(true);
    expect(all.defaultMode()).toBeUndefined();
    const userOnly = await load({ layers: ['user'] });
    expect(new PermissionRuleSet(userOnly.layers).defaultMode()).toBe('bypassPermissions');
    expect([...userOnly.files.keys()]).toEqual([join(user, 'settings.json')]);
    expect(userOnly.dirs.size).toBe(0);
  });

  it('takes only the visible JSON files of the managed drop-in folder', async () => {
    const dropIns = join(managed, 'managed-settings.d');
    for (const name of ['a.json', '.b.json', 'c.json.bak', 'd.txt']) {
      write(join(dropIns, name), { permissions: { deny: [`Bash(${name})`] } });
    }
    expect((await load()).layers.map((layer) => layer.deny)).toEqual([['Bash(a.json)']]);
  });

  it('leaves the rules of the user alone in a project that is not trusted', async () => {
    write(join(user, 'settings.json'), { permissions: { allow: ['Read'] } });
    expect((await load({ trusted: false })).layers[0].allow).toEqual(['Read']);
  });

  it.each([
    ['darwin', '/Library/Application Support/Cogitator'],
    ['linux', '/etc/cogitator'],
    ['win32', 'C:\\Program Files\\Cogitator'],
  ] as const)('looks for managed settings of %s where only an admin writes', (platform, dir) => {
    expect(defaultManagedDirs(platform)[0]).toBe(dir);
  });

  it('follows CLAUDE_CONFIG_DIR for the settings of the user', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', user);
    expect(defaultUserDirs()[1]).toBe(user);
    vi.stubEnv('CLAUDE_CONFIG_DIR', ' ');
    expect(defaultUserDirs()[1]).toMatch(/\.claude$/);
    vi.unstubAllEnvs();
  });
});

describe('readPermissionLayer', () => {
  const read = (json: unknown, layer: 'managed' | 'user' | 'project' | 'local' = 'user') => {
    const warnings: string[] = [];
    return { settings: readPermissionLayer(json, layer, 'f.json', '/anchor', warnings), warnings };
  };

  it.each([[['Bash']], [null], ['text']])('ignores a file that holds %j, and says so', (json) => {
    const { settings, warnings } = read(json);
    expect(settings).toBeUndefined();
    expect(warnings).toEqual([expect.stringContaining('does not hold a JSON object')]);
  });

  it.each(['allow', 'ask', 'additionalDirectories'])(
    'keeps the deny rules of a file whose %s is not a list',
    (field) => {
      const warnings: string[] = [];
      const layer = readPermissionLayer(
        { permissions: { [field]: 'Read', deny: ['Bash(git push *)'] } },
        'user',
        'settings.json',
        '/home',
        warnings
      );
      expect(layer).toMatchObject({ deny: ['Bash(git push *)'] });
      expect(layer).not.toHaveProperty(field);
      expect(warnings).toEqual([
        `settings.json: permissions.${field} is not a list, it is ignored`,
      ]);
    }
  );

  it('keeps the sandbox of a file whose permissions cannot be read', () => {
    const { settings, warnings } = read({ permissions: 'all', sandbox: { enabled: true } });
    expect(settings).toMatchObject({ sandbox: { enabled: true } });
    expect(warnings).toEqual([expect.stringContaining('permissions is not an object')]);
  });

  it('reads every list and switch', () => {
    const permissions = {
      ask: ['Bash'],
      additionalDirectories: ['../shared'],
      defaultMode: 'manual',
      disableAutoMode: 'disable',
      allowManagedPermissionRulesOnly: true,
    };
    const expected = {
      origin: 'f.json',
      anchor: '/anchor',
      ask: ['Bash'],
      additionalDirectories: ['../shared'],
      defaultMode: 'default',
      disableAutoMode: 'disable',
    };
    expect(read({ permissions }).settings).toEqual({ layer: 'user', ...expected });
    expect(read({ permissions }, 'managed').settings).toEqual({
      layer: 'managed',
      ...expected,
      allowManagedPermissionRulesOnly: true,
    });
  });

  it('switches a mode off only by the word for it', () => {
    const { settings } = read({
      permissions: { disableAutoMode: 'no', disableBypassPermissionsMode: true },
    });
    expect(settings).toStrictEqual({ layer: 'user', origin: 'f.json', anchor: '/anchor' });
  });

  it.each([
    ['project', 'auto', undefined],
    ['local', 'auto', undefined],
    ['local', 'bypassPermissions', undefined],
    ['project', 'acceptEdits', 'acceptEdits'],
  ] as const)('a %s file with the mode %s starts in %s', (layer, defaultMode, expected) => {
    expect(read({ permissions: { defaultMode } }, layer).settings?.defaultMode).toBe(expected);
  });
});

describe('addAllowRule', () => {
  it('adds a rule to the file, keeping what it holds, once', async () => {
    const file = rememberFile('local', root);
    expect(file).toBe(join(root, '.cogitator', 'settings.local.json'));
    write(file, { permissions: { deny: ['Bash(rm *)'], allow: ['Read'] }, theme: 'dark' });
    await Promise.all([
      addAllowRule(file, 'Bash(npm test *)'),
      addAllowRule(file, 'Bash(git status)'),
    ]);
    await addAllowRule(file, 'Bash(npm test *)');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      permissions: {
        deny: ['Bash(rm *)'],
        allow: ['Read', 'Bash(npm test *)', 'Bash(git status)'],
      },
      theme: 'dark',
    });
  });

  it('keeps the file as private as it was, and writes through a link to it', async () => {
    const real = join(base, 'dotfiles.json');
    const file = join(root, '.cogitator', 'settings.json');
    write(real, {});
    chmodSync(real, 0o600);
    mkdirSync(join(root, '.cogitator'));
    symlinkSync(real, file);

    await addPermissionRule(file, 'deny', 'Bash(git push *)');

    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8'))).toEqual({
      permissions: { deny: ['Bash(git push *)'] },
    });
    expect(statSync(real).mode & 0o777).toBe(0o600);
  });

  it('creates a missing file and refuses one that is not an object', async () => {
    const file = rememberFile('project', root);
    await addAllowRule(file, 'Read');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ permissions: { allow: ['Read'] } });
    write(file, '[1]');
    await expect(addAllowRule(file, 'Edit')).rejects.toThrow(/JSON object/);
    expect(readFileSync(file, 'utf8')).toBe('[1]');
    write(file, '{}');
    await addPermissionRule(file, 'deny', 'Edit');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ permissions: { deny: ['Edit'] } });
    expect(rememberFile('user', root, { userDirs: [user] })).toBe(join(user, 'settings.json'));
  });
});

describe('settingsChanged', () => {
  it('notices a file that appears or changes', async () => {
    const file = join(root, '.claude', 'settings.json');
    const none = await load();
    write(file, { permissions: { deny: ['Bash'] } });
    utimesSync(file, 1000, 1000);
    expect(await settingsChanged(none.files, none.dirs)).toBe(true);
    const first = await load();
    expect(await settingsChanged(first.files, first.dirs)).toBe(false);
    utimesSync(file, 2000, 2000);
    expect(await settingsChanged(first.files)).toBe(true);
  });

  it('notices a drop-in file added after the first read', async () => {
    mkdirSync(managed, { recursive: true });
    const first = await load();
    expect(await settingsChanged(first.files, first.dirs)).toBe(false);
    write(join(managed, 'managed-settings.d', 'deny.json'), { permissions: { deny: ['Bash'] } });
    expect(await settingsChanged(first.files, first.dirs)).toBe(true);
    const second = await load();
    expect(second.layers.some((layer) => layer.deny?.includes('Bash'))).toBe(true);
  });
});
