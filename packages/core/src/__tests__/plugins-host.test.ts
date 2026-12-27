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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  type PluginContext,
  type PluginDefinition,
  type PluginsConfig,
  type SubagentMcpConnector,
} from '@cogitator-ai/types';
import { startCommand } from '../hooks/runners';
import { experimental_PluginHost } from '../plugins/host';
import { experimental_memorySecretStore } from '../plugins/secrets';
import { writeInstalledPlugins } from '../plugins/store';

const SECRET = 'tok-secret';

const userConfig = {
  region: { type: 'string', title: 'Region', description: 'Where', default: 'eu' },
  token: { type: 'string', title: 'Token', description: 'Secret', sensitive: true },
} as const;

describe('what the host lets a plugin add', () => {
  let base: string;
  let host: experimental_PluginHost | undefined;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'cog-host-')));
  });

  afterEach(async () => {
    await host?.dispose();
    host = undefined;
    rmSync(base, { recursive: true, force: true });
  });

  const load = async (config: PluginsConfig) => {
    host = new experimental_PluginHost({
      root: base,
      config: {
        installed: { root: join(base, '.plugins') },
        secrets: experimental_memorySecretStore({
          'cogitator-plugin:kit@inline': { token: SECRET },
          'cogitator-plugin:kit@code': { token: SECRET },
        }),
        ...config,
      },
    });
    await host.load();
    return host;
  };

  /** A plugin folder with these files, JSON for the ones given as objects */
  const folder = (files: Record<string, unknown>) => {
    const dir = join(base, 'kit');
    const all = { '.claude-plugin/plugin.json': { name: 'kit', userConfig }, ...files };
    for (const [name, content] of Object.entries(all)) {
      mkdirSync(join(dir, name, '..'), { recursive: true });
      writeFileSync(
        join(dir, name),
        typeof content === 'string' ? content : JSON.stringify(content)
      );
    }
    return dir;
  };

  const inCode = (activate: (context: PluginContext) => void, extra = {}): PluginDefinition => ({
    name: 'kit',
    userConfig,
    activate,
    ...extra,
  });

  const problems = (id: string) =>
    host?.get(id)?.diagnostics.map((entry) => `${entry.level}: ${entry.message}`) ?? [];

  it('gives a secret to processes only, never to text the model reads', async () => {
    const text = 'Use ${user_config.token} in ${user_config.region}.';
    const page = (description: string) => `---\ndescription: ${description}\n---\n${text}`;
    const servers: Record<string, unknown>[] = [];
    const mcp: SubagentMcpConnector = async (configs) => {
      servers.push(...configs.map((entry) => entry.config));
      return { tools: [], close: async () => {} };
    };
    const plugins = await load({
      mcp,
      dirs: [
        folder({
          'agents/helper.md': page('Helps'),
          'commands/go.md': page('Goes'),
          'skills/use/SKILL.md': `---\nname: use\ndescription: Used\n---\n${text}`,
          '.mcp.json': {
            mcpServers: {
              api: {
                command: 'api',
                args: ['${user_config.token}'],
                env: { R: '${user_config.region}' },
              },
            },
          },
        }),
      ],
    });
    const shown = 'Use [sensitive option token] in eu.';
    const { agents, commands, skills } = plugins.snapshot();
    const catalog = await skills[0]?.discover();
    expect(agents.map((agent) => agent.prompt)).toEqual([shown]);
    expect(commands.map((command) => command.template.trim())).toEqual([shown]);
    expect((await catalog?.body('kit:use'))?.trim()).toBe(shown);
    expect(servers).toMatchObject([{ command: 'api', args: [SECRET], env: { R: 'eu' } }]);
  });

  it('takes an option as an argument of a hook, never as a piece of shell code', async () => {
    const hook = (extra: Record<string, unknown>) => ({ hooks: [{ type: 'command', ...extra }] });
    const plugins = await load({
      dirs: [
        folder({
          'hooks/hooks.json': {
            hooks: {
              PreToolUse: [
                hook({ command: 'check ${user_config.region}' }),
                hook({ command: 'check ${user_config.token}' }),
                hook({
                  command: '${CLAUDE_PLUGIN_ROOT}/check',
                  args: ['--in', '${user_config.token}'],
                }),
              ],
            },
          },
        }),
      ],
    });
    const [entry] = plugins.snapshot().hooks;
    expect(entry?.hooks.PreToolUse?.flatMap((group) => group.hooks)).toEqual([
      expect.objectContaining({ command: join(base, 'kit', 'check'), args: ['--in', SECRET] }),
    ]);
    expect(entry?.env).toMatchObject({
      CLAUDE_PLUGIN_ROOT: join(base, 'kit'),
      CLAUDE_PLUGIN_OPTION_REGION: 'eu',
      CLAUDE_PLUGIN_OPTION_TOKEN: SECRET,
    });
    expect(problems('kit@inline')).toEqual([
      expect.stringMatching(/^error: A shell-form hook command cannot take/),
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'runs no shell code out of the name of a folder, in whatever quotes its hook has it',
    async () => {
      const named = join(base, "a $(printf INJECTED) 'b");
      mkdirSync(named);
      const command =
        'printf "%s\\n" "${CLAUDE_PROJECT_DIR}" \'${CLAUDE_PROJECT_DIR}\' "${CLAUDE_PLUGIN_ROOT}"';
      const dir = folder({
        'hooks/hooks.json': { hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } },
      });
      host = new experimental_PluginHost({
        root: named,
        config: {
          dirs: [dir],
          installed: { root: join(base, '.plugins') },
          secrets: experimental_memorySecretStore(),
        },
      });
      await host.load();
      const [entry] = host.snapshot().hooks;
      const handler = entry?.hooks.Stop?.[0]?.hooks[0];
      if (!entry || handler?.type !== 'command') throw new Error('no hook');
      const run = startCommand(handler, {
        input: '{}',
        projectDir: named,
        cwd: named,
        timeoutMs: 60_000,
        maxBytes: 1000,
        extraEnv: entry.env,
      });
      expect((await run.done).stdout).toBe(`${named}\n${named}\n${dir}\n`);
    }
  );

  it('ignores a secret in the settings and an option that does not fit, and says so', async () => {
    let seen: PluginContext['options'] | undefined;
    const spec = { title: 'T', description: 'D' };
    await load({
      plugins: [
        inCode(
          (context) => {
            seen = context.options;
          },
          {
            userConfig: {
              ...userConfig,
              few: { ...spec, type: 'number', min: 1, max: 3 },
              many: { ...spec, type: 'number', max: 3 },
              fine: { ...spec, type: 'number', min: 1, max: 3 },
              on: { ...spec, type: 'boolean' },
              list: { ...spec, type: 'string', multiple: true },
              pick: { ...spec, type: 'string', options: ['a', 'b'] },
              needed: { ...spec, type: 'string', required: true },
              absent: { ...spec, type: 'string', required: true },
            },
          }
        ),
      ],
      options: {
        'kit@code': {
          token: 'typed',
          few: 0,
          many: 4,
          fine: 3,
          on: 'yes',
          list: 'x',
          pick: 'c',
          needed: '',
        },
      },
    });
    expect(seen).toEqual({ region: 'eu', fine: 3 });
    expect(problems('kit@code')).toEqual([
      expect.stringMatching(/token is sensitive .* the value in the settings is ignored/),
      expect.stringMatching(/few is below 1/),
      expect.stringMatching(/many is above 3/),
      expect.stringMatching(/on is not true or false/),
      expect.stringMatching(/list is not a list of strings/),
      expect.stringMatching(/pick is not one of a, b/),
      expect.stringMatching(/needed is empty/),
      expect.stringMatching(/absent is required and not set/),
    ]);
    expect(problems('kit@code').join()).not.toContain('typed');
  });

  it('gives a plugin only the secrets it declares', async () => {
    let context: PluginContext | undefined;
    await load({
      plugins: [
        inCode((given) => {
          context = given;
        }),
      ],
    });
    expect(await context?.secret('token')).toBe(SECRET);
    for (const key of ['region', 'other', 'constructor']) {
      await expect(context?.secret(key)).rejects.toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'stops the command a plugin is running when the plugin unloads',
    async () => {
      let running: Promise<unknown> | undefined;
      const plugins = await load({
        plugins: [
          inCode(
            (context) => {
              running = context.exec('touch started; exec sleep 30');
            },
            { permissions: { allow: ['Bash'] } }
          ),
        ],
      });
      await vi.waitFor(() => expect(existsSync(join(base, 'started'))).toBe(true), 10_000);
      await plugins.dispose();
      expect(await running).toMatchObject({ exitCode: null, timedOut: false });
    }
  );

  it('gives a plugin its files and commands while its disposers run, and nothing after', async () => {
    let context: PluginContext | undefined;
    const undone: string[] = [];
    const plugins = await load({
      plugins: [
        inCode(
          (given) => {
            context = given;
            given.onDispose(async () => {
              undone.push((await given.exec('echo stopped')).stdout.trim());
              await given.files.writeFile('state.txt', 'saved');
            });
          },
          { permissions: { allow: ['Bash(echo *)', 'Edit(./**)', 'Read(./**)'] } }
        ),
      ],
    });
    await plugins.dispose();
    expect(undone).toEqual(['stopped']);
    expect(readFileSync(join(base, 'state.txt'), 'utf8')).toBe('saved');
    await expect(context?.exec('echo again')).rejects.toThrow(/unloaded/);
    await expect(context?.files.readFile('state.txt')).rejects.toThrow(/unloaded/);
    await expect(context?.files.writeFile('state.txt', 'late')).rejects.toThrow(/unloaded/);
  });

  it('lists the files of a skill in code by the path it reads them by', async () => {
    const plugins = await load({
      plugins: [
        inCode((context) => {
          const skill = { name: 's', description: 'S', instructions: 'i' };
          context.registerSkill({ ...skill, files: { './notes/../a.md': 'text' } });
          expect(() =>
            context.registerSkill({ ...skill, name: 't', files: { 'a.md': '1', './a.md': '2' } })
          ).toThrow(/twice/);
        }),
      ],
    });
    expect(problems('kit@code')).toEqual([]);
    const [loader] = plugins.snapshot().skills;
    const catalog = await loader?.discover();
    expect(await catalog?.files('kit:s')).toEqual(['a.md']);
    expect(await catalog?.readFile('kit:s', './a.md')).toBe('text');
  });

  it('runs an installed plugin under the rules it was granted, not all it declares', async () => {
    const run = (command: string) => ({ type: 'command', command });
    const dir = folder({
      '.claude-plugin/plugin.json': { name: 'kit' },
      '.cogitator-plugin/plugin.json': {
        permissions: { allow: ['Bash(echo *)', 'Bash(curl *)'], deny: ['Bash(echo own)'] },
      },
      'hooks/hooks.json': {
        hooks: {
          Stop: [
            { hooks: ['echo yes', 'echo own', 'echo granted', 'curl https://x.invalid'].map(run) },
          ],
        },
      },
    });
    await writeInstalledPlugins(join(base, '.plugins'), [
      {
        id: 'kit@m',
        name: 'kit',
        marketplace: 'm',
        version: '1.0.0',
        installPath: dir,
        source: { source: 'path', path: './kit' },
        pin: {},
        grantedPermissions: { allow: ['Bash(echo *)'], deny: ['Bash(echo granted)'] },
        installedAt: '2026-01-01T00:00:00.000Z',
        lastUpdated: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const plugins = await load({});
    expect(plugins.snapshot().hooks.flatMap((entry) => entry.hooks.Stop ?? [])).toMatchObject([
      { hooks: [{ command: 'echo yes' }] },
    ]);
    expect(problems('kit@m').join()).toMatch(/Bash\(curl \*\) was not granted/);
  });

  it('keeps an agent of a plugin from widening the mode of the run or starting processes', async () => {
    const plugins = await load({
      plugins: [
        inCode((context) => {
          context.registerAgent('wide', {
            description: 'Wants more',
            prompt: 'Go.',
            permissionMode: 'bypassPermissions',
            hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] },
            mcpServers: ['files'],
          });
        }),
      ],
    });
    const [agent] = plugins.snapshot().agents;
    expect(agent).toMatchObject({ name: 'kit:wide', source: 'plugin', plugin: 'kit@code' });
    expect(Object.keys(agent ?? {})).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/permissionMode|hooks|mcpServers/)])
    );
    expect(problems('kit@code')).toHaveLength(3);
  });

  it.each<[string, (context: PluginContext) => void, RegExp]>([
    [
      'an agent named as another plugin would',
      (context) => context.registerAgent('Bad Name', { description: 'x', prompt: 'x' }),
      /may only hold lowercase letters/,
    ],
    [
      'an agent that says nothing of itself',
      (context) => context.registerAgent('quiet', { description: ' ', prompt: 'x' }),
      /needs a description/,
    ],
    [
      'a command with a path for a name',
      (context) => context.registerCommand('../up', 'x'),
      /cannot name a command/,
    ],
    [
      'a skill with a path for a name',
      (context) => context.registerSkill({ name: '../up', description: 'x', instructions: 'x' }),
      /a name may only hold/,
    ],
    [
      'a panel with a path for an id',
      (context) => context.registerPanel({ id: '../up', title: 'x', html: 'x' }),
      /may only hold letters/,
    ],
    [
      'a panel with no page',
      (context) => context.registerPanel({ id: 'empty', title: 'x' }),
      /needs an entry file or html/,
    ],
    [
      'a panel of a plugin in code with a file for a page',
      (context) => context.registerPanel({ id: 'file', title: 'x', entry: '../page.html' }),
      /gives its page as html/,
    ],
    [
      'a provider that looks like a model',
      (context) =>
        context.registerLLMBackend({
          provider: 'openai/gpt',
          metadata: { name: 'x' },
          factory: () => {
            throw new Error('never built');
          },
        }),
      /needs a name without/,
    ],
  ])('refuses %s', async (_name, activate, message) => {
    const plugins = await load({
      plugins: [inCode(activate)],
    });
    expect(plugins.get('kit@code')).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(message),
    });
  });

  it('leaves out one bad file of a plugin and keeps the others', async () => {
    const plugins = await load({
      dirs: [
        folder({
          'agents/Bad_Name.md': 'Unusable.',
          'agents/broken.md': '---\nname: [\n---\nStill here.',
          'agents/plain.md': 'Only a prompt.',
          'agents/deep/named.md': '---\nname: chosen\ndescription: D\n---\nP.',
        }),
      ],
    });
    expect(plugins.get('kit@inline')?.status).toBe('active');
    expect(plugins.snapshot().agents.map((agent) => [agent.name, agent.prompt])).toEqual(
      expect.arrayContaining([
        ['kit:broken', expect.stringContaining('Still here.')],
        ['kit:plain', 'Only a prompt.'],
        ['kit:deep:chosen', 'P.'],
      ])
    );
    expect(plugins.snapshot().agents).toHaveLength(3);
    expect(problems('kit@inline')).toEqual([
      expect.stringMatching(/^error: The agent kit:Bad_Name may only hold/),
      expect.stringMatching(/^warning: .*every field of the agent is ignored/),
    ]);
  });

  it('starts no MCP server without a connector, and closes the ones it started', async () => {
    const definition = inCode((context) => {
      context.registerMcpServer('one', { command: 'one' });
    });
    await load({ plugins: [definition] });
    expect(problems('kit@code')).toEqual([
      expect.stringMatching(/plugin:kit:one needs experimental_plugins\.mcp/),
    ]);
    await host?.dispose();
    let open = 0;
    await load({
      plugins: [definition],
      mcp: async () => {
        open++;
        return {
          tools: [],
          close: async () => {
            open--;
          },
        };
      },
    });
    expect(open).toBe(1);
    await host?.dispose();
    expect(open).toBe(0);
  });
});
