import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { exec, mustExec, REPO_ROOT } from '../../helpers/scaffold-harness';

const SCRIPT = join(REPO_ROOT, 'scripts', 'ci-plan.ts');
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

interface Plan {
  affected: string[];
  build: boolean;
  typecheck: string[];
  unit: string[];
  packages: boolean;
  e2e: boolean;
  providers: boolean;
  bun: boolean;
  site: boolean;
  packageManagers: string[];
}

const EVERY_PM = ['pnpm', 'npm', 'bun', 'yarn1', 'yarn4'];
const CORE = '@cogitator-ai/core';
const CLI = '@cogitator-ai/cli';
const REDIS = '@cogitator-ai/redis';
const E2E = '@cogitator-ai/e2e';
const DASHBOARD = '@cogitator-ai/dashboard';
const SCAFFOLDER = 'create-cogitator-app';

/** Folder, name, workspace dependencies and the package from npm it installs. */
const PACKAGES: ReadonlyArray<[string, string, string[], string]> = [
  ['core', CORE, [], 'left@1.0.0'],
  ['cli', CLI, [CORE], 'right@1.0.0'],
  ['redis', REDIS, [], 'right@1.0.0'],
  ['tetsu', '@cogitator-ai/tetsu', [CORE], 'right@1.0.0'],
  ['create-cogitator-app', SCAFFOLDER, [], 'right@1.0.0'],
  ['e2e', E2E, [CORE, CLI, REDIS, '@cogitator-ai/tetsu', SCAFFOLDER], 'right@1.0.0'],
  ['dashboard', DASHBOARD, [], 'right@1.0.0'],
];
const PRIVATE = [E2E, DASHBOARD];

/** `left` depends on `deep`, so a new `deep` reaches core without its manifest changing. */
function lockfile(deep: string, { root = '1.0.0', settings = {} } = {}): string {
  const locked = (spec: string) => {
    const [name, version] = spec.split('@');
    return { dependencies: { [name]: { specifier: `^${version}`, version } } };
  };
  const versions = ['left@1.0.0', 'right@1.0.0', `tool@${root}`, `deep@${deep}`];
  return stringify({
    lockfileVersion: '9.0',
    settings,
    importers: {
      '.': locked(`tool@${root}`),
      ...Object.fromEntries(PACKAGES.map(([dir, , , spec]) => [`packages/${dir}`, locked(spec)])),
    },
    packages: Object.fromEntries(
      versions.map((spec) => [spec, { resolution: { integrity: `sha512-${spec}` } }])
    ),
    snapshots: {
      ...Object.fromEntries(versions.map((spec) => [spec, {}])),
      'left@1.0.0': { dependencies: { deep } },
    },
  });
}

