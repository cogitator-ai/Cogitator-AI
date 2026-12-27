import { defineConfig } from 'vitest/config';
import { unitTests } from '../../vitest.shared.ts';

export default defineConfig({
  test: {
    projects: [
      { test: { ...unitTests, name: '@koa/router 16' } },
      {
        resolve: { alias: [{ find: /^@koa\/router$/, replacement: '@koa/router-v15' }] },
        test: { ...unitTests, name: '@koa/router 15' },
      },
    ],
  },
});
