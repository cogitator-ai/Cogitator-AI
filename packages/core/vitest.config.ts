import { configDefaults, defineConfig } from 'vitest/config';
import { unitTests } from '../../vitest.shared.ts';

export default defineConfig({
  test: {
    ...unitTests,
    globals: true,
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    exclude: [
      ...configDefaults.exclude,
      'src/__tests__/integration/**',
      'test/integration.test.ts',
    ],
  },
});
