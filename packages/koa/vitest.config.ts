import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: '@koa/router 16' } },
      {
        resolve: { alias: [{ find: /^@koa\/router$/, replacement: '@koa/router-v15' }] },
        test: { name: '@koa/router 15' },
      },
    ],
  },
});
