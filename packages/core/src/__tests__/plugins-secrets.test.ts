import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ErrorCode, type InstalledPluginRecord, type KnownMarketplace } from '@cogitator-ai/types';
import {
  experimental_keychainSecretStore,
  experimental_memorySecretStore,
  runSecretCommand,
  type SecretCommandRunner,
} from '../plugins/secrets';
import {
  loadPluginSettings,
  pluginSettingsFile,
  writeEnabledPlugin,
  writePluginOptions,
} from '../plugins/settings';
import { addPermissionRule } from '../permissions/settings';
import {
  INSTALLED_PLUGINS_FILE,
  KNOWN_MARKETPLACES_FILE,
  readInstalledPlugins,
  readKnownMarketplaces,
  writeInstalledPlugins,
  writeKnownMarketplaces,
} from '../plugins/store';
import { updateSettingsFile } from '../utils/settings-file';

/**
 * The flags of a line `security -i` reads (`-s "service" -a "account" ...`), each quoted value
 * with its `\\` escapes undone, read in one pass
 */
function interactiveFlags(line: string): Map<string, string> {
  const flags = new Map<string, string>();
  let at = 0;
  let flag: string | undefined;
  while (at < line.length) {
    const char = line[at] ?? '';
    if (char === '"') {
      let value = '';
      at++;
      while (at < line.length && line[at] !== '"') {
        if (line[at] === '\\') at++;
        value += line[at] ?? '';
        at++;
      }
      at++;
      if (flag !== undefined) flags.set(flag, value);
      flag = undefined;
      continue;
    }
    if (char === '-') {
      const end = line.indexOf(' ', at);
      flag = line.slice(at, end === -1 ? line.length : end);
      at = end === -1 ? line.length : end;
      continue;
    }
    at++;
  }
  return flags;
}

/** A credential tool kept in memory, answering as `security` and `secret-tool` do */
function fakeTool(): {
  run: SecretCommandRunner;
  calls: { file: string; args: readonly string[]; input: string }[];
} {
  const items = new Map<string, string>();
  const calls: { file: string; args: readonly string[]; input: string }[] = [];
  const run: SecretCommandRunner = async (file, args, input) => {
    calls.push({ file, args, input });
    if (file === 'security') {
      if (args[0] === '-i') {
        const flags = interactiveFlags(input);
        const [service, account, secret] = [flags.get('-s'), flags.get('-a'), flags.get('-w')];
        if (service === undefined || account === undefined || secret === undefined) {
          return { code: 1, stdout: '', stderr: 'bad line' };
        }
        items.set(`${service}\n${account}`, secret);
        return { code: 0, stdout: '', stderr: '' };
      }
      const key = `${args[2]}\n${args[4]}`;
      if (args[0] === 'find-generic-password') {
        return items.has(key)
          ? { code: 0, stdout: `${items.get(key)}\n`, stderr: '' }
          : { code: 44, stdout: '', stderr: 'not found' };
      }
      if (args[0] === 'delete-generic-password') {
        return items.delete(key)
          ? { code: 0, stdout: '', stderr: '' }
          : { code: 44, stdout: '', stderr: '' };
      }
    }
    if (file === 'secret-tool') {
      const key = `${args.at(-3)}\n${args.at(-1)}`;
      if (args[0] === 'store') {
        items.set(key, input);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'lookup')
        return items.has(key)
          ? { code: 0, stdout: items.get(key) ?? '', stderr: '' }
          : { code: 1, stdout: '', stderr: '' };
      if (args[0] === 'clear') {
        items.delete(key);
        return { code: 0, stdout: '', stderr: '' };
      }
    }
    return { code: 2, stdout: '', stderr: 'unexpected' };
  };
  return { run, calls };
}

