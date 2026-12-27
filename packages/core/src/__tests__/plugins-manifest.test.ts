import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketplacePluginEntry } from '@cogitator-ai/types';
import {
  experimental_validatePlugin,
  readPluginLayout,
  pluginNameProblem,
  withoutTrailingSlashes,
} from '../plugins/manifest';
import { marketplaceSourceOf } from '../plugins/install/marketplace';
import { satisfies, maxSatisfying, isValidRange } from '../plugins/semver';
import { PluginFolderSkills } from '../plugins/skills';
import {
  shellCommand,
  substitute,
  pluginEnvironment,
  substituteServer,
  type PluginVariables,
} from '../plugins/variables';

const FIXTURES = join(__dirname, 'fixtures', 'plugins');

describe('plugin manifests', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cog-manifest-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (path: string, text: string) => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  };

  it('validates the Claude Code fixture as claude plugin validate does', async () => {
    const result = await experimental_validatePlugin(join(FIXTURES, 'deploy-tools'));
    expect(result.ok).toBe(true);
    expect(result.format).toBe('claude');
    expect(result.manifest).toMatchObject({
      name: 'deploy-tools',
      version: '1.2.0',
      displayName: 'Deploy Tools',
    });
    expect(result.errors).toEqual([]);
    const strict = await experimental_validatePlugin(join(FIXTURES, 'deploy-tools'), {
      strict: true,
    });
    expect(strict.ok).toBe(strict.warnings.length === 0);
  });

  it('finds every component in the standard layout, with names as Claude Code gives them', async () => {
    const layout = await readPluginLayout(join(FIXTURES, 'deploy-tools'));
    expect(layout.commandFiles.map((file) => file.name).sort()).toEqual(['db:migrate', 'status']);
    expect(layout.agentFiles.map((file) => file.name).sort()).toEqual(['notes', 'review:security']);
    expect(layout.skillDirs).toHaveLength(1);
    expect(layout.hooks).toHaveLength(1);
    expect(Object.keys(layout.mcpServers)).toEqual(['deploy-api']);
    expect(layout.fatal).toEqual([]);
  });

  it('loads a folder without a manifest, named after the folder', async () => {
    write('commands/hi.md', 'Hi.');
    const layout = await readPluginLayout(dir, { fallbackName: 'bare' });
    expect(layout.manifest.name).toBe('bare');
    expect(layout.commandFiles.map((file) => file.name)).toEqual(['hi']);
  });

  it('strips an unknown top-level field with a warning and fails on an unknown userConfig key', async () => {
    write(
      '.claude-plugin/plugin.json',
      JSON.stringify({
        name: 'x',
        colour: 'blue',
        userConfig: { a: { type: 'string', title: 'A', description: 'a', secret: true } },
      })
    );
    const result = await experimental_validatePlugin(dir);
    expect(result.warnings.map((entry) => entry.message)).toContain(
      "Unknown field 'colour', it is stripped"
    );
    expect(result.ok).toBe(false);
    expect(result.errors[0]?.message).toMatch(/userConfig/);
    const layout = await readPluginLayout(dir);
    expect(layout.fatal.length).toBeGreaterThan(0);
  });

  it('checks component paths: ./ prefix, existence, containment and links', async () => {
    write('outside/agent.md', '---\nname: a\ndescription: d\n---\nx');
    mkdirSync(join(dir, 'plugin'));
    symlinkSync(join(dir, 'outside'), join(dir, 'plugin', 'linked'));
    writeFileSync(join(dir, 'plugin', 'real.md'), 'r');
    mkdirSync(join(dir, 'plugin', '.claude-plugin'));
    writeFileSync(
      join(dir, 'plugin', '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'paths',
        commands: [
          'commands/foo.md',
          './missing.md',
          './linked/agent.md',
          './real.md',
          './../outside/agent.md',
        ],
      })
    );
    const layout = await readPluginLayout(join(dir, 'plugin'));
    expect(layout.diagnostics.map((entry) => entry.message)).toEqual([
      'commands path must start with "./": commands/foo.md',
      'commands path not found: ./missing.md',
      'commands path escapes plugin directory: ./linked/agent.md',
      'Path contains ".." which could be a path traversal attempt: ./../outside/agent.md',
    ]);
    expect(layout.commandFiles.map((file) => file.name)).toEqual(['real']);
  });

  it('leaves out default components that are links out of the plugin', async () => {
    write('outside/hooks.json', JSON.stringify({ hooks: { Stop: [] } }));
    write('outside/mcp.json', JSON.stringify({ mcpServers: { far: { command: 'far' } } }));
    write('outside/skills/far/SKILL.md', '---\nname: far\ndescription: Far\n---\nFar.');
    write('outside/notes/far.md', 'Far.');
    write('plugin/real/near.md', 'Near.');
    mkdirSync(join(dir, 'plugin', 'hooks'));
    const link = (from: string, to: string) =>
      symlinkSync(join(dir, ...from.split('/')), join(dir, 'plugin', to));
    link('outside/hooks.json', 'hooks/hooks.json');
    link('outside/mcp.json', '.mcp.json');
    link('outside/skills', 'skills');
    link('outside/notes', 'agents');
    link('plugin/real', 'commands');
    const layout = await readPluginLayout(join(dir, 'plugin'));
    expect(layout).toMatchObject({ hooks: [], mcpServers: {}, skillDirs: [], agentFiles: [] });
    expect(layout.commandFiles.map((file) => file.name)).toEqual(['near']);
    expect(layout.diagnostics.map((entry) => entry.message).sort()).toEqual([
      '.mcp.json is a link that leaves the plugin, it is skipped',
      'agents is a link that leaves the plugin, it is skipped',
      'hooks/hooks.json is a link that leaves the plugin, it is skipped',
      'skills is a link that leaves the plugin, it is skipped',
    ]);
  });

  it('says which field of a marketplace entry has the wrong type', async () => {
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'typed' }));
    const read = (fields: object) =>
      readPluginLayout(dir, {
        entry: { name: 'typed', source: './', ...fields } as MarketplacePluginEntry,
      });
    expect((await read({ skills: [5] })).fatal).toEqual([
      expect.stringMatching(/^marketplace entry skills: /),
    ]);
    const listed = await read({ homepage: 'not a url' });
    expect(listed.fatal).toEqual([]);
    expect(listed.manifest.homepage).toBeUndefined();
    expect(listed.diagnostics).toMatchObject([
      { level: 'warning', message: expect.stringMatching(/^marketplace entry homepage: /) },
    ]);
  });

  const spec = { type: 'string', title: 'T', description: 'D' };

  it.each<[string, Record<string, unknown>, RegExp]>([
    [
      'choices for a number',
      { userConfig: { a: { ...spec, type: 'number', options: ['1'] } } },
      /userConfig/,
    ],
    [
      'choices for a list',
      { userConfig: { a: { ...spec, multiple: true, options: ['x'] } } },
      /userConfig/,
    ],
    [
      'choices for a secret',
      { userConfig: { a: { ...spec, sensitive: true, options: ['x'] } } },
      /userConfig/,
    ],
    [
      'a default that is no choice',
      { userConfig: { a: { ...spec, options: ['x'], default: 'y' } } },
      /default must be one of options/,
    ],
    [
      'a range that is none',
      { engines: { cogitator: 'newest' } },
      /"newest" is not a semver range/,
    ],
    ['another name in the two files', { name: 'other' }, /the names must agree/],
  ])('fails a plugin whose Cogitator manifest has %s', async (_name, fields, message) => {
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'kit' }));
    write('.cogitator-plugin/plugin.json', JSON.stringify(fields));
    expect((await readPluginLayout(dir)).fatal.join()).toMatch(message);
  });

  it.each(['{ "name": ', '["kit"]'])('fails a plugin whose manifest is %s', async (text) => {
    write('.claude-plugin/plugin.json', text);
    expect((await readPluginLayout(dir)).fatal).toHaveLength(1);
  });

  it('leaves out the MCP servers and panels it cannot use, and says which', async () => {
    write('a.html', 'a');
    write(
      '.cogitator-plugin/plugin.json',
      JSON.stringify({
        name: 'kit',
        ui: {
          panels: [
            { id: 'one', title: 'One', entry: './a.html' },
            { id: 'one', title: 'Again', entry: './a.html' },
            { id: 'two', title: 'Two', entry: './gone.html' },
          ],
        },
      })
    );
    write(
      '.mcp.json',
      JSON.stringify({
        mcpServers: { text: 'x', empty: {}, relative: { url: '/mcp' }, good: { command: 'x' } },
      })
    );
    const layout = await readPluginLayout(dir);
    expect(Object.keys(layout.mcpServers)).toEqual(['good']);
    expect(layout.panels.map((panel) => panel.spec.title)).toEqual(['One']);
    expect(layout.diagnostics.map((entry) => entry.message)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/"text": not an object/),
        expect.stringMatching(/"empty": it needs a command or a url/),
        expect.stringMatching(/"relative": url is not an absolute URL/),
        expect.stringMatching(/two panels with the id "one"/),
        expect.stringMatching(/not found: \.\/gone\.html/),
      ])
    );
  });

  it('lets the manifest replace the default command and agent folders, warning about the folder left out', async () => {
    write(
      '.claude-plugin/plugin.json',
      JSON.stringify({ name: 'replace', commands: './extra/', agents: ['./custom/one.md'] })
    );
    write('commands/default.md', 'Default.');
    write('extra/chosen.md', 'Chosen.');
    write('agents/skipped.md', '---\nname: skipped\ndescription: s\n---\n');
    write('custom/one.md', '---\nname: one\ndescription: o\n---\n');
    const layout = await readPluginLayout(dir);
    expect(layout.commandFiles.map((file) => file.name)).toEqual(['chosen']);
    expect(layout.agentFiles.map((file) => file.name)).toEqual(['one']);
    expect(layout.diagnostics.map((entry) => entry.message)).toEqual([
      'Default commands/ folder is ignored because the manifest sets "commands"',
      'Default agents/ folder is ignored because the manifest sets "agents"',
    ]);
  });

  it('reads inline commands, hook files that need their wrapper, and .mcp.json with or without it', async () => {
    write(
      '.claude-plugin/plugin.json',
      JSON.stringify({
        name: 'inline',
        commands: {
          about: { content: 'About it.', description: 'About' },
          both: { content: 'x', source: './x.md' },
        },
        hooks: ['./more-hooks.json', { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] }],
        mcpServers: [{ second: { url: 'https://mcp.example.com/' } }, './server.mcpb'],
      })
    );
    write('more-hooks.json', JSON.stringify({ PreToolUse: [] }));
    write('.mcp.json', JSON.stringify({ first: { command: 'node', args: ['s.js'] } }));
    const layout = await readPluginLayout(dir);
    expect(layout.inlineCommands.map((command) => command.name)).toEqual(['about']);
    expect(layout.hooks.map((source) => source.source)).toEqual([
      join('.claude-plugin', 'plugin.json'),
    ]);
    expect(Object.keys(layout.mcpServers)).toEqual(['first', 'second']);
    const messages = layout.diagnostics.map((entry) => entry.message);
    expect(messages).toContain('commands.both must set exactly one of source and content');
    expect(messages).toContain(
      'Failed to load hooks: the file must hold its events under a top-level "hooks" key'
    );
    expect(messages.some((text) => text.includes('MCP bundles'))).toBe(true);
  });

  it('merges a marketplace entry into the manifest by strict mode', async () => {
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'entry', version: '1.0.0' }));
    write('commands/own.md', 'Own.');
    write('extra/more.md', 'More.');
    const strict = await readPluginLayout(dir, {
      entry: {
        name: 'entry',
        source: './',
        commands: ['./extra/more.md'],
        description: 'From the entry',
        version: '9.9.9',
      },
    });
    expect(strict.commandFiles.map((file) => file.name).sort()).toEqual(['more', 'own']);
    expect(strict.manifest).toMatchObject({ description: 'From the entry', version: '1.0.0' });
    const loose = await readPluginLayout(dir, {
      entry: { name: 'entry', source: './', strict: false, commands: ['./extra/more.md'] },
    });
    expect(loose.fatal).toEqual([
      'Plugin entry has conflicting manifests: both plugin.json and marketplace entry specify components',
    ]);
  });

  it('keeps the default agents and commands folders when a strict entry adds its own', async () => {
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'kit' }));
    write('agents/rev.md', '---\nname: rev\ndescription: Reviews\n---\nReview.');
    write('extra/extra.md', '---\nname: extra\ndescription: Extra\n---\nExtra.');
    write('more/cmd.md', 'More.');
    const layout = await readPluginLayout(dir, {
      entry: {
        name: 'kit',
        source: './',
        agents: ['./extra/extra.md'],
        commands: ['./more/cmd.md'],
      },
    });
    expect(layout.agentFiles.map((file) => file.name).sort()).toEqual(['extra', 'rev']);
    expect(layout.commandFiles.map((file) => file.name)).toEqual(['cmd']);
    expect(layout.diagnostics.filter((entry) => entry.level === 'error')).toEqual([]);
    expect(layout.fatal).toEqual([]);
  });

  it("replaces the manifest's hooks of an event with a strict entry's", async () => {
    write('.claude-plugin/plugin.json', JSON.stringify({ name: 'hooked' }));
    write(
      'hooks/hooks.json',
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo manifest-stop' }] }],
          SessionStart: [{ hooks: [{ type: 'command', command: 'echo manifest-start' }] }],
        },
      })
    );
    const layout = await readPluginLayout(dir, {
      entry: {
        name: 'hooked',
        source: './',
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo entry-stop' }] }] },
      },
    });
    const commands = layout.hooks.flatMap((source) =>
      Object.entries(source.hooks).flatMap(([event, groups]) =>
        (groups ?? []).flatMap((group) =>
          group.hooks.map(
            (handler) => `${event} ${handler.type === 'command' ? handler.command : ''}`
          )
        )
      )
    );
    expect(commands.sort()).toEqual(['SessionStart echo manifest-start', 'Stop echo entry-stop']);
  });

  it('loads only the skills a root-source entry lists, not the whole skills folder', async () => {
    write('skills/xlsx/SKILL.md', '---\nname: xlsx\ndescription: Sheets\n---\nSheets.');
    write('skills/docx/SKILL.md', '---\nname: docx\ndescription: Docs\n---\nDocs.');
    write('skills/art/SKILL.md', '---\nname: art\ndescription: Art\n---\nArt.');
    const layout = await readPluginLayout(dir, {
      entry: {
        name: 'document-skills',
        source: './',
        strict: false,
        skills: ['./skills/xlsx', './skills/docx'],
      },
    });
    expect(layout.skillDirs.map((path) => path.split(/[\\/]/).pop()).sort()).toEqual([
      'docx',
      'xlsx',
    ]);
  });

  it('names a skill at the plugin root after its frontmatter, else after the plugin', async () => {
    const named = join(dir, 'named');
    mkdirSync(named, { recursive: true });
    writeFileSync(join(named, 'SKILL.md'), '---\nname: pdf-tools\ndescription: PDFs\n---\nPDFs.');
    const bare = join(dir, 'bare');
    mkdirSync(bare, { recursive: true });
    writeFileSync(join(bare, 'SKILL.md'), '---\nname: bare\ndescription: Bare\n---\nBare.');
    const variables = { options: {}, secrets: {} };
    const first = await new PluginFolderSkills('kit', [named], variables, true).discover();
    const second = await new PluginFolderSkills('solo', [bare], variables, true).discover();
    expect(first.skills.map((skill) => skill.name)).toEqual(['kit:pdf-tools']);
    expect(second.skills.map((skill) => skill.name)).toEqual(['solo:solo']);
  });

  it('trims trailing slashes in one pass, however many slashes a path holds', () => {
    const slashes = '/'.repeat(200_000);
    const started = performance.now();
    expect(withoutTrailingSlashes(`${slashes}x`)).toBe(`${slashes}x`);
    expect(withoutTrailingSlashes(`./commands${slashes}`)).toBe('./commands');
    expect(withoutTrailingSlashes(slashes)).toBe('');
    expect(
      marketplaceSourceOf(`https://github.com/team/tools${slashes}a`, dir).source
    ).toBeDefined();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('ignores a dependency with an invalid range instead of failing the plugin', async () => {
    write(
      '.claude-plugin/plugin.json',
      JSON.stringify({ name: 'loose', dependencies: [{ name: 'lib', version: 'not a range' }] })
    );
    const layout = await readPluginLayout(dir);
    expect(layout.fatal).toEqual([]);
    expect(layout.manifest.dependencies).toEqual([]);
    expect(layout.diagnostics.map((entry) => entry.message)).toContain(
      'dependencies: "not a range" of lib is not a semver range, the dependency is ignored'
    );
  });

  it('extends a Claude Code manifest with the Cogitator one', async () => {
    write(
      '.claude-plugin/plugin.json',
      JSON.stringify({ name: 'ext', version: '1.0.0', main: './ignored.js' })
    );
    write(
      '.cogitator-plugin/plugin.json',
      JSON.stringify({
        main: './main.mjs',
        permissions: { allow: ['Read(./x)'] },
        engines: { cogitator: '>=0.70' },
        version: '1.1.0',
      })
    );
    write('main.mjs', 'export default {};');
    const layout = await readPluginLayout(dir);
    expect(layout.format).toBe('cogitator');
    expect(layout.manifest).toMatchObject({
      name: 'ext',
      version: '1.1.0',
      permissions: { allow: ['Read(./x)'] },
      engines: { cogitator: '>=0.70' },
    });
    expect(layout.main).toMatch(/main\.mjs$/);
    expect(layout.diagnostics.map((entry) => entry.message)).toContain(
      `main belongs in ${join('.cogitator-plugin', 'plugin.json')}, it is ignored here`
    );
  });

  it.each([
    ['', /./],
    ['two words', /spaces/],
    ['a@b', /"@"/],
    ['a:b', /":"/],
    ['a/b', /path separator/],
    ['a\\b', /path separator/],
    ['..', /./],
    ['a\u202eb', /bidirectional/],
    ['a\u0007b', /./],
  ])('refuses the plugin name %j', (name, problem) => {
    expect(pluginNameProblem(name)).toMatch(problem);
  });

  it('takes a plain plugin name', () => {
    expect(pluginNameProblem('deploy-tools')).toBeUndefined();
  });
});

