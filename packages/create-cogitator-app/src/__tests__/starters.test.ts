import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  exampleFileUrl,
  exampleRef,
  examples,
  findExample,
  parseExampleArgument,
  planExample,
} from '../kit/examples.js';
import { createFromExample, resolveExample } from '../kit/starter.js';
import { scaffolderVersion } from '../kit/versions.js';
import { run } from '../cli/main.js';

const EXAMPLES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../examples');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cca-starter-'));
  roots.push(root);
  return root;
}

/** GitHub as far as the examples go: raw files served from the local examples/. */
function rawGithub(requests: string[] = []): typeof fetch {
  return async (input) => {
    const url = String(input);
    requests.push(url);
    const match = /\/examples\/(.+)$/.exec(url);
    const file = match ? join(EXAMPLES_DIR, match[1]) : '';
    if (!file || !existsSync(file)) return new Response('Not Found', { status: 404 });
    return new Response(readFileSync(file, 'utf-8'));
  };
}

/** `fetcher` behind a GitHub that answers the first request for every URL with a 503. */
function flaky(fetcher: typeof fetch): typeof fetch {
  const seen = new Set<string>();
  return async (input, init) => {
    const url = String(input);
    if (seen.has(url)) return fetcher(input, init);
    seen.add(url);
    return new Response('Service Unavailable', { status: 503 });
  };
}

describe('the examples index', () => {
  it('covers the runnable examples of the repo with their files and packages', () => {
    const index = examples();
    expect(index.length).toBeGreaterThan(50);
    const basic = findExample('core/basic-agent');
    expect(basic).toMatchObject({
      entry: 'core/01-basic-agent.ts',
      title: 'Basic Agent with Custom Tools',
      runtime: 'node',
    });
    expect(basic.files).toEqual(['_shared/setup.ts', 'core/01-basic-agent.ts']);
    expect(Object.keys(basic.dependencies)).toEqual(['@cogitator-ai/core', 'dotenv', 'zod']);
    expect(basic.env).toContain('GOOGLE_API_KEY');
    for (const example of index) {
      for (const file of example.files)
        expect(existsSync(join(EXAMPLES_DIR, file)), file).toBe(true);
    }
  });

  it('finds an example by name, file or short name and suggests on a typo', () => {
    expect(findExample('core/01-basic-agent.ts').name).toBe('core/basic-agent');
    expect(findExample('basic-agent').name).toBe('core/basic-agent');
    expect(() => findExample('core/basic-agnt')).toThrow('Did you mean "core/basic-agent"?');
    expect(parseExampleArgument('core/basic-agent#main')).toEqual({
      query: 'core/basic-agent',
      ref: 'main',
    });
  });

  it('pins the tag of the scaffolder version and the raw URL GitHub serves', () => {
    expect(exampleRef('0.5.0')).toBe('create-cogitator-app@0.5.0');
    expect(exampleFileUrl('create-cogitator-app@0.5.0', 'core/01-basic-agent.ts')).toBe(
      'https://raw.githubusercontent.com/cogitator-ai/Cogitator-AI/create-cogitator-app@0.5.0/examples/core/01-basic-agent.ts'
    );
  });
});