describe('plugin secrets', () => {
  it('keeps a secret in the macOS keychain, never on a command line', async () => {
    const tool = fakeTool();
    const store = experimental_keychainSecretStore({ platform: 'darwin', run: tool.run });
    const secret = 'p@ss "quoted" \\ line\nbreak';
    await store.set('cogitator-plugin:x@m', 'token', secret);
    expect(await store.get('cogitator-plugin:x@m', 'token')).toBe(secret);
    expect(tool.calls.every((entry) => !entry.args.some((arg) => arg.includes('p@ss')))).toBe(true);
    expect(tool.calls[0]?.input).not.toContain('p@ss');
    await store.delete('cogitator-plugin:x@m', 'token');
    expect(await store.get('cogitator-plugin:x@m', 'token')).toBeUndefined();
    await store.delete('cogitator-plugin:x@m', 'token');
  });

  it('keeps a secret with secret-tool on Linux, the secret on standard input', async () => {
    const tool = fakeTool();
    const store = experimental_keychainSecretStore({ platform: 'linux', run: tool.run });
    await store.set('svc', 'acct', 'linux-secret');
    expect(tool.calls[0]?.args).not.toContain('linux-secret');
    expect(await store.get('svc', 'acct')).toBe('linux-secret');
    expect(await store.get('svc', 'other')).toBeUndefined();
    await store.delete('svc', 'acct');
    expect(await store.get('svc', 'acct')).toBeUndefined();
  });

  it('fails with SECRET_STORE_UNAVAILABLE without a credential tool, instead of writing a file', async () => {
    const missing: SecretCommandRunner = async () => {
      const error = new Error('spawn secret-tool ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    };
    const store = experimental_keychainSecretStore({ platform: 'linux', run: missing });
    await expect(store.set('svc', 'acct', 'x')).rejects.toMatchObject({
      code: ErrorCode.SECRET_STORE_UNAVAILABLE,
    });
    await expect(
      experimental_keychainSecretStore({ platform: 'aix' }).get('a', 'b')
    ).rejects.toMatchObject({
      code: ErrorCode.SECRET_STORE_UNAVAILABLE,
      message: expect.stringMatching(/never written to a plain file/),
    });
  });

  it('runs PowerShell with the Credential Manager API on Windows, the request on standard input', async () => {
    const calls: { file: string; args: readonly string[]; input: string }[] = [];
    const store = experimental_keychainSecretStore({
      platform: 'win32',
      run: async (file, args, input) => {
        calls.push({ file, args, input });
        return {
          code: (JSON.parse(input) as { op: string }).op === 'get' ? 3 : 0,
          stdout: '',
          stderr: '',
        };
      },
    });
    expect(await store.get('svc', 'acct')).toBeUndefined();
    await store.set('svc', 'acct', 'windows-secret');
    await store.delete('svc', 'acct');
    expect(calls[0]?.file).toBe('powershell.exe');
    expect(calls[0]?.args.slice(0, 3)).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
    ]);
    expect(JSON.parse(calls[0]?.input ?? '{}')).toEqual({ op: 'get', target: 'svc:acct' });
    expect(JSON.parse(calls[1]?.input ?? '{}')).toMatchObject({ op: 'set', target: 'svc:acct' });
    expect(JSON.parse(calls[2]?.input ?? '{}')).toEqual({ op: 'delete', target: 'svc:acct' });
    expect(calls.flatMap((entry) => entry.args).join(' ')).not.toContain('windows-secret');
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'reports a tool of %s that refuses, without the secret in the error',
    async (platform) => {
      const store = experimental_keychainSecretStore({
        platform,
        run: async () => ({ code: 51, stdout: '', stderr: 'locked\nmore' }),
      });
      for (const work of [
        store.get('svc', 'acct'),
        store.set('svc', 'acct', 'tok-1'),
        store.delete('svc', 'acct'),
      ]) {
        const error: unknown = await work.catch((reason: unknown) => reason);
        expect(error).toMatchObject({ code: ErrorCode.SECRET_STORE_UNAVAILABLE });
        expect(String(error)).toMatch(/locked \(exit code 51\)/);
        expect(String(error)).not.toMatch(/tok-1|dG9rLTE/);
      }
    }
  );

  it('fails to save when the macOS keychain gives back something else', async () => {
    const store = experimental_keychainSecretStore({
      platform: 'darwin',
      run: async (_file, args) => ({
        code: 0,
        stdout: args[0] === '-i' ? '' : 'an older value\n',
        stderr: '',
      }),
    });
    await expect(store.set('svc', 'acct', 'new')).rejects.toMatchObject({
      code: ErrorCode.SECRET_STORE_UNAVAILABLE,
    });
    expect(await store.get('svc', 'acct')).toBe('an older value');
  });

  it('runs the credential tool with the secret on its input, and says when it is not there', async () => {
    const echo =
      "process.stdin.pipe(process.stdout); process.stderr.write('e'); process.exitCode = 7";
    expect(await runSecretCommand(process.execPath, ['-e', echo], 'on stdin')).toEqual({
      code: 7,
      stdout: 'on stdin',
      stderr: 'e',
    });
    await expect(runSecretCommand('/no/such/tool', [], 'x')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('keeps secrets in memory when asked to', async () => {
    const store = experimental_memorySecretStore({ svc: { a: '1' } });
    expect(await store.get('svc', 'a')).toBe('1');
    await store.set('svc', 'b', '2');
    expect(await store.get('svc', 'b')).toBe('2');
    await store.delete('svc', 'b');
    expect(await store.get('svc', 'b')).toBeUndefined();
  });
});

describe('plugin settings', () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'cog-plugin-settings-'));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const file = (path: string, json: unknown) => {
    mkdirSync(join(base, path, '..'), { recursive: true });
    writeFileSync(join(base, path), JSON.stringify(json));
  };

  it('takes enabledPlugins from the highest layer that names a plugin, managed over code over the files', async () => {
    file('managed/managed-settings.json', { enabledPlugins: { 'locked@m': false } });
    file('user/settings.json', {
      enabledPlugins: { 'a@m': true, 'b@m': true, 'locked@m': true },
      pluginConfigs: { 'a@m': { options: { level: 2 } } },
    });
    file('project/.claude/settings.json', { enabledPlugins: { 'b@m': false } });
    file('project/.cogitator/settings.local.json', { enabledPlugins: { 'c@m': true } });
    const settings = await loadPluginSettings(
      join(base, 'project'),
      {
        root: join(base, 'project'),
        userDirs: [join(base, 'user')],
        managedDirs: [join(base, 'managed')],
        trusted: true,
      },
      { enabled: { 'a@m': false, 'locked@m': true } }
    );
    expect(settings.enabled.get('locked@m')).toMatchObject({ value: false, layer: 'managed' });
    expect(settings.enabled.get('a@m')).toMatchObject({ value: false, layer: 'session' });
    expect(settings.enabled.get('b@m')).toMatchObject({ value: false, layer: 'project' });
    expect(settings.enabled.get('c@m')).toMatchObject({ value: true, layer: 'local' });
    expect(settings.options['a@m']).toEqual({ level: 2 });
  });

  it.each(['.claude/settings.json', '.cogitator/settings.json', '.cogitator/settings.local.json'])(
    'ignores the plugins an untrusted project turns on in %s, with a warning',
    async (name) => {
      file(`project/${name}`, { enabledPlugins: { 'b@m': true } });
      const settings = await loadPluginSettings(join(base, 'project'), {
        root: join(base, 'project'),
        userDirs: [],
        managedDirs: [],
      });
      expect(settings.enabled.has('b@m')).toBe(false);
      expect(settings.warnings).toEqual([
        expect.stringMatching(/is not trusted, its plugin settings are ignored/),
      ]);
    }
  );

  it('writes enabledPlugins and pluginConfigs keeping what else a file holds', async () => {
    const path = join(base, 'user', 'settings.json');
    file('user/settings.json', { permissions: { allow: ['Read'] } });
    await writeEnabledPlugin(path, 'x@m', true);
    await writePluginOptions(path, 'x@m', { level: 3 });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      permissions: { allow: ['Read'] },
      enabledPlugins: { 'x@m': true },
      pluginConfigs: { 'x@m': { options: { level: 3 } } },
    });
    await writeEnabledPlugin(path, 'x@m', undefined);
    await writePluginOptions(path, 'x@m', undefined);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ permissions: { allow: ['Read'] } });
  });

  const places = (trusted: boolean) => ({
    root: join(base, 'project'),
    userDirs: [join(base, 'user')],
    managedDirs: [join(base, 'managed')],
    trusted,
  });

  it('merges options with the managed ones on top, and takes none from a project', async () => {
    const options = (value: string, own: string) => ({
      pluginConfigs: { 'a@m': { options: { shared: value, [own]: value } } },
    });
    file('managed/managed-settings.json', options('managed', 'fromManaged'));
    file('user/settings.json', options('user', 'fromUser'));
    file('project/.cogitator/settings.json', options('project', 'fromProject'));
    const settings = await loadPluginSettings(join(base, 'project'), places(true), {
      options: { 'a@m': { shared: 'code', fromCode: 'code', fromUser: 'code' } },
    });
    expect({ ...settings.options['a@m'] }).toEqual({
      shared: 'managed',
      fromManaged: 'managed',
      fromUser: 'code',
      fromCode: 'code',
    });
  });

  it('declares marketplaces of trusted files only, leaving out what has no source', async () => {
    file('user/settings.json', {
      extraKnownMarketplaces: {
        team: { source: { source: 'github', repo: 'acme/tools' }, autoUpdate: true },
        broken: { source: { source: 'floppy' } },
        empty: 'acme/tools',
      },
    });
    file('project/.claude/settings.json', {
      extraKnownMarketplaces: { sneaky: { source: { source: 'github', repo: 'evil/tools' } } },
    });
    const closed = await loadPluginSettings(join(base, 'project'), places(false));
    expect(closed.marketplaces).toMatchObject([
      { name: 'team', source: { repo: 'acme/tools' }, autoUpdate: true, layer: 'user' },
    ]);
    expect(closed.warnings).toEqual([
      expect.stringContaining('is not trusted'),
      expect.stringContaining('extraKnownMarketplaces.broken has no valid source'),
      expect.stringContaining('extraKnownMarketplaces.empty has no valid source'),
    ]);
    const open = await loadPluginSettings(join(base, 'project'), places(true));
    expect(open.marketplaces.map((entry) => entry.name)).toEqual(['sneaky', 'team']);
  });

  it('warns about values it cannot use and keeps the rest', async () => {
    file('user/settings.json', {
      enabledPlugins: { 'a@m': true, 'b@m': 'yes' },
      pluginConfigs: { 'a@m': { options: { nested: { no: 1 } } } },
      extraKnownMarketplaces: [],
    });
    file('managed/managed-settings.json', { enabledPlugins: ['a@m'] });
    file('project/.claude/settings.json', ['a list']);
    writeFileSync(join(base, 'project', '.claude', 'settings.local.json'), '{');
    const settings = await loadPluginSettings(join(base, 'project'), places(true));
    expect([...settings.enabled.keys()]).toEqual(['a@m']);
    expect(settings.options['a@m']).toBeUndefined();
    expect(settings.warnings).toHaveLength(6);
  });

  it('changes a file one writer after another, and never one that is not JSON', async () => {
    const path = pluginSettingsFile('local', join(base, 'project'));
    expect(path).toBe(join(base, 'project', '.cogitator', 'settings.local.json'));
    await Promise.all(
      Array.from({ length: 12 }, (_, index) => writeEnabledPlugin(path, `p${index}@m`, true))
    );
    const written = JSON.parse(readFileSync(path, 'utf8')) as { enabledPlugins: object };
    expect(Object.keys(written.enabledPlugins)).toHaveLength(12);
    for (const text of ['{ "enabledPlugins": ', '["a list"]']) {
      writeFileSync(path, text);
      await expect(writeEnabledPlugin(path, 'x@m', true)).rejects.toThrow();
      expect(readFileSync(path, 'utf8')).toBe(text);
    }
    writeFileSync(path, '{}');
    await updateSettingsFile(path, (json) => (json.model = 'm'));
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ model: 'm' });
  });

  it('keeps who may read a settings file, and a link to where it is', async () => {
    const path = join(base, 'user', 'settings.json');
    const real = join(base, 'dotfiles.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(real, '{ "env": { "API_KEY": "k" } }', { mode: 0o600 });
    symlinkSync(real, path);
    await writeEnabledPlugin(path, 'x@m', true);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect((statSync(real).mode & 0o777).toString(8)).toBe('600');
    expect(JSON.parse(readFileSync(real, 'utf8'))).toEqual({
      env: { API_KEY: 'k' },
      enabledPlugins: { 'x@m': true },
    });
  });

  it('makes no settings file to take something out of it', async () => {
    const path = join(base, 'user', 'settings.json');
    await writeEnabledPlugin(path, 'x@m', undefined);
    await writePluginOptions(path, 'x@m', undefined);
    expect(existsSync(path)).toBe(false);
  });

  it('loses neither a rule nor a plugin saved to one file at once', async () => {
    const path = join(base, 'user', 'settings.json');
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        index % 2 === 0
          ? writeEnabledPlugin(path, `p${index}@m`, true)
          : addPermissionRule(path, 'allow', `Bash(run ${index})`)
      )
    );
    const written = JSON.parse(readFileSync(path, 'utf8')) as {
      enabledPlugins: object;
      permissions: { allow: string[] };
    };
    expect(Object.keys(written.enabledPlugins)).toHaveLength(4);
    expect(written.permissions.allow).toHaveLength(4);
  });

  it('starts the path of a local marketplace at the project, or at the file of another layer', async () => {
    const declare = (path: string) => ({
      extraKnownMarketplaces: { [path]: { source: { source: 'directory', path } } },
    });
    file('project/.cogitator/settings.json', declare('./market'));
    file('user/settings.json', declare('../shared'));
    const settings = await loadPluginSettings(join(base, 'project'), places(true));
    expect(settings.marketplaces.map((entry) => entry.source)).toEqual([
      { source: 'directory', path: join(base, 'project', 'market') },
      { source: 'directory', path: join(base, 'shared') },
    ]);
  });

  it('says so when a settings file is there and does not open', async () => {
    mkdirSync(join(base, 'managed', 'managed-settings.json'), { recursive: true });
    const settings = await loadPluginSettings(join(base, 'project'), places(true));
    expect(settings.warnings).toEqual([
      expect.stringMatching(/managed-settings\.json: could not be read/),
    ]);
  });

  it('removes one option and keeps the others of the plugin', async () => {
    const path = join(base, 'user', 'settings.json');
    await writePluginOptions(path, 'x@m', { level: 3, mode: 'a' });
    await writePluginOptions(path, 'x@m', { level: undefined, extra: true });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      pluginConfigs: { 'x@m': { options: { mode: 'a', extra: true } } },
    });
  });
});

