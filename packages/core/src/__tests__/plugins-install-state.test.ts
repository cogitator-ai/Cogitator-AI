import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode, type PluginSecretStore } from '@cogitator-ai/types';
import {
  experimental_PluginInstaller,
  type PluginInstallerOptions,
  type PluginInstallQuestion,
} from '../plugins/install/installer';
import { experimental_memorySecretStore } from '../plugins/secrets';
import { pluginDataDir, readInstalledPlugins } from '../plugins/store';
import { zipOfFiles } from './helpers/plugin-zip';

let base: string;
let root: string;
let home: string;
let project: string;
let secrets: PluginSecretStore;
let questions: PluginInstallQuestion[];

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cog-install-state-')));
  root = join(base, 'plugins');
  home = join(base, 'home');
  project = join(base, 'project');
  mkdirSync(project);
  secrets = experimental_memorySecretStore();
  questions = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

const installer = (extra: PluginInstallerOptions = {}) =>
  new experimental_PluginInstaller({
    root,
    projectRoot: project,
    userDirs: [home],
    secrets,
    confirm: async (question) => {
      questions.push(question);
      return true;
    },
    ...extra,
  });

/** A marketplace folder, its plugins folders in it that load in place */
function folderMarket(
  name: string,
  plugins: { name: string; extra?: Record<string, unknown> }[],
  extra: Record<string, unknown> = {}
): string {
  const repo = join(base, name);
  for (const entry of plugins) {
    const dir = join(repo, 'plugins', entry.name);
    writeJson(join(dir, '.claude-plugin', 'plugin.json'), {
      name: entry.name,
      version: '1.0.0',
      ...entry.extra,
    });
    mkdirSync(join(dir, 'commands'), { recursive: true });
    writeFileSync(join(dir, 'commands', 'hello.md'), 'Hello.');
  }
  writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
    name,
    owner: { name: 'Team' },
    plugins: plugins.map((entry) => ({ name: entry.name, source: `./plugins/${entry.name}` })),
    ...extra,
  });
  return repo;
}

/** A marketplace whose plugins are archives, so an install copies them into the cache */
function zipMarket(name: string) {
  const archives = new Map<string, Buffer>();
  const entries = new Map<string, unknown>();
  const repo = join(base, name);
  const fetchFn: typeof fetch = async (input) => {
    const zip = archives.get(String(input));
    return zip ? new Response(new Uint8Array(zip)) : new Response(null, { status: 404 });
  };
  const release = (plugin: string, version: string, extra: Record<string, unknown> = {}) => {
    const url = `https://artifacts.example.com/${name}/${plugin}-${version}.zip`;
    archives.set(
      url,
      zipOfFiles({
        'x/.cogitator-plugin/plugin.json': JSON.stringify({ name: plugin, version, ...extra }),
        'x/commands/hello.md': `Hello from ${version}.`,
      })
    );
    entries.set(plugin, { name: plugin, source: { source: 'archive', url } });
    writeJson(join(repo, '.claude-plugin', 'marketplace.json'), {
      name,
      owner: { name: 'Team' },
      plugins: [...entries.values()],
    });
  };
  return { repo, fetchFn, release };
}

const records = async () => (await readInstalledPlugins(root)).records;
const installedIds = async () => (await records()).map((record) => record.id).sort();
const settings = () =>
  JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8')) as Record<string, unknown>;

