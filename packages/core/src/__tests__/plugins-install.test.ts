import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@cogitator-ai/types';
import {
  experimental_PluginInstaller,
  type PluginInstallQuestion,
} from '../plugins/install/installer';
import { experimental_PluginHost } from '../plugins/host';
import { experimental_memorySecretStore } from '../plugins/secrets';
import { npmInvocation, runTool } from '../plugins/install/run';
import { pluginDataDir, readInstalledPlugins } from '../plugins/store';
import { npmRegistry } from './helpers/npm-registry';
import { zipOfFiles } from './helpers/plugin-zip';

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=Test',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' }
  ).trim();

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function gitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--quiet', '--initial-branch=main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'initial');
  return git(dir, 'rev-parse', 'HEAD');
}

function plugin(dir: string, name: string, extra: Record<string, unknown> = {}): void {
  writeJson(join(dir, '.claude-plugin', 'plugin.json'), {
    name,
    description: `The ${name} plugin`,
    ...extra,
  });
  mkdirSync(join(dir, 'commands'), { recursive: true });
  writeFileSync(join(dir, 'commands', 'hello.md'), `Say hello from ${name}.\n`);
}

describe('plugin installer', () => {
  let base: string;
  let root: string;
  let home: string;
  let project: string;
  let questions: PluginInstallQuestion[];
  const secrets = experimental_memorySecretStore();
  const npm = npmRegistry();

  beforeAll(async () => {
    await new Promise<void>((resolve) => npm.server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => npm.server.close(() => resolve()));
  });

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'cog-install-'));
    root = join(base, 'plugins');
    home = join(base, 'home');
    project = join(base, 'project');
    mkdirSync(project, { recursive: true });
    questions = [];
    vi.stubEnv('npm_config_cache', join(base, 'npm-cache'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  const installer = (answer = true) =>
    new experimental_PluginInstaller({
      root,
      projectRoot: project,
      userDirs: [home],
      secrets,
      confirm: async (question) => {
        questions.push(question);
        return answer;
      },
    });

  const settings = () =>
    JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8')) as Record<string, unknown>;

  it('installs from a git marketplace with a relative source and pins the marketplace commit', async () => {
    const repo = join(base, 'market');
    plugin(join(repo, 'plugins', 'greeter'), 'greeter', { version: '1.0.0' });
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name: 'team-tools',
      owner: { name: 'Team' },
      plugins: [{ name: 'greeter', source: './plugins/greeter', description: 'Greets' }],
    });
    const commit = gitRepo(repo);
    const tools = installer();
    const added = await tools.addMarketplace(`file://${repo}`);
    expect(added.marketplace).toMatchObject({ name: 'team-tools', commit });
    const result = await tools.install('greeter@team-tools');
    expect(result).toMatchObject({
      id: 'greeter@team-tools',
      version: '1.0.0',
      alreadyInstalled: false,
    });
    expect(result.installPath).toBe(join(root, 'cache', 'team-tools', 'greeter', '1.0.0'));
    expect(existsSync(join(result.installPath, 'commands', 'hello.md'))).toBe(true);
    expect(existsSync(join(result.installPath, '.git'))).toBe(false);
    expect(settings()).toMatchObject({ enabledPlugins: { 'greeter@team-tools': true } });
    const host = new experimental_PluginHost({
      root: project,
      settings: { userDirs: [home], layers: ['user'] },
      config: { installed: { root } },
    });
    await host.load();
    expect((await readInstalledPlugins(root)).records[0]?.pin).toEqual({ commit });
    expect(host.get('greeter@team-tools')).toMatchObject({ status: 'active', origin: 'installed' });
    expect(host.snapshot().commands.map((command) => command.name)).toEqual(['greeter:hello']);
    await host.dispose();
  });

  it('installs straight from a git repository at a pinned commit and keeps it on update until asked', async () => {
    const repo = join(base, 'direct');
    plugin(repo, 'direct-tool');
    const first = gitRepo(repo);
    writeFileSync(join(repo, 'commands', 'hello.md'), 'A newer hello.\n');
    git(repo, 'commit', '--quiet', '-am', 'second');
    const second = git(repo, 'rev-parse', 'HEAD');
    const tools = installer();
    const result = await tools.install(`git+file://${repo}#${first}`);
    expect(result).toMatchObject({ id: 'direct-tool@git', version: first.slice(0, 12) });
    const [record] = (await readInstalledPlugins(root)).records;
    expect(record?.pin).toEqual({ commit: first });
    expect(record?.source).toMatchObject({ source: 'url', sha: first });
    expect(readFileSync(join(result.installPath, 'commands', 'hello.md'), 'utf8')).toBe(
      'Say hello from direct-tool.\n'
    );
    const same = await tools.update('direct-tool@git');
    expect(same[0]).toMatchObject({ updated: false, from: first.slice(0, 12) });
    expect(second).not.toBe(first);
  });

  it('installs from an npm registry with a pinned version and integrity, without install scripts', async () => {
    const source = join(base, 'npm-plugin');
    plugin(source, 'npm-tool', { version: '1.4.0' });
    npm.publish(source, 'npm-tool', '1.4.0');
    npm.publish(source, 'npm-tool', '1.5.0');
    const repo = join(base, 'npm-market');
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name: 'npm-market',
      owner: { name: 'Team' },
      plugins: [
        {
          name: 'npm-tool',
          source: { source: 'npm', package: 'npm-tool', version: '~1.4.0', registry: npm.url() },
        },
      ],
    });
    const tools = installer();
    await tools.addMarketplace(repo);
    const result = await tools.install('npm-tool@npm-market');
    expect(result.version).toBe('1.4.0');
    const [record] = (await readInstalledPlugins(root)).records;
    expect(record?.pin.npmVersion).toBe('1.4.0');
    expect(record?.pin.integrity).toMatch(/^sha512-/);
    expect(existsSync(join(result.installPath, 'commands', 'hello.md'))).toBe(true);
  });

  it('refuses an npm source that is a git address or a folder', async () => {
    const repo = join(base, 'bad-market');
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name: 'bad-market',
      owner: { name: 'Team' },
      plugins: [
        { name: 'from-git', source: { source: 'npm', package: 'git+https://example.com/x.git' } },
        { name: 'from-folder', source: { source: 'npm', package: 'file:vendor/x' } },
        { name: 'escaping', source: { source: 'npm', package: '../x' } },
      ],
    });
    const tools = installer();
    await tools.addMarketplace(repo);
    await expect(tools.install('from-git@bad-market')).rejects.toThrow(
      /a git address is not an npm package/
    );
    await expect(tools.install('from-folder@bad-market')).rejects.toThrow(
      /a folder is not an npm package/
    );
    await expect(tools.install('escaping@bad-market')).rejects.toThrow(/has no plugin escaping/);
  });

  it('asks for the permissions a plugin wants, records them, and refuses without consent', async () => {
    const repo = join(base, 'perm-market');
    const dir = join(repo, 'plugins', 'guarded');
    plugin(dir, 'guarded', { version: '1.0.0' });
    writeJson(join(dir, '.cogitator-plugin', 'plugin.json'), {
      permissions: { allow: ['Read(./docs/**)'], deny: ['Read(./docs/secret.md)'] },
    });
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name: 'perm-market',
      owner: { name: 'Team' },
      plugins: [{ name: 'guarded', source: './plugins/guarded' }],
    });
    const refused = installer(false);
    await refused.addMarketplace(repo);
    await expect(refused.install('guarded@perm-market')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_PERMISSION_DENIED,
    });
    expect(questions).toEqual([
      {
        kind: 'permissions',
        plugin: 'guarded@perm-market',
        allow: ['Read(./docs/**)'],
        deny: ['Read(./docs/secret.md)'],
        update: false,
      },
    ]);
    const granted = installer(true);
    await granted.install('guarded@perm-market');
    const [record] = (await readInstalledPlugins(root)).records;
    expect(record?.grantedPermissions).toEqual({
      allow: ['Read(./docs/**)'],
      deny: ['Read(./docs/secret.md)'],
    });
    expect(record?.installPath).toBe(realpathSync(join(repo, 'plugins', 'guarded')));
  });

  it('installs a dependency at the highest tag its range allows', async () => {
    const lib = join(base, 'vault');
    plugin(lib, 'secrets-vault', { version: '2.1.0' });
    gitRepo(lib);
    git(lib, 'tag', 'secrets-vault--v2.1.0');
    writeJson(join(lib, '.claude-plugin', 'plugin.json'), {
      name: 'secrets-vault',
      version: '2.1.3',
    });
    git(lib, 'commit', '--quiet', '-am', 'patch');
    git(lib, 'tag', 'secrets-vault--v2.1.3');
    writeJson(join(lib, '.claude-plugin', 'plugin.json'), {
      name: 'secrets-vault',
      version: '2.2.0',
    });
    git(lib, 'commit', '--quiet', '-am', 'minor');
    git(lib, 'tag', 'secrets-vault--v2.2.0');
    const repo = join(base, 'dep-market');
    plugin(join(repo, 'plugins', 'deploy-kit'), 'deploy-kit', {
      version: '3.1.0',
      dependencies: [{ name: 'secrets-vault', version: '~2.1.0' }],
    });
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name: 'dep-market',
      owner: { name: 'Team' },
      plugins: [
        { name: 'deploy-kit', source: './plugins/deploy-kit' },
        { name: 'secrets-vault', source: { source: 'url', url: `file://${lib}` } },
      ],
    });
    const tools = installer();
    await tools.addMarketplace(repo);
    const result = await tools.install('deploy-kit@dep-market');
    expect(
      result.installed.map((record) => [record.id, record.version, record.dependency === true])
    ).toEqual([
      ['deploy-kit@dep-market', '3.1.0', false],
      ['secrets-vault@dep-market', '2.1.3', true],
    ]);
    expect(settings()).toEqual({ enabledPlugins: { 'deploy-kit@dep-market': true } });
    await expect(tools.uninstall('secrets-vault@dep-market')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_DEPENDENCY_UNMET,
    });
    const removed = await tools.uninstall('deploy-kit@dep-market', { prune: true });
    expect(removed.removed).toEqual(['deploy-kit@dep-market', 'secrets-vault@dep-market']);
    expect((await readInstalledPlugins(root)).records).toEqual([]);
  });

  it('installs an archive over https checked against its sha256 pin', async () => {
    const zip = zipOfFiles({
      'formatter/.claude-plugin/plugin.json': JSON.stringify({
        name: 'formatter',
        version: '2.0.0',
      }),
      'formatter/commands/format.md': 'Format the file.\n',
    });
    const digest = createHash('sha256').update(zip).digest('hex');
    const repo = join(base, 'zip-market');
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name: 'zip-market',
      owner: { name: 'Team' },
      plugins: [
        {
          name: 'formatter',
          source: {
            source: 'archive',
            url: 'https://artifacts.example.com/formatter.zip',
            sha256: digest,
          },
        },
        {
          name: 'tampered',
          source: {
            source: 'archive',
            url: 'https://artifacts.example.com/formatter.zip',
            sha256: '0'.repeat(64),
          },
        },
      ],
    });
    const tools = new experimental_PluginInstaller({
      root,
      projectRoot: project,
      userDirs: [home],
      secrets,
      fetchFn: async () => new Response(new Uint8Array(zip)),
    });
    await tools.addMarketplace(repo);
    const result = await tools.install('formatter@zip-market');
    expect(result.version).toBe('2.0.0');
    expect(readFileSync(join(result.installPath, 'commands', 'format.md'), 'utf8')).toBe(
      'Format the file.\n'
    );
    await expect(tools.install('tampered@zip-market')).rejects.toThrow(
      /does not match its sha256 pin/
    );
  });

  it('installs an archive of a plugin without a manifest with its commands', async () => {
    const zip = zipOfFiles({ 'commands/hello.md': 'Say hello.\n' });
    const repo = join(base, 'bare-zip-market');
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name: 'bare-zip-market',
      owner: { name: 'Team' },
      plugins: [
        {
          name: 'greeter',
          source: {
            source: 'archive',
            url: 'https://artifacts.example.com/greeter.zip',
            sha256: createHash('sha256').update(zip).digest('hex'),
          },
        },
      ],
    });
    const tools = new experimental_PluginInstaller({
      root,
      projectRoot: project,
      userDirs: [home],
      secrets,
      fetchFn: async () => new Response(new Uint8Array(zip)),
    });
    await tools.addMarketplace(repo);
    const result = await tools.install('greeter@bare-zip-market');
    expect(readFileSync(join(result.installPath, 'commands', 'hello.md'), 'utf8')).toBe(
      'Say hello.\n'
    );
  });

  it('saves options to the user settings and secrets to the store, and removes both on uninstall', async () => {
    const repo = join(base, 'opt-market');
    plugin(join(repo, 'p'), 'configured', {
      userConfig: {
        endpoint: { type: 'string', title: 'Endpoint', description: 'Where' },
        token: { type: 'string', title: 'Token', description: 'Secret', sensitive: true },
      },
    });
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name: 'opt-market',
      owner: { name: 'T' },
      plugins: [{ name: 'configured', source: './p' }],
    });
    const tools = installer();
    await tools.addMarketplace(repo);
    const result = await tools.install('configured@opt-market', {
      options: { endpoint: 'https://x.example' },
    });
    expect(result.notes).toEqual([
      'userConfig options not yet set: token (cogitator plugin configure configured@opt-market)',
    ]);
    await tools.configure('configured@opt-market', { secrets: { token: 't-1' } });
    expect(settings()).toMatchObject({
      pluginConfigs: { 'configured@opt-market': { options: { endpoint: 'https://x.example' } } },
    });
    expect(await secrets.get('cogitator-plugin:configured@opt-market', 'token')).toBe('t-1');
    await expect(
      tools.configure('configured@opt-market', { options: { token: 'plain' } })
    ).rejects.toThrow(/is sensitive/);
    await tools.uninstall('configured@opt-market');
    expect(await secrets.get('cogitator-plugin:configured@opt-market', 'token')).toBeUndefined();
    expect(settings()).toEqual({});
  });

  const folderMarket = (
    name: string,
    plugins: { name: string; extra?: Record<string, unknown> }[],
    folder = name
  ) => {
    const repo = join(base, folder);
    for (const entry of plugins) plugin(join(repo, 'plugins', entry.name), entry.name, entry.extra);
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name,
      owner: { name: 'Team' },
      plugins: plugins.map((entry) => ({ name: entry.name, source: `./plugins/${entry.name}` })),
    });
    return repo;
  };

  const gitMarket = (...args: Parameters<typeof folderMarket>) => {
    const repo = folderMarket(...args);
    gitRepo(repo);
    return repo;
  };

  it('refuses a version that would put the plugin outside its own folder', async () => {
    const repo = gitMarket('dots', [
      { name: 'good', extra: { version: '1.0.0' } },
      { name: 'evil', extra: { version: '..' } },
    ]);
    const tools = installer();
    await tools.addMarketplace(`file://${repo}`);
    const good = await tools.install('good@dots');
    await expect(tools.install('evil@dots')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_INVALID,
    });
    expect(existsSync(join(good.installPath, 'commands', 'hello.md'))).toBe(true);
    expect((await readInstalledPlugins(root)).records.map((record) => record.id)).toEqual([
      'good@dots',
    ]);
  });

  it('checks options before writing anything, and gives a dependency none of them', async () => {
    const repo = folderMarket('opts', [
      {
        name: 'app',
        extra: {
          version: '1.0.0',
          dependencies: ['lib'],
          userConfig: {
            endpoint: { type: 'string', title: 'Endpoint', description: 'Where' },
            token: { type: 'string', title: 'Token', description: 'Secret', sensitive: true },
          },
        },
      },
      {
        name: 'lib',
        extra: {
          version: '1.0.0',
          userConfig: {
            token: { type: 'string', title: 'Token', description: 'Secret', sensitive: true },
          },
        },
      },
    ]);
    const tools = installer();
    await tools.addMarketplace(repo);
    await expect(tools.install('app@opts', { options: { nope: 'x' } })).rejects.toThrow(
      /declares no option nope/
    );
    expect((await readInstalledPlugins(root)).records).toEqual([]);
    expect(existsSync(join(home, 'settings.json'))).toBe(false);
    const result = await tools.install('app@opts', {
      options: { endpoint: 'https://x.example' },
      secrets: { token: 'app-token' },
    });
    expect(result.installed.map((record) => record.id)).toEqual(['app@opts', 'lib@opts']);
    expect(await secrets.get('cogitator-plugin:app@opts', 'token')).toBe('app-token');
    expect(await secrets.get('cogitator-plugin:lib@opts', 'token')).toBeUndefined();
    expect(settings()).toMatchObject({
      pluginConfigs: { 'app@opts': { options: { endpoint: 'https://x.example' } } },
    });
  });

  it('configures a plugin named without its marketplace under its full id, refusing an ambiguous name', async () => {
    const options = {
      userConfig: { endpoint: { type: 'string', title: 'Endpoint', description: 'Where' } },
    };
    const first = folderMarket('one', [{ name: 'tool', extra: { version: '1.0.0', ...options } }]);
    const tools = installer();
    await tools.addMarketplace(first);
    await tools.install('tool@one');
    await tools.configure('tool', { options: { endpoint: 'https://one.example' } });
    expect(settings()).toMatchObject({
      pluginConfigs: { 'tool@one': { options: { endpoint: 'https://one.example' } } },
    });
    expect(Object.keys(settings().pluginConfigs as object)).toEqual(['tool@one']);
    const second = folderMarket('two', [{ name: 'tool', extra: { version: '1.0.0', ...options } }]);
    await tools.addMarketplace(second);
    await tools.install('tool@two');
    await expect(tools.configure('tool', { options: { endpoint: 'x' } })).rejects.toThrow(
      /installed from several marketplaces/
    );
  });

  it('keeps the files of an added marketplace when another source has its name', async () => {
    const first = gitMarket('team', [{ name: 'alpha', extra: { version: '1.0.0' } }], 'team-a');
    const second = gitMarket('team', [{ name: 'beta', extra: { version: '1.0.0' } }], 'team-b');
    const tools = installer();
    await tools.addMarketplace(`file://${first}`);
    await expect(tools.addMarketplace(`file://${second}`)).rejects.toThrow(/already added from/);
    const read = await tools.readMarketplace('team');
    expect(read.manifest.plugins.map((entry) => entry.name)).toEqual(['alpha']);
  });

  it('installs the dependencies a new version adds, and keeps a dependency within its range on update', async () => {
    const lib = join(base, 'vault');
    plugin(lib, 'vault', { version: '1.1.0' });
    gitRepo(lib);
    git(lib, 'tag', 'vault--v1.1.0');
    writeJson(join(lib, '.claude-plugin', 'plugin.json'), { name: 'vault', version: '2.0.0' });
    git(lib, 'commit', '--quiet', '-am', 'major');
    git(lib, 'tag', 'vault--v2.0.0');
    const repo = join(base, 'grow');
    plugin(join(repo, 'plugins', 'app'), 'app', { version: '1.0.0' });
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name: 'grow',
      owner: { name: 'Team' },
      plugins: [
        { name: 'app', source: './plugins/app' },
        { name: 'vault', source: { source: 'url', url: `file://${lib}` } },
      ],
    });
    const tools = installer();
    await tools.addMarketplace(repo);
    await tools.install('app@grow');
    writeJson(join(repo, 'plugins', 'app', '.claude-plugin', 'plugin.json'), {
      name: 'app',
      version: '2.0.0',
      dependencies: [{ name: 'vault', version: '^1.0.0' }],
    });
    const [updated] = await tools.update('app@grow');
    expect(updated).toMatchObject({ updated: true, to: '2.0.0' });
    expect(updated?.notes).toContain('installed the dependency vault@grow');
    const versions = () =>
      readInstalledPlugins(root).then(({ records }) =>
        Object.fromEntries(records.map((record) => [record.id, record.version]))
      );
    expect(await versions()).toEqual({ 'app@grow': '2.0.0', 'vault@grow': '1.1.0' });
    const [vault] = await tools.update('vault@grow');
    expect(vault).toMatchObject({ updated: false, to: '1.1.0' });
    expect(await versions()).toEqual({ 'app@grow': '2.0.0', 'vault@grow': '1.1.0' });
  });

  it('enables and disables in the settings file that decides, and says when another one overrides', async () => {
    const repo = folderMarket('scoped', [{ name: 'tool', extra: { version: '1.0.0' } }]);
    const tools = installer();
    await tools.addMarketplace(repo);
    await tools.install('tool@scoped');
    writeJson(join(project, '.cogitator', 'settings.json'), {
      enabledPlugins: { 'tool@scoped': true },
    });
    const off = await tools.setEnabled('tool@scoped', false);
    expect(off).toMatchObject({ scope: 'project' });
    expect(off.overriddenBy).toBeUndefined();
    expect(
      JSON.parse(readFileSync(join(project, '.cogitator', 'settings.json'), 'utf8'))
    ).toMatchObject({ enabledPlugins: { 'tool@scoped': false } });
    const user = await tools.setEnabled('tool@scoped', true, 'user');
    expect(user).toMatchObject({ scope: 'user', overriddenBy: 'project' });
  });

  it('updates an installed dependency to the range a new plugin needs, or refuses before writing', async () => {
    const lib = join(base, 'lib');
    plugin(lib, 'lib', { version: '1.0.0' });
    gitRepo(lib);
    git(lib, 'tag', 'lib--v1.0.0');
    writeJson(join(lib, '.claude-plugin', 'plugin.json'), { name: 'lib', version: '2.1.0' });
    git(lib, 'commit', '--quiet', '-am', 'two');
    git(lib, 'tag', 'lib--v2.1.0');
    const repo = join(base, 'deps');
    plugin(join(repo, 'plugins', 'old-app'), 'old-app', {
      version: '1.0.0',
      dependencies: [{ name: 'lib', version: '^1.0.0' }],
    });
    plugin(join(repo, 'plugins', 'new-app'), 'new-app', {
      version: '1.0.0',
      dependencies: [{ name: 'lib', version: '^2.0.0' }],
    });
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name: 'deps',
      owner: { name: 'Team' },
      plugins: [
        { name: 'old-app', source: './plugins/old-app' },
        { name: 'new-app', source: './plugins/new-app' },
        { name: 'lib', source: { source: 'url', url: `file://${lib}` } },
      ],
    });
    const tools = installer();
    await tools.addMarketplace(repo);
    await tools.install('old-app@deps');
    const versions = () =>
      readInstalledPlugins(root).then(({ records }) =>
        Object.fromEntries(records.map((record) => [record.id, record.version]))
      );
    expect(await versions()).toEqual({ 'old-app@deps': '1.0.0', 'lib@deps': '1.0.0' });
    await expect(tools.install('new-app@deps')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_DEPENDENCY_UNMET,
    });
    expect(await versions()).toEqual({ 'old-app@deps': '1.0.0', 'lib@deps': '1.0.0' });
    await tools.uninstall('old-app@deps');
    await tools.install('new-app@deps');
    expect(await versions()).toEqual({ 'new-app@deps': '1.0.0', 'lib@deps': '2.1.0' });
  });

  it("takes a dependency installed by hand as the person's own, keeping it on a prune", async () => {
    const repo = folderMarket('own', [
      { name: 'app', extra: { version: '1.0.0', dependencies: ['lib'] } },
      {
        name: 'lib',
        extra: {
          version: '1.0.0',
          userConfig: { level: { type: 'string', title: 'Level', description: 'How much' } },
        },
      },
    ]);
    const tools = installer();
    await tools.addMarketplace(repo);
    await tools.install('app@own');
    const flag = async () =>
      (await readInstalledPlugins(root)).records.find((record) => record.id === 'lib@own')
        ?.dependency;
    expect(await flag()).toBe(true);
    await expect(tools.install('lib@own', { options: { nope: 'x' } })).rejects.toThrow(
      /declares no option nope/
    );
    const again = await tools.install('lib@own', { options: { level: 'high' } });
    expect(again.alreadyInstalled).toBe(true);
    expect(await flag()).toBeUndefined();
    expect(settings()).toMatchObject({
      enabledPlugins: { 'app@own': true, 'lib@own': true },
      pluginConfigs: { 'lib@own': { options: { level: 'high' } } },
    });
    const removed = await tools.uninstall('app@own', { prune: true });
    expect(removed.removed).toEqual(['app@own']);
    expect((await readInstalledPlugins(root)).records.map((record) => record.id)).toEqual([
      'lib@own',
    ]);
  });

  it('lets nothing but an npm name and a version or tag reach the npm command line', async () => {
    const tools = installer();
    await expect(tools.install('npm:foo&whoami&rem')).rejects.toThrow(/the package name/);
    await expect(tools.install('npm:foo@1.0.0 & whoami')).rejects.toThrow(
      /neither a semver range nor a dist-tag/
    );
    expect(questions).toEqual([]);
  });

  it('starts npm without a shell: npm on POSIX, node with npm-cli.js on Windows', () => {
    const host = (env: NodeJS.ProcessEnv, present: string[]) => ({
      platform: 'win32' as const,
      env,
      execPath: 'C:\\node\\node.exe',
      exists: (path: string) => present.includes(path),
    });
    const bundled = 'C:\\node\\node_modules\\npm\\bin\\npm-cli.js';
    expect(
      npmInvocation({ platform: 'linux', env: {}, execPath: '/usr/bin/node', exists: () => false })
    ).toEqual({ file: 'npm', args: [] });
    expect(npmInvocation(host({}, [bundled]))).toEqual({
      file: 'C:\\node\\node.exe',
      args: [bundled],
    });
    expect(
      npmInvocation(
        host({ npm_execpath: 'D:\\npm\\bin\\npm-cli.js' }, ['D:\\npm\\bin\\npm-cli.js'])
      )
    ).toEqual({ file: 'C:\\node\\node.exe', args: ['D:\\npm\\bin\\npm-cli.js'] });
    expect(
      npmInvocation(host({ npm_execpath: 'D:\\pnpm\\pnpm.cjs' }, ['D:\\pnpm\\pnpm.cjs', bundled]))
    ).toEqual({ file: 'C:\\node\\node.exe', args: [bundled] });
    expect(() => npmInvocation(host({}, []))).toThrow(/npm-cli\.js was not found/);
  });

  it.skipIf(process.platform === 'win32')(
    'kills what an install command started when it times out',
    async () => {
      const started = Date.now();
      await expect(
        runTool('/bin/sh', ['-c', 'sleep 3; echo done'], { timeoutMs: 50 })
      ).rejects.toThrow(/timed out/);
      expect(Date.now() - started).toBeLessThan(1500);
    }
  );

  it.each(['relative', 'archive', 'npm'] as const)(
    'checks the version a %s dependency would install at against every range on it, before writing',
    async (kind) => {
      const archives = new Map<string, Buffer>();
      const lib = `lib-${kind}`;
      const libEntry = (version: string) => {
        if (kind === 'relative') {
          plugin(join(market, 'plugins', lib), lib, { version });
          return { name: lib, source: `./plugins/${lib}` };
        }
        if (kind === 'archive') {
          const zip = zipOfFiles({
            [`${lib}/.claude-plugin/plugin.json`]: JSON.stringify({ name: lib, version }),
          });
          const url = `https://artifacts.example.com/${lib}-${version}.zip`;
          archives.set(url, zip);
          const sha256 = createHash('sha256').update(zip).digest('hex');
          return { name: lib, source: { source: 'archive', url, sha256 } };
        }
        const dir = join(base, `${lib}-${version}`);
        plugin(dir, lib, { version });
        npm.publish(dir, lib, version);
        return { name: lib, source: { source: 'npm', package: lib, registry: npm.url() } };
      };
      const market = join(base, `market-${kind}`);
      const publish = (version: string) => {
        plugin(join(market, 'plugins', 'wants-two'), 'wants-two', {
          version: '1.0.0',
          dependencies: [{ name: lib, version: '^2.0.0' }],
        });
        plugin(join(market, 'plugins', 'wants-one'), 'wants-one', {
          version: '1.0.0',
          dependencies: [{ name: lib, version: '^1.0.0' }],
        });
        writeJson(join(market, '.claude-plugin', 'marketplace.json'), {
          name: `m-${kind}`,
          owner: { name: 'Team' },
          plugins: [
            { name: 'wants-two', source: './plugins/wants-two' },
            { name: 'wants-one', source: './plugins/wants-one' },
            libEntry(version),
          ],
        });
      };
      publish('1.0.0');
      const tools = new experimental_PluginInstaller({
        root,
        projectRoot: project,
        userDirs: [home],
        secrets,
        confirm: async () => true,
        fetchFn: async (input) => {
          const zip = archives.get(String(input));
          return zip ? new Response(new Uint8Array(zip)) : new Response(null, { status: 404 });
        },
      });
      await tools.addMarketplace(market);
      const ids = async () => (await readInstalledPlugins(root)).records.map((r) => r.id).sort();
      await expect(tools.install(`wants-two@m-${kind}`)).rejects.toThrow();
      expect(await ids()).toEqual([]);
      await tools.install(`wants-one@m-${kind}`);
      expect(await ids()).toEqual([`${lib}@m-${kind}`, `wants-one@m-${kind}`]);
      publish('2.0.0');
      const [updated] = await tools.update(`${lib}@m-${kind}`);
      expect(updated).toMatchObject({ updated: false, to: '1.0.0' });
      if (kind !== 'npm') {
        expect(updated?.notes).toContain(
          `${lib} stays at 1.0.0: 2.0.0 does not satisfy ^1.0.0, which wants-one@m-${kind} needs`
        );
      }
      const record = (await readInstalledPlugins(root)).records.find((r) => r.name === lib);
      expect(record?.version).toBe('1.0.0');
    }
  );

  it('counts the ranges of the plugins still being installed when it picks a shared dependency', async () => {
    const lib = join(base, 'shared-lib');
    plugin(lib, 'shared', { version: '1.0.0' });
    gitRepo(lib);
    git(lib, 'tag', 'shared--v1.0.0');
    writeJson(join(lib, '.claude-plugin', 'plugin.json'), { name: 'shared', version: '2.0.0' });
    git(lib, 'commit', '--quiet', '-am', 'two');
    git(lib, 'tag', 'shared--v2.0.0');
    const repo = join(base, 'chain');
    plugin(join(repo, 'plugins', 'app'), 'app', {
      version: '1.0.0',
      dependencies: [{ name: 'shared', version: '^1.0.0' }, 'helper'],
    });
    plugin(join(repo, 'plugins', 'helper'), 'helper', {
      version: '1.0.0',
      dependencies: [{ name: 'shared', version: '^2.0.0' }],
    });
    plugin(join(repo, 'plugins', 'tool'), 'tool', {
      version: '1.0.0',
      dependencies: [{ name: 'shared', version: '>=1.0.0' }, 'helper'],
    });
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name: 'chain',
      owner: { name: 'Team' },
      plugins: [
        { name: 'app', source: './plugins/app' },
        { name: 'helper', source: './plugins/helper' },
        { name: 'tool', source: './plugins/tool' },
        { name: 'shared', source: { source: 'url', url: `file://${lib}` } },
      ],
    });
    const tools = installer();
    await tools.addMarketplace(repo);
    await expect(tools.install('app@chain')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_DEPENDENCY_UNMET,
    });
    expect((await readInstalledPlugins(root)).records).toEqual([]);
    await tools.install('tool@chain');
    const versions = Object.fromEntries(
      (await readInstalledPlugins(root)).records.map((record) => [record.id, record.version])
    );
    expect(versions).toEqual({
      'tool@chain': '1.0.0',
      'helper@chain': '1.0.0',
      'shared@chain': '2.0.0',
    });
  });

  it('gives every plugin id a data folder of its own', () => {
    const folders = ['foo-bar@baz', 'foo@bar-baz', 'Tool@x', 'tool@x'].map((id) =>
      pluginDataDir(root, id).toLowerCase()
    );
    expect(new Set(folders).size).toBe(4);
    expect(pluginDataDir(root, 'foo-bar@baz')).toMatch(/[\\/]data[\\/]foo-bar-baz-[0-9a-f]{16}$/);
  });
});
