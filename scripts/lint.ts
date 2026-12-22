import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Lints every package in an ESLint process of its own. Type-aware rules keep the program of each
 * package they have seen in memory, so one process for the whole repository needs more than 8 GB,
 * while one for a package needs only what that package does.
 *
 * Arguments go to ESLint: `pnpm lint --fix`. `LINT_JOBS` is how many run at once, 2 by default.
 */

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const ESLINT = join(ROOT, 'node_modules/eslint/bin/eslint.js');
const HEAP = '--max-old-space-size=6144';
const jobs = Math.max(1, Number(process.env.LINT_JOBS) || 2);

interface LintResult {
  name: string;
  output: string;
  code: number;
}

function lint(name: string): Promise<LintResult> {
  return new Promise((done, fail) => {
    const args = [HEAP, ESLINT, `packages/${name}/src/**/*.ts`, ...process.argv.slice(2)];
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, ...(process.stdout.isTTY && { FORCE_COLOR: '1' }) },
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', fail);
    child.on('close', (code) => done({ name, output, code: code ?? 1 }));
  });
}

const queue = readdirSync(join(ROOT, 'packages')).filter((name) =>
  existsSync(join(ROOT, 'packages', name, 'src'))
);
const total = queue.length;
const failed: string[] = [];

async function work(): Promise<void> {
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    const { output, code } = await lint(name);
    if (output.trim()) console.log(output.trimEnd());
    if (code !== 0) failed.push(name);
  }
}

await Promise.all(Array.from({ length: jobs }, work));

if (failed.length > 0) {
  console.error(`\nLint failed in ${failed.sort().join(', ')}`);
  process.exitCode = 1;
} else {
  console.log(`\nLinted ${total} packages`);
}