describe('the permissions a person agreed to', () => {
  it('asks on update only for the rules a new version adds, and leaves them out on a no', async () => {
    const shop = zipMarket('growing');
    shop.release('kit', '1.0.0', { permissions: { allow: ['Read(./docs/**)'] } });
    let agree = true;
    const tools = installer({
      fetchFn: shop.fetchFn,
      confirm: async (question) => {
        questions.push(question);
        return agree;
      },
    });
    await tools.addMarketplace(shop.repo);
    await tools.install('kit@growing');
    agree = false;
    shop.release('kit', '2.0.0', { permissions: { allow: ['Read(./docs/**)', 'Bash(git *)'] } });
    const [refused] = await tools.update('kit@growing');
    expect(refused).toMatchObject({ updated: true, to: '2.0.0' });
    expect(refused?.notes.join()).toMatch(/were not granted, the plugin runs without them/);
    expect(questions.at(-1)).toMatchObject({ allow: ['Bash(git *)'], update: true });
    const granted = async () => (await records())[0]?.grantedPermissions?.allow;
    expect(await granted()).toEqual(['Read(./docs/**)']);
    shop.release('kit', '3.0.0', { permissions: { allow: ['Read(./docs/**)', 'Bash(git *)'] } });
    await tools.update('kit@growing', { yes: true });
    expect(await granted()).toEqual(['Read(./docs/**)', 'Bash(git *)']);
    expect(questions).toHaveLength(2);
  });

  it('refuses what a plugin asks for when there is nobody to ask', async () => {
    const shop = zipMarket('alone');
    shop.release('kit', '1.0.0', { permissions: { allow: ['Bash'] } });
    const tools = installer({ fetchFn: shop.fetchFn, confirm: undefined });
    await tools.addMarketplace(shop.repo);
    await expect(tools.install('kit@alone')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_PERMISSION_DENIED,
    });
    expect(await installedIds()).toEqual([]);
    expect((await tools.install('kit@alone', { yes: true })).version).toBe('1.0.0');
  });
});

describe('the deny rules of a plugin', () => {
  it('stay when a new version leaves them out, until a person agrees to that too', async () => {
    const shop = zipMarket('guarded');
    const rules = { allow: ['Read(./docs/**)'], deny: ['Read(./docs/private/**)'] };
    shop.release('kit', '1.0.0', { permissions: rules });
    let agree = true;
    const tools = installer({
      fetchFn: shop.fetchFn,
      confirm: async (question) => {
        questions.push(question);
        return agree;
      },
    });
    await tools.addMarketplace(shop.repo);
    await tools.install('kit@guarded');
    const granted = async () => (await records())[0]?.grantedPermissions;
    agree = false;
    shop.release('kit', '2.0.0', { permissions: { allow: rules.allow } });
    const [kept] = await tools.update('kit@guarded');
    expect(kept).toMatchObject({ updated: true, to: '2.0.0' });
    expect(kept?.notes.join()).toMatch(/were not granted/);
    expect(questions.at(-1)).toMatchObject({ allow: [], dropped: rules.deny, update: true });
    expect(await granted()).toEqual(rules);
    agree = true;
    shop.release('kit', '3.0.0', { permissions: { allow: rules.allow } });
    await tools.update('kit@guarded');
    expect(await granted()).toEqual({ allow: rules.allow, deny: [] });
  });
});

