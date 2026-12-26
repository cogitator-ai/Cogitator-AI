import { describe, it, expect, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AddConflictError,
  addToProject,
  changesDependencies,
  NotAScaffoldedProjectError,
  planAdd,
} from '../kit/add.js';
import { IncompatibleSpecError } from '../kit/compat.js';
import { AGENT_RULES_BEGIN, AGENT_RULES_END } from '../kit/emit.js';
import { planProject } from '../kit/plan.js';
import { hashContent, LOCK_PATH, readLock, writeFiles, writeLock } from '../kit/scaffold.js';
import type { ProjectSpecInput } from '../kit/spec.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const spec: ProjectSpecInput = {
  name: 'demo',
  preset: 'basic',
  app: 'script',
  memory: 'none',
  provider: 'openai',
  model: 'gpt-6.1-sol',
  packageManager: 'pnpm',
};

/** A project as the scaffolder leaves it, without installing anything. */
async function scaffolded(overrides: Partial<ProjectSpecInput> = {}, lock = true): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), 'cca-add-'));
  roots.push(directory);
  const plan = planProject({ ...spec, ...overrides });
  await writeFiles(directory, plan.files);
  if (lock)
    await writeLock(
      directory,
      plan.files.map((file) => file.path)
    );
  return directory;
}

function read(directory: string, path: string): string {
  return readFileSync(join(directory, path), 'utf-8');
}

function manifest(directory: string): {
  dependencies: Record<string, string>;
  scripts: Record<string, string>;
  cogitator: { spec: { features: string[]; memory: string }; command: string };
} {
  return JSON.parse(read(directory, 'package.json'));
}

describe('planAdd', () => {
  it('plans the files, dependencies and variables a feature brings', async () => {
    const directory = await scaffolded();
    const plan = planAdd(directory, { features: ['rag'] });

    expect(plan.upToDate).toBe(false);
    expect(plan.summary).toEqual(['feature rag']);
    expect(plan.conflicts).toEqual([]);
    const byPath = new Map(plan.changes.map((change) => [change.path, change]));
    expect(byPath.get('src/rag/knowledge-base.ts')?.kind).toBe('create');
    expect(byPath.get('src/tools/index.ts')?.kind).toBe('update');
    expect(byPath.get('src/tools/index.ts')?.diff).toContain('+++ b/src/tools/index.ts');
    expect(Object.keys(plan.dependencies)).toContain('@cogitator-ai/rag');
    expect(plan.env.map((variable) => variable.name)).toContain('DOCS_DIR');
    expect(plan.command).toContain('--features rag');
  });

  it('names every kind of change it makes, and the version that made the project', async () => {
    const directory = await scaffolded({ features: ['rag'] });
    const pkg = JSON.parse(read(directory, 'package.json'));
    pkg.cogitator.generator = 'create-cogitator-app@0.1.0';
    writeFileSync(join(directory, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');

    const plan = planAdd(directory, {
      features: ['rag', 'workflows'],
      codingAgents: ['claude'],
      memory: 'postgres',
      deploy: 'docker',
    });

    expect(plan.summary).toEqual([
      'feature workflows',
      'coding agent claude',
      'memory none -> postgres',
      'deploy none -> docker',
    ]);
    expect(plan.services).toEqual(['postgres']);
    expect(plan.notes.map((note) => note.message).join('\n')).toContain(
      'created by create-cogitator-app@0.1.0'
    );
  });

  it('refuses a project the scaffolder did not create', async () => {
    const directory = await scaffolded();
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'demo' }));
    expect(() => planAdd(directory, { features: ['rag'] })).toThrow(NotAScaffoldedProjectError);
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({ name: 'demo', cogitator: { example: 'core/01-basic-agent' } })
    );
    expect(() => planAdd(directory, { features: ['rag'] })).toThrow(/created from an example/);
    writeFileSync(join(directory, 'package.json'), '[]');
    expect(() => planAdd(directory, { features: ['rag'] })).toThrow(NotAScaffoldedProjectError);
    expect(() => planAdd(join(directory, 'nowhere'), {})).toThrow(/no package.json/);
  });

  it('refuses an addition that does not fit the project', async () => {
    const directory = await scaffolded();
    expect(() => planAdd(directory, { channels: ['telegram'] })).toThrow(IncompatibleSpecError);
  });
});

