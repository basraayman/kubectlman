/*
  xterm.js and its fit addon, as two files the page can fetch with a bearer. See vendor-monaco.mjs
  for why anything has to be.

  Each is a UMD bundle, and once Monaco's loader is on the page a UMD bundle finds `define` and
  registers itself there instead of on `window`. So each runs in a function that hides `define`.
*/

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const read = (file) => readFileSync(require.resolve(file), 'utf8');
const bundle = (file) => `/* ${file} */\n(function (define, module, exports) {\n`
  + `${read(file).replace(/^\/\/# sourceMappingURL=.*$/gm, '')}\n})();\n`;

const out = fileURLToPath(new URL('../public/vendor/xterm/', import.meta.url));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const js = bundle('@xterm/xterm/lib/xterm.js') + bundle('@xterm/addon-fit/lib/addon-fit.js');
writeFileSync(path.join(out, 'xterm.js'), js);
writeFileSync(path.join(out, 'xterm.css'), read('@xterm/xterm/css/xterm.css'));
// MIT requires the licence to travel with the copy, so it goes in the tree that ships.
writeFileSync(path.join(out, 'LICENSE'), read('@xterm/xterm/LICENSE'));

process.stdout.write(`  xterm   ${require('@xterm/xterm/package.json').version}: xterm.js ${Math.round(js.length / 1024)} KiB\n`);