describe('installs and updates that fail', () => {
  it('leaves nothing of an install whose settings file cannot be changed', async () => {
    const shop = zipMarket('stuck');
    shop.release('kit', '1.0.0');
    const tools = installer({ fetchFn: shop.fetchFn });
    await tools.addMarketplace(shop.repo);
    mkdirSync(home);
    writeFileSync(join(home, 'settings.json'), '{ not json');
    await expect(tools.install('kit@stuck')).rejects.toThrow();
    expect(await installedIds()).toEqual([]);
    expect(existsSync(join(root, 'cache', 'stuck', 'kit', '1.0.0'))).toBe(false);
    expect(readFileSync(join(home, 'settings.json'), 'utf8')).toBe('{ not json');
  });

  it('keeps a plugin whole when its settings file does not let it go', async () => {
    const shop = zipMarket('held');
    shop.release('kit', '1.0.0');
    const tools = installer({ fetchFn: shop.fetchFn });
    await tools.addMarketplace(shop.repo);
    const { installPath } = await tools.install('kit@held');
    const saved = readFileSync(join(home, 'settings.json'), 'utf8');
    writeFileSync(join(home, 'settings.json'), '{ not json');
    await expect(tools.uninstall('kit')).rejects.toThrow();
    expect(await installedIds()).toEqual(['kit@held']);
    expect(existsSync(installPath)).toBe(true);
    writeFileSync(join(home, 'settings.json'), saved);
    await tools.uninstall('kit');
    expect([await installedIds(), existsSync(installPath)]).toEqual([[], false]);
  });

  it.each(['installed_plugins.json', 'known_marketplaces.json'])(
    'changes nothing while %s is broken, and says which file it is',
    async (name) => {
      const tools = installer();
      await tools.addMarketplace(folderMarket('whole', [{ name: 'a' }, { name: 'b' }]));
      await tools.install('a@whole');
      const broken = `${readFileSync(join(root, name), 'utf8')},`;
      writeFileSync(join(root, name), broken);
      const refused = {
        code: ErrorCode.PLUGIN_INSTALL_FAILED,
        message: expect.stringContaining(name),
      };
      await expect(tools.install('b@whole')).rejects.toMatchObject(refused);
      await expect(tools.uninstall('a')).rejects.toMatchObject(refused);
      await expect(tools.list()).rejects.toMatchObject(refused);
      expect(readFileSync(join(root, name), 'utf8')).toBe(broken);
    }
  );

  it('takes back the dependencies of an install, leaving no file or record', async () => {
    const shop = zipMarket('partial');
    shop.release('app', '1.0.0', { dependencies: ['lib', 'nowhere'] });
    shop.release('lib', '1.0.0');
    const tools = installer({ fetchFn: shop.fetchFn });
    await tools.addMarketplace(shop.repo);
    await expect(tools.install('app@partial')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_DEPENDENCY_UNMET,
    });
    expect(await installedIds()).toEqual([]);
    expect(existsSync(join(root, 'cache', 'partial', 'lib', '1.0.0'))).toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith('.staging'))).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['needs a plugin that is nowhere', { dependencies: ['nowhere'] }],
    ['has a manifest that is not valid', { homepage: 'not a url' }],
  ])('keeps the installed version when the new one %s', async (_name, extra) => {
    const shop = zipMarket('steady');
    shop.release('app', '1.0.0');
    const tools = installer({ fetchFn: shop.fetchFn });
    await tools.addMarketplace(shop.repo);
    const { installPath } = await tools.install('app@steady');
    shop.release('app', '2.0.0', extra);
    await expect(tools.update('app@steady')).rejects.toThrow();
    expect(await records()).toMatchObject([{ version: '1.0.0', installPath }]);
    expect(readFileSync(join(installPath, 'commands', 'hello.md'), 'utf8')).toBe(
      'Hello from 1.0.0.'
    );
  });

  it('installs nothing of a plugin that is not valid', async () => {
    const shop = zipMarket('broken');
    shop.release('kit', '1.0.0', { homepage: 'not a url' });
    const tools = installer({ fetchFn: shop.fetchFn });
    await tools.addMarketplace(shop.repo);
    await expect(tools.install('kit@broken')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_INVALID,
    });
    expect(await installedIds()).toEqual([]);
    expect(existsSync(join(root, 'cache', 'broken'))).toBe(false);
  });

  it('keeps every record of installs asked for at once, a failing one between them', async () => {
    const names = ['a', 'b', 'c', 'd'];
    const tools = installer();
    await tools.addMarketplace(
      folderMarket(
        'busy',
        names.map((name) => ({ name }))
      )
    );
    const results = await Promise.allSettled(
      ['a', 'b', 'nobody', 'c', 'd'].map((name) => tools.install(`${name}@busy`))
    );
    expect(results.map((result) => result.status === 'fulfilled')).toEqual([
      true,
      true,
      false,
      true,
      true,
    ]);
    expect(await installedIds()).toEqual(names.map((name) => `${name}@busy`));
  });
});

