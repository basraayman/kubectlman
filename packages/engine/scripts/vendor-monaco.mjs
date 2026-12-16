/*
  Monaco, as two files the page can fetch with a bearer.

  ## Why a concatenation and not a bundler

  Every byte of this app's page is served behind the launch token, because a workbench that renders
  cluster output has no business being readable by anything else on the machine. A browser cannot
  put a bearer on a `<script src>`, which is why `index.html` fetches its own CSS and JS as text
  and inserts them inline. Monaco's AMD loader fetches its modules with `<script src>`, so every
  one of them would arrive at the engine without a bearer and be answered with a 401.

  The way out is that `monaco-editor/min/vs` is already a set of AMD modules with EXPLICIT names:

      define("vs/editor.api-i0YVFWkl", ["exports"], ...)

  The vscode loader keeps a registry, so a module that is already defined resolves from memory with
  no fetch at all. Concatenating the loader with the modules it would otherwise go and get produces
  one file that needs no network, and concatenating is a text operation rather than a build system
  -- which the design asks for in as many words: Monaco arrives as a module rather than as the
  reason to adopt a bundler for everything else.

  ## What is left out, and what that costs

  `min/vs` is 14 MB. This ships 3.9 MB of it.

  - **`assets/` (8.0 MB) is nothing but web workers** -- `ts.worker` alone is 5.8 MB -- and this
    app runs Monaco with NO workers at all. The page's CSP is `default-src 'none'` with no
    `worker-src`, so a worker would be blocked, and a worker URL is a `<script src>` by another
    name and could not carry a bearer either. `app.js` turns off the two features that would ask
    for one (word-based suggestions and link detection); completion and validation come from the
    engine over HTTP, which is the design, not a workaround.
  - **The four language services** (`language/{css,html,json,typescript}`) are what `editor.main.js`
    pulls in, and each exists to drive one of those workers. This requires `editor.api` directly
    instead, which is the same core editor without them.
  - **69 of the 70 basic languages.** `basic-languages/monaco.contribution` registers them all and
    loads each one lazily; only `yaml` is concatenated, so only `yaml` can load. Setting any other
    language on a model would leave it untokenised. Nothing here sets one.

  ## The two hashed names

  `editor.api-<hash>` and `yaml-<hash>` carry content hashes that change with every monaco-editor
  release, so they are READ OUT of the files that depend on them rather than written down here. A
  version bump that renames them fails loudly in this script instead of quietly at runtime.
*/

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const vs = path.join(path.dirname(require.resolve('monaco-editor/package.json')), 'min', 'vs');
const out = fileURLToPath(new URL('../public/vendor/monaco/', import.meta.url));

const read = (...parts) => readFileSync(path.join(vs, ...parts), 'utf8');

/** The one module name matching `pattern` in a file's `define([...])` dependency list. */
function dependency(source, pattern, where) {
  const names = [...source.matchAll(/"((?:\.\.?\/)?[A-Za-z0-9._/-]+)"/g)].map((m) => m[1]);
  const hits = [...new Set(names.filter((n) => pattern.test(n)))];
  if (hits.length !== 1) {
    throw new Error(
      `expected exactly one ${String(pattern)} module in ${where}, found ${JSON.stringify(hits)}`
      + ' -- monaco-editor has been restructured and packages/engine/scripts/vendor-monaco.mjs'
      + ' needs updating, which is what this check is for',
    );
  }
  return hits[0].replace(/^\.\.?\//, '');
}

const main = read('editor', 'editor.main.js');
const api = dependency(main, /^\.\.\/editor\.api-/, 'editor/editor.main.js');
const languages = read('basic-languages', 'monaco.contribution.js');
const yaml = dependency(languages, /^\.\.\/yaml-/, 'basic-languages/monaco.contribution.js');

/*
  The loader resolves a module from its registry when it is already defined, so the order here is
  only cosmetic -- but `require` has to exist before anything calls it, so the loader is first and
  the bootstrap last. `vs/nls.messages-loader` is a loader plugin that answers `{}` for English
  without fetching anything, and it is here because `editor.api` lists it.
*/
const bootstrap = `
/* Added by packages/engine/scripts/vendor-monaco.mjs. See that file for what is and is not here. */
self.MonacoEnvironment = {
  /*
    NO WORKERS. The page's CSP is \`default-src 'none'\` with no \`worker-src\`, and a worker URL
    could not carry the launch token in any case. Monaco only asks for one if a feature that needs
    one is on; app.js turns those off. Throwing rather than returning a broken stub means a feature
    that starts wanting a worker says so in the console instead of hanging.
  */
  getWorker() {
    throw new Error('kubectlman runs Monaco with no web workers: see vendor-monaco.mjs');
  },
  /*
    MEASURED, so that nobody has to wonder what throwing above does: Monaco catches it and logs
    "Could not create web worker(s). Falling back to loading web worker code in main thread",
    then runs that code in the page. It fetches NOTHING to do so -- the editor worker's code is
    already inside editor.api, and driving the editor through a full session produced no request
    for it. One console warning per editor, and the features this app uses are unaffected.
  */
};
self.__monacoReady = new Promise(function (resolve, reject) {
  require(['vs/${api}', 'vs/basic-languages/monaco.contribution'], function (api) {
    self.monaco = api;
    resolve(api);
  }, reject);
});
`;

/** Monaco's own source maps are not shipped, so the comments pointing at them are noise. */
const strip = (js) => js.replace(/^\/\/# sourceMappingURL=.*$/gm, '');

const parts = [
  ['loader.js', read('loader.js')],
  ['nls.messages-loader.js', read('nls.messages-loader.js')],
  [`${api}.js`, read(`${api}.js`)],
  [`${yaml}.js`, read(`${yaml}.js`)],
  ['basic-languages/monaco.contribution.js', languages],
];

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const js = parts
  .map(([name, body]) => `/* monaco-editor min/vs/${name} */\n${strip(body)}\n`)
  .join(';\n') + bootstrap;
writeFileSync(path.join(out, 'monaco.js'), js);
writeFileSync(path.join(out, 'monaco.css'), read('editor', 'editor.main.css'));
// MIT requires the licence to travel with the copy, so it goes in the tree that ships.
writeFileSync(
  path.join(out, 'LICENSE'),
  readFileSync(path.join(vs, '..', '..', 'LICENSE'), 'utf8'),
);

const kib = (s) => `${String(Math.round(Buffer.byteLength(s) / 1024))} KiB`;
process.stdout.write(
  `  monaco  ${require('monaco-editor/package.json').version}: monaco.js ${kib(js)},`
  + ` monaco.css ${kib(readFileSync(path.join(out, 'monaco.css'), 'utf8'))}\n`,
);