describe('plugin semver', () => {
  it.each([
    ['~2.1.0', '2.1.5', '2.2.0'],
    ['~2', '2.9.0', '3.0.0'],
    ['~>1.2', '1.2.9', '1.3.0'],
    ['^2.0', '2.9.0', '3.0.0'],
    ['^0.2.3', '0.2.9', '0.3.0'],
    ['^0.0.3', '0.0.3', '0.0.4'],
    ['^0', '0.9.0', '1.0.0'],
    ['1.2', '1.2.7', '1.3.0'],
    ['1.x', '1.9.9', '2.0.0'],
    ['=1.2.3', '1.2.3', '1.2.4'],
    ['v1.2.3', '1.2.3', '1.2.2'],
    ['>1.2', '1.3.0', '1.2.9'],
    ['>1', '2.0.0', '1.9.9'],
    ['>1.2.3', '1.2.4', '1.2.3'],
    ['>=1.2.3', '1.2.3', '1.2.2'],
    ['<1.2', '1.1.9', '1.2.0'],
    ['<1.2.3', '1.2.2', '1.2.3'],
    ['<=1.2', '1.2.9', '1.3.0'],
    ['<=1', '1.9.9', '2.0.0'],
    ['<=1.2.3', '1.2.3', '1.2.4'],
    ['>= 1.2 < 2', '1.2.3', '2.0.0'],
    ['1.2 - 1.6', '1.6.9', '1.7.0'],
    ['1.2.3 - 2', '2.9.0', '1.2.2'],
    ['1.2.3 - 1.4.0', '1.4.0', '1.4.1'],
    ['1.x || >=3', '3.1.0', '2.0.0'],
    ['', '5.0.0', '5.0.0-beta'],
    ['^2.0.0-0', '2.0.0-beta.1', '2.1.0-beta.1'],
    ['^2.0.0', '2.0.0', '2.0.0-beta.1'],
    ['>1.0.0-alpha.2', '1.0.0-alpha.10', '1.0.0-alpha.1'],
    ['>1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-alpha'],
    ['>=1.0.0-rc', '1.0.0', '1.0.0-beta'],
  ])('%s takes %s and not %s', (range, inside, outside) => {
    expect([satisfies(inside, range), satisfies(outside, range)]).toEqual([true, false]);
  });

  it.each(['not a range', '1.2.3.4', '^', '1 - y', '1.2 || latest'])('%j is no range', (range) => {
    expect(isValidRange(range)).toBe(false);
    expect(satisfies('1.2.3', range)).toBe(false);
  });

  it('picks the highest version of a range, in any order, skipping what is no version', () => {
    expect(maxSatisfying(['2.1.9', '2.1.10', 'latest', '2.2.0', '2.1.0'], '~2.1.0')).toBe('2.1.10');
    expect(maxSatisfying(['1.0.0'], '^2.0.0')).toBeUndefined();
  });
});

