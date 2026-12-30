import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, matchesGlob } from 'node:path';
import { parse } from 'yaml';

/**
 * Decides what CI runs, from the files a pull request changes:
 *
 *   tsx scripts/ci-plan.ts <base> <head>   what the diff between two commits needs
 *   tsx scripts/ci-plan.ts                 everything, as on main
 *
 * A change reaches the package it is in and every package that depends on it. A lockfile change
 * reaches the packages whose installed dependencies, direct or not, came out different. A file
 * no rule knows runs everything, so a new kind of file costs time and never a missed check.
 */

const PACKAGE_MANAGERS = ['pnpm', 'npm', 'bun', 'yarn1', 'yarn4'];

const DASHBOARD = '@cogitator-ai/dashboard';
const E2E = '@cogitator-ai/e2e';
const TETSU = '@cogitator-ai/tetsu';
const CORE = '@cogitator-ai/core';
const CLI = '@cogitator-ai/cli';
const SCAFFOLDER = 'create-cogitator-app';

const PUBLISHED_MANIFESTS = 'packages/!(dashboard|e2e|gauntlet)/package.json';

/** Files outside the packages that no job of the CI workflow reads. */
const IGNORED = [
  '*.md',
  'LICENSE',
  'demo.gif',
  'logo.png',
  'Makefile',
  'Dockerfile.dashboard',
  'docker-compose*.yml',
  'docker/**',
  'uno.yaml',
  '.env.example',
  '.changeset/**',
  '.husky/**',
  '.lintstagedrc.mjs',
  '.prettierignore',
  '.prettierrc',
  'eslint.config.js',
  'docs/**',
  '.github/*.md',
  '.github/dependabot.yml',
  '.github/ISSUE_TEMPLATE/**',
  '.github/workflows/!(ci).yml',
  'packages/*/README.md',
  'packages/*/CHANGELOG.md',
];

/**
 * Files a package reads without depending on their owner. `dependents` says whether they can change
 * how it works, and so the packages that depend on it, or only what its own tests see.
 */
const READERS: ReadonlyArray<{ files: string[]; packages: string[]; dependents: boolean }> = [
  { files: ['README.md', 'demo.cast'], packages: [CLI], dependents: false },
  { files: ['examples/**'], packages: [SCAFFOLDER], dependents: true },
  { files: ['examples/**'], packages: [CLI], dependents: false },
  {
    files: ['packages/dashboard/content/docs/**'],
    // core ships them as text: its own tests and the e2e suite read them, nothing behind core does
    packages: [CORE, SCAFFOLDER, E2E],
    dependents: false,
  },
  {
    files: [PUBLISHED_MANIFESTS, 'packages/memory/src/**', 'packages/rag/src/**'],
    packages: [SCAFFOLDER],
    dependents: true,
  },
];

/**
 * What can break a generated project under one package manager and not under another: the
 * scaffolder, the manifests of the packages it installs and the matrix itself. pnpm, the strictest
 * about undeclared dependencies, runs for every change that reaches a published package.
 */
const SCAFFOLD_FILES = [
  'packages/create-cogitator-app/**',
  PUBLISHED_MANIFESTS,
  'packages/e2e/src/__tests__/create-cogitator-app/matrix.e2e.ts',
  'packages/e2e/src/helpers/scaffold-harness.ts',
  'packages/e2e/src/helpers/fake-ollama.ts',
];

interface Manifest {
  name: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

interface WorkspacePackage {
  name: string;
  dir: string;
  published: boolean;
  dependencies: string[];
}

interface LockedDependency {
  version: string;
}

interface Lockfile {
  importers?: Record<string, Record<string, Record<string, LockedDependency>>>;
  packages?: Record<string, unknown>;
  snapshots?: Record<
    string,
    { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }
  >;
  [section: string]: unknown;
}

interface Plan {
  reason: string;
  affected: string[];
  /** Whether a job needs the built packages. */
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

const matches = (file: string, globs: readonly string[]) =>
  globs.some((glob) => matchesGlob(file, glob));

const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024 });

function workspacePackages(): WorkspacePackage[] {
  const dirs = readdirSync('packages', { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `packages/${entry.name}`);
  return [...dirs, 'examples']
    .filter((dir) => existsSync(join(dir, 'package.json')))
    .map((dir) => {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')) as Manifest;
      return {
        name: manifest.name,
        dir,
        published: manifest.private !== true,
        dependencies: Object.keys({
          ...manifest.dependencies,
          ...manifest.devDependencies,
          ...manifest.peerDependencies,
          ...manifest.optionalDependencies,
        }),
      };
    });
}

/**
 * Everything a workspace folder installs: each package with the lockfile's record of it and the
 * versions its own dependencies resolve to, since two versions can trade places between packages
 * and leave the set of them as it was.
 */
function installed(lockfile: Lockfile, importer: string): string {
  const direct = Object.values(lockfile.importers?.[importer] ?? {}).flatMap((group) =>
    Object.entries(group).map(([name, { version }]) => [name, version] as const)
  );
  const seen = new Map<string, unknown>();
  const queue = [...direct];
  for (let next = queue.pop(); next; next = queue.pop()) {
    const [name, version] = next;
    const key = lockfile.snapshots?.[version] ? version : `${name}@${version}`;
    if (seen.has(key)) continue;
    const snapshot = lockfile.snapshots?.[key] ?? {};
    seen.set(key, [snapshot, lockfile.packages?.[key.replace(/\(.*$/, '')] ?? null]);
    queue.push(...Object.entries({ ...snapshot.dependencies, ...snapshot.optionalDependencies }));
  }
  const byKey = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]) =>
    a < b ? -1 : a > b ? 1 : 0;
  return JSON.stringify([direct.sort(byKey), [...seen].sort(byKey)]);
}

