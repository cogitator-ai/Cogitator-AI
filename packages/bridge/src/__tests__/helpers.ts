import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll } from 'vitest';
import { NO_CAPABILITIES, type AgentRecord, type Letter } from '../types';

/** A folder that lives for one test, removed by the returned function. */
export function tempDir(prefix = 'cogitator-bridge-'): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The longest temp folder a unix socket still fits in, a few folders deep */
const SHORT_TEMP_PATH = 45;

/**
 * A folder with a path short enough for a unix socket inside it: the temp folder of macOS is
 * too deep for that, `/tmp` is not.
 */
export function socketDir(): { dir: string; remove: () => void } {
  const base = tmpdir().length > SHORT_TEMP_PATH && existsSync('/tmp') ? '/tmp' : tmpdir();
  const dir = mkdtempSync(join(base, 'cb-'));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

const repositories = new Map<string, string>();

afterAll(() => {
  for (const made of repositories.values()) rmSync(made, { recursive: true, force: true });
  repositories.clear();
});

/**
 * Makes `dir` a git repository on `main` with one commit of `files`. The first one is made by
 * git and copied from then on: a copy takes a fraction of the five processes it saves.
 */
export function gitRepo(dir: string, files: Record<string, string> = { 'README.md': 'demo\n' }) {
  const key = JSON.stringify(files);
  let made = repositories.get(key);
  if (made === undefined) {
    made = mkdtempSync(join(tmpdir(), 'cogitator-bridge-repo-'));
    repositories.set(key, made);
    const cwd = made;
    const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
  }
  cpSync(made, dir, { recursive: true });
}

export const T0 = Date.parse('2026-11-15T10:00:00.000Z');

export function at(offsetMs = 0): string {
  return new Date(T0 + offsetMs).toISOString();
}

export function agentRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    name: 'claude@demo',
    harness: 'claude-code',
    sessionId: 'session-claude',
    project: '/work/demo',
    cwd: '/work/demo',
    delivery: 'inbox',
    capabilities: NO_CAPABILITIES,
    status: 'active',
    registeredAt: at(),
    lastSeenAt: at(),
    ...overrides,
  };
}

export function letterInput(overrides: Partial<Omit<Letter, 'seq'>> = {}): Omit<Letter, 'seq'> {
  return {
    id: 'ltr_1',
    job: 1,
    kind: 'task',
    from: 'claude@demo',
    to: 'codex@demo',
    body: 'Write the tests',
    state: 'queued',
    createdAt: at(),
    attempts: 0,
    ...overrides,
  };
}