describe('what stays on disk', () => {
  it('keeps the folder of a replaced version for two weeks', async () => {
    const shop = zipMarket('aging');
    shop.release('kit', '1.0.0');
    const tools = installer({ fetchFn: shop.fetchFn });
    await tools.addMarketplace(shop.repo);
    const { installPath: old } = await tools.install('kit@aging');
    shop.release('kit', '2.0.0');
    await tools.update('kit@aging');
    const afterDays = async (days: number) => {
      const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      utimesSync(join(old, '.orphaned_at'), at, at);
      await tools.install('kit@aging');
      return existsSync(old);
    };
    expect([await afterDays(0), await afterDays(13), await afterDays(15)]).toEqual([
      true,
      true,
      false,
    ]);
    expect(existsSync(join(root, 'cache', 'aging', 'kit', '2.0.0'))).toBe(true);
  });

  it('removes the data of a plugin with it, unless asked to keep it', async () => {
    const shop = zipMarket('data');
    shop.release('kit', '1.0.0');
    const tools = installer({ fetchFn: shop.fetchFn });
    await tools.addMarketplace(shop.repo);
    const data = pluginDataDir(root, 'kit@data');
    for (const keepData of [true, false]) {
      const { installPath } = await tools.install('kit@data');
      mkdirSync(data, { recursive: true });
      await tools.uninstall('kit', { keepData });
      expect([existsSync(installPath), existsSync(data)]).toEqual([false, keepData]);
    }
    await expect(tools.uninstall('kit')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_NOT_FOUND,
    });
  });

  it('never deletes a plugin it loads in place, its marketplace removed', async () => {
    const tools = installer();
    await tools.addMarketplace(folderMarket('inplace', [{ name: 'mine' }]));
    const { installPath } = await tools.install('mine@inplace');
    expect(await tools.removeMarketplace('inplace')).toEqual({ uninstalled: ['mine@inplace'] });
    expect(existsSync(join(installPath, 'commands', 'hello.md'))).toBe(true);
    expect(await installedIds()).toEqual([]);
    expect(await tools.listMarketplaces()).toEqual([]);
  });

  it('touches only the marketplace it adds, fetches again or removes, and its plugins', async () => {
    const tools = installer();
    const names = async () => (await tools.listMarketplaces()).map((entry) => entry.name).sort();
    await tools.addMarketplace(folderMarket('one', [{ name: 'a' }]));
    await tools.addMarketplace(folderMarket('two', [{ name: 'b' }]));
    await tools.install('a@one');
    await tools.install('b@two');
    expect((await tools.updateMarketplace('one')).map((entry) => entry.name)).toEqual(['one']);
    expect(await names()).toEqual(['one', 'two']);
    expect(await tools.removeMarketplace('one')).toEqual({ uninstalled: ['a@one'] });
    expect(await names()).toEqual(['two']);
    expect(await installedIds()).toEqual(['b@two']);
    await expect(tools.removeMarketplace('one')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_NOT_FOUND,
    });
  });

  it('takes unused dependencies along only when asked, and none another plugin needs', async () => {
    const tools = installer();
    await tools.addMarketplace(
      folderMarket('shared', [
        { name: 'app', extra: { dependencies: ['lib', 'own'] } },
        { name: 'other', extra: { dependencies: ['lib'] } },
        { name: 'lib' },
        { name: 'own' },
      ])
    );
    await tools.install('app@shared');
    await tools.install('other@shared');
    await tools.uninstall('app@shared');
    expect(await installedIds()).toEqual(['lib@shared', 'other@shared', 'own@shared']);
    await tools.install('app@shared');
    await tools.uninstall('app@shared', { prune: true });
    expect(await installedIds()).toEqual(['lib@shared', 'other@shared']);
  });
});

describe('plugins that need each other', () => {
  it('takes from another marketplace only what the first allows, and keeps what is needed', async () => {
    const app = {
      name: 'app',
      extra: { dependencies: [{ name: 'lib', marketplace: 'far' }] },
    };
    const tools = installer();
    await tools.addMarketplace(folderMarket('far', [{ name: 'lib' }]));
    await tools.addMarketplace(folderMarket('near', [app]));
    await expect(tools.install('app@near')).rejects.toThrow(/which near does not allow/);
    folderMarket('near', [app], { allowCrossMarketplaceDependenciesOn: ['far'] });
    await tools.install('app@near');
    expect(await installedIds()).toEqual(['app@near', 'lib@far']);
    await expect(tools.removeMarketplace('far')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_DEPENDENCY_UNMET,
    });
    expect(await installedIds()).toEqual(['app@near', 'lib@far']);
  });

  it('refuses plugins that depend on each other in a circle', async () => {
    const tools = installer();
    await tools.addMarketplace(
      folderMarket('circle', [
        { name: 'left', extra: { dependencies: ['right'] } },
        { name: 'right', extra: { dependencies: ['left'] } },
      ])
    );
    await expect(tools.install('left@circle')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_DEPENDENCY_CYCLE,
    });
    expect(await installedIds()).toEqual([]);
  });

  it('switches a plugin only as its dependents and the managed settings allow', async () => {
    const managed = join(base, 'managed');
    const tools = installer({ settings: { userDirs: [home], managedDirs: [managed] } });
    await tools.addMarketplace(
      folderMarket('linked', [{ name: 'app', extra: { dependencies: ['lib'] } }, { name: 'lib' }])
    );
    await tools.install('app@linked');
    await expect(tools.setEnabled('lib@linked', false)).rejects.toThrow(/disable them first/);
    await tools.setEnabled('app@linked', false);
    const manifest = join(base, 'linked', 'plugins', 'app', '.claude-plugin', 'plugin.json');
    writeJson(manifest, { name: 'app', version: '1.0.0', dependencies: ['lib', 'gone'] });
    await expect(tools.setEnabled('app@linked', true)).rejects.toThrow(/needs gone@linked:/);
    expect(await tools.setEnabled('lib@linked', false)).toMatchObject({ scope: 'user' });
    writeJson(join(managed, 'managed-settings.json'), { enabledPlugins: { 'app@linked': false } });
    await expect(tools.setEnabled('app@linked', true)).rejects.toThrow(/by managed settings/);
  });
});

