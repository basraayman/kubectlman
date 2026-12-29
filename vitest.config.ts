import { configDefaults, defineConfig } from 'vitest/config';

/**
 * The page tests that GitHub's Mac runs: the ones about what a Mac does its own way, which is starting
 * programs, giving them a terminal, and ending them. The others are about the page, take more than
 * ten times as long as everything else together, and never found anything there that Linux didn't.
 * Whoever has a Mac runs all of them with `npm test`.
 */
const ON_A_MAC = ['basics', 'running', 'terminal'];

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    globalSetup: ['packages/engine/test/page/engine.setup.ts'],
    // GitHub's macOS runners can take seconds to start one process, and a slow machine is not a bug.
    testTimeout: process.env.CI ? 60_000 : 5_000,
    hookTimeout: process.env.CI ? 60_000 : 10_000,
    expect: { poll: { timeout: process.env.CI ? 25_000 : 8_000 } },
    exclude: [
      ...configDefaults.exclude,
      ...(process.env.GITHUB_ACTIONS && process.platform === 'darwin' ? [`packages/engine/test/page/!(${ON_A_MAC.join('|')}).test.ts`] : []),
    ],
  },
});
