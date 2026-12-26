import { defineConfig } from 'vitest/config';

/**
 * Workspace packages resolve to `packages/<name>/dist`, outside `node_modules`, so vitest would
 * run every built file through its own module runner. Node loads them much faster.
 */
const server = { deps: { external: [/\/packages\/[^/]+\/dist\//] } };

export default defineConfig({
  test: {
    projects: [
      { test: { name: '@koa/router 16', server } },
      {
        resolve: { alias: [{ find: /^@koa\/router$/, replacement: '@koa/router-v15' }] },
        test: { name: '@koa/router 15', server },
      },
    ],
  },
});