describe('the marketplaces plugins come from', () => {
  it('adds one the settings declare when it is first needed, under its own name only', async () => {
    const source = { source: 'directory', path: folderMarket('declared', [{ name: 'kit' }]) };
    writeJson(join(home, 'settings.json'), {
      extraKnownMarketplaces: { declared: { source }, alias: { source } },
    });
    const tools = installer({ settings: { userDirs: [home], managedDirs: [] } });
    expect((await tools.listMarketplaces()).map((entry) => entry.name)).toEqual([
      'declared',
      'alias',
    ]);
    await expect(tools.install('kit@alias')).rejects.toThrow(/calls itself declared/);
    expect((await tools.install('kit@declared')).id).toBe('kit@declared');
  });

  it('installs from the copy it has when a remote one cannot be read', async () => {
    let up = true;
    const file = JSON.stringify({
      name: 'remote',
      owner: { name: 'T' },
      plugins: [
        { name: 'kit', source: { source: 'archive', url: 'https://files.example.com/kit.zip' } },
        { name: 'near', source: './near' },
      ],
    });
    const zip = new Uint8Array(zipOfFiles({ 'commands/a.md': 'A.' }));
    const tools = installer({
      fetchFn: async (input) => {
        if (String(input).endsWith('.zip')) return new Response(zip);
        return up ? new Response(file) : new Response(null, { status: 503 });
      },
    });
    await tools.addMarketplace('https://market.example.com/marketplace.json');
    up = false;
    const result = await tools.install('kit@remote');
    expect(result.notes[0]).toMatch(/marketplace not refreshed: .*HTTP 503/);
    expect(result.version).toMatch(/^[0-9a-f]{12}$/);
    await expect(tools.install('near@remote')).rejects.toThrow(/a relative source cannot resolve/);
    await expect(tools.updateMarketplace('remote')).rejects.toThrow(/HTTP 503/);
    await expect(tools.updateMarketplace('nobody')).rejects.toMatchObject({
      code: ErrorCode.PLUGIN_NOT_FOUND,
    });
  });

  it('reads a remote one again before an update, from its copy when it is down, and not under a new name', async () => {
    let name = 'remote';
    let version = '1.0.0';
    let up = true;
    const tools = installer({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('.zip'))
          return new Response(new Uint8Array(zipOfFiles({ 'commands/a.md': url })));
        if (!up) return new Response(null, { status: 503 });
        const source = { source: 'archive', url: `https://files.example.com/${version}.zip` };
        return Response.json({
          name,
          owner: { name: 'T' },
          plugins: [{ name: 'kit', version, source }],
        });
      },
    });
    await tools.addMarketplace('https://market.example.com/marketplace.json');
    await tools.install('kit@remote');
    version = '2.0.0';
    expect(await tools.update('kit@remote')).toMatchObject([
      { from: '1.0.0', to: '2.0.0', updated: true },
    ]);
    version = '3.0.0';
    up = false;
    const [offline] = await tools.update('kit@remote');
    expect(offline).toMatchObject({ to: '2.0.0', updated: false });
    expect(offline?.notes.join()).toMatch(/marketplace not refreshed: .*HTTP 503/);
    up = true;
    name = 'other';
    await expect(tools.updateMarketplace('remote')).rejects.toThrow(/now calls itself other/);
    const [renamed] = await tools.update('kit@remote');
    expect(renamed).toMatchObject({ to: '2.0.0', updated: false });
    expect((await tools.listMarketplaces()).map((entry) => entry.name)).toEqual(['remote']);
  });

  it('runs the command of a source only after a yes to that command, on update too', async () => {
    const made = join(base, 'made');
    mkdirSync(join(made, 'commands'), { recursive: true });
    writeFileSync(join(made, 'commands', 'a.md'), 'A.');
    const runs = join(base, 'runs');
    const command = `echo run >> "${runs}" && echo "${made}"`;
    const repo = folderMarket('tooled', [], {
      plugins: [{ name: 'kit', source: { source: 'command', command } }],
    });
    let agree = false;
    const tools = installer({
      confirm: async (question) => {
        questions.push(question);
        return agree;
      },
    });
    await tools.addMarketplace(repo);
    await expect(tools.install('kit@tooled', { yes: true })).rejects.toThrow(/was not run/);
    expect(existsSync(runs)).toBe(false);
    expect(questions).toMatchObject([{ kind: 'command', plugin: 'kit@tooled', command }]);
    agree = true;
    await tools.install('kit@tooled');
    agree = false;
    await expect(tools.update('kit@tooled')).rejects.toThrow(/was not run/);
    expect(questions).toHaveLength(3);
    expect(readFileSync(runs, 'utf8').trim().split(/\s+/)).toEqual(['run']);
    expect(await installedIds()).toEqual(['kit@tooled']);
  });

  it('finds a plugin by its name alone while one marketplace has it', async () => {
    const tools = installer();
    await tools.addMarketplace(folderMarket('one', [{ name: 'only' }, { name: 'both' }]));
    await tools.addMarketplace(folderMarket('two', [{ name: 'both' }]));
    expect((await tools.install('only')).id).toBe('only@one');
    await expect(tools.install('both')).rejects.toThrow(/in several marketplaces \(one, two\)/);
    await expect(tools.install('none')).rejects.toMatchObject({ code: ErrorCode.PLUGIN_NOT_FOUND });
  });
});

