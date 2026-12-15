import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: 'forks',
    // The suite exercises real sockets and SSH fixtures; a few workers keep
    // memory bounded on small builders while still parallelising files.
    maxWorkers: 3,
    globals: false,
    coverage: { enabled: false },
  },
});