describe('addToProject', () => {
  it('adds a feature, records it in package.json and the lock, and is idempotent', async () => {
    const directory = await scaffolded();
    const result = await addToProject(directory, { features: ['rag'] }, { install: false });

    expect(result.written).toContain('src/rag/knowledge-base.ts');
    expect(existsSync(join(directory, 'src/rag/knowledge-base.ts'))).toBe(true);
    expect(read(directory, 'src/tools/index.ts')).toContain('ragSearch');
    const pkg = manifest(directory);
    expect(pkg.dependencies['@cogitator-ai/rag']).toBeDefined();
    expect(pkg.cogitator.spec.features).toEqual(['rag']);
    expect(pkg.cogitator.command).toContain('--features rag');
    const lock = readLock(directory);
    expect(lock?.files['src/rag/knowledge-base.ts']).toBe(
      hashContent(read(directory, 'src/rag/knowledge-base.ts'))
    );

    const fresh = planProject({ ...spec, features: ['rag'] });
    for (const file of fresh.files) {
      if (file.path === '.env') continue;
      expect(read(directory, file.path), file.path).toBe(file.content);
    }

    const again = await addToProject(directory, { features: ['rag'] }, { install: false });
    expect(again.plan.upToDate).toBe(true);
    expect(again.written).toEqual([]);
  });

  it('updates files the formatter changed, since the lock vouches for them', async () => {
    const directory = await scaffolded();
    const formatted = read(directory, 'src/tools/index.ts').replace(/'/g, '"');
    writeFileSync(join(directory, 'src/tools/index.ts'), formatted);
    await writeLock(directory, [
      'src/tools/index.ts',
      ...Object.keys(readLock(directory)?.files ?? {}),
    ]);

    const plan = planAdd(directory, { features: ['rag'] });
    expect(plan.conflicts).toEqual([]);
    expect(plan.changes.find((change) => change.path === 'src/tools/index.ts')?.kind).toBe(
      'update'
    );
  });

  it('refuses with a diff when the addition changes a file the user edited, writing nothing', async () => {
    const directory = await scaffolded();
    const edited = `${read(directory, 'src/tools/index.ts')}\n// my own tool goes here\n`;
    writeFileSync(join(directory, 'src/tools/index.ts'), edited);
    const before = read(directory, 'package.json');

    const error = await addToProject(directory, { features: ['rag'] }, { install: false }).catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(AddConflictError);
    const conflicts = (error as AddConflictError).conflicts;
    expect(conflicts.map((conflict) => conflict.path)).toEqual(['src/tools/index.ts']);
    expect(conflicts[0].reason).toMatch(/you edited it/);
    expect(conflicts[0].diff).toContain('+import { ragSearch }');
    expect(read(directory, 'src/tools/index.ts')).toBe(edited);
    expect(read(directory, 'package.json')).toBe(before);
    expect(existsSync(join(directory, 'src/rag/knowledge-base.ts'))).toBe(false);
  });

  it('keeps edits the addition does not touch', async () => {
    const directory = await scaffolded();
    const edited = `${read(directory, 'src/agents/assistant.ts')}\n// tuned by hand\n`;
    writeFileSync(join(directory, 'src/agents/assistant.ts'), edited);

    await addToProject(directory, { memory: 'sqlite' }, { install: false });

    expect(read(directory, 'src/agents/assistant.ts')).toBe(edited);
    expect(manifest(directory).cogitator.spec.memory).toBe('sqlite');
  });

  it("merges into the user's package.json, cogitator.yml and .gitignore key by key", async () => {
    const directory = await scaffolded();
    const pkg = JSON.parse(read(directory, 'package.json'));
    pkg.dependencies.lodash = '^4.17.21';
    pkg.scripts.seed = 'tsx scripts/seed.ts';
    writeFileSync(join(directory, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
    const yml = read(directory, 'cogitator.yml').replace(
      'defaultModel: openai/gpt-6.1-sol',
      'defaultModel: openai/gpt-6.1-sol-mini # cheaper'
    );
    writeFileSync(join(directory, 'cogitator.yml'), yml);
    const ignore = `${read(directory, '.gitignore')}secrets/\n`;
    writeFileSync(join(directory, '.gitignore'), ignore);

    const result = await addToProject(directory, { memory: 'sqlite' }, { install: false });

    const merged = manifest(directory);
    expect(merged.cogitator.spec.memory).toBe('sqlite');
    expect(merged.dependencies.lodash).toBe('^4.17.21');
    expect(merged.dependencies['better-sqlite3']).toBeDefined();
    expect(Object.keys(merged.dependencies)).toEqual(Object.keys(merged.dependencies).sort());
    expect(merged.scripts.seed).toBe('tsx scripts/seed.ts');
    const config = read(directory, 'cogitator.yml');
    expect(config).toContain('defaultModel: openai/gpt-6.1-sol-mini # cheaper');
    expect(config).toContain('\nmemory:\n  adapter: sqlite');
    expect(config).toContain('# The Cogitator runtime');
    expect(read(directory, '.gitignore')).toBe(`${ignore}data/\n`);
    expect(result.plan.changes.find((change) => change.path === 'cogitator.yml')?.source).toBe(
      'merged'
    );
  });

  it('keeps the edits of the user in the files it merged when something is added again', async () => {
    const directory = await scaffolded();
    const pkg = JSON.parse(read(directory, 'package.json'));
    pkg.dependencies.lodash = '^4.17.21';
    writeFileSync(join(directory, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
    const edit = (path: string, change: (text: string) => string) =>
      writeFileSync(join(directory, path), change(read(directory, path)));
    edit('cogitator.yml', (text) => text.replace('gpt-6.1-sol', 'gpt-6.1-sol-mini'));
    edit('.gitignore', (text) => `${text}secrets/\n`);
    edit('AGENTS.md', (text) => `${text}\nAsk before you deploy.\n`);

    await addToProject(
      directory,
      { memory: 'sqlite', features: ['workflows'] },
      { install: false }
    );
    await addToProject(
      directory,
      { memory: 'postgres', deploy: 'docker', features: ['swarms'] },
      { install: false }
    );

    const { dependencies } = manifest(directory);
    expect(dependencies).toMatchObject({ lodash: '^4.17.21', pg: expect.any(String) });
    expect(dependencies['better-sqlite3']).toBeUndefined();
    expect(read(directory, 'cogitator.yml')).toContain('gpt-6.1-sol-mini');
    expect(read(directory, 'cogitator.yml')).toContain('adapter: postgres');
    expect(read(directory, '.gitignore')).toContain('secrets/');
    expect(read(directory, 'AGENTS.md')).toContain('Ask before you deploy.');
  });

  it('installs when the addition only removes dependencies', async () => {
    const directory = await scaffolded({ memory: 'postgres' });
    expect(manifest(directory).dependencies.pg).toBeDefined();

    const plan = planAdd(directory, { memory: 'memory' });
    expect(plan.dependencies).toEqual({});
    expect(plan.devDependencies).toEqual({});
    expect(plan.removedDependencies).toContain('pg');
    expect(changesDependencies(plan)).toBe(true);

    const result = await addToProject(directory, { memory: 'memory' }, { install: false });
    expect(manifest(directory).dependencies.pg).toBeUndefined();
    expect(result.install).toEqual({ status: 'skipped', reason: 'install was turned off' });
  });

  it('keeps a dependency the user added when the addition removes others', async () => {
    const directory = await scaffolded({ memory: 'postgres' });
    const pkg = JSON.parse(read(directory, 'package.json'));
    pkg.dependencies.lodash = '^4.17.21';
    writeFileSync(join(directory, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');

    const plan = planAdd(directory, { memory: 'memory' });
    expect(plan.removedDependencies).toContain('pg');
    expect(plan.removedDependencies).not.toContain('lodash');
  });

  it('refuses when the user changed a key the addition changes differently', async () => {
    const directory = await scaffolded({ memory: 'sqlite' });
    writeFileSync(
      join(directory, 'cogitator.yml'),
      read(directory, 'cogitator.yml').replace('adapter: sqlite', 'adapter: memory')
    );

    const plan = planAdd(directory, { memory: 'postgres' });

    expect(plan.conflicts.map((conflict) => conflict.path)).toEqual(['cogitator.yml']);
    expect(plan.conflicts[0].reason).toContain('memory.adapter');
  });

  it('rewrites only the managed block of an edited AGENTS.md', async () => {
    const directory = await scaffolded();
    const generated = read(directory, 'AGENTS.md');
    const end = generated.indexOf(AGENT_RULES_END) + AGENT_RULES_END.length;
    const start = generated.indexOf(AGENT_RULES_BEGIN);
    const [before, after] = [
      `${generated.slice(0, start)}Ask before you deploy.\n\n`,
      `${generated.slice(end)}\nDeploys go through the staging branch.\n`,
    ];
    writeFileSync(join(directory, 'AGENTS.md'), before + generated.slice(start, end) + after);

    await addToProject(directory, { features: ['workflows'] }, { install: false });

    const updated = read(directory, 'AGENTS.md');
    const rules = updated.slice(before.length, updated.length - after.length);
    expect(updated).toBe(before + rules + after);
    expect(rules.startsWith(AGENT_RULES_BEGIN) && rules.endsWith(AGENT_RULES_END)).toBe(true);
    expect(rules.split(AGENT_RULES_BEGIN)).toHaveLength(2);
    expect(rules).toContain('agents, workflows');
  });

  it('leaves an AGENTS.md without the managed block alone, with a note', async () => {
    const directory = await scaffolded();
    writeFileSync(join(directory, 'AGENTS.md'), 'Our own rules.\n');

    const { plan } = await addToProject(directory, { features: ['workflows'] }, { install: false });

    expect(read(directory, 'AGENTS.md')).toBe('Our own rules.\n');
    expect(plan.notes.find((note) => note.path === 'AGENTS.md')?.message).toContain('is gone');
  });

  it('never replaces a file of the user with a new generated one', async () => {
    const directory = await scaffolded();
    mkdirSync(join(directory, 'src/rag'));
    writeFileSync(join(directory, 'src/rag/knowledge-base.ts'), 'mine');

    await expect(
      addToProject(directory, { features: ['rag'] }, { install: false })
    ).rejects.toMatchObject({
      conflicts: [
        { path: 'src/rag/knowledge-base.ts', reason: expect.stringContaining('a file of yours') },
      ],
    });
    expect(read(directory, 'src/rag/knowledge-base.ts')).toBe('mine');
    expect(manifest(directory).cogitator.spec.features).toEqual([]);
  });

  it('removes a file that is no longer generated, unless the user edited it', async () => {
    const edited = await scaffolded({ memory: 'postgres' });
    const compose = `${read(edited, 'docker-compose.yml')}# ours\n`;
    writeFileSync(join(edited, 'docker-compose.yml'), compose);
    const kept = await addToProject(edited, { memory: 'memory' }, { install: false });
    expect(read(edited, 'docker-compose.yml')).toBe(compose);
    expect(kept.deleted).toEqual([]);
    expect(kept.plan.notes.find((note) => note.path === 'docker-compose.yml')?.message).toContain(
      'kept because you edited it'
    );

    const pristine = await scaffolded({ memory: 'postgres' });
    const removed = await addToProject(pristine, { memory: 'memory' }, { install: false });
    expect(removed.deleted).toEqual(['docker-compose.yml']);
    expect(existsSync(join(pristine, 'docker-compose.yml'))).toBe(false);
    expect(readLock(pristine)?.files).not.toHaveProperty(['docker-compose.yml']);
  });

  it('leaves an edited README alone with a note carrying the change', async () => {
    const directory = await scaffolded();
    writeFileSync(join(directory, 'README.md'), '# My assistant\n\nOur own words.\n');

    const result = await addToProject(directory, { features: ['workflows'] }, { install: false });

    expect(read(directory, 'README.md')).toBe('# My assistant\n\nOur own words.\n');
    const note = result.plan.notes.find((entry) => entry.path === 'README.md');
    expect(note?.diff).toContain('+++ b/README.md');
  });

  it('is a conflict when the user deleted a file the addition changes', async () => {
    const directory = await scaffolded();
    unlinkSync(join(directory, 'src/tools/index.ts'));

    const plan = planAdd(directory, { features: ['rag'] });

    expect(plan.conflicts).toEqual([
      expect.objectContaining({
        path: 'src/tools/index.ts',
        reason: expect.stringMatching(/deleted/),
      }),
    ]);
  });

  it('works without a lock for files that are exactly as generated', async () => {
    const directory = await scaffolded({}, false);
    expect(existsSync(join(directory, LOCK_PATH))).toBe(false);

    const plan = planAdd(directory, { deploy: 'docker' });

    expect(plan.conflicts).toEqual([]);
    expect(plan.changes.map((change) => change.path)).toContain('Dockerfile');
    expect(plan.notes.map((note) => note.message).join('\n')).toContain(
      'no .cogitator/scaffold.json'
    );
  });
});
