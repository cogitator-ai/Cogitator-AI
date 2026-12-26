import { defineConfig } from 'vitest/config';

/**
 * Built packages load as plain Node modules: put through the test runner, every module of core
 * would be compiled and run again for each test file that imports it
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    passWithNoTests: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['**/node_modules/**', '**/dist/**'],
    },
    testTimeout: 30000,
    server: { deps: { external: [/\/packages\/[^/]+\/dist\//] } },
  },
});
