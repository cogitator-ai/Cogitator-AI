import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { experimental_memorySecretStore, experimental_PluginInstaller } from '@cogitator-ai/core';
import {
  parseOptionPairs,
  runInstall,
  runList,
  runMarketplace,
  runSetEnabled,
  runUninstall,
  runValidate,
  type PluginCommandContext,
} from '../commands/plugin.js';

let base: string;
let printed: string[];
let logged: string[];

function context(answers: { confirm?: boolean; secret?: string } = {}): PluginCommandContext {
  const secrets = experimental_memorySecretStore();
  return {
    cwd: join(base, 'project'),
    userDirs: [join(base, 'home')],
    io: {
      print: (line) => printed.push(line),
      confirm: async () => answers.confirm,
      secret: async () => answers.secret,
    },
    installer: (options) =>
      new experimental_PluginInstaller({ ...options, root: join(base, 'plugins'), secrets }),
  };
}

function marketplace(permissions?: { allow: string[]; deny: string[] }): string {
  const root = join(base, 'market');
  const plugin = join(root, 'plugins', 'greeter');
  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
  mkdirSync(join(plugin, 'commands'), { recursive: true });
  writeFileSync(
    join(plugin, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'greeter', version: '1.0.0', description: 'Greets' })
  );
  writeFileSync(join(plugin, 'commands', 'hello.md'), 'Say hello.');
  if (permissions) {
    mkdirSync(join(plugin, '.cogitator-plugin'), { recursive: true });
    writeFileSync(
      join(plugin, '.cogitator-plugin', 'plugin.json'),
      JSON.stringify({ permissions })
    );
  }
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(
    join(root, '.claude-plugin', 'marketplace.json'),
    JSON.stringify({
      name: 'local-tools',
      owner: { name: 'Team' },
      plugins: [{ name: 'greeter', source: './plugins/greeter' }],
    })
  );
  return root;
}

type Confirm = NonNullable<
  NonNullable<ConstructorParameters<typeof experimental_PluginInstaller>[0]>['confirm']
>;

/** The answer the installer gets for a question, without running the command it asks about. */
function confirmOf(flags: { yes?: boolean }, answer: boolean | undefined): Confirm {
  let confirm: Confirm | undefined;
  const base = context({ confirm: answer });
  void runList(flags, {
    ...base,
    installer: (options) => {
      confirm = options.confirm;
      return base.installer(options);
    },
  });
  if (!confirm) throw new Error('the installer got nobody to ask');
  printed.length = 0;
  return confirm;
}

