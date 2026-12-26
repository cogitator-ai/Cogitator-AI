import { defineConfig } from 'vitest/config';

/**
 * Built packages load as plain Node modules: put through the test runner, every module of core
 * would be compiled and run again for each test file that imports it
 */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    server: { deps: { external: [/\/packages\/[^/]+\/dist\//] } },
  },
});
