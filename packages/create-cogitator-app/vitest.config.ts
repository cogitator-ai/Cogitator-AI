import { defineConfig } from 'vitest/config';
import { unitTests } from '../../vitest.shared.ts';
import { scaffolderDefines } from './scripts/defines.ts';

export default defineConfig({
  define: scaffolderDefines(),
  test: {
    ...unitTests,
    globals: true,
    include: ['src/**/*.test.ts'],
  },
});
