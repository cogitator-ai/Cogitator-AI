import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { crossTest, crossTestOptions, type CrossTestOptions } from '../recipes/cross-test';
import { gitRepo } from './helpers';

let repo: string;
let base: string;
let tree: string;
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const run = (execute: CrossTestOptions['execute'], stop = new AbortController()) =>
  crossTest(
    repo,
    [
      { job: 1, tree, base },
      { job: 2, tree, base },
      { job: 3, base },
    ],
    crossTestOptions({
      instructions: 'Write a single required phrase from the README.',
      testFile: 'probe',
      execute,
      timeoutMs: 50,
    }),
    stop.signal
  );

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'cross-test-'));
  gitRepo(repo);
  base = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'probe'), 'check');
  git('add', '--chmod=+x', 'probe');
  tree = git('write-tree');
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

it('retains executable mode and distinguishes errors from counterexamples when a snapshot is missing', async () => {
  const result = await run(async (input) => {
    expect(git('ls-tree', input.tree, 'probe')).toMatch(/^100755/);
    if (input.target === 'base') return 'fail';
    if (input.target === input.author) return 'pass';
    throw new Error('runner failed');
  });
  expect(result).toContain('#3 unavailable: missing snapshot');
  expect(result).toContain('#1 | fail | pass | unavailable');
  expect(git('write-tree')).toBe(tree);
});

it('signals timeouts to the runner and propagates cancellation', async () => {
  const stopped = vi.fn();
  const result = await run(
    async ({ signal }) =>
      new Promise((resolve) =>
        signal.addEventListener('abort', () => {
          stopped();
          resolve('fail');
        })
      )
  );
  expect(result).toContain('excluded: base timeout, own timeout');
  expect(stopped).toHaveBeenCalledTimes(4);
  const stop = new AbortController();
  await expect(
    run(async () => {
      stop.abort(new Error('end race'));
      return 'pass';
    }, stop)
  ).rejects.toThrow('end race');
});

it('refuses a reserved file, mixed bases and unsafe file names', async () => {
  const execute = vi.fn(async () => 'pass' as const);
  const options = crossTestOptions({
    instructions: 'Write a single required phrase from the README.',
    testFile: 'README.md',
    execute,
  });
  const signal = new AbortController().signal;
  expect(
    await crossTest(
      repo,
      [
        { base, tree },
        { base, tree },
      ],
      options,
      signal
    )
  ).toContain('already exists');
  expect(
    await crossTest(
      repo,
      [
        { base, tree },
        { base: tree, tree },
      ],
      options,
      signal
    )
  ).toContain('same base');
  expect(() => crossTestOptions({ ...options, testFile: '../oops' })).toThrow('root');
  expect(execute).not.toHaveBeenCalled();
});

it('stops scheduling if a runner ignores cancellation and enforces a matrix deadline', async () => {
  const execute = vi.fn(() => new Promise<never>(() => {}));
  expect(await run(execute)).toContain('runner ignored cancellation');
  expect(execute).toHaveBeenCalledTimes(2);
  const options = crossTestOptions({
    testFile: 'probe',
    instructions: 'Use text',
    execute,
    budgetMs: 1,
  });
  expect(
    await crossTest(
      repo,
      [
        { base, tree, job: 1 },
        { base, tree, job: 2 },
      ],
      options,
      new AbortController().signal
    )
  ).toContain('time budget');
  for (const timeoutMs of [0, Infinity, 1.5])
    expect(() => crossTestOptions({ ...options, timeoutMs })).toThrow('timeout');
});
