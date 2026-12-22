import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    // The default is one second, which a GitHub macOS runner can spend starting one process.
    expect: { poll: { timeout: process.env.CI ? 25_000 : 8_000 } },
  },
});
