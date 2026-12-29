/**
 * What the tests need that isn't in git, made once before the first one.
 *
 * The editor and the terminal for the page. `npm run build` makes them too, but on GitHub the tests
 * come before that, and with `--shard` no test can count on what another test made.
 *
 * And the engine as one file of JavaScript, for the page tests. They start it hundreds of times, and
 * from the sources more than half of that is taking the types out again.
 *
 * It's made from the sources as they are now, so it can't be an old build. `basics.test.ts` starts
 * the sources themselves, the way `npm start` does.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext { engine: string }
}

const repo = fileURLToPath(new URL('../../../../', import.meta.url));

export default async function setup(project: TestProject): Promise<() => void> {
  for (const name of ['monaco', 'xterm']) {
    if (fs.existsSync(path.join(repo, `packages/engine/public/vendor/${name}/${name}.js`))) continue;
    await promisify(execFile)(process.execPath, [path.join(repo, `packages/engine/scripts/vendor-${name}.mjs`)]);
  }

  // In node_modules, so that it finds node-pty, which has a native part and stays outside.
  const cache = path.join(repo, 'node_modules', '.cache');
  fs.mkdirSync(cache, { recursive: true });
  const dir = fs.mkdtempSync(path.join(cache, 'kubectlman-engine-'));
  const outfile = path.join(dir, 'engine.mjs');
  await build({
    entryPoints: [path.join(repo, 'packages/engine/src/main.ts')],
    outfile, bundle: true, platform: 'node', format: 'esm', target: `node${process.versions.node}`, external: ['node-pty'], logLevel: 'warning',
    banner: { js: "import { createRequire as requireFrom } from 'node:module'; const require = requireFrom(import.meta.url);" },
    plugins: [{
      name: 'files beside a source stay beside it',
      setup: (b) => {
        b.onLoad({ filter: /[\\/]engine[\\/]src[\\/].*\.ts$/ }, async (file) => ({
          contents: (await fs.promises.readFile(file.path, 'utf8')).replaceAll('import.meta.url', JSON.stringify(pathToFileURL(file.path).href)),
          loader: 'ts',
        }));
      },
    }],
  });
  project.provide('engine', outfile);
  return () => { fs.rmSync(dir, { recursive: true, force: true }); };
}
