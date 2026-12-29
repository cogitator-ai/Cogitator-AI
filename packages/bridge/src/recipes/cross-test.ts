import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../worktree.js';

export type CrossTestResult = 'pass' | 'fail' | 'unavailable';

export interface CrossTestCase {
  /** Read the immutable Git tree from this repository. Never run tests in the worktree. */
  repository: string;
  tree: string;
  /** The job that supplied the test and the one under test. */
  author: number;
  target: number | 'base';
  signal: AbortSignal;
}

export interface CrossTestOptions {
  /** A dedicated new file at the root of the repository, the same for every attempt. */
  testFile: string;
  /** The host's test format and validation rules, passed to every author. */
  instructions: string;
  timeoutMs?: number;
  /** Stop scheduling work after this many ms across the entire matrix. */
  budgetMs?: number;
  /** Run the supplied snapshot in isolation. Must be idempotent and honor cancellation. */
  execute(input: CrossTestCase): Promise<CrossTestResult>;
}

interface Candidate {
  job?: number;
  tree?: string;
  base?: string;
}

interface Snapshot {
  job: number;
  tree: string;
  test?: { mode: string; blob: string };
}

export function crossTestOptions(options: CrossTestOptions): Required<CrossTestOptions> {
  const { testFile, instructions, execute, timeoutMs = 30_000, budgetMs = 300_000 } = options;
  if (typeof testFile !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(testFile)) {
    throw new Error('Choose one new test file at the repository root');
  }
  if (typeof instructions !== 'string' || !instructions.trim() || instructions.length > 4000)
    throw new Error('Describe the test format in 1 to 4000 characters');
  if (
    [timeoutMs, budgetMs].some((ms) => !Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)
  ) {
    throw new Error('Invalid cross-test timeout');
  }
  if (typeof execute !== 'function') throw new Error('A cross-test runner is required');
  return { testFile, instructions, execute, timeoutMs, budgetMs };
}

async function reserved(repository: string, tree: string, file: string) {
  const { stdout } = await git(repository, ['ls-tree', '-z', '--name-only', tree]);
  if (stdout.length >= 1_000_000)
    throw new Error('Root listing too large to verify the reserved file');
  return stdout.split('\0').filter((name) => name.toLowerCase() === file.toLowerCase());
}

async function snapshot(repository: string, candidate: Candidate, file: string): Promise<Snapshot> {
  const { tree, job } = candidate;
  if (!tree || job === undefined) throw new Error('Missing snapshot');
  const names = await reserved(repository, tree, file);
  if (names.some((name) => name !== file)) throw new Error('Ambiguous test path');
  const { stdout } = await git(repository, ['ls-tree', tree, '--', file]);
  const match = /^(100(?:644|755)) blob ([0-9a-f]+)\t/.exec(stdout);
  return { job, tree, test: match ? { mode: match[1], blob: match[2] } : undefined };
}

/** Replace the dedicated test in a private Git index. No candidate files are checked out. */
async function overlay(
  repository: string,
  tree: string,
  file: string,
  test: NonNullable<Snapshot['test']>
): Promise<string> {
  const index = join(tmpdir(), 'cogitator-cross-' + randomUUID());
  const env = { GIT_INDEX_FILE: index };
  try {
    await git(repository, ['read-tree', tree], { env });
    await git(repository, ['update-index', '--add', '--cacheinfo', test.mode, test.blob, file], {
      env,
    });
    return (await git(repository, ['write-tree'], { env })).stdout.trim();
  } finally {
    await rm(index, { force: true });
    await rm(index + '.lock', { force: true });
  }
}

class UnresponsiveRunner extends Error {}

