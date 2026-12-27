import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ErrorCode, type MarketplaceSource } from '@cogitator-ai/types';
import {
  checkGitUrl,
  cloneAt,
  copyPluginFolder,
  fetchMarketplace,
  gitUrlOf,
  marketplaceSourceOf,
  parseMarketplace,
} from '../plugins/install/marketplace';

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cog-marketplace-')));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      ...[
        'user.email=test@example.com',
        'user.name=Test',
        'commit.gpgsign=false',
        'tag.gpgsign=false',
      ].flatMap((setting) => ['-c', setting]),
      ...args,
    ],
    { cwd, encoding: 'utf8' }
  ).trim();

const manifest = (name: string, plugins: unknown[] = []) =>
  JSON.stringify({ name, owner: { name: 'Team' }, plugins });

describe('where a marketplace is', () => {
  it.each<[string, MarketplaceSource]>([
    ['acme/tools', { source: 'github', repo: 'acme/tools' }],
    ['acme/tools#v2', { source: 'github', repo: 'acme/tools', ref: 'v2' }],
    ['  acme/tools@v2 ', { source: 'github', repo: 'acme/tools', ref: 'v2' }],
    [
      'git@gitlab.com:acme/tools.git#main',
      { source: 'git', url: 'git@gitlab.com:acme/tools.git', ref: 'main' },
    ],
    ['https://example.com/repo.git', { source: 'git', url: 'https://example.com/repo.git' }],
    [
      'https://example.com/repo.git#dev',
      { source: 'git', url: 'https://example.com/repo.git', ref: 'dev' },
    ],
    [
      'https://dev.azure.com/acme/_git/tools',
      { source: 'git', url: 'https://dev.azure.com/acme/_git/tools' },
    ],
    ['https://github.com/acme/tools/', { source: 'git', url: 'https://github.com/acme/tools.git' }],
    [
      'https://gitlab.com/acme/tools#v1',
      { source: 'git', url: 'https://gitlab.com/acme/tools.git', ref: 'v1' },
    ],
    ['https://github.com/acme', { source: 'url', url: 'https://github.com/acme' }],
    [
      'https://example.com/marketplace.json',
      { source: 'url', url: 'https://example.com/marketplace.json' },
    ],
    ['file:///srv/tools#v1', { source: 'git', url: 'file:///srv/tools', ref: 'v1' }],
    ['./market', { source: 'directory', path: '/work/market' }],
    ['../market', { source: 'directory', path: '/market' }],
  ])('reads %j as claude plugin marketplace add does', (input, expected) => {
    expect(marketplaceSourceOf(input, '/work')).toEqual(expected);
  });

  it('tells a local file from a folder', () => {
    writeFileSync(join(base, 'marketplace.json'), '{}');
    expect(marketplaceSourceOf('./marketplace.json', base)).toEqual({
      source: 'file',
      path: join(base, 'marketplace.json'),
    });
  });

  it.each(['not a source', 'acme', '', 'ftp://example.com/x'])('refuses %j', (input) => {
    expect(() => marketplaceSourceOf(input)).toThrow(/Invalid marketplace source format/);
  });
});

describe('git addresses', () => {
  it.each([
    'https://example.com/x.git',
    'ssh://git@example.com/x.git',
    'git@example.com:team/x.git',
    'file:///srv/x',
    'http://localhost:3000/x.git',
    'http://127.0.0.1/x.git',
    gitUrlOf({ source: 'github', repo: 'acme/tools' }),
  ])('takes %s', (url) => {
    expect(() => checkGitUrl(url)).not.toThrow();
  });

  it.each([
    ['-oProxyCommand=touch@x:y', /read as an option of git/],
    ['--upload-pack=touch', /read as an option of git/],
    ['http://example.com/x.git', /http only to this machine/],
    ['git://example.com/x.git', /http only to this machine/],
    ['ext::sh -c touch', /http only to this machine/],
    ['team/x', /is not a git URL/],
  ])('refuses %s', async (url, message) => {
    expect(() => checkGitUrl(url)).toThrow(message);
    await expect(cloneAt(url, join(base, 'clone'))).rejects.toThrow(message);
    expect(existsSync(join(base, 'clone'))).toBe(false);
  });
});

