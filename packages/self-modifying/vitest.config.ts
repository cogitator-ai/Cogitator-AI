import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    testTimeout: 30_000,
    server: {
      deps: {
        /**
         * Workspace packages resolve to packages/<name>/dist, outside node_modules, so vitest
         * would run every built file through its own module runner. Node loads them much faster.
         */
        external: [/\/packages\/[^/]+\/dist\//],
      },
    },
  },
});