async function cell(
  options: Required<CrossTestOptions>,
  repository: string,
  author: number,
  test: NonNullable<Snapshot['test']>,
  target: number | 'base',
  tree: string,
  stop: AbortSignal
): Promise<CrossTestResult | 'timeout'> {
  stop.throwIfAborted();
  try {
    const combined = await overlay(repository, tree, options.testFile, test);
    stop.throwIfAborted();
    const deadline = new AbortController();
    const signal = AbortSignal.any([stop, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), options.timeoutMs);
    try {
      const work = options.execute({ repository, tree: combined, author, target, signal });
      const result = await Promise.race([
        new Promise<undefined>((resolve) =>
          signal.addEventListener('abort', () => resolve(undefined), { once: true })
        ),
        work,
      ]);
      stop.throwIfAborted();
      if (deadline.signal.aborted) {
        const settled = await Promise.race([
          work.then(
            () => true,
            () => true
          ),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 250)),
        ]);
        if (!settled) throw new UnresponsiveRunner();
        return 'timeout';
      }
      return result === 'pass' || result === 'fail' ? result : 'unavailable';
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    stop.throwIfAborted();
    if (error instanceof UnresponsiveRunner) throw error;
    return 'unavailable';
  }
}

export async function crossTest(
  repository: string,
  candidates: readonly Candidate[],
  options: Required<CrossTestOptions>,
  stop: AbortSignal
): Promise<string> {
  stop.throwIfAborted();

  const deadline = AbortSignal.timeout(options.budgetMs);
  try {
    return await matrix(repository, candidates, options, AbortSignal.any([stop, deadline]));
  } catch (error) {
    stop.throwIfAborted();
    if (deadline.aborted) return 'Cross-tests unavailable: matrix time budget exhausted.';
    if (error instanceof UnresponsiveRunner)
      return 'Cross-tests stopped: runner ignored cancellation.';
    throw error;
  }
}

async function matrix(
  repository: string,
  candidates: readonly Candidate[],
  options: Required<CrossTestOptions>,
  stop: AbortSignal
): Promise<string> {
  const base = candidates[0]?.base;
  if (candidates.length < 2 || !repository || !base || candidates.some((c) => c.base !== base)) {
    return 'Cross-tests unavailable: need two finished attempts at the same base.';
  }
  try {
    const contents = await reserved(repository, base, options.testFile);
    stop.throwIfAborted();
    if (contents.length) {
      return 'Cross-tests unavailable: the reserved test file already exists on the base.';
    }
  } catch {
    stop.throwIfAborted();
    return 'Cross-tests unavailable: cannot read the base.';
  }
  const snapshots = await Promise.allSettled(
    candidates.map((c) => snapshot(repository, c, options.testFile))
  );
  stop.throwIfAborted();
  const targets = snapshots.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
  const skipped = snapshots.flatMap((s, i) =>
    s.status === 'rejected' ? ['#' + candidates[i].job + ' unavailable: missing snapshot.'] : []
  );
  if (targets.length < 2)
    return ['Cross-tests unavailable: need two snapshots.', ...skipped].join('\n');
  const lines = [
    'Cross-tests (evidence only, check assertions independently):',
    'Snapshots at report time. Compare the current diff with the recorded tree before accepting.',
    ...targets.map(({ job, tree }) => '#' + job + ' tree ' + tree),
    ...skipped,
    'Test author | base | ' + targets.map((t) => '#' + t.job).join(' | '),
  ];
  for (const { job, test, tree } of targets) {
    if (!test) {
      lines.push('#' + job + ' excluded: missing or non-regular test.');
      continue;
    }
    const validated = await Promise.allSettled([
      cell(options, repository, job, test, 'base', base, stop),
      cell(options, repository, job, test, job, tree, stop),
    ]);
    stop.throwIfAborted();
    const [baseResult, ownResult] = validated;
    if (baseResult.status === 'rejected') throw baseResult.reason;
    if (ownResult.status === 'rejected') throw ownResult.reason;
    const baseline = baseResult.value;
    const own = ownResult.value;
    if (baseline !== 'fail' || own !== 'pass') {
      lines.push('#' + job + ' excluded: base ' + baseline + ', own ' + own + '.');
      continue;
    }
    const row = ['#' + job, baseline];
    for (const target of targets) {
      row.push(
        target.job === job
          ? own
          : await cell(options, repository, job, test, target.job, target.tree, stop)
      );
    }
    lines.push(row.join(' | '));
  }
  return lines.join('\n');
}
