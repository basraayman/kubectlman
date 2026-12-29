import fs from 'node:fs';
import { configDefaults, defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

/**
 * The page tests that GitHub's Mac runs: the ones about what a Mac does its own way, which is starting
 * programs, giving them a terminal, and ending them. The others are about the page, take more than
 * ten times as long as everything else together, and never found anything there that Linux didn't.
 * Whoever has a Mac runs all of them with `npm test`.
 */
const ON_A_MAC = ['basics', 'running', 'terminal'];

/** How much work a file is. A page test starts an engine and opens a page, and takes some ten times as long as another. */
const workIn = ({ moduleId }: TestSpecification): number =>
  (fs.readFileSync(moduleId, 'utf8').match(/^\s*it\b/gm)?.length ?? 0) * (moduleId.includes('/test/page/') ? 10 : 1);

/**
 * Deals the files out over the machines of `--shard` by the work in them, the most first and each to
 * whoever has the least. vitest itself gives each as many files, and then one machine is busy for
 * nearly twice as long as another.
 */
class Dealer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    const hands = Array.from({ length: count }, () => ({ work: 0, files: [] as TestSpecification[] }));
    const byWork = files.map((file) => ({ file, work: workIn(file) }))
      .sort((a, b) => b.work - a.work || (a.file.moduleId < b.file.moduleId ? -1 : 1));
    for (const { file, work } of byWork) {
      const least = hands.reduce((a, b) => (b.work < a.work ? b : a));
      least.work += work;
      least.files.push(file);
    }
    return hands[index - 1]!.files;
  }
}

export default defineConfig({
  test: {
    sequence: { sequencer: Dealer },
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