describe('cogitator plugin', () => {
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'cog-cli-plugin-'));
    mkdirSync(join(base, 'project'), { recursive: true });
    printed = [];
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
  });

  it('adds a marketplace, installs, lists, disables and uninstalls a plugin', async () => {
    const source = marketplace();
    expect(await runMarketplace('add', source, {}, context())).toBe(0);
    expect(printed.at(-1)).toMatch(/Successfully added marketplace: local-tools/);
    expect(await runInstall('greeter@local-tools', {}, context())).toBe(0);
    expect(printed.at(-1)).toMatch(
      /Successfully installed plugin: greeter@local-tools 1\.0\.0 \(scope: user\)/
    );
    expect(await runList({ json: true }, context())).toBe(0);
    const rows = JSON.parse(logged.at(-1) ?? '[]') as {
      id: string;
      enabled: boolean;
      version: string;
    }[];
    expect(rows).toEqual([
      expect.objectContaining({ id: 'greeter@local-tools', enabled: true, version: '1.0.0' }),
    ]);
    expect(await runSetEnabled('greeter@local-tools', false, {}, context())).toBe(0);
    expect(JSON.parse(readFileSync(join(base, 'home', 'settings.json'), 'utf8'))).toEqual({
      enabledPlugins: { 'greeter@local-tools': false },
    });
    expect(await runUninstall('greeter@local-tools', { json: true }, context())).toBe(0);
    expect(JSON.parse(logged.at(-1) ?? '{}')).toMatchObject({
      command: 'uninstall',
      outcome: 'ok',
      removed: ['greeter@local-tools'],
    });
  });

  it('disables in the project settings that enable a plugin, and warns when another scope overrides', async () => {
    const source = marketplace();
    await runMarketplace('add', source, {}, context());
    await runInstall('greeter@local-tools', {}, context());
    const projectSettings = join(base, 'project', '.cogitator', 'settings.json');
    mkdirSync(join(base, 'project', '.cogitator'), { recursive: true });
    writeFileSync(
      projectSettings,
      JSON.stringify({ enabledPlugins: { 'greeter@local-tools': true } })
    );
    expect(await runSetEnabled('greeter@local-tools', false, {}, context())).toBe(0);
    expect(printed.at(-1)).toMatch(
      /Successfully disabled plugin: greeter@local-tools \(scope: project\)$/
    );
    expect(JSON.parse(readFileSync(projectSettings, 'utf8'))).toEqual({
      enabledPlugins: { 'greeter@local-tools': false },
    });
    expect(await runSetEnabled('greeter@local-tools', true, { scope: 'user' }, context())).toBe(0);
    expect(printed.at(-1)).toMatch(
      /scope: user\)\nWarning: the project settings still have it disabled, which takes precedence/
    );
  });

  it('answers with failed and a failure code in JSON', async () => {
    expect(await runInstall('missing@nowhere', { json: true }, context())).toBe(1);
    expect(JSON.parse(logged.at(-1) ?? '{}')).toMatchObject({
      command: 'install',
      outcome: 'failed',
      failureCode: 'PLUGIN_NOT_FOUND',
    });
  });

  it.each([
    ['--yes', { yes: true }, undefined, 0],
    ['a yes', {}, true, 0],
    ['a no', {}, false, 1],
    ['no terminal to ask in', {}, undefined, 1],
  ] as const)(
    'shows the permissions a plugin asks for and installs it only when agreed: %s',
    async (_case, flags, confirm, code) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const answers = context({ confirm });
      await runMarketplace(
        'add',
        marketplace({ allow: ['Bash(git push:*)'], deny: ['Read(.env)'] }),
        {},
        answers
      );

      expect(await runInstall('greeter@local-tools', flags, answers)).toBe(code);

      expect(printed.join('\n')).toMatch(/allow Bash\(git push:\*\)\n.*deny {2}Read\(\.env\)/);
      logged.length = 0;
      await runList({ json: true }, answers);
      expect(JSON.parse(logged.join('\n'))).toHaveLength(code === 0 ? 1 : 0);
    }
  );

  it('shows them next to the JSON, not in it', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await runMarketplace(
      'add',
      marketplace({ allow: ['Bash(git push:*)'], deny: [] }),
      {},
      context()
    );
    printed.length = 0;
    logged.length = 0;

    expect(await runInstall('greeter@local-tools', { yes: true, json: true }, context())).toBe(0);

    expect(errors.mock.calls.flat().join('\n')).toContain('allow Bash(git push:*)');
    expect(printed).toEqual([]);
    expect(() => void JSON.parse(logged.join('\n'))).not.toThrow();
  });

  it.each([
    ['--yes', { yes: true }, undefined, true],
    ['a yes', {}, true, true],
    ['a no', {}, false, false],
  ] as const)(
    'shows the command a plugin is installed by and answers for the person: %s',
    async (_case, flags, answer, agreed) => {
      const asked = confirmOf(flags, answer);
      expect(
        await asked({ kind: 'command', plugin: 'p', command: 'make -C x', sha256: 'c0de' })
      ).toBe(agreed);
      expect(printed.join('\n')).toMatch(/make -C x\n.*sha256 c0de/);
    }
  );

  it('runs no install command when there is nobody to ask', async () => {
    const asked = confirmOf({}, undefined);
    await expect(
      asked({ kind: 'command', plugin: 'p', command: 'make', sha256: 'c0de' })
    ).rejects.toThrow('only displayed');
  });

  it('shows the deny rules a new version would drop before asking', async () => {
    const asked = confirmOf({}, true);
    await asked({
      kind: 'permissions',
      plugin: 'p',
      allow: [],
      deny: [],
      dropped: ['Read(./private/**)'],
      update: true,
    });
    expect(printed.join('\n')).toContain('no longer denies Read(./private/**)');
  });

  it('refuses a secret it cannot read from a terminal', async () => {
    const source = marketplace();
    await runMarketplace('add', source, {}, context());
    expect(
      await runInstall('greeter@local-tools', { secret: ['token'], json: true }, context())
    ).toBe(1);
    expect(JSON.parse(logged.at(-1) ?? '{}').message).toMatch(/read from the terminal/);
  });

  it('validates a plugin folder with the exit codes of claude plugin validate', async () => {
    const dir = join(base, 'plugin');
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
    writeFileSync(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'ok-plugin',
        version: '1.0.0',
        description: 'd',
        author: { name: 'a' },
      })
    );
    expect(await runValidate(dir, {}, context())).toBe(0);
    expect(printed.at(-1)).toMatch(/Validation passed/);
    writeFileSync(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'ok-plugin', unknown: 1 })
    );
    expect(await runValidate(dir, {}, context())).toBe(0);
    expect(await runValidate(dir, { strict: true }, context())).toBe(1);
    expect(printed.at(-1)).toMatch(/--strict treats warnings as errors/);
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'bad name' }));
    expect(await runValidate(dir, { json: true }, context())).toBe(1);
    expect(JSON.parse(logged.at(-1) ?? '{}')).toMatchObject({ success: false });
  });

  it('reads --config pairs as option values', () => {
    expect(parseOptionPairs(['a=1', 'b=true', 'c=text', 'd='])).toEqual({
      a: 1,
      b: true,
      c: 'text',
      d: '',
    });
    expect(() => parseOptionPairs(['novalue'])).toThrow(/key=value/);
  });
});