describe('a marketplace file', () => {
  const read = (text: string, source: MarketplaceSource = { source: 'directory', path: '/m' }) =>
    parseMarketplace(text, 'm.json', source);

  it('leaves out each plugin entry it cannot use and says why', () => {
    const { manifest: found, diagnostics } = read(
      manifest('mine', [
        { name: 'ok', source: './ok' },
        { name: 'no-prefix', source: 'plugins/x' },
        { name: 'escapes', source: './../x' },
        { name: 'ok', source: './again' },
        { name: 'bad name', source: './x' },
        { name: '.hidden', source: './x' },
        { name: 'Loud', source: '.' },
        { name: 'none' },
      ])
    );
    expect(found.plugins.map((entry) => entry.name)).toEqual(['ok', 'Loud']);
    expect(diagnostics.map((entry) => `${entry.level}: ${entry.message}`)).toEqual([
      'error: plugins.1.source: Invalid string: must start with "./"',
      'error: plugins[2].source: Path contains "..": ./../x',
      'error: Duplicate plugin name "ok" found in marketplace',
      'error: plugins[4]: the plugin name "bad name" holds spaces, use kebab-case',
      expect.stringMatching(/^error: plugins\[5\]: the plugin name "\.hidden"/),
      'warning: plugins[6]: the plugin name "Loud" is not kebab-case',
      expect.stringMatching(/^error: plugins\[7\]:/),
    ]);
  });

  it('takes a bare folder name only with a pluginRoot to look in', () => {
    const bare = { name: 'mine', owner: { name: 'Me' }, plugins: [{ name: 'kit', source: 'kit' }] };
    expect(read(JSON.stringify(bare)).manifest.plugins).toEqual([]);
    const rooted = { ...bare, metadata: { pluginRoot: './plugins' } };
    expect(read(JSON.stringify(rooted)).manifest.plugins).toMatchObject(bare.plugins);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a short commit', { source: 'github', repo: 'a/b', sha: 'abc123' }],
    ['a repository that is a path', { source: 'github', repo: '../b/c' }],
    ['a short digest', { source: 'archive', url: 'https://x.test/a.zip', sha256: 'abc' }],
    ['a package that climbs', { source: 'npm', package: '../x' }],
    ['a command with a control character', { source: 'command', command: 'echo\u001b[2K x' }],
    ['a command pushed out of sight', { source: 'command', command: 'echo /x     ; other' }],
    ['a command too long to read', { source: 'command', command: 'x'.repeat(501) }],
    ['a kind nobody knows', { source: 'floppy' }],
  ])('refuses an entry with %s', (_name, source) => {
    const { manifest: found, diagnostics } = read(manifest('mine', [{ name: 'x', source }]));
    expect(found.plugins).toEqual([]);
    expect(diagnostics).toMatchObject([{ level: 'error' }]);
  });

  const official = 'claude-plugins-official';

  it.each<MarketplaceSource>([
    { source: 'github', repo: 'anthropics/tools' },
    { source: 'git', url: 'https://github.com/anthropics/tools' },
    { source: 'git', url: 'git@github.com:anthropics/tools' },
  ])('takes an official name from %j', (source) => {
    expect(read(manifest(official), source).manifest.name).toBe(official);
  });

  it.each<MarketplaceSource>([
    { source: 'github', repo: 'someone/fake' },
    { source: 'git', url: 'https://evil.test/github.com/anthropics/tools' },
    { source: 'url', url: 'https://github.com/anthropics/tools' },
    { source: 'directory', path: '/anthropics/tools' },
  ])('refuses an official name, however it is written, from %j', (source) => {
    for (const name of [official, 'Claude.Plugins--Official']) {
      expect(() => read(manifest(name), source)).toThrow(/impersonates an official/);
    }
  });

  it.each([
    ['{ "name": ', /is not valid JSON/],
    ['{"name": "x", "plugins": []}', /m\.json: /],
    [manifest('npm'), /reserved/],
    [manifest('../up'), /the marketplace name/],
    [manifest(''), /must have a name/],
  ])('fails on %s', (text, message) => {
    expect(() => read(text)).toThrow(message);
  });

  it('warns about one with no plugins', () => {
    expect(read(manifest('mine')).diagnostics).toMatchObject([{ level: 'warning' }]);
  });
});

