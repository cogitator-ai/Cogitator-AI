import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketplaceSource, PluginSource } from '@cogitator-ai/types';
import { mustRun } from '../plugins/install/run';
import {
  fetchPluginSource,
  npmNameProblem,
  resolveTag,
  type FetchContext,
} from '../plugins/install/sources';
import { npmRegistry } from './helpers/npm-registry';

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cog-sources-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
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

/** A folder with one command file, the content of a plugin */
function pluginFolder(...path: string[]): string {
  const dir = join(base, ...path);
  mkdirSync(join(dir, 'commands'), { recursive: true });
  writeFileSync(join(dir, 'commands', 'hello.md'), 'Hello.');
  return dir;
}

const fetched = (source: PluginSource | string, context: Partial<FetchContext> = {}) =>
  fetchPluginSource(source, { staging: mkdtempSync(join(base, 'staging-')), ...context });

const hello = (dir: string) => readFileSync(join(dir, 'commands', 'hello.md'), 'utf8');

describe('a plugin inside its marketplace', () => {
  const market = (source: MarketplaceSource, pluginRoot?: string) => ({
    marketplace: { root: join(base, 'market'), source, ...(pluginRoot && { pluginRoot }) },
  });
  const local = (): MarketplaceSource => ({ source: 'directory', path: join(base, 'market') });

  it('is used in place from a folder, and copied from a cloned one', async () => {
    const dir = pluginFolder('market', 'plugins', 'kit');
    expect(await fetched('./plugins/kit', market(local()))).toMatchObject({
      dir,
      inPlace: true,
      sourceVersion: 'unknown',
      pin: {},
    });
    const github: MarketplaceSource = { source: 'github', repo: 'acme/tools' };
    expect(await fetched('kit', market(github, './plugins'))).toMatchObject({
      dir,
      inPlace: false,
    });
  });

  it('may not lead out of it, by its path or by a link', async () => {
    pluginFolder('market', 'kit');
    pluginFolder('outside');
    pluginFolder('market-beside');
    symlinkSync(join(base, 'outside'), join(base, 'market', 'link'));
    for (const path of ['../outside', '../market-beside', './link', join(base, 'outside')]) {
      await expect(fetched(path, market(local()))).rejects.toThrow(/leaves the marketplace/);
    }
    await expect(fetched('./gone', market(local()))).rejects.toThrow(/is not in the marketplace/);
  });
});