describe('plugin variables', () => {
  const variables: PluginVariables = {
    root: '/plugins/deploy',
    data: '/data/deploy',
    options: { endpoint: 'https://x', tags: ['a', 'b'] },
    secrets: { token: 's3cret' },
  };

  it('puts paths and options in, secrets only where they are needed', () => {
    expect(
      substitute(
        '${CLAUDE_PLUGIN_ROOT}/x ${COGITATOR_PLUGIN_DATA} ${user_config.endpoint} ${user_config.tags}',
        variables,
        'placeholder'
      )
    ).toBe('/plugins/deploy/x /data/deploy https://x a,b');
    expect(substitute('${user_config.token}', variables, 'placeholder')).toBe(
      '[sensitive option token]'
    );
    expect(substitute('${user_config.token}', variables, 'value')).toBe('s3cret');
    expect(substitute('${user_config.unset} ${OTHER}', variables, 'value')).toBe(
      '${user_config.unset} ${OTHER}'
    );
  });

  it.each([
    ['"${CLAUDE_PLUGIN_ROOT}/run" ${CLAUDE_PLUGIN_DATA}', false, undefined],
    ["run '${CLAUDE_PLUGIN_ROOT}/a'", false, "run '/plug'\\''s/a'"],
    ["run '${CLAUDE_PLUGIN_ROOT}/a'", true, "run '/plug''s/a'"],
    ['say "it\'s ${CLAUDE_PLUGIN_ROOT}"', false, undefined],
    ["say it\\'s ${CLAUDE_PLUGIN_ROOT}", false, undefined],
    ["awk '{ print $1 }' '${OTHER}'", false, undefined],
  ])('leaves folders of %s to the shell, but in single quotes', (command, powershell, expected) => {
    const quoted = { ...variables, root: "/plug's" };
    expect(shellCommand(command, quoted, powershell)).toBe(expected ?? command);
  });

  it('works a lazy data folder out only for a reference to it', () => {
    const data = vi.fn(() => '/data/lazy');
    const lazy: PluginVariables = { root: '/plugins/lazy', data, options: {}, secrets: {} };

    expect(substitute('${CLAUDE_PLUGIN_ROOT}/bin ${OTHER}', lazy, 'value')).toBe(
      '/plugins/lazy/bin ${OTHER}'
    );
    expect(data).not.toHaveBeenCalled();
    expect(substitute('${CLAUDE_PLUGIN_DATA}/cache', lazy, 'value')).toBe('/data/lazy/cache');
    expect(pluginEnvironment(lazy, false)).toEqual({
      CLAUDE_PLUGIN_ROOT: '/plugins/lazy',
      COGITATOR_PLUGIN_ROOT: '/plugins/lazy',
      CLAUDE_PLUGIN_DATA: '/data/lazy',
      COGITATOR_PLUGIN_DATA: '/data/lazy',
    });
    expect(data).toHaveBeenCalledTimes(2);
  });

  it('gives hooks the option variables and MCP servers their paths', () => {
    expect(pluginEnvironment(variables, true)).toMatchObject({
      CLAUDE_PLUGIN_ROOT: '/plugins/deploy',
      CLAUDE_PLUGIN_DATA: '/data/deploy',
      CLAUDE_PLUGIN_OPTION_ENDPOINT: 'https://x',
      CLAUDE_PLUGIN_OPTION_TOKEN: 's3cret',
    });
    expect(
      substituteServer(
        {
          command: 'node',
          args: ['${CLAUDE_PLUGIN_ROOT}/s.js'],
          env: { T: '${user_config.token}' },
        },
        variables
      )
    ).toEqual({
      command: 'node',
      args: ['/plugins/deploy/s.js'],
      env: {
        CLAUDE_PLUGIN_ROOT: '/plugins/deploy',
        COGITATOR_PLUGIN_ROOT: '/plugins/deploy',
        CLAUDE_PLUGIN_DATA: '/data/deploy',
        COGITATOR_PLUGIN_DATA: '/data/deploy',
        T: 's3cret',
      },
    });
    expect(
      substituteServer(
        { url: 'https://h/${user_config.endpoint}', headers: { A: '${user_config.token}' } },
        variables
      )
    ).toEqual({
      url: 'https://h/https://x',
      headers: { A: 's3cret' },
    });
  });
});
