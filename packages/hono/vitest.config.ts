import { defineConfig } from 'vitest/config';

const execArgv = ['--expose-gc'];

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'hono 5', execArgv } },
      {
        resolve: { alias: [{ find: /^hono(?=\/|$)/, replacement: 'hono-v4' }] },
        test: { name: 'hono 4', execArgv },
      },
    ],
  },
});
