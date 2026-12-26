import { isBuiltin } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const FIXTURES = fileURLToPath(new URL('.', import.meta.url));

export interface BridgeFixtures {
  /** Runs `wait.ts`, the hooks of a session */
  wait: string;
  /** Runs `tools-server.ts`, the server of tools of a session */
  toolsServer: string;
}

/**
 * Compiles the fixtures into `dir` once, for tests that start them many times over: a process
 * that compiles the package for itself takes several times longer to start. Packages the bridge
 * depends on stay outside, named by path, since `dir` has no node_modules.
 */
export async function bundleFixtures(dir: string): Promise<BridgeFixtures> {
  await build({
    configFile: false,
    logLevel: 'error',
    root: FIXTURES,
    ssr: { noExternal: true },
    plugins: [
      {
        name: 'packages-by-path',
        enforce: 'pre',
        async resolveId(source, importer) {
          if (importer === undefined || /^[./]/.test(source) || isBuiltin(source)) return null;
          const found = await this.resolve(source, importer, { skipSelf: true });
          return found && { id: pathToFileURL(found.id).href, external: true };
        },
      },
    ],
    build: {
      ssr: true,
      target: 'node22',
      outDir: dir,
      emptyOutDir: false,
      rolldownOptions: {
        input: {
          wait: join(FIXTURES, 'wait.ts'),
          'tools-server': join(FIXTURES, 'tools-server.ts'),
        },
        output: { entryFileNames: '[name].mjs', chunkFileNames: '[name]-[hash].mjs' },
      },
    },
  });
  return { wait: join(dir, 'wait.mjs'), toolsServer: join(dir, 'tools-server.mjs') };
}
