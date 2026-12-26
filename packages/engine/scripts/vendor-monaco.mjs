/*
  Monaco, as two files the page can fetch with a bearer.

  Every byte of this app's page is served behind the launch token, because a workbench that renders
  cluster output has no business being readable by anything else on the machine. A browser cannot put
  a bearer on a `<script src>`, which is why `index.html` fetches its own CSS and JS as text and
  inserts them inline. For the same reason Monaco cannot load a part of itself later on, so it has to
  be in one piece. esbuild makes that piece. The page itself still has no build step.

  ## What is in it

  The editor with all it can do, and the colours for YAML. Not the other 80 languages, which nothing
  here sets on a document, and not the services for CSS, HTML, JSON and TypeScript: most of what
  monaco-editor weighs, and each there to drive a web worker.

  ## No web workers

  The page's CSP is `default-src 'none'` with no `worker-src`, so a worker would be blocked, and its
  URL is a `<script src>` by another name that could not carry a bearer either. `app.js` turns off the
  two features that would ask for one, word-based suggestions and link detection. Completion and
  validation come from the engine over HTTP, which is the design, not a workaround.

  Measured, so that nobody has to wonder what throwing below does: Monaco catches it, says once in the
  console that it goes on without, and runs that code in the page. It fetches nothing to do so. Should
  a new feature want a worker, the console says that too.
*/

import { copyFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// It answers with min/vs/index.js, and lets nobody ask for its package.json.
const from = path.join(createRequire(import.meta.url).resolve('monaco-editor'), '../../..');
const out = fileURLToPath(new URL('../public/vendor/monaco/', import.meta.url));
rmSync(out, { recursive: true, force: true });

await build({
  stdin: {
    contents: `
      import * as monaco from 'monaco-editor/editor';
      import 'monaco-editor/features/register.all';
      import 'monaco-editor/languages/definitions/yaml/register';
      self.MonacoEnvironment = {
        getWorker() { throw new Error('kubectlman runs Monaco with no web workers: see vendor-monaco.mjs'); },
      };
      self.monaco = monaco;`,
    resolveDir: import.meta.dirname,
  },
  outfile: path.join(out, 'monaco.js'), // and monaco.css beside it
  bundle: true,
  format: 'iife',
  minify: true,
  target: 'es2022',
  loader: { '.ttf': 'dataurl' },
});
// MIT requires the licence to travel with the copy, so these go in the tree that ships.
for (const file of ['LICENSE', 'ThirdPartyNotices.txt']) copyFileSync(path.join(from, file), path.join(out, file));

const kib = (file) => `${file} ${Math.round(statSync(path.join(out, file)).size / 1024)} KiB`;
const { version } = JSON.parse(readFileSync(path.join(from, 'package.json'), 'utf8'));
process.stdout.write(`  monaco  ${version}: ${kib('monaco.js')}, ${kib('monaco.css')}\n`);