describe('a dependency in a folder of a repository', () => {
  it('is found by its tags when the repository is given as owner/repo', async () => {
    const lib = join(base, 'repos', 'team', 'lib.git');
    writeJson(join(lib, 'plugin', '.claude-plugin', 'plugin.json'), {
      name: 'lib',
      version: '1.0.0',
    });
    const git = (...args: string[]) =>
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
        { cwd: lib }
      );
    git('init', '--quiet', '--initial-branch=main');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'one');
    git('tag', 'lib--v1.0.0');
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', `url.file://${join(base, 'repos')}/.insteadOf`);
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://github.com/');
    const app = folderMarket('sub', [
      { name: 'app', extra: { dependencies: [{ name: 'lib', version: '^1.0.0' }] } },
    ]);
    writeJson(join(app, '.claude-plugin', 'marketplace.json'), {
      name: 'sub',
      owner: { name: 'Team' },
      plugins: [
        { name: 'app', source: './plugins/app' },
        { name: 'lib', source: { source: 'git-subdir', url: 'team/lib', path: 'plugin' } },
      ],
    });
    const tools = installer();
    await tools.addMarketplace(app);
    await tools.install('app@sub');
    expect(await installedIds()).toEqual(['app@sub', 'lib@sub']);
  });
});

describe('options and secrets', () => {
  it('unsets them by name, only ones the plugin declares, each in its own place', async () => {
    const userConfig = {
      place: { type: 'string', title: 'Place', description: 'Where' },
      token: { type: 'string', title: 'Token', description: 'Secret', sensitive: true },
    };
    const tools = installer();
    await tools.addMarketplace(folderMarket('conf', [{ name: 'kit', extra: { userConfig } }]));
    await tools.install('kit@conf', { options: { place: 'x' }, secrets: { token: 'tok-1' } });
    expect(readFileSync(join(home, 'settings.json'), 'utf8')).not.toContain('tok-1');
    await expect(tools.configure('kit', { secrets: { place: 'y' } })).rejects.toThrow(
      /is not sensitive/
    );
    await expect(tools.configure('kit', { unset: ['token', 'nope'] })).rejects.toThrow(
      /declares no option nope/
    );
    expect(await secrets.get('cogitator-plugin:kit@conf', 'token')).toBe('tok-1');
    const [reminder] = await tools.configure('kit', { unset: ['place', 'token'] });
    expect(reminder).toMatch(/not yet set: place, token/);
    expect(await secrets.get('cogitator-plugin:kit@conf', 'token')).toBeUndefined();
    expect(settings()).toMatchObject({ pluginConfigs: { 'kit@conf': { options: {} } } });
  });
});
