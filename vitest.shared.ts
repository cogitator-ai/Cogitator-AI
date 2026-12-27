import { fileURLToPath } from 'node:url';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** What the unit tests of every package run with, spread into the `test` of its vitest config */
export const unitTests = {
  environment: 'node' as const,
  /** Far above what a test takes: CI runs many packages at once on four cores */
  testTimeout: 30_000,
  hookTimeout: 30_000,
  globalSetup: [here('./scripts/vitest-home.ts')],
  setupFiles: [here('./scripts/vitest-offline.ts')],
  server: {
    deps: {
      /**
       * Workspace packages resolve to `packages/<name>/dist`, outside `node_modules`, so vitest
       * would run every built file through its own module runner. Node loads them much faster.
       */
      external: [/\/packages\/[^/]+\/dist\//],
    },
  },
};
