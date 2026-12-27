import { defineConfig } from 'vitest/config';
import { unitTests } from '../../vitest.shared.ts';

/** The suites that call a provider: Ollama with `TEST_OLLAMA=true`, the others with their API key */
export default defineConfig({
  test: {
    environment: 'node',
    server: unitTests.server,
    include: ['src/__tests__/integration/*.test.ts', 'test/integration.test.ts'],
    testTimeout: 60_000,
  },
});
