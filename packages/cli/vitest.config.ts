import { defineConfig } from 'vitest/config';

/**
 * Built packages load as plain Node modules: put through the test runner, every module of core
 * would be compiled and run again for each test file that imports it
 */
export default defineConfig({
  test: {
    server: { deps: { external: [/\/packages\/[^/]+\/dist\//] } },
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    testTimeout: 120000,
  },
});