describe('a plugin of a git repository', () => {
  let shared: string;
  let repo: string;
  let commits: string[];

  beforeAll(() => {
    shared = realpathSync(mkdtempSync(join(tmpdir(), 'cog-sources-git-')));
    repo = join(shared, 'repo');
    const kit = join(repo, 'tools', 'kit');
    mkdirSync(join(kit, 'commands'), { recursive: true });
    writeFileSync(join(kit, 'commands', 'hello.md'), 'Hello.');
    mkdirSync(join(shared, 'outside'));
    symlinkSync(shared, join(repo, 'tools', 'out'));
    git(repo, 'init', '--quiet', '--initial-branch=main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'one');
    git(repo, 'tag', 'kit--v1.0.0');
    writeFileSync(join(kit, 'commands', 'hello.md'), 'Hello again.');
    git(repo, 'commit', '--quiet', '-am', 'two');
    for (const tag of ['kit--v1.2.0', 'kit--v2.0.0', 'kit--vnext', 'other--v1.9.0'])
      git(repo, 'tag', tag);
    git(repo, 'tag', '-a', 'kit--v1.3.0', '-m', 'annotated');
    commits = git(repo, 'log', '--format=%H').split('\n');
  });

  afterAll(() => {
    rmSync(shared, { recursive: true, force: true });
  });

  const url = () => `file://${repo}`;
  const subdir = (path: string, extra: { ref?: string; sha?: string } = {}) =>
    fetched({ source: 'git-subdir', url: url(), path, ...extra });

  it('is a folder of it at the pinned commit, whatever the branch holds now', async () => {
    const [last, first] = commits;
    const old = await subdir('tools/kit', { sha: first, ref: 'main' });
    expect(hello(old.dir)).toBe('Hello.');
    expect(old).toMatchObject({ inPlace: false, pin: { commit: first }, source: { sha: first } });
    const now = await subdir('tools/kit');
    expect(hello(now.dir)).toBe('Hello again.');
    expect(now.pin).toEqual({ commit: last });
    expect(now.sourceVersion).not.toBe((await subdir('tools')).sourceVersion);
  });

  it('may not lead out of the clone, and must be there', async () => {
    await expect(subdir('../kit')).rejects.toThrow();
    await expect(subdir('tools/../tools/kit')).rejects.toThrow(/must stay inside the repository/);
    await expect(subdir('tools/out/outside')).rejects.toThrow(/leaves the repository/);
    await expect(subdir('tools/gone')).rejects.toThrow(/has no folder/);
    await expect(subdir('tools/kit', { sha: 'f'.repeat(40) })).rejects.toThrow();
  });

  it('has the highest version its tags give that every range allows', async () => {
    const tagged = (range: string | string[]) => resolveTag(url(), 'kit', range);
    expect(await tagged('^1.0.0')).toEqual({ tag: 'kit--v1.3.0', version: '1.3.0' });
    expect(await tagged(['>=1.0.0', '<1.1.0'])).toEqual({ tag: 'kit--v1.0.0', version: '1.0.0' });
    expect(await tagged('^3.0.0')).toBeUndefined();
  });
});

describe('a plugin of an npm registry', () => {
  const npm = npmRegistry();

  beforeAll(async () => {
    await new Promise<void>((resolve) => npm.server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => npm.server.close(() => resolve()));
  });

  const published = (name: string, dist: Record<string, string | undefined>) => {
    npm.publish(pluginFolder(name), name, '1.0.0', dist);
    return fetched({ source: 'npm', package: name, registry: npm.url() });
  };

  it.each<[string, Record<string, string | undefined>, RegExp]>([
    ['another sha512', { integrity: `sha512-${'A'.repeat(86)}==` }, /does not match/],
    ['another sha1', { integrity: `sha1-${'A'.repeat(27)}=` }, /does not match/],
    ['another shasum', { integrity: undefined, shasum: '0'.repeat(40) }, /does not match/],
    ['no hash at all', { integrity: undefined, shasum: undefined }, /gives no integrity/],
  ])('is refused when the registry gives %s for the tarball', async (_name, dist, message) => {
    await expect(published('mismatch', dist)).rejects.toThrow(message);
  });

  it('is pinned by a sha512 of its own when the registry has only a shasum', async () => {
    expect((await published('only-sum', { integrity: undefined })).pin).toEqual({
      npmVersion: '1.0.0',
      integrity: expect.stringMatching(/^sha512-/),
    });
  });

  it.each(['kit', '@acme/kit', 'a'.repeat(214)])('may be named %s', (name) => {
    expect(npmNameProblem(name)).toBeUndefined();
  });

  it.each([
    '',
    'a'.repeat(215),
    '@acme',
    'acme/kit',
    '@acme/kit/x',
    '@acme/--flag=x y',
    '@a b/kit',
    'foo & whoami & rem',
    '.hidden',
    '_under',
    'x"y',
  ])('may not be named %j', (name) => {
    expect(npmNameProblem(name)).toBeDefined();
  });

  it('may be a tarball link, pinned by its own hash', async () => {
    const link = npm.publish(pluginFolder('linked'), 'linked', '1.4.0');
    const result = await fetched({ source: 'npm', package: link });
    expect(hello(result.dir)).toBe('Hello.');
    expect(result).toMatchObject({ sourceVersion: '1.4.0', pin: { npmVersion: '1.4.0' } });
  });

  it.each([
    ['https://github.com/acme/kit/archive/main.tar.gz', /tarball link on github\.com is refused/],
    ['http://files.example.com/kit.tgz', /over http is refused/],
    ['npm:other@1.0.0', /not an npm: alias/],
    ['../kit', /a folder is not an npm package/],
    ['git+ssh://git@example.com/kit', /a git address is not an npm package/],
  ])('refuses %s without asking for it', async (value, message) => {
    let asked = 0;
    const fetchFn: typeof fetch = async () => {
      asked++;
      return new Response('');
    };
    await expect(fetched({ source: 'npm', package: value }, { fetchFn })).rejects.toThrow(message);
    expect(asked).toBe(0);
  });

  it('may be a link over http to the registry npm is set to, not to a host named like it', async () => {
    vi.stubEnv('npm_config_registry', 'http://npm.corp.test');
    const link = npm.publish(pluginFolder('corp'), 'corp', '1.0.0');
    const bytes = new Uint8Array(await (await fetch(link)).arrayBuffer());
    const from = (host: string, status = 200) =>
      fetched(
        { source: 'npm', package: `http://${host}/corp.tgz` },
        { fetchFn: async () => new Response(bytes, { status }) }
      );
    expect(hello((await from('npm.corp.test')).dir)).toBe('Hello.');
    await expect(from('npm.corp.test', 404)).rejects.toThrow(/HTTP 404/);
    await expect(from('npm.corp.test.evil.test')).rejects.toThrow(/over http is refused/);
  });

  it('may not have a package folder that is a link out of the tarball', async () => {
    const stage = join(base, 'stage');
    mkdirSync(stage);
    symlinkSync(pluginFolder('private'), join(stage, 'package'));
    execFileSync('tar', ['-czf', join(base, 'link.tgz'), '-C', stage, 'package']);
    const bytes = new Uint8Array(readFileSync(join(base, 'link.tgz')));
    await expect(
      fetched(
        { source: 'npm', package: 'https://files.example.com/link.tgz' },
        { fetchFn: async () => new Response(bytes) }
      )
    ).rejects.toThrow(/package folder that leaves it/);
  });

  it('refuses a registry over http that is not this machine', async () => {
    await expect(
      fetched({ source: 'npm', package: 'kit', registry: 'http://npm.example.com' })
    ).rejects.toThrow(/must use https/);
  });
});

describe.skipIf(process.platform === 'win32')('a plugin a command makes', () => {
  const printing = (...lines: string[]) =>
    `printf '%s\\n' ${lines.map((line) => `'${line}'`).join(' ')}`;
  const made = (command: string, mode?: 'copy' | 'link') =>
    fetched(
      { source: 'command', command, ...(mode && { mode }) },
      { acceptCommand: async () => true }
    );

  it('runs only once a person has seen the whole command and agreed', async () => {
    const command = `touch '${join(base, 'ran')}'`;
    const source: PluginSource = { source: 'command', command };
    const seen: string[] = [];
    const refuse = async (shown: string) => {
      seen.push(shown);
      return false;
    };
    await expect(fetched(source)).rejects.toThrow(/was not run/);
    await expect(fetched(source, { acceptCommand: refuse })).rejects.toThrow(/was not run/);
    expect(seen).toEqual([command]);
    expect(existsSync(join(base, 'ran'))).toBe(false);
  });

  it('is copied and pinned by what its files hold, or used in place in link mode', async () => {
    const dir = pluginFolder('made');
    const copied = await made(printing(dir));
    expect(copied).toMatchObject({ dir, inPlace: false });
    const linked = await made(printing(dir), 'link');
    expect(linked).toMatchObject({ dir, inPlace: true });
    renameSync(join(dir, 'commands', 'hello.md'), join(dir, 'commands', 'bye.md'));
    const renamed = await made(printing(dir));
    expect(renamed.pin).not.toEqual(copied.pin);
    writeFileSync(join(dir, 'commands', 'bye.md'), 'Changed.');
    expect((await made(printing(dir))).pin).not.toEqual(renamed.pin);
    expect((await made(printing(dir), 'link')).pin).toEqual(linked.pin);
  });

  it('must be one folder with something of a plugin, away from where the host works', async () => {
    const dir = pluginFolder('made');
    mkdirSync(join(base, 'empty'));
    for (const [command, message] of [
      [`${printing(dir)}; exit 3`, /exited with code 3/],
      [printing(dir, dir), /must print exactly one line/],
      ['true', /must print exactly one line/],
      [printing('made'), /the absolute path/],
      [printing(join(base, 'gone')), /does not exist/],
      [printing(join(base, 'empty')), /holds no plugin content/],
      [printing(process.cwd()), /the working directory or a folder above it/],
      [printing(dirname(process.cwd())), /the working directory or a folder above it/],
    ] as const) {
      await expect(made(command), command).rejects.toThrow(message);
    }
  });
});

describe.skipIf(process.platform === 'win32')('the programs an install starts', () => {
  const node = (code: string, signal?: AbortSignal) =>
    mustRun(process.execPath, ['-e', code], { ...(signal && { signal }) });

  it('fail with the end of what they printed as an error, or with why they did not start', async () => {
    await expect(
      node(`console.error('one\\ntwo\\nthree\\nfour'); process.exit(2)`)
    ).rejects.toThrow(/failed: two three four$/);
    await expect(node(`console.log('only this'); process.exit(2)`)).rejects.toThrow(
      /failed: only this$/
    );
    await expect(mustRun('cogitator-no-such-program', [])).rejects.toThrow(
      /is not installed or not on PATH/
    );
  });

  it('stop with the signal of the install', async () => {
    const controller = new AbortController();
    const running = node('setInterval(() => {}, 1000)', controller.signal);
    controller.abort();
    await expect(running).rejects.toThrow(/was stopped/);
    await expect(node('0', controller.signal)).rejects.toThrow(/was stopped/);
  });
});