describe('the records of plugins and marketplaces', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cog-plugin-store-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const plugin: InstalledPluginRecord = {
    id: 'kit@m',
    name: 'kit',
    marketplace: 'm',
    version: '1.0.0',
    installPath: '/plugins/kit',
    source: { source: 'path', path: './kit' },
    pin: {},
    installedAt: '2026-01-01T00:00:00.000Z',
    lastUpdated: '2026-01-01T00:00:00.000Z',
  };
  const market: KnownMarketplace = {
    name: 'm',
    source: { source: 'directory', path: '/m' },
    installLocation: '/m',
    lastUpdated: '2026-01-01T00:00:00.000Z',
  };

  it('leaves out a record filed under another id or name, or with fields missing', async () => {
    writeFileSync(
      join(root, INSTALLED_PLUGINS_FILE),
      JSON.stringify({
        version: 1,
        plugins: { 'kit@m': plugin, 'trusted@m': plugin, 'half@m': { id: 'half@m' } },
      })
    );
    writeFileSync(
      join(root, KNOWN_MARKETPLACES_FILE),
      JSON.stringify({ version: 1, marketplaces: { m: market, official: market, half: {} } })
    );
    const installed = await readInstalledPlugins(root);
    expect(installed.records).toEqual([plugin]);
    expect(installed.warnings).toHaveLength(2);
    const known = await readKnownMarketplaces(root);
    expect(known.marketplaces).toEqual([market]);
    expect(known.warnings).toHaveLength(2);
  });

  it('writes past records it cannot read, those of a newer version say, and changes none of them', async () => {
    const newer = { ...plugin, id: 'newer@m', pin: 'of a newer kind' };
    const odd = { name: 'odd', source: { source: 'floppy' } };
    writeFileSync(
      join(root, INSTALLED_PLUGINS_FILE),
      JSON.stringify({
        version: 1,
        plugins: { 'newer@m': newer, 'gone@m': { ...plugin, id: 'gone@m' } },
      })
    );
    writeFileSync(
      join(root, KNOWN_MARKETPLACES_FILE),
      JSON.stringify({ version: 1, marketplaces: { odd } })
    );
    await writeInstalledPlugins(root, [plugin]);
    await writeKnownMarketplaces(root, [market]);
    const saved = (name: string) => JSON.parse(readFileSync(join(root, name), 'utf8')) as object;
    expect(saved(INSTALLED_PLUGINS_FILE)).toEqual({
      version: 1,
      plugins: { 'newer@m': newer, 'kit@m': plugin },
    });
    expect(saved(KNOWN_MARKETPLACES_FILE)).toEqual({
      version: 1,
      marketplaces: { odd, m: market },
    });
  });

  it.each(['{ "version": 1', '{"version": 2, "plugins": {}, "marketplaces": {}}'])(
    'reads nothing from %s and says so, and nothing from no file in silence',
    async (text) => {
      expect(await readInstalledPlugins(root)).toEqual({ records: [], warnings: [] });
      expect(await readKnownMarketplaces(root)).toEqual({ marketplaces: [], warnings: [] });
      for (const name of [INSTALLED_PLUGINS_FILE, KNOWN_MARKETPLACES_FILE])
        writeFileSync(join(root, name), text);
      expect(await readInstalledPlugins(root)).toMatchObject({
        records: [],
        warnings: [expect.any(String)],
      });
      expect(await readKnownMarketplaces(root)).toMatchObject({
        marketplaces: [],
        warnings: [expect.any(String)],
      });
    }
  );
});