/** The workspace folders that install something else than before, or `undefined` for all of them. */
function relockedFolders(base: string, head: string): string[] | undefined {
  const [before, after] = [base, head].map(
    (commit) => parse(git('show', `${commit}:pnpm-lock.yaml`)) as Lockfile
  );
  const settings = ({ importers: _i, packages: _p, snapshots: _s, ...rest }: Lockfile) =>
    JSON.stringify(rest);
  if (settings(before) !== settings(after)) return undefined;
  return Object.keys(after.importers ?? {}).filter(
    (importer) => installed(before, importer) !== installed(after, importer)
  );
}

/**
 * `changed` holds the packages whose own code, build or dependencies may differ, `readers` those
 * whose tests read a changed file and nothing else.
 */
function planOf(
  packages: readonly WorkspacePackage[],
  changed: ReadonlySet<string>,
  readers: ReadonlySet<string>,
  packageManagers: readonly string[],
  reason: string
): Plan {
  const affected = [...new Set([...changed, ...readers])].sort();
  const unit = affected.filter((name) => ![DASHBOARD, E2E, TETSU].includes(name));
  const typecheck = [...changed].filter((name) => name !== DASHBOARD).sort();
  return {
    reason,
    affected,
    build: unit.length > 0 || typecheck.length > 0,
    typecheck,
    unit,
    packages: packages.some((pkg) => pkg.published && changed.has(pkg.name)),
    e2e: affected.includes(E2E),
    providers: changed.has(CORE),
    bun: changed.has(TETSU),
    site: changed.has(DASHBOARD),
    packageManagers: [...packageManagers],
  };
}

function everything(packages: readonly WorkspacePackage[], reason: string): Plan {
  const all = new Set(packages.map((pkg) => pkg.name));
  return planOf(packages, all, new Set(), PACKAGE_MANAGERS, reason);
}

function planFor(base: string, head: string): Plan {
  const packages = workspacePackages();
  const files = git('diff', '--name-only', '--no-renames', '-z', base, head)
    .split('\0')
    .filter(Boolean);
  for (const name of [DASHBOARD, E2E, TETSU, ...READERS.flatMap((reader) => reader.packages)])
    if (!packages.some((pkg) => pkg.name === name))
      throw new Error(`The rules of ci-plan.ts name ${name}, which is not in the workspace`);
  const changed = new Set<string>();
  const reading = new Set<string>();

  for (const file of files) {
    const readers = READERS.filter((reader) => matches(file, reader.files));
    for (const { packages: names, dependents } of readers)
      for (const name of names) (dependents ? changed : reading).add(name);
    if (file === 'pnpm-lock.yaml' || matches(file, IGNORED)) continue;
    const owner = packages.find((pkg) => file.startsWith(`${pkg.dir}/`));
    if (owner) changed.add(owner.name);
    else if (readers.length === 0) return everything(packages, `${file} can change any job`);
  }

  if (files.includes('pnpm-lock.yaml')) {
    const folders = relockedFolders(base, head);
    if (!folders) return everything(packages, 'the lockfile changed its settings');
    if (folders.includes('.')) return everything(packages, 'the tools of the root changed');
    for (const pkg of packages) if (folders.includes(pkg.dir)) changed.add(pkg.name);
  }

  for (const name of changed)
    for (const pkg of packages) if (pkg.dependencies.includes(name)) changed.add(pkg.name);

  let packageManagers: string[] = [];
  if (files.some((file) => matches(file, SCAFFOLD_FILES) && !matches(file, IGNORED)))
    packageManagers = PACKAGE_MANAGERS;
  else if (packages.some((pkg) => pkg.published && changed.has(pkg.name)))
    packageManagers = ['pnpm'];
  return planOf(packages, changed, reading, packageManagers, `changed files: ${files.length}`);
}

const [base, head] = process.argv.slice(2);
if (base && !head) throw new Error('Usage: tsx scripts/ci-plan.ts [<base> <head>]');
const plan = base
  ? planFor(base, head)
  : everything(workspacePackages(), 'a full run was asked for');
const filters = (names: readonly string[]) => names.map((name) => `--filter=${name}`).join(' ');

console.log(JSON.stringify(plan, null, 2));

if (process.env.GITHUB_OUTPUT) {
  const outputs = {
    build: plan.build,
    typecheck: filters(plan.typecheck),
    unit: filters(plan.unit),
    packages: plan.packages,
    e2e: plan.e2e,
    providers: plan.providers,
    bun: plan.bun,
    site: plan.site,
    'package-managers': JSON.stringify(plan.packageManagers),
  };
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(outputs)
      .map(([name, value]) => `${name}=${value}\n`)
      .join('')
  );
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const total = workspacePackages().length;
  const jobs = (['e2e', 'providers', 'bun', 'packages', 'site'] as const).filter(
    (job) => plan[job]
  );
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `**${plan.affected.length} of ${total} packages affected** (${plan.reason})`,
      '',
      plan.affected.map((name) => `\`${name}\``).join(', ') || 'none',
      '',
      `- Jobs next to the unit tests: ${jobs.join(', ') || 'none'}`,
      `- Scaffold matrix: ${plan.packageManagers.join(', ') || 'none'}`,
      '',
    ].join('\n')
  );
}
