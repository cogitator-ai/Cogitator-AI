import {
  cpSync,
  existsSync,
  globSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '../../..');

/** The CLI compiled from its sources, laid out like the published package. */
export interface CompiledCli {
  /** The folder of the compiled modules, one for each source file */
  src: string;
  entry: string;
  remove(): void;
}

/**
 * Compiles the CLI once, so that every process a test starts runs plain JavaScript instead of
 * compiling the sources again.
 */
export async function compileCli(): Promise<CompiledCli> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cogitator-compiled-cli-')));
  const src = join(root, 'src');
  await build({
    entryPoints: globSync('src/**/*.ts', { cwd: PACKAGE, exclude: ['src/__tests__/**'] }).map(
      (file) => join(PACKAGE, file)
    ),
    outbase: join(PACKAGE, 'src'),
    outdir: src,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    logLevel: 'warning',
  });
  cpSync(join(PACKAGE, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(PACKAGE, 'node_modules'), join(root, 'node_modules'), 'junction');
  return {
    src,
    entry: join(src, 'index.js'),
    remove: () => {
      if (existsSync(root)) rmSync(root, { recursive: true, force: true });
    },
  };
}
