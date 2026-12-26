import { beforeAll, describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { parseEnv } from 'node:util';
import { parseDotenv } from '@cogitator-ai/config';
import ts from 'typescript';
import { parse } from 'yaml';
import { parseCliArgs } from '../cli/args.js';
import { specFromArgs } from '../cli/resolve.js';
import { compatibilityIssues } from '../kit/compat.js';
import { planProject, type ProjectPlan } from '../kit/plan.js';
import { PRESETS } from '../kit/presets.js';
import { defaultModel } from '../kit/providers.js';
import {
  CHANNELS,
  FEATURES,
  parseSpec,
  PROVIDERS,
  SERVERS,
  type ChannelKind,
  type LLMProvider,
  type ProjectSpecInput,
} from '../kit/spec.js';

function specFor(
  presetId: string,
  provider: LLMProvider,
  overrides: Partial<ProjectSpecInput> = {}
): ProjectSpecInput {
  const preset = PRESETS.find((p) => p.id === presetId);
  if (!preset) throw new Error(presetId);
  const server = preset.spec.server;
  return {
    name: 'demo-app',
    preset: preset.id,
    ...preset.spec,
    provider,
    model: defaultModel(provider),
    packageManager: server === 'tetsu' ? 'bun' : 'pnpm',
    ...overrides,
  };
}

function file(plan: ProjectPlan, path: string): string {
  const found = plan.files.find((f) => f.path === path);
  if (!found) throw new Error(`no ${path} in ${plan.files.map((f) => f.path).join(', ')}`);
  return found.content;
}

function syntaxErrors(path: string, content: string): string[] {
  const result = ts.transpileModule(content, {
    fileName: path,
    reportDiagnostics: true,
    compilerOptions: {
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  });
  return (result.diagnostics ?? []).map((d) =>
    ts.flattenDiagnosticMessageText(d.messageText, '\n')
  );
}

/** The modules a generated file imports, `import type`, `import()` and re-exports included. */
function importsOf(content: string): string[] {
  return ts.preProcessFile(content, true, true).importedFiles.map((each) => each.fileName);
}

/** The imports of a plan that neither its files nor the packages of its manifest satisfy. */
function unresolvedImports(plan: ProjectPlan): string[] {
  const paths = new Set(plan.files.map((each) => each.path));
  const manifest = JSON.parse(file(plan, 'package.json')) as Record<
    'dependencies' | 'devDependencies',
    Record<string, string>
  >;
  const packages = { ...manifest.dependencies, ...manifest.devDependencies };
  return plan.files.flatMap(({ path, content }) => {
    if (!/\.tsx?$/.test(path)) return [];
    const resolves = (name: string): boolean => {
      if (name.startsWith('node:') || name.startsWith('bun:')) return true;
      if (name.startsWith('.') || name.startsWith('@/')) {
        const target = name.startsWith('@/')
          ? name.replace('@/', 'src/')
          : posix.join(posix.dirname(path), name);
        const base = target.replace(/\.js$/, '');
        return [target, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].some((each) =>
          paths.has(each)
        );
      }
      const [scope, rest] = name.split('/');
      return (name.startsWith('@') ? `${scope}/${rest}` : scope) in packages;
    };
    return importsOf(content)
      .filter((name) => !resolves(name))
      .map((name) => `${path}: ${name}`);
  });
}

interface Stack {
  name: string;
  specs: [variant: string, spec: ProjectSpecInput][];
}

const presets: Stack[] = PRESETS.map((preset) => ({
  name: `the ${preset.id} preset with any provider`,
  specs: PROVIDERS.map((provider) => [provider, specFor(preset.id, provider)]),
}));

const messengers: Stack[] = [
  {
    name: 'a messaging bot on any channel',
    specs: [
      ...CHANNELS.map((channel) => [channel]),
      ['slack', 'github'],
      ['github', 'teams'],
      ['webchat', 'github', 'teams'],
      [...CHANNELS],
    ].map((channels) => [
      channels.join(', '),
      specFor('channels', 'openai', {
        channels: channels as ProjectSpecInput['channels'],
        deploy: 'fly',
      }),
    ]),
  },
];

const composed: Stack[] = [
  { app: 'script' as const },
  ...SERVERS.map((server) => ({ app: 'server' as const, server })),
  { app: 'next' as const },
  { app: 'channels' as const, channels: ['webchat' as const] },
  { app: 'worker' as const },
].map((app) => {
  const server = 'server' in app ? app.server : undefined;
  return {
    name: `a ${server ?? app.app} app with any feature`,
    specs: FEATURES.map((feature) => [
      feature,
      {
        name: 'demo-app',
        ...app,
        features: feature === 'durable' ? ['workflows', feature] : [feature],
        memory: 'postgres',
        vectorStore: feature === 'rag' ? 'qdrant' : 'memory',
        provider: 'openai',
        model: defaultModel('openai'),
        packageManager: server === 'tetsu' ? 'bun' : 'npm',
      },
    ]),
  };
});

const libraries = new Map<string, ts.SourceFile | undefined>();

/** The errors of TypeScript for a name that is not there, also as a suggestion or a shorthand. */
const UNDECLARED = new Set([2304, 2552, 18004]);

/** The names the files use and nothing declares, imports or brings along at runtime. */
function undeclaredNames(files: ReadonlyMap<string, string>): string[] {
  const options: ts.CompilerOptions = {
    jsx: ts.JsxEmit.Preserve,
    lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    module: ts.ModuleKind.ESNext,
    noResolve: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    types: [],
  };
  const globals = 'declare const process: any, Buffer: any, Bun: any; declare namespace NodeJS {}';
  const sources = new Map([...files, ['globals.d.ts', globals]]);
  const host = ts.createCompilerHost(options);
  const readLibrary = host.getSourceFile.bind(host);
  host.fileExists = (name) => sources.has(name);
  host.getSourceFile = (name, version) => {
    const content = sources.get(name);
    if (content !== undefined) return ts.createSourceFile(name, content, version);
    if (!libraries.has(name)) libraries.set(name, readLibrary(name, version));
    return libraries.get(name);
  };
  const program = ts.createProgram([...sources.keys()], options, host);
  return [...files.keys()].flatMap((name) =>
    program
      .getSemanticDiagnostics(program.getSourceFile(name))
      .filter(({ code }) => UNDECLARED.has(code))
      .map(({ messageText }) => `${name}: ${ts.flattenDiagnosticMessageText(messageText, ' ')}`)
  );
}

describe('the code of', () => {
  const checked = new Set<string>();

  beforeAll(() => {
    undeclaredNames(new Map());
  });

  it.each([...presets, ...messengers, ...composed])(
    '$name compiles and uses only names it declares, its own files and its dependencies',
    ({ specs }) => {
      const files = new Map<string, string>();
      for (const [variant, spec] of specs) {
        if (compatibilityIssues(parseSpec(spec)).length > 0) continue;
        const plan = planProject(spec);
        expect(unresolvedImports(plan), variant).toEqual([]);
        for (const { path, content } of plan.files) {
          if (!/\.tsx?$/.test(path) || checked.has(content)) continue;
          expect(syntaxErrors(path, content), `${path} with ${variant}`).toEqual([]);
          expect(content, `${path} with ${variant}`).not.toMatch(/^\s*,\s*$/m);
          checked.add(content);
          files.set(`${variant}/${path}`, content);
        }
      }
      expect(undeclaredNames(files)).toEqual([]);
    }
  );

  it('a file with names from nowhere does not pass that check', () => {
    expect(undeclaredNames(new Map([['a.ts', 'export const a = { b, c: d };']]))).toEqual([
      expect.stringContaining("'b'"),
      expect.stringContaining("'d'"),
    ]);
  });
});

describe('generated configuration', () => {
  it('writes the given secrets to a private .env that Node reads back as they were', () => {
    const secrets = {
      PLAIN: 'sk-ant_1/2+3=',
      SPACED: 'two words # not a comment',
      DOLLAR: 'pa$$word',
      QUOTE: "it's",
      DOUBLE: 'pa"ss',
      BACKSLASH: 'back\\slash\\n',
      TAB: 'tab\there',
      MIXED: `it's "both" \\`,
      LINES: '-----BEGIN KEY-----\nabc\n',
    };
    const plan = planProject(specFor('basic', 'openai'), { secrets: { ...secrets, EMPTY: '' } });
    expect(parseEnv(file(plan, '.env'))).toEqual(secrets);
    expect(parseDotenv(file(plan, '.env'))).toEqual(secrets);
    expect(plan.files.find((f) => f.path === '.env')?.mode).toBe(0o600);
    expect(file(plan, '.gitignore').split('\n')).toContain('.env');
    const without = planProject(specFor('basic', 'openai'), { secrets: { EMPTY: '' } });
    expect(without.files.map((f) => f.path)).not.toContain('.env');
  });

  it('records a command that creates the same project again', () => {
    for (const { id, spec } of PRESETS) {
      const plan = planProject(
        specFor(id, spec.provider ?? 'openai', {
          model: 'my model',
          ...(id === 'basic' && { codingAgents: ['claude'] }),
          ...(id === 'channels' && { channels: ['slack', 'github'] }),
        })
      );
      expect(plan.command).not.toContain('""');
      const [npx, scaffolder, ...args] = plan.command.split(/ (?=(?:[^"]*"[^"]*")*[^"]*$)/);
      expect(`${npx} ${scaffolder}`).toMatch(/^npx create-cogitator-app@\d/);
      const parsed = parseCliArgs(args.map((arg) => arg.replace(/^"(.*)"$/, '$1')));
      expect(parsed).toMatchObject({ directory: 'demo-app', yes: true });
      expect(specFromArgs(parsed, { name: 'demo-app', packageManager: 'npm' }), id).toEqual(
        plan.spec
      );
    }
  });

  it('lists every variable env.ts reads in .env.example, required ones uncommented', () => {
    const plan = planProject(specFor('api-server', 'anthropic', { memory: 'postgres' }));
    const example = file(plan, '.env.example');
    const envTs = file(plan, 'src/env.ts');
    for (const variable of plan.env) {
      expect(envTs, variable.name).toContain(`${variable.name}:`);
      expect(example).toMatch(
        new RegExp(`^${variable.required ? '' : '# '}${variable.name}=`, 'm')
      );
    }
    expect(example).not.toMatch(/API_KEY=\S/);
  });

  it('starts only the services the stack needs, from pinned images', () => {
    const basic = planProject(specFor('basic', 'openai'));
    expect(basic.files.some((f) => f.path === 'docker-compose.yml')).toBe(false);

    const postgres = file(
      planProject(specFor('basic', 'ollama', { memory: 'postgres' })),
      'docker-compose.yml'
    );
    expect(postgres).toContain('image: pgvector/pgvector:');
    expect(postgres).toContain('image: ollama/ollama:0.');
    expect(postgres).toContain('ollama pull qwen3.5:9b');
    expect(postgres).not.toContain(':latest');
    expect(postgres).not.toContain('redis');
    expect(postgres).toContain('healthcheck:');
  });

  it.each(['postgres', 'redis', 'mongodb'] as const)(
    'keeps the data of %s in a volume and waits until it answers',
    (memory) => {
      const plan = planProject(specFor('basic', 'ollama', { memory }));
      const compose = parse(file(plan, 'docker-compose.yml')) as {
        services: Record<
          string,
          {
            ports: string[];
            volumes?: string[];
            environment?: Record<string, string>;
            healthcheck?: { test: string[] };
            depends_on?: Record<string, { condition: string }>;
            restart?: string;
          }
        >;
        volumes: Record<string, null>;
      };
      const store = compose.services[memory];
      expect(store.volumes).toEqual([expect.stringMatching(new RegExp(`^${memory}_data:/`))]);
      expect(Object.keys(compose.volumes)).toEqual(['ollama_data', `${memory}_data`].sort());
      expect(store.healthcheck?.test[0]).toMatch(/^CMD/);
      expect(store.ports).toHaveLength(1);
      expect(compose.services['ollama-pull']).toMatchObject({
        depends_on: { ollama: { condition: 'service_healthy' } },
        restart: 'no',
      });
      if (memory === 'postgres') {
        const { POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB } = store.environment ?? {};
        expect(file(plan, 'cogitator.yml')).toContain(
          `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@localhost:5432/${POSTGRES_DB}`
        );
      }
    }
  );

  it('gives lasting memory the hybrid strategy with the embedding model of the provider, and files', () => {
    const memoryOf = (preset: string, provider: LLMProvider, overrides = {}) =>
      (
        parse(file(planProject(specFor(preset, provider, overrides)), 'cogitator.yml')) as {
          memory?: Record<string, unknown>;
        }
      ).memory;

    expect(memoryOf('assistant', 'openai')).toEqual({
      adapter: 'sqlite',
      sqlite: { path: './data/memory.db' },
      embedding: {
        provider: 'openai',
        model: 'text-embedding-3-small',
        apiKey: '${OPENAI_API_KEY}',
      },
      contextBuilder: { strategy: 'hybrid' },
      files: { scope: 'user' },
    });
    expect(memoryOf('assistant', 'google')?.embedding).toEqual({
      provider: 'google',
      model: 'gemini-embedding-001',
      apiKey: '${GOOGLE_API_KEY}',
      dimensions: 768,
    });
    expect(memoryOf('nextjs', 'ollama', { memory: 'postgres' })?.embedding).toEqual({
      provider: 'ollama',
      model: 'nomic-embed-text',
      baseUrl: '${OLLAMA_BASE_URL:-http://localhost:11434}',
    });
    const anthropic = memoryOf('assistant', 'anthropic');
    expect(anthropic?.embedding).toBeUndefined();
    expect(anthropic?.contextBuilder).toEqual({ strategy: 'recent' });
    expect(anthropic?.files).toEqual({ scope: 'user' });
    expect(memoryOf('tetsu', 'openai')).toEqual({ adapter: 'memory' });
    expect(memoryOf('basic', 'openai')).toBeUndefined();

    const guide = file(planProject(specFor('assistant', 'anthropic')), 'AGENTS.md');
    expect(guide).toContain('Anthropic has no embedding model');
    expect(guide).toContain('`mode: shadow`');
    expect(file(planProject(specFor('assistant', 'openai')), 'AGENTS.md')).toContain(
      'SQLite keeps no vectors, so the index lives in the process'
    );
    expect(
      file(planProject(specFor('assistant', 'openai', { memory: 'postgres' })), 'AGENTS.md')
    ).not.toContain('keeps no vectors');
  });

  it('pulls the embedding model of lasting memory on Ollama, in compose or by hand', () => {
    const compose = file(planProject(specFor('assistant', 'ollama')), 'docker-compose.yml');
    expect(compose).toContain('ollama pull qwen3.5:9b && ollama pull nomic-embed-text');
    const native = planProject(specFor('assistant', 'ollama', { compose: false }))
      .nextSteps({ installed: true, keyWritten: true, modelReady: true })
      .map((step) => step.command);
    expect(native).toContain('ollama pull nomic-embed-text');
    expect(file(planProject(specFor('tetsu', 'ollama')), 'docker-compose.yml')).not.toContain(
      'nomic-embed-text'
    );
  });

  it('pulls a model with an unusual name as one shell word, never as a command', () => {
    const model = "x; echo $HOME injected #'";
    const compose = parse(
      file(planProject(specFor('basic', 'ollama', { model })), 'docker-compose.yml')
    ) as { services: Record<string, { entrypoint?: string[] }> };
    const [shell, flag, command] = compose.services['ollama-pull']?.entrypoint ?? [];
    expect([shell, flag]).toEqual(['/bin/sh', '-c']);
    expect(command).toContain('$$HOME');
    const interpolated = command?.replaceAll('$$', '$');
    const args = execFileSync(
      '/bin/sh',
      ['-c', `ollama() { printf '%s\\n' "$@"; }; ${interpolated}`],
      {
        encoding: 'utf-8',
      }
    );
    expect(args).toBe(`pull\n${model}\n`);
  });

  it('writes no compose file with --no-docker', () => {
    const plan = planProject(specFor('basic', 'ollama', { compose: false }));
    expect(plan.files.some((f) => f.path === 'docker-compose.yml')).toBe(false);
    expect(plan.services).toEqual([]);
  });

  it('keeps the model in cogitator.yml only, as provider/model', () => {
    const plan = planProject(specFor('basic', 'google'));
    expect(file(plan, 'cogitator.yml')).toContain('defaultModel: google/gemini-3.8-flash');
    expect(file(plan, 'src/agents/assistant.ts')).not.toContain('model:');
  });

  it('builds the assistant of the harness feature with createHarnessAgent', () => {
    const plan = planProject(specFor('assistant', 'ollama'));
    const agent = file(plan, 'src/agents/assistant.ts');
    expect(agent).toContain('export const assistant = assistantHarness.agent;');
    expect(file(plan, 'src/cogitator.ts')).toContain(
      'return new Cogitator(assistantHarness.mergeConfig({ ...config, ...overrides,'
    );
    expect(file(plan, 'src/index.ts')).toContain('...assistantHarness.runOptions,');
    const basic = planProject(specFor('basic', 'ollama'));
    expect(file(basic, 'src/agents/assistant.ts')).toContain('new Agent({');
    expect(file(basic, 'src/cogitator.ts')).not.toContain('assistantHarness');
    expect(file(basic, 'src/index.ts')).not.toContain('assistantHarness');
  });

  it('tells deploy which secrets a server needs and where its health check is', () => {
    const yml = file(planProject(specFor('hono', 'openai')), 'cogitator.yml');
    expect(yml).toContain('kind: server');
    expect(yml).toContain('path: /api/health');
    expect(yml).toMatch(/secrets:\n {4}- OPENAI_API_KEY\n {4}- API_TOKEN/);
  });

  it('allows the native builds pnpm and Bun would otherwise skip, and declines the rest', () => {
    expect(file(planProject(specFor('memory', 'openai')), 'pnpm-workspace.yaml')).toBe(
      'allowBuilds:\n  better-sqlite3: true\n  cpu-features: false\n  esbuild: true\n  protobufjs: false\n  ssh2: false\n'
    );
    const bun = JSON.parse(
      file(planProject(specFor('memory', 'openai', { packageManager: 'bun' })), 'package.json')
    ) as {
      trustedDependencies?: string[];
    };
    expect(bun.trustedDependencies).toEqual(['better-sqlite3']);
    const onBun = planProject(specFor('memory', 'openai', { packageManager: 'bun' }));
    expect(onBun.files.map((f) => f.path)).not.toContain('pnpm-workspace.yaml');
    expect(file(planProject(specFor('basic', 'openai')), 'pnpm-workspace.yaml')).toBe(
      'allowBuilds:\n  better-sqlite3: false\n  cpu-features: false\n  esbuild: true\n  protobufjs: false\n  ssh2: false\n'
    );
  });

  it('lists the files in the order of their paths', () => {
    const paths = planProject(specFor('basic', 'openai')).files.map((f) => f.path);
    expect(paths).toEqual([...paths].sort((a, b) => a.localeCompare(b)));
  });

  it('pins every @cogitator-ai package to the release of the scaffolder', () => {
    const pkg = JSON.parse(file(planProject(specFor('basic', 'openai')), 'package.json')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      expect(range, name).not.toBe('latest');
      if (name.startsWith('@cogitator-ai/')) expect(range, name).toMatch(/^\^\d+\.\d+\.\d+$/);
    }
  });

  it('quotes the project name instead of pasting it into code', () => {
    const plan = planProject(specFor('api-server', 'openai', { name: 'bob.s-agents' }));
    expect(syntaxErrors('src/index.ts', file(plan, 'src/index.ts'))).toEqual([]);
    expect(file(plan, 'src/index.ts')).toContain("title: 'bob.s-agents API'");
  });
});

describe('CI workflow', () => {
  const ci = (packageManagerSpec?: string) =>
    file(
      planProject(specFor('basic', 'openai', { packageManager: 'yarn' }), { packageManagerSpec }),
      '.github/workflows/ci.yml'
    );

  it('installs with the frozen-lockfile flag of the Yarn the project uses', () => {
    expect(ci('yarn@4.9.1')).toContain('- run: yarn install --immutable');
    expect(ci('yarn@1.22.22')).toContain('- run: yarn install --frozen-lockfile');
    expect(ci()).toContain('- run: yarn install --frozen-lockfile');
  });

  it('turns on corepack before setup-node, so the Yarn of package.json runs', () => {
    const workflow = ci('yarn@4.9.1');
    expect(workflow.indexOf('- run: corepack enable')).toBeGreaterThan(-1);
    expect(workflow.indexOf('- run: corepack enable')).toBeLessThan(
      workflow.indexOf('actions/setup-node')
    );
    expect(file(planProject(specFor('basic', 'openai')), '.github/workflows/ci.yml')).not.toContain(
      'corepack'
    );
  });
});

describe('next steps around the compose services', () => {
  it('lead from an empty project to the first run, in order', () => {
    const steps = planProject(specFor('basic', 'openai', { memory: 'redis' })).nextSteps({
      directory: 'my apps/bot',
      installed: false,
      keyWritten: false,
      modelReady: true,
    });
    expect(steps.map((step) => step.command)).toEqual([
      'cd "my apps/bot"',
      'pnpm install',
      'cp .env.example .env',
      'docker compose up -d',
      'pnpm dev',
    ]);
    expect(steps[2].note).toContain('OPENAI_API_KEY');
    expect(steps[3].note).toBe('starts redis');
  });

  const commands = (
    overrides: Partial<ProjectSpecInput>,
    state: { servicesStarted?: boolean; modelPulling?: boolean; modelReady?: boolean } = {}
  ) =>
    planProject(specFor('basic', 'ollama', overrides))
      .nextSteps({ installed: true, keyWritten: true, modelReady: false, ...state })
      .map((step) => step.command);

  it('starts the services with docker compose until they are started', () => {
    expect(commands({ memory: 'redis' })).toContain('docker compose up -d');
    expect(commands({ memory: 'redis' }, { servicesStarted: true })).not.toContain(
      'docker compose up -d'
    );
  });

  it('follows the pull in the Ollama container while it runs, and pulls by hand otherwise', () => {
    const model = defaultModel('ollama');
    const pulling = commands({}, { servicesStarted: true, modelPulling: true });
    expect(pulling).toContain('docker compose logs -f ollama-pull');
    expect(pulling).not.toContain(`ollama pull ${model}`);
    const native = commands({}, { servicesStarted: true });
    expect(native).toContain(`ollama pull ${model}`);
    expect(native).not.toContain('docker compose logs -f ollama-pull');
    expect(
      commands({}, { servicesStarted: true, modelPulling: true, modelReady: true })
    ).not.toContain('docker compose logs -f ollama-pull');
  });

  it('marks the model pull of compose as one-shot', () => {
    const plan = planProject(specFor('basic', 'ollama', { memory: 'redis' }));
    expect(plan.services).toEqual(expect.arrayContaining(['ollama', 'ollama-pull', 'redis']));
    expect(plan.oneShotServices).toEqual(['ollama-pull']);
    expect(planProject(specFor('basic', 'ollama', { compose: false })).oneShotServices).toEqual([]);
  });
});

describe('Yarn', () => {
  const plan = (packageManagerSpec?: string) =>
    planProject(specFor('basic', 'openai', { packageManager: 'yarn' }), { packageManagerSpec });
  const paths = (p: ProjectPlan) => p.files.map((f) => f.path);

  it.each([
    ['Yarn 4', 'yarn@4.18.1'],
    ['Yarn 3', 'yarn@3.8.7'],
    ['a Yarn of unknown version', undefined],
  ])('asks %s for node_modules instead of Plug and Play', (_name, packageManagerSpec) => {
    const project = plan(packageManagerSpec);
    expect(file(project, '.yarnrc.yml')).toBe('nodeLinker: node-modules\n');
    const gitignore = file(project, '.gitignore').split('\n');
    expect(gitignore).toEqual(expect.arrayContaining(['.yarn/*', '!.yarn/releases', '.pnp.*']));
  });

  it('writes no .yarnrc.yml for Yarn 1, which never reads it', () => {
    const project = plan('yarn@1.22.22');
    expect(paths(project)).not.toContain('.yarnrc.yml');
    expect(file(project, '.gitignore')).not.toContain('.yarn/');
  });

  it('writes no .yarnrc.yml for other package managers', () => {
    expect(paths(planProject(specFor('basic', 'openai')))).not.toContain('.yarnrc.yml');
  });
});

describe('AGENTS.md', () => {
  it('keeps the Cogitator rules in a managed block and points CLAUDE.md at it', () => {
    const plan = planProject(specFor('basic', 'openai'));
    const agents = file(plan, 'AGENTS.md');
    expect(agents).toMatch(/^<!-- BEGIN:cogitator-agent-rules -->/);
    expect(agents).toContain('<!-- END:cogitator-agent-rules -->');
    expect(agents).toContain('node_modules/@cogitator-ai/core/docs/');
    expect(file(plan, 'CLAUDE.md')).toBe('@AGENTS.md\n');
  });

  it('adds the Next.js block next to its own in a Next.js app', () => {
    const agents = file(planProject(specFor('nextjs', 'openai')), 'AGENTS.md');
    expect(agents).toContain('<!-- BEGIN:nextjs-agent-rules -->');
    expect(agents).toContain('<!-- BEGIN:cogitator-agent-rules -->');
  });
});

describe('coding agents', () => {
  it('configures the cogitator MCP server and skill where each agent looks', () => {
    const plan = planProject(
      specFor('workflow', 'openai', { codingAgents: ['claude', 'cursor', 'codex'] })
    );

    expect(JSON.parse(file(plan, '.mcp.json'))).toEqual({
      mcpServers: {
        cogitator: { type: 'stdio', command: 'pnpm', args: ['exec', 'cogitator', 'mcp'] },
      },
    });
    expect(JSON.parse(file(plan, '.cursor/mcp.json')).mcpServers.cogitator).toEqual({
      type: 'stdio',
      command: 'node',
      args: [
        '${workspaceFolder}/node_modules/@cogitator-ai/cli/dist/index.js',
        'mcp',
        '--project',
        '${workspaceFolder}',
      ],
    });
    expect(file(plan, '.codex/config.toml')).toContain(
      '[mcp_servers.cogitator]\ncommand = "pnpm"\nargs = ["exec", "cogitator", "mcp"]\n'
    );

    const skills = ['.claude/skills', '.cursor/skills', '.agents/skills'].map((dir) =>
      file(plan, `${dir}/cogitator/SKILL.md`)
    );
    expect(new Set(skills).size).toBe(1);
    expect(skills[0]).toMatch(/^---\nname: cogitator\ndescription: .+\n---\n/);
    expect(skills[0]).toContain('### Change a workflow');
    expect(skills[0]).not.toContain('### Change a swarm');
    expect(skills[0]).toContain('pnpm test');
    expect(file(plan, 'AGENTS.md')).toContain('## Coding agents');
  });

  it('starts the server with the project package manager', () => {
    const launch = (packageManager: 'npm' | 'yarn' | 'bun') =>
      JSON.parse(
        file(
          planProject(specFor('basic', 'openai', { packageManager, codingAgents: ['claude'] })),
          '.mcp.json'
        )
      ).mcpServers.cogitator;
    expect(launch('npm')).toMatchObject({ command: 'npx', args: ['--no', 'cogitator', 'mcp'] });
    expect(launch('yarn')).toMatchObject({ command: 'yarn', args: ['cogitator', 'mcp'] });
    expect(launch('bun')).toMatchObject({ command: 'bunx', args: ['cogitator', 'mcp'] });
  });

  it('writes nothing for coding agents without --agent', () => {
    const paths = planProject(specFor('basic', 'openai')).files.map((f) => f.path);
    expect(paths.filter((path) => /mcp\.json|config\.toml|SKILL\.md/.test(path))).toEqual([]);
  });
});

describe('channels', () => {
  it('exports the gateway from src/gateway.ts, where the CLI looks for it, and starts it in src/index.ts', () => {
    const plan = planProject(
      parseSpec(
        specFor('channels', 'ollama', { channels: ['telegram', 'webchat'], memory: 'sqlite' })
      )
    );
    const gateway = file(plan, 'src/gateway.ts');
    expect(gateway).toMatch(/^export const gateway = new Gateway\(\{$/m);
    expect(gateway).toContain('telegramChannel(');
    expect(gateway).toContain('webchatChannel(');
    expect(gateway).toContain('const memory = await cogitator.getMemory();');
    expect(gateway).not.toContain('gateway.start()');

    const index = file(plan, 'src/index.ts');
    expect(index).toContain("import { gateway } from './gateway.js';");
    expect(index).toContain('await gateway.start();');
    expect(index).toContain('await gateway.stop();');
    expect(index).toContain('WEBCHAT_PORT');
  });

  it('runs the startup work of add-ons before the gateway exists', () => {
    const plan = planProject(
      parseSpec(specFor('channels', 'ollama', { channels: ['discord'], features: ['rag'] }))
    );
    const gateway = file(plan, 'src/gateway.ts');
    expect(gateway.indexOf('await knowledgeBase.ingest(DOCS_DIR);')).toBeGreaterThan(-1);
    expect(gateway.indexOf('await knowledgeBase.ingest(DOCS_DIR);')).toBeLessThan(
      gateway.indexOf('export const gateway')
    );
    expect(file(plan, 'src/index.ts')).not.toContain('loadEnv');
  });
});

describe('deploy', () => {
  it('generates the production image with @cogitator-ai/deploy for Docker', () => {
    const plan = planProject(specFor('hono', 'openai', { deploy: 'docker' }));
    const dockerfile = file(plan, 'Dockerfile');
    expect(dockerfile).toContain('FROM base AS runtime');
    expect(dockerfile).toContain('USER node');
    expect(dockerfile).toContain('pnpm install --frozen-lockfile');
    expect(dockerfile).toContain('CMD ["node","dist/index.js"]');
    expect(dockerfile).toContain('http://127.0.0.1:3000/api/health');
    expect(file(plan, '.dockerignore').split('\n')).toContain('.env');
    expect(planProject(specFor('hono', 'openai')).files.map((f) => f.path)).not.toContain(
      'Dockerfile'
    );
    expect(plan.scripts['deploy:plan']).toBe('cogitator deploy --dry-run');
  });

  it('adds fly.toml with a volume for SQLite on Fly.io', () => {
    const plan = planProject(specFor('hono', 'openai', { deploy: 'fly' }));
    const fly = file(plan, 'fly.toml');
    expect(fly).toContain('[mounts]');
    expect(fly).toContain('path = "/api/health"');
    expect(file(plan, 'cogitator.yml')).toContain('target: fly');
  });

  it('tells an Ollama project on Docker that the deployment runs and fills its own Ollama', () => {
    const plan = planProject(specFor('hono', 'ollama', { deploy: 'docker' }));
    expect(file(plan, 'README.md')).toContain('runs Ollama in a container next to the app');
    expect(plan.warnings.some((w) => w.includes('host.docker.internal'))).toBe(false);
    expect(
      file(planProject(specFor('hono', 'openai', { deploy: 'docker' })), 'README.md')
    ).not.toContain('runs Ollama in a container');
  });

  it('runs a Tetsu image on Bun', () => {
    const dockerfile = file(
      planProject(specFor('tetsu', 'openai', { deploy: 'docker' })),
      'Dockerfile'
    );
    expect(dockerfile).toContain('FROM oven/bun:1-alpine AS base');
    expect(dockerfile).toContain('USER bun');
  });
});

describe('a messaging bot', () => {
  const botOn = (channels: ProjectSpecInput['channels'], deploy: ProjectSpecInput['deploy']) =>
    planProject(specFor('channels', 'openai', { channels, deploy }));

  it.each<[ChannelKind, string[]]>([
    ['telegram', ['TELEGRAM_BOT_TOKEN']],
    ['discord', ['DISCORD_BOT_TOKEN']],
    ['slack', ['SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET']],
    ['bluesky', ['BLUESKY_HANDLE', 'BLUESKY_APP_PASSWORD']],
    ['threads', ['THREADS_ACCESS_TOKEN']],
    ['github', ['GITHUB_CHANNEL_TOKEN', 'GITHUB_WEBHOOK_SECRET']],
    ['teams', ['TEAMS_APP_ID', 'TEAMS_APP_PASSWORD', 'TEAMS_TENANT_ID']],
    [
      'email',
      [
        'EMAIL_ADDRESS',
        'EMAIL_ALLOW_FROM',
        'EMAIL_IMAP_HOST',
        'EMAIL_IMAP_PASSWORD',
        'EMAIL_SMTP_HOST',
        'EMAIL_SMTP_PASSWORD',
      ],
    ],
  ])('on %s asks for %j, uses them and hands them to a deployment', (channel, names) => {
    const plan = botOn([channel], 'docker');
    const config = parse(file(plan, 'cogitator.yml')) as { deploy: { secrets: string[] } };
    expect(config.deploy.secrets).toEqual(['OPENAI_API_KEY', ...names]);
    for (const name of names) {
      expect(file(plan, '.env.example')).toMatch(new RegExp(`^${name}=$`, 'm'));
      expect(file(plan, 'src/env.ts')).toContain(`required('${name}'`);
      expect(file(plan, 'src/gateway.ts')).toMatch(new RegExp(`\\benv\\.${name}\\b`));
    }
  });

  it.each<[ChannelKind[], number, string[], string]>([
    [['webchat'], 18789, [], 'WEBCHAT_PORT'],
    [['github'], 8787, [], 'GITHUB_WEBHOOK_PORT'],
    [['teams'], 3978, [], 'TEAMS_PORT'],
    [['webchat', 'github'], 18789, ['/github/webhook'], 'WEBCHAT_PORT'],
    [['github', 'teams'], 3978, ['/github/webhook'], 'TEAMS_PORT'],
    [['webchat', 'github', 'teams'], 18789, ['/github/webhook', '/api/messages'], 'WEBCHAT_PORT'],
  ])(
    'on %j takes everything on the one port a deployment exposes, %i',
    (on, port, routes, name) => {
      const plan = botOn(on, 'fly');
      const gateway = file(plan, 'src/gateway.ts');
      expect(file(plan, 'fly.toml')).toContain(`internal_port = ${port}`);
      expect(file(plan, 'cogitator.yml')).toContain(`port: ${port}`);
      expect(gateway.match(/'\/[a-z/]+': \w+\.webhookListener\(\)/g) ?? []).toEqual(
        routes.map((route) => expect.stringContaining(`'${route}'`))
      );
      const ports = ['WEBCHAT_PORT', 'GITHUB_WEBHOOK_PORT', 'TEAMS_PORT'];
      expect(ports.filter((each) => file(plan, '.env.example').includes(each))).toEqual([name]);
      for (const route of routes) {
        expect(file(plan, 'src/index.ts')).toContain(`${name} ?? ${port}}${route}`);
      }
    }
  );

  it('checks who sends mail to it, by the allowed senders and the mail server that vouches', () => {
    const gateway = file(botOn(['email'], 'none'), 'src/gateway.ts');
    expect(gateway).toContain("allowFrom: env.EMAIL_ALLOW_FROM.split(',')");
    expect(gateway).toContain('trustedAuthservIds: env.EMAIL_TRUSTED_AUTHSERV_IDS');
    expect(gateway).toContain("secure: env.EMAIL_IMAP_SECURE !== 'false'");
  });

  it('keeps the tokens a channel stores out of git', () => {
    const plan = botOn(['bluesky', 'threads'], 'none');
    expect(file(plan, 'src/gateway.ts').match(/path: '\.cogitator\/tokens\.json'/g)).toHaveLength(
      2
    );
    expect(file(plan, '.gitignore').split('\n')).toContain('.cogitator/tokens.json');
    expect(file(botOn(['webchat'], 'none'), '.gitignore')).not.toContain('tokens.json');
  });
});
