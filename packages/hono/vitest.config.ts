import { defineConfig } from 'vitest/config';
import { unitTests } from '../../vitest.shared.ts';

const execArgv = ['--expose-gc'];

export default defineConfig({
  test: {
    projects: [
      { test: { ...unitTests, name: 'hono 5', execArgv } },
      {
        resolve: { alias: [{ find: /^hono(?=\/|$)/, replacement: 'hono-v4' }] },
        test: { ...unitTests, name: 'hono 4', execArgv },
      },
    ],
  },
});
