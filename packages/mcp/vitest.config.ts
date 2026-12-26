import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    server: { deps: { external: [/\/packages\/[^/]+\/dist\//] } },
    setupFiles: ['src/__tests__/support/runtime.ts'],
  },
});