describe('fetching a marketplace', () => {
  const root = () => join(base, 'plugins');
  const url: MarketplaceSource = {
    source: 'url',
    url: 'https://example.com/marketplace.json',
    headers: { Authorization: 'Bearer k' },
  };
  const web = (body: string, seen: (string | null)[] = []): typeof fetch => {
    return async (_input, init) => {
      seen.push(new Headers(init?.headers).get('authorization'));
      return new Response(body);
    };
  };

  it('keeps the file of a URL, asked for with its headers', async () => {
    const seen: (string | null)[] = [];
    const fetched = await fetchMarketplace(url, root(), {
      fetchFn: web(manifest('remote'), seen),
    });
    expect(seen).toEqual(['Bearer k']);
    expect(fetched.root).toBe(join(root(), 'marketplaces', 'remote'));
    expect(readFileSync(fetched.file, 'utf8')).toBe(manifest('remote'));
    expect(readdirSync(join(root(), 'marketplaces'))).toEqual(['remote']);
  });

  it.each([
    ['is broken', '{'],
    ['is refused', manifest('remote', [{ name: 'new', source: './new' }])],
  ])('keeps the files it had when a new one %s', async (_name, body) => {
    const { file } = await fetchMarketplace(url, root(), { fetchFn: web(manifest('remote')) });
    const again = fetchMarketplace(url, root(), {
      fetchFn: web(body),
      accept: () => {
        throw new Error('not this one');
      },
    });
    await expect(again).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(manifest('remote'));
    expect(readdirSync(join(root(), 'marketplaces'))).toEqual(['remote']);
  });

  it('reads a file or a folder of this machine in place', async () => {
    const folder = join(base, 'local');
    const file = join(folder, '.claude-plugin', 'marketplace.json');
    mkdirSync(join(folder, '.claude-plugin'), { recursive: true });
    writeFileSync(file, manifest('local'));
    for (const source of [
      { source: 'directory' as const, path: folder },
      { source: 'file' as const, path: file },
    ]) {
      expect(await fetchMarketplace(source, root())).toMatchObject({ root: folder, file });
    }
    expect(existsSync(root())).toBe(false);
    await expect(
      fetchMarketplace({ source: 'directory', path: join(base, 'gone') }, root())
    ).rejects.toMatchObject({ code: ErrorCode.PLUGIN_INSTALL_FAILED });
  });

  it('clones a repository at a ref, and takes no file from outside it', async () => {
    const repo = join(base, 'repo');
    mkdirSync(join(repo, 'deep'), { recursive: true });
    writeFileSync(join(repo, 'deep', 'market.json'), manifest('first'));
    git(repo, 'init', '--quiet', '--initial-branch=main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'one');
    const commit = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'tag', 'v1');
    writeFileSync(join(repo, 'deep', 'market.json'), manifest('second'));
    git(repo, 'commit', '--quiet', '-am', 'two');
    const source = (path?: string): MarketplaceSource => ({
      source: 'git',
      url: `file://${repo}`,
      ref: 'v1',
      ...(path !== undefined && { path }),
    });
    const fetched = await fetchMarketplace(source('deep/market.json'), root());
    expect(fetched).toMatchObject({ commit, read: { manifest: { name: 'first' } } });
    expect(fetched.file).toBe(join(root(), 'marketplaces', 'first', 'deep', 'market.json'));
    for (const path of ['../outside.json', join(base, 'outside.json')]) {
      await expect(fetchMarketplace(source(path), root())).rejects.toThrow(/must stay inside/);
    }
    await expect(fetchMarketplace(source(), root())).rejects.toThrow(/The repository has no/);
    expect(readdirSync(join(root(), 'marketplaces'))).toEqual(['first']);
  });
});

describe('copying a plugin into place', () => {
  it('leaves out its .git and the links that lead outside, and replaces what was there', async () => {
    const from = join(base, 'from');
    const to = join(base, 'cache', 'to');
    mkdirSync(join(from, '.git'), { recursive: true });
    mkdirSync(join(from, 'inner', '.git'), { recursive: true });
    mkdirSync(to, { recursive: true });
    writeFileSync(join(to, 'old.md'), 'old');
    writeFileSync(join(base, 'private.txt'), 'private');
    writeFileSync(join(from, 'a.md'), 'a');
    writeFileSync(join(from, '.gitignore'), 'x');
    symlinkSync('a.md', join(from, 'near.md'));
    symlinkSync('../private.txt', join(from, 'far.txt'));
    symlinkSync(base, join(from, 'up'));
    symlinkSync('nothing', join(from, 'dangling'));
    await copyPluginFolder(from, to);
    expect(readdirSync(to).sort()).toEqual(['.gitignore', 'a.md', 'inner', 'near.md']);
    expect(readdirSync(join(to, 'inner'))).toEqual([]);
    expect(lstatSync(join(to, 'near.md')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(to, 'near.md'), 'utf8')).toBe('a');
  });
});
