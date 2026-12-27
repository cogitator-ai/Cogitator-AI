import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');

const run = promisify(execFile);

async function typeErrors(project: string): Promise<string> {
  try {
    const { stdout } = await run(process.execPath, [tsc, '-p', project], { cwd: packageRoot });
    return stdout;
  } catch (error) {
    if (error instanceof Error && 'stdout' in error && error.stdout) return String(error.stdout);
    throw error;
  }
}

describe.concurrent('default model types per installed ai major', () => {
  it.each(['4', '5', '6', '7'])(
    'type-checks default and explicit models against ai@%s',
    async (major) => {
      const project = join(packageRoot, 'type-tests', `tsconfig.ai-v${major}.json`);
      expect(await typeErrors(project)).toBe('');
    },
    120_000
  );
});