describe('release: what CI runs for a change', () => {
  let repo: string;

  const git = (...args: string[]) =>
    mustExec('git', ['-c', 'user.name=ci', '-c', 'user.email=ci@example.com', ...args], {
      cwd: repo,
    });

  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };

  const run = async (...args: string[]): Promise<Plan> => {
    const result = await exec(TSX, [SCRIPT, ...args], {
      cwd: repo,
      env: { GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '', NODE_NO_WARNINGS: '1' },
    });
    expect(result.code, result.output).toBe(0);
    return JSON.parse(result.output) as Plan;
  };

  /** The plan for a commit with these files on top of the base. */
  const planFor = async (change: Record<string, string> | (() => void)): Promise<Plan> => {
    await git('reset', '--hard', '--quiet', 'base');
    if (typeof change === 'function') change();
    else for (const [path, content] of Object.entries(change)) write(path, content);
    await git('add', '-A');
    await git('commit', '--quiet', '-m', 'change');
    return run('base', 'HEAD');
  };

  beforeAll(async () => {
    repo = mkdtempSync(join(tmpdir(), 'ci-plan-'));
    await git('init', '--quiet');
    for (const [dir, name, workspace] of PACKAGES) {
      const dependencies = Object.fromEntries(workspace.map((dep) => [dep, 'workspace:*']));
      const manifest = { name, private: PRIVATE.includes(name) || undefined, dependencies };
      write(`packages/${dir}/package.json`, JSON.stringify(manifest));
      write(`packages/${dir}/src/index.ts`, `export const name = '${name}';\n`);
    }
    write('pnpm-lock.yaml', lockfile('1.0.0'));
    await git('add', '-A');
    await git('commit', '--quiet', '-m', 'base');
    await git('tag', 'base');
  }, 60_000);

  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it('runs everything without a diff to go by', async () => {
    const plan = await run();

    expect(plan.affected).toHaveLength(PACKAGES.length);
    expect(plan).toMatchObject({
      build: true,
      packages: true,
      e2e: true,
      providers: true,
      bun: true,
      site: true,
      packageManagers: EVERY_PM,
    });
  });

  it('follows a change to the packages that depend on it and leaves the others', async () => {
    const plan = await planFor({ 'packages/redis/src/index.ts': 'export const name = 1;\n' });

    expect(plan).toMatchObject({
      affected: [E2E, REDIS],
      typecheck: [E2E, REDIS],
      unit: [REDIS],
      build: true,
      packages: true,
      e2e: true,
      providers: false,
      bun: false,
      site: false,
      packageManagers: ['pnpm'],
    });
  });

  it('reaches both packages when a file moves between them', async () => {
    const plan = await planFor(() =>
      renameSync(join(repo, 'packages/redis/src/index.ts'), join(repo, 'packages/cli/src/moved.ts'))
    );

    expect(plan.unit).toEqual([CLI, REDIS]);
  });

  it('finds the packages behind a new version of a transitive dependency', async () => {
    const plan = await planFor({ 'pnpm-lock.yaml': lockfile('1.0.1') });

    expect(plan.unit).toEqual([CLI, CORE]);
    expect(plan).toMatchObject({ e2e: true, providers: true, bun: true, site: false });
  });

  it('sees two versions of a dependency trade places', async () => {
    const both = (left: string, right: string) => {
      const lock = parse(lockfile('1.0.0')) as {
        packages: Record<string, unknown>;
        snapshots: Record<string, unknown>;
      };
      lock.packages['deep@2.0.0'] = { resolution: { integrity: 'sha512-deep@2.0.0' } };
      lock.snapshots['deep@2.0.0'] = {};
      lock.snapshots['left@1.0.0'] = { dependencies: { deep: left, other: '1.0.0' } };
      lock.packages['other@1.0.0'] = { resolution: { integrity: 'sha512-other@1.0.0' } };
      lock.snapshots['other@1.0.0'] = { dependencies: { deep: right } };
      return stringify(lock);
    };
    await planFor({ 'pnpm-lock.yaml': both('1.0.0', '2.0.0') });
    await git('tag', '--force', 'both');
    write('pnpm-lock.yaml', both('2.0.0', '1.0.0'));
    await git('commit', '--quiet', '-am', 'swap');

    expect((await run('both', 'HEAD')).unit).toEqual([CLI, CORE]);
  });

  it('tries every package manager when a manifest or the scaffolder changes', async () => {
    const manifest = JSON.stringify({ name: REDIS, dependencies: { right: '^1.0.0' } });
    const byManifest = await planFor({ 'packages/redis/package.json': manifest });
    const byScaffolder = await planFor({ 'packages/create-cogitator-app/src/index.ts': '' });

    expect(byManifest.packageManagers).toEqual(EVERY_PM);
    expect(byManifest.unit).toEqual([REDIS, SCAFFOLDER]);
    expect(byScaffolder.packageManagers).toEqual(EVERY_PM);
  });

  it('builds only the site for a change of the site', async () => {
    const plan = await planFor({ 'packages/dashboard/src/index.ts': '' });

    expect(plan).toMatchObject({
      affected: [DASHBOARD],
      site: true,
      build: false,
      typecheck: [],
      unit: [],
      packages: false,
      e2e: false,
      packageManagers: [],
    });
  });

  it('runs the tests that read a file of another package, and nothing behind them', async () => {
    const docs = await planFor({ 'packages/dashboard/content/docs/core/agents.mdx': '# Agents\n' });
    const readme = await planFor({ 'README.md': '# Cogitator\n' });

    expect(docs).toMatchObject({
      unit: [CORE, SCAFFOLDER],
      e2e: true,
      site: true,
      build: true,
      providers: false,
      packageManagers: [],
    });
    expect(readme).toMatchObject({ unit: [CLI], typecheck: [], packages: false, e2e: false });
  });

  it('runs nothing for notes, changesets and the other workflows', async () => {
    const plan = await planFor({
      'CONTRIBUTING.md': 'How to\n',
      '.changeset/new.md': 'fix\n',
      'packages/core/README.md': '# Core\n',
      '.github/workflows/lint.yml': 'name: Lint\n',
    });

    expect(plan).toMatchObject({ affected: [], build: false, site: false, packageManagers: [] });
  });

  it.each([
    ['the CI workflow', { '.github/workflows/ci.yml': 'name: CI\n' }],
    ['a file no rule knows', { 'something.new': '' }],
    ['the tools of the root', { 'pnpm-lock.yaml': lockfile('1.0.0', { root: '1.0.1' }) }],
    [
      'the settings of the lockfile',
      { 'pnpm-lock.yaml': lockfile('1.0.0', { settings: { autoInstallPeers: true } }) },
    ],
  ])('runs everything for %s', async (_what, change) => {
    const plan = await planFor(change as Record<string, string>);

    expect(plan.affected).toHaveLength(PACKAGES.length);
    expect(plan.packageManagers).toEqual(EVERY_PM);
  });
});