describe('--example', () => {
  it('plans a project around the example that runs it with tsx', () => {
    const plan = planExample(findExample('core/basic-agent'), {
      name: 'tutor',
      packageManager: 'pnpm',
      version: '0.5.0',
      ref: 'create-cogitator-app@0.5.0',
    });
    const manifest = JSON.parse(
      plan.files.find((file) => file.path === 'package.json')?.content ?? '{}'
    );
    expect(manifest.scripts.start).toBe('tsx --env-file-if-exists=.env src/core/01-basic-agent.ts');
    expect(manifest.dependencies['@cogitator-ai/core']).toMatch(/^\^\d/);
    expect(manifest.devDependencies).toHaveProperty('tsx');
    expect(manifest.cogitator.example).toEqual({
      name: 'core/basic-agent',
      ref: 'create-cogitator-app@0.5.0',
    });
    const envExample = plan.files.find((file) => file.path === '.env.example')?.content ?? '';
    expect(envExample).toContain('GOOGLE_API_KEY=');
    expect(envExample).toMatch(/[^\n]\n$/);
    const workspace = plan.files.find((file) => file.path === 'pnpm-workspace.yaml')?.content;
    expect(workspace).toContain('esbuild: true');
    for (const declined of ['cpu-features', 'protobufjs', 'ssh2'])
      expect(workspace).toContain(`${declined}: false`);
  });

  it('asks Yarn for node_modules, which tsx needs, and keeps its .yarn folder out of git', () => {
    const plan = (packageManager: 'yarn' | 'npm') =>
      planExample(findExample('core/basic-agent'), {
        name: 'tutor',
        packageManager,
        version: '0.5.0',
        ref: 'create-cogitator-app@0.5.0',
      });
    const content = (files: { path: string; content: string }[], path: string) =>
      files.find((file) => file.path === path)?.content;
    const yarn = plan('yarn').files;
    expect(content(yarn, '.yarnrc.yml')).toBe('nodeLinker: node-modules\n');
    expect(content(yarn, '.gitignore')?.split('\n')).toEqual(
      expect.arrayContaining(['node_modules/', '.yarn/*', '!.yarn/releases'])
    );
    const npm = plan('npm').files;
    expect(content(npm, '.yarnrc.yml')).toBeUndefined();
    expect(content(npm, '.gitignore')).not.toContain('.yarn');
  });

  it('runs a Bun example with Bun', () => {
    const plan = planExample(findExample('integrations/tetsu-server'), {
      name: 'tetsu',
      packageManager: 'bun',
      version: '0.5.0',
      ref: 'main',
    });
    const manifest = JSON.parse(
      plan.files.find((file) => file.path === 'package.json')?.content ?? '{}'
    );
    expect(manifest.scripts.start).toBe('bun src/integrations/08-tetsu-server.ts');
    expect(manifest.devDependencies).not.toHaveProperty('tsx');
    expect(manifest.devDependencies).toHaveProperty('@types/bun');
  });

  it('downloads the example files at the tag and writes the project', async () => {
    const requests: string[] = [];
    const directory = join(tempRoot(), 'tutor');
    const plan = resolveExample('core/basic-agent', { name: 'tutor', packageManager: 'pnpm' });
    const result = await createFromExample(plan, {
      directory,
      name: 'tutor',
      packageManager: 'pnpm',
      install: false,
      git: false,
      fetch: rawGithub(requests),
    });

    expect(
      requests.every((url) =>
        url.includes(`/create-cogitator-app@${scaffolderVersion()}/examples/`)
      )
    ).toBe(true);
    expect(readFileSync(join(directory, 'src/core/01-basic-agent.ts'), 'utf-8')).toBe(
      readFileSync(join(EXAMPLES_DIR, 'core/01-basic-agent.ts'), 'utf-8')
    );
    expect(existsSync(join(directory, 'src/_shared/setup.ts'))).toBe(true);
    expect(result.source).toBe(
      `example core/basic-agent at create-cogitator-app@${scaffolderVersion()}`
    );
    expect(result.nextSteps.map((step) => step.command)).toContain('pnpm dev');
  });

  it('downloads the example when GitHub fails for a moment', async () => {
    const directory = join(tempRoot(), 'tutor');
    const plan = resolveExample('core/basic-agent', { name: 'tutor', packageManager: 'pnpm' });
    await createFromExample(plan, {
      directory,
      name: 'tutor',
      packageManager: 'pnpm',
      install: false,
      git: false,
      fetch: flaky(rawGithub()),
    });
    expect(readFileSync(join(directory, 'src/core/01-basic-agent.ts'), 'utf-8')).toBe(
      readFileSync(join(EXAMPLES_DIR, 'core/01-basic-agent.ts'), 'utf-8')
    );
  });

  it('explains a ref that has no such example', async () => {
    const plan = resolveExample('core/basic-agent#v0.0.1', {
      name: 'tutor',
      packageManager: 'pnpm',
    });
    await expect(
      createFromExample(plan, {
        directory: join(tempRoot(), 'tutor'),
        name: 'tutor',
        packageManager: 'pnpm',
        install: false,
        git: false,
        fetch: async () => new Response('Not Found', { status: 404 }),
      })
    ).rejects.toThrow('Pass --example core/basic-agent#main for the main branch');
  });
});

describe('the CLI with starters', () => {
  async function cli(argv: string[], fetcher: typeof fetch) {
    let stdout = '';
    let stderr = '';
    const code = await run(
      argv,
      { stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) },
      { fetch: fetcher }
    );
    return { code, stdout, stderr };
  }

  it('lists the examples', async () => {
    const { code, stdout } = await cli(['--list-examples', '--json'], rawGithub());
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toContainEqual(
      expect.objectContaining({ name: 'core/basic-agent', entry: 'core/01-basic-agent.ts' })
    );
  });

  it('creates a project from an example without asking anything', async () => {
    const directory = join(tempRoot(), 'tutor');
    const { code, stdout } = await cli(
      [directory, '--example', 'core/basic-agent', '--json', '--no-install', '--no-git'],
      rawGithub()
    );
    expect(code).toBe(0);
    const result = JSON.parse(stdout);
    expect(result.files).toContain('src/core/01-basic-agent.ts');
    expect(existsSync(join(directory, 'src/core/01-basic-agent.ts'))).toBe(true);
  });

  it('refuses stack flags an example cannot take', async () => {
    const { code, stderr } = await cli(
      [join(tempRoot(), 'x'), '--example', 'core/basic-agent', '--memory', 'postgres', '--yes'],
      rawGithub()
    );
    expect(code).toBe(1);
    expect(stderr).toContain('--memory do not apply');
  });
});
