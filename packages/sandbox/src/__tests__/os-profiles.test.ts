import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRIDGE_PORT,
  bridgeScript,
  bubblewrapCommand,
  innerBubblewrap,
  readHidden,
} from '../os/bubblewrap';
import { seccompFilter } from '../os/seccomp';
import { protectedPaths } from '../os/protected-paths';
import { SANDBOX_EXEC, sbString, seatbeltLaunch, seatbeltProfile } from '../os/seatbelt';

describe('seatbeltProfile', () => {
  const base = {
    writable: [{ kind: 'subpath' as const, path: '/w' }],
    denyWrite: [{ kind: 'subpath' as const, path: '/w/.git/hooks' }],
    read: [],
    filesystemDisabled: false,
    proxyPort: 41234,
    allowLocalBinding: false,
    unixSockets: [],
    allUnixSockets: false,
  };

  it('denies by default and allows writes only in the writable roots, the denies after them', () => {
    const profile = seatbeltProfile(base);
    const lines = profile.trim().split('\n');
    expect(lines[0]).toBe('(version 1)');
    expect(lines[1]).toBe('(deny default)');
    const allow = lines.indexOf('(allow file-write* (subpath "/w"))');
    const deny = lines.indexOf('(deny file-write* (subpath "/w/.git/hooks"))');
    expect(allow).toBeGreaterThan(0);
    expect(deny).toBeGreaterThan(allow);
    expect(profile).toContain('(allow file-read*)');
  });

  it('lets network out only to the proxy port on loopback', () => {
    const profile = seatbeltProfile(base);
    expect(profile).toContain('(allow network-outbound (remote ip "localhost:41234"))');
    expect(profile).not.toContain('(allow network*');
    expect(profile).not.toContain('localhost:*');
  });

  it('orders read rules so the narrower wins and a deny wins a tie', () => {
    const profile = seatbeltProfile({
      ...base,
      read: [
        { matcher: { kind: 'subpath', path: '/Users/me/project' }, allow: true },
        { matcher: { kind: 'subpath', path: '/Users/me' }, allow: false },
        {
          matcher: { kind: 'regex', source: '^/Users/me/(.*/)?\\.env(/.*)?$', depth: 3 },
          allow: false,
        },
        {
          matcher: { kind: 'regex', source: '^/Users/me/(.*/)?open(/.*)?$', depth: 3 },
          allow: true,
        },
        { matcher: { kind: 'subpath', path: '/Users/me/a/open/secret' }, allow: false },
        { matcher: { kind: 'subpath', path: '/same' }, allow: false },
        { matcher: { kind: 'subpath', path: '/same' }, allow: true },
      ],
    });
    const at = (text: string) => profile.indexOf(text);
    expect(at('(deny file-read* (subpath "/Users/me"))')).toBeLessThan(
      at('(allow file-read* (subpath "/Users/me/project"))')
    );
    expect(at('(allow file-read* (subpath "/Users/me/project"))')).toBeLessThan(
      at('(deny file-read* (regex "^/Users/me/(.*/)?\\\\.env(/.*)?$"))')
    );
    expect(at('(allow file-read* (regex "^/Users/me/(.*/)?open(/.*)?$"))')).toBeLessThan(
      at('(deny file-read* (subpath "/Users/me/a/open/secret"))')
    );
    expect(profile).not.toContain('#"');
    expect(at('(allow file-read* (subpath "/same"))')).toBeLessThan(
      at('(deny file-read* (subpath "/same"))')
    );
  });

  it('allows local binding and unix sockets only when the policy says so', () => {
    const open = seatbeltProfile({
      ...base,
      allowLocalBinding: true,
      unixSockets: ['/tmp/agent.sock'],
    });
    expect(open).toContain('(allow network-bind (local ip "localhost:*"))');
    expect(open).toContain('(allow network-outbound (remote ip "localhost:*"))');
    expect(open).toContain(
      '(allow network-outbound (remote unix-socket (path-literal "/tmp/agent.sock")))'
    );
    expect(seatbeltProfile({ ...base, allUnixSockets: true })).toContain(
      '(allow network* (remote unix-socket))'
    );
  });

  it('writes everywhere without filesystem isolation, the network still confined', () => {
    const profile = seatbeltProfile({ ...base, filesystemDisabled: true });
    expect(profile).toContain('(allow file-write*)\n');
    expect(profile).not.toContain('(deny file-write*');
    expect(profile).toContain('(remote ip "localhost:41234")');
  });

  it('keeps denied paths and every directory above them from being renamed away', () => {
    const lines = seatbeltProfile({
      ...base,
      denyWrite: [{ kind: 'subpath', path: '/w/.git/hooks' }],
      read: [
        { matcher: { kind: 'subpath', path: '/w/a/secret' }, allow: false },
        { matcher: { kind: 'subpath', path: '/w/open' }, allow: true },
        {
          matcher: { kind: 'regex', source: '^/w/k/[^/]*\\.pem$', depth: 3, base: '/w/k' },
          allow: false,
        },
      ],
    }).split('\n');
    const unlink = lines.filter((line) => line.includes('file-write-unlink'));
    expect(unlink.slice(0, 3)).toEqual([
      '(allow file-write-unlink (subpath "/w"))',
      '(deny file-write-unlink (subpath "/w/a/secret"))',
      '(deny file-write-unlink (regex "^/w/k/[^/]*\\\\.pem$"))',
    ]);
    expect(unlink).toHaveLength(4);
    expect(unlink[3]).toMatch(/^\(deny file-write-unlink /);
    expect([...unlink[3].matchAll(/\((?:literal|regex) "[^"]*"\)/g)].map(String).sort()).toEqual(
      [
        '(literal "/w")',
        '(literal "/w/.git")',
        '(literal "/w/.git/hooks")',
        '(literal "/w/a")',
        '(literal "/w/a/secret")',
        '(regex "^/w/k/[^/]*\\\\.pem$")',
      ].sort()
    );
    expect(lines.indexOf(unlink[3])).toBeGreaterThan(lines.indexOf(unlink[0]));
  });

  it('writes no rule without a filter, which would cover every path', () => {
    const profile = seatbeltProfile({
      ...base,
      proxyPort: undefined,
      writable: [],
      denyWrite: [],
    });
    expect(profile).not.toMatch(/\((?:allow|deny) file-write[^ ]* ?\)/);
    expect(profile).not.toContain('file-write-unlink');
    expect(profile).not.toContain('network');
  });

  it('escapes quotes and backslashes in paths', () => {
    expect(sbString('/a "b"\\c')).toBe('"/a \\"b\\"\\\\c"');
  });

  it('runs the command through sandbox-exec with the profile', () => {
    expect(seatbeltLaunch('(version 1)', '/bin/sh', ['-c', 'ls'])).toEqual({
      file: SANDBOX_EXEC,
      args: ['-p', '(version 1)', '/bin/sh', '-c', 'ls'],
    });
  });
});

describe('bubblewrapCommand', () => {
  const input = {
    bwrap: '/usr/bin/bwrap',
    socat: '/usr/bin/socat',
    writable: ['/w', '/tmp/sbx/tmp'],
    denyWrite: [
      { path: '/w/.git/hooks', directory: true, exists: true },
      { path: '/w/.bashrc', directory: false, exists: false },
      { path: '/w/.claude/settings.json', directory: false, exists: false },
      { path: '/elsewhere/x', directory: false, exists: false },
    ],
    denyRead: [
      { path: '/home/u', directory: true, exists: true },
      { path: '/w/secret.txt', directory: false, exists: true },
    ],
    allowRead: ['/home/u/project'],
    filesystemDisabled: false,
    proxySocket: '/tmp/sbx/sockets/a.sock',
    emptyDir: '/tmp/sbx/empty',
    cwd: '/w/src',
    file: '/bin/sh',
    args: ['-c', 'npm test'],
    disableUserns: true,
    seccomp: seccompFilter({ arch: 'x64', allowUnixSockets: false }),
  };
  const existing = new Set(['/w', '/w/.git', '/tmp', '/tmp/sbx', '/home', '/home/u']);

  it('isolates the network and the processes, the root read-only', () => {
    const { file, args } = bubblewrapCommand(input, (path) => existing.has(path));
    expect(file).toBe('/usr/bin/bwrap');
    expect(args.slice(0, 7)).toEqual([
      '--new-session',
      '--die-with-parent',
      '--unshare-net',
      '--unshare-pid',
      '--ro-bind',
      '/',
      '/',
    ]);
    expect(args).toContain('--dev');
    expect(args).toContain('--proc');
  });

  it('hands loader variables to the command alone, through the inner bubblewrap', () => {
    const { args } = bubblewrapCommand(
      { ...input, commandEnv: { LD_PRELOAD: '/w/hook.so' } },
      (path) => existing.has(path)
    );
    const inner = args.lastIndexOf('/usr/bin/bwrap');
    const setenv = args.indexOf('--setenv');
    expect(setenv).toBeGreaterThan(inner);
    expect(args.slice(setenv, setenv + 3)).toEqual(['--setenv', 'LD_PRELOAD', '/w/hook.so']);
    expect(setenv).toBeLessThan(args.lastIndexOf('--'));
  });

  it('mounts in depth order: writable roots, hidden reads, reopened reads, protected paths', () => {
    const { args } = bubblewrapCommand(input, (path) => existing.has(path));
    const joined = args.join(' ');
    const at = (text: string) => joined.indexOf(text);
    expect(at('--bind /w /w')).toBeGreaterThan(0);
    expect(at('--tmpfs /home/u')).toBeLessThan(at('--ro-bind /home/u/project /home/u/project'));
    expect(at('--bind /w /w')).toBeLessThan(at('--ro-bind /w/.git/hooks /w/.git/hooks'));
    expect(joined).toContain('--ro-bind /dev/null /w/secret.txt');
  });

  it('binds every directory between a writable root and a protected path over itself', () => {
    const { args } = bubblewrapCommand(
      {
        ...input,
        denyWrite: [{ path: '/w/.claude/settings.json', directory: false, exists: true }],
        denyRead: [{ path: '/w/data/vault', directory: true, exists: true }],
      },
      (path) => existing.has(path)
    );
    const joined = args.join(' ');
    const at = (text: string) => joined.indexOf(text);
    expect(at('--bind /w/.claude /w/.claude')).toBeGreaterThan(at('--bind /w /w'));
    expect(at('--bind /w/.claude /w/.claude')).toBeLessThan(
      at('--ro-bind /w/.claude/settings.json /w/.claude/settings.json')
    );
    expect(at('--bind /w/data /w/data')).toBeLessThan(at('--tmpfs /w/data/vault'));
    expect(joined).not.toContain('--bind /w/.claude/settings.json');
  });

  it('keeps a read hidden when allowRead names the same path', () => {
    const { args } = bubblewrapCommand(
      {
        ...input,
        denyRead: [{ path: '/secret', directory: true, exists: true }],
        allowRead: ['/secret'],
      },
      (path) => existing.has(path)
    );
    const joined = args.join(' ');
    expect(joined).toContain('--tmpfs /secret');
    expect(joined).not.toContain('--ro-bind /secret /secret');
  });

  it('keeps a writable child under a write-denied directory read-only', () => {
    const { args } = bubblewrapCommand(
      {
        ...input,
        writable: ['/w', '/w/locked/sub'],
        denyWrite: [{ path: '/w/locked', directory: true, exists: true }],
        denyRead: [],
        allowRead: [],
      },
      (path) => existing.has(path)
    );
    const joined = args.join(' ');
    expect(joined).toContain('--ro-bind /w/locked /w/locked');
    expect(joined).toContain('--ro-bind /w/locked/sub /w/locked/sub');
    expect(joined).not.toContain('--bind /w/locked/sub /w/locked/sub');
  });

  it('leaves a writable root under a hidden directory hidden unless a read reopens it', () => {
    const hiddenRoot = {
      ...input,
      writable: ['/home/u/work'],
      denyWrite: [],
      denyRead: [{ path: '/home/u', directory: true, exists: true }],
      allowRead: [],
    };
    const closed = bubblewrapCommand(hiddenRoot, (path) => existing.has(path)).args.join(' ');
    expect(closed).toContain('--tmpfs /home/u');
    expect(closed).not.toContain('/home/u/work');
    const reopened = bubblewrapCommand({ ...hiddenRoot, allowRead: ['/home/u/work'] }, (path) =>
      existing.has(path)
    ).args.join(' ');
    expect(reopened.indexOf('--tmpfs /home/u')).toBeLessThan(
      reopened.indexOf('--bind /home/u/work /home/u/work')
    );
  });

  it('keeps the content of an entry-only directory writable', () => {
    const { args } = bubblewrapCommand(
      {
        ...input,
        denyWrite: [{ path: '/w/.git', directory: true, exists: true, entryOnly: true }],
        denyRead: [],
        allowRead: [],
      },
      (path) => existing.has(path)
    );
    expect(args.join(' ')).toContain('--bind /w/.git /w/.git');
  });

  it('covers missing protected paths with read-only mount points and lists them for removal', () => {
    const { args, mountPoints } = bubblewrapCommand(input, (path) => existing.has(path));
    const joined = args.join(' ');
    expect(joined).toContain('--ro-bind /dev/null /w/.bashrc');
    expect(joined).toContain('--ro-bind /tmp/sbx/empty /w/.claude');
    expect(mountPoints).toEqual(['/w/.bashrc', '/w/.claude']);
    expect(joined).not.toContain('/elsewhere/x');
  });

  it('runs the command in an inner bubblewrap once the bridge to the proxy socket listens', () => {
    const { args, extraInputs } = bubblewrapCommand(input, (path) => existing.has(path));
    const dash = args.indexOf('--');
    expect(args.slice(args.indexOf('--chdir'), dash)).toEqual(['--chdir', '/w/src']);
    expect(args.slice(dash + 1, dash + 3)).toEqual(['/bin/sh', '-c']);
    expect(args.slice(dash + 4)).toEqual([
      'cogitator-sandbox',
      '/usr/bin/bwrap',
      '--die-with-parent',
      '--unshare-user',
      '--disable-userns',
      '--seccomp',
      '3',
      '--dev-bind',
      '/',
      '/',
      '--chdir',
      '/w/src',
      '--',
      '/bin/sh',
      '-c',
      'npm test',
    ]);
    expect(extraInputs).toEqual([input.seccomp]);
    const script = args[dash + 3];
    expect(script).toBe(bridgeScript(input));
    expect(script).toContain(`TCP-LISTEN:${BRIDGE_PORT},bind=127.0.0.1,fork,reuseaddr`);
    expect(script).toContain("'UNIX-CONNECT:/tmp/sbx/sockets/a.sock'");
    expect(script.trim().endsWith('exec "$@"')).toBe(true);
    expect(joined(args)).toContain('--ro-bind /tmp/sbx/sockets /tmp/sbx/sockets');
  });

  it('applies whichever nesting protection bubblewrap has, and never none', () => {
    const seccompOnly = bubblewrapCommand({ ...input, disableUserns: false }, (path) =>
      existing.has(path)
    );
    expect(seccompOnly.args).not.toContain('--disable-userns');
    expect(seccompOnly.args).toContain('--seccomp');
    const { seccomp: _seccomp, ...withoutFilter } = input;
    const usernsOnly = bubblewrapCommand(withoutFilter, (path) => existing.has(path));
    expect(usernsOnly.args).toContain('--disable-userns');
    expect(usernsOnly.args).not.toContain('--seccomp');
    expect(usernsOnly.extraInputs).toEqual([]);
    expect(() =>
      bubblewrapCommand({ ...withoutFilter, disableUserns: false }, (path) => existing.has(path))
    ).toThrow(/disable-userns or a seccomp filter/);
    expect(() =>
      innerBubblewrap('/b', { disableUserns: false, seccomp: false }, '/', '/bin/true', [])
    ).toThrow();
  });

  it('never reopens a denied read with the read-only bind of a write-protected path', () => {
    const { args } = bubblewrapCommand(
      {
        ...input,
        denyRead: [
          { path: '/w/.claude/settings.json', directory: false, exists: true },
          { path: '/w/secrets', directory: true, exists: true },
          { path: '/home/u', directory: true, exists: true },
        ],
        allowRead: ['/home/u/project'],
        writable: ['/w', '/home/u/project'],
        denyWrite: [
          { path: '/w/.claude/settings.json', directory: false, exists: true },
          { path: '/w/secrets/.git/hooks', directory: true, exists: true },
          { path: '/w/link', directory: false, exists: true, real: '/w/secrets/key' },
          { path: '/home/u/project/.bashrc', directory: false, exists: true },
        ],
      },
      (path) => existing.has(path)
    );
    const text = joined(args);
    expect(text).toContain('--ro-bind /dev/null /w/.claude/settings.json');
    expect(text).not.toContain('--ro-bind /w/.claude/settings.json /w/.claude/settings.json');
    expect(text).toContain('--tmpfs /w/secrets');
    expect(text).not.toContain('--ro-bind /w/secrets/.git/hooks');
    expect(text).not.toContain('--ro-bind /w/link /w/link');
    expect(text).toContain('--ro-bind /home/u/project/.bashrc /home/u/project/.bashrc');
  });

  it('tells a denied read by the narrowest entry over it, a deny winning a tie', () => {
    const deny = [{ path: '/a', directory: true, exists: true }];
    expect(readHidden('/a/b', deny, [])).toBe(true);
    expect(readHidden('/a/b', deny, ['/a/b'])).toBe(false);
    expect(
      readHidden('/a/b/c', [...deny, { path: '/a/b/c', directory: false, exists: true }], ['/a/b'])
    ).toBe(true);
    expect(readHidden('/a', deny, ['/a'])).toBe(true);
    expect(readHidden('/z', deny, [])).toBe(false);
  });

  it('binds the whole root writable without filesystem isolation', () => {
    const { args } = bubblewrapCommand({ ...input, filesystemDisabled: true }, (path) =>
      existing.has(path)
    );
    expect(args.slice(4, 7)).toEqual(['--bind', '/', '/']);
    expect(args).not.toContain('--tmpfs');
  });
});

function joined(args: string[]): string {
  return args.join(' ');
}

describe('protectedPaths', () => {
  let root: string;
  let home: string;

  beforeEach(async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'protected-')));
    root = join(base, 'project');
    home = join(base, 'home');
    await mkdir(join(root, '.git', 'hooks'), { recursive: true });
    await mkdir(home, { recursive: true });
  });

  afterEach(async () => {
    await rm(join(root, '..'), { recursive: true, force: true });
  });

  it('protects settings, hooks, shell files and git config of the root', async () => {
    const paths = (await protectedPaths(root, home)).map((entry) => entry.path);
    for (const name of [
      '.claude/settings.json',
      '.claude/hooks',
      '.mcp.json',
      '.cogitator',
      '.bashrc',
      '.zshrc',
      '.gitconfig',
      '.vscode',
      '.git/hooks',
      '.git/config',
      'HEAD',
    ]) {
      expect(paths, name).toContain(join(root, name));
    }
    expect(paths).not.toContain(join(root, 'objects'));
    expect(paths).toContain(join(home, '.claude'));
    expect(paths).toContain(join(home, '.claude.json'));
    expect(paths).toContain(join(root, '..', '.claude', 'settings.json'));
  });

  it('pins the .git entry and protects the files that redirect git elsewhere', async () => {
    await mkdir(join(root, '.git', 'worktrees', 'wt'), { recursive: true });
    await mkdir(join(root, '.git', 'modules', 'lib', 'hooks'), { recursive: true });
    await writeFile(join(root, '.git', 'modules', 'lib', 'HEAD'), 'ref: refs/heads/main\n');
    const nested = '.git/modules/group/deep/modules/inner';
    await mkdir(join(root, nested), { recursive: true });
    await writeFile(join(root, nested, 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(root, '.git/modules/group/deep/HEAD'), 'ref: refs/heads/main\n');
    const entries = await protectedPaths(root, home);
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    expect(byPath.get(join(root, '.git'))).toMatchObject({ entryOnly: true, directory: true });
    for (const dir of [
      '.git',
      '.git/worktrees/wt',
      '.git/modules/lib',
      '.git/modules/group/deep',
      nested,
    ]) {
      expect(byPath.get(join(root, dir, 'commondir')), dir).toMatchObject({ watched: true });
      expect(byPath.get(join(root, dir, 'config.worktree')), dir).toMatchObject({ watched: true });
      expect(byPath.has(join(root, dir, 'config')), dir).toBe(true);
      expect(byPath.has(join(root, dir, 'hooks')), dir).toBe(true);
    }
  });

  it('pins a missing .git so no command plants a gitdir file there', async () => {
    await rm(join(root, '.git'), { recursive: true, force: true });
    const entry = (await protectedPaths(root, home)).find((e) => e.path === join(root, '.git'));
    expect(entry).toMatchObject({ exists: false, entryOnly: true });
  });

  it('protects objects, refs, config and hooks once a HEAD sits in the root', async () => {
    await writeFile(join(root, 'HEAD'), 'ref: refs/heads/main\n');
    const paths = (await protectedPaths(root, home)).map((entry) => entry.path);
    for (const name of ['objects', 'refs', 'config', 'hooks']) {
      expect(paths).toContain(join(root, name));
    }
  });

  it('refuses a protected file with another hard link', async () => {
    await mkdir(join(root, '.claude'), { recursive: true });
    await writeFile(join(root, '.claude', 'settings.json'), '{}');
    await link(join(root, '.claude', 'settings.json'), join(root, 'alias.json'));
    await expect(protectedPaths(root, home)).rejects.toThrow(
      /settings\.json is protected but has 2 hard links/
    );
  });

  it('refuses a hard linked hook script in a protected hooks directory', async () => {
    await writeFile(join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
    await link(join(root, '.git', 'hooks', 'pre-commit'), join(root, 'script.sh'));
    await expect(protectedPaths(root, home)).rejects.toThrow(
      /pre-commit is protected but has 2 hard links/
    );
  });

  it('protects what a symlink at a protected path points to', async () => {
    const target = join(root, '..', 'dotfiles-zshrc');
    await writeFile(target, '');
    await symlink(target, join(root, '.zshrc'));
    const paths = (await protectedPaths(root, home)).map((entry) => entry.path);
    expect(paths).toContain(join(root, '.zshrc'));
    expect(paths).toContain(target);
  });

  it('follows a linked worktree to its git directory and the main repository', async () => {
    const main = join(root, '..', 'main');
    const gitDir = join(main, '.git', 'worktrees', 'wt');
    await mkdir(gitDir, { recursive: true });
    await writeFile(join(gitDir, 'commondir'), '../..\n');
    const worktree = join(root, '..', 'wt');
    await mkdir(worktree);
    await writeFile(join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    const paths = (await protectedPaths(worktree, home)).map((entry) => entry.path);
    expect(paths).toContain(join(worktree, '.git'));
    expect(paths).toContain(join(gitDir, 'hooks'));
    expect(paths).toContain(join(main, '.git', 'hooks'));
    expect(paths).toContain(join(main, '.git', 'config'));
  });

  it('follows a relative gitdir of a submodule and an absolute commondir', async () => {
    const common = join(root, '..', 'shared.git');
    const gitDir = join(root, '..', 'modules', 'sub');
    await mkdir(gitDir, { recursive: true });
    await writeFile(join(gitDir, 'commondir'), `${common}\n`);
    await rm(join(root, '.git'), { recursive: true });
    await writeFile(join(root, '.git'), 'gitdir:   ../modules/sub  \n');
    const entries = new Map((await protectedPaths(root, home)).map((entry) => [entry.path, entry]));
    expect(entries.get(join(root, '.git'))).toEqual({
      path: join(root, '.git'),
      exists: true,
      directory: false,
    });
    expect(entries.has(join(gitDir, 'config'))).toBe(true);
    expect(entries.get(join(common, 'hooks'))).toMatchObject({ exists: false, directory: true });
  });

  it('protects the configuration directory Claude Code was moved to', async () => {
    const moved = join(root, '..', 'claude-config');
    vi.stubEnv('CLAUDE_CONFIG_DIR', ` ${moved} `);
    try {
      expect(await protectedPaths(root, home)).toContainEqual({
        path: moved,
        exists: false,
        directory: true,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not protect a home config directory the root lies in', async () => {
    const inside = join(home, '.cogitator', 'workspaces', 'w');
    await mkdir(inside, { recursive: true });
    const paths = (await protectedPaths(inside, home)).map((entry) => entry.path);
    expect(paths).not.toContain(join(home, '.cogitator'));
    expect(paths).toContain(join(home, '.claude'));
  });
});
