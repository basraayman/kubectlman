import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    // GitHub's macOS runners can take seconds to start one process, and a slow machine is not a bug.
    testTimeout: process.env.CI ? 60_000 : 5_000,
    hookTimeout: process.env.CI ? 60_000 : 10_000,
    expect: { poll: { timeout: process.env.CI ? 25_000 : 8_000 } },
  },
});
