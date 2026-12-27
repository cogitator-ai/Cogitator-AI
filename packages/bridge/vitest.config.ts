import { defineConfig } from 'vitest/config';
import { unitTests } from '../../vitest.shared.ts';

export default defineConfig({
  test: {
    ...unitTests,
    globals: true,
    include: ['src/**/*.test.ts'],
    testTimeout: 120_000,
  },
});
