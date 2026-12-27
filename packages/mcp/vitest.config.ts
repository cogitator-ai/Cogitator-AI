import { defineConfig } from 'vitest/config';
import { unitTests } from '../../vitest.shared.ts';

export default defineConfig({
  test: {
    ...unitTests,
    include: ['src/**/*.test.ts'],
    setupFiles: [...unitTests.setupFiles, 'src/__tests__/support/runtime.ts'],
  },
});
