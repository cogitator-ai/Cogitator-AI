import { defineConfig } from 'vitest/config';

const execArgv = ['--expose-gc'];

/**
 * Workspace packages resolve to `packages/<name>/dist`, outside `node_modules`, so vitest would
 * run every built file through its own module runner. Node loads them much faster.
 */
const server = { deps: { external: [/\/packages\/[^/]+\/dist\//] } };

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'hono 5', execArgv, server } },
      {
        resolve: { alias: [{ find: /^hono(?=\/|$)/, replacement: 'hono-v4' }] },
        test: { name: 'hono 4', execArgv, server },
      },
    ],
  },
});
