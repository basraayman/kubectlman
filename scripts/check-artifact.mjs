/*
  What is actually inside the artifacts, asked of the artifacts rather than of the build config.

  Run after `npm run package`, on every platform, including the two nobody can launch:

      node scripts/check-artifact.mjs

  Windows and Linux builds are made by CI and opened by nobody, which the README says. So the
  only thing standing between a broken Linux artifact and a user is a check that reads the file.
  This is that check. It fails the build; it does not warn.

  WHAT IT ASSERTS, and why each one is here rather than assumed:

  1. The archive carries both `dist` trees, as siblings under `packages/`. `packages/app/dist/main.js`
     resolves the engine at `../../engine/dist/main.js`, so a layout change breaks the app with
     "could not open the workbench" and nothing else.
  2. The engine's `dist/public/` is in there. The engine resolves its page as `./public` first and
     `../public` second, and `../public` inside the archive would be `packages/engine/public` —
     which is NOT shipped. Before `copy-public.mjs` existed, a built tree served the source tree's
     page because `dist/` sits inside the package; the same bug in an artifact is an app that works
     on the machine that built it and nowhere else.
  3. `fastify` and `yaml` are in `node_modules`. electron-builder collects the runtime tree from
     the ROOT package.json's dependencies and from no other package.json, which during this work
     produced a 376 KiB archive with no node_modules at all and an engine that died on
     `Cannot find package 'fastify'`. Nothing in the build output said so.
  4. No TypeScript sources, no source maps, no test or example directories, no `.git`, and none of
     the build-only dependencies. A shipped build is not a checkout.
  5. The fuses on the packed binary are the ones `scripts/afterpack.cjs` meant to set. A fuse that
     silently failed to apply looks exactly like one that applied.
  6. The CLI is beside the archive, says the version of the app, and answers an assistant. Started,
     and not only looked for: electron-builder says nothing about an extra file that is not there,
     and a Node with our script put into it can be broken in ways that do not show in its size.
*/

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listPackage } from '@electron/asar';
import { FuseV1Options, FuseState, getCurrentFuseWire } from '@electron/fuses';
import { execFileSync } from 'node:child_process';
import { toolsOf } from './check-assistant.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const releaseDir = path.join(repo, 'release');

let failed = 0;
const fail = (what) => { console.error(`  FAIL  ${what}`); failed += 1; };
const ok = (what) => console.log(`  ok    ${what}`);

const human = (bytes) =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GiB`
    : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MiB`
      : `${(bytes / 1024).toFixed(0)} KiB`;

if (!fs.existsSync(releaseDir)) {
  console.error(`${releaseDir} does not exist. Run \`npm run package\` first.`);
  process.exit(1);
}

/* ------------------------------------------------------------------- the unpacked bundles */

/** Every `app.asar` under release/, with the bundle it belongs to. */
function bundles() {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.name === 'app.asar' && entry.isFile()) found.push(full);
      else if (entry.isDirectory()) walk(full, depth + 1);
    }
  };
  walk(releaseDir, 0);
  return found;
}

/** The Electron executable (or .app bundle) that owns a given app.asar. */
function binaryFor(asar) {
  // macOS:  <name>.app/Contents/Resources/app.asar  ->  <name>.app
  const app = asar.split(`.app${path.sep}`)[0];
  if (app !== asar) return `${app}.app`;
  // Windows and Linux: <dir>/resources/app.asar  ->  the one executable in <dir>
  const dir = path.dirname(path.dirname(asar));
  const candidates = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && (e.name.endsWith('.exe') || e.name === 'kubectlman'))
    .map((e) => path.join(dir, e.name));
  return candidates[0];
}

const FORBIDDEN_FILE = /\.(ts|mts|cts|map|tsbuildinfo)$/;
const FORBIDDEN_DIR = /(^|\/)(test|tests|__tests__|example|examples|\.github|\.git)(\/|$)/;
/*
 *`monaco-editor` is here because it is the one 81 MB dependency this repo has, and the only
 * thing keeping it out of the archive is that it sits in `devDependencies`. Two files are vendored
 * out of it at build time; the package itself must never ship. One `npm i` with the wrong flag
 * would undo that silently, and 81 MB more to download would be the first anyone heard of it.
 */
const BUILD_ONLY = [
  'typescript', 'vitest', 'electron', 'electron-builder', '@sigstore', '@electron', 'monaco-editor', '@xterm', 'node-addon-api',
  '@modelcontextprotocol', 'zod',
];

for (const asar of bundles()) {
  const rel = path.relative(releaseDir, asar);
  console.log(`\n${rel}  (${human(fs.statSync(asar).size)})`);

  // Paths come back in the host's separator; compare in one spelling so the Windows leg checks
  // the same strings the macOS leg does.
  const listing = listPackage(asar).map((p) => p.replace(/\\/g, '/'));

  const has = (p) => listing.includes(p);

  for (const file of ['/package.json', '/packages/app/dist/main.js', '/packages/engine/dist/main.js']) {
    if (has(file)) ok(`carries ${file}`);
    else fail(`${file} is not in the archive`);
  }

  if (has('/packages/engine/dist/public/index.html')) ok('carries the engine\'s page at dist/public/');
  else fail('the engine\'s page is missing: the app would answer ENOENT for its own UI');

  if (listing.some((p) => p.startsWith('/packages/engine/public/'))) {
    fail('the engine\'s SOURCE public/ is in the archive; dist/public/ is what ships');
  }

  // Generated by packages/engine/scripts/vendor-monaco.mjs, gitignored, and therefore absent from
  // any tree where the build step did not run. The editor tab is a blank pane without it.
  for (const file of ['monaco/monaco.js', 'monaco/monaco.css', 'xterm/xterm.js', 'xterm/xterm.css']) {
    if (has(`/packages/engine/dist/public/vendor/${file}`)) ok(`carries the vendored ${file}`);
    else fail(`vendor/${file} is missing: the editor or the terminal would not load`);
  }

  for (const dep of ['fastify', 'yaml']) {
    if (has(`/node_modules/${dep}`)) ok(`carries node_modules/${dep}`);
    else fail(`node_modules/${dep} is missing: the engine cannot start`);
  }

  /*
    Outside the archive nothing is covered by the integrity check, so this is the whole list of what
    may be there. The native part has to be, for the platform this is for and no other.
  */
  const unpacked = `${asar}.unpacked`;
  const loose = fs.existsSync(unpacked)
    ? fs.readdirSync(unpacked, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
      .map((e) => path.relative(unpacked, path.join(e.parentPath, e.name)).replace(/\\/g, '/'))
    : [];
  const owner = binaryFor(asar) ?? '';
  const native = owner.endsWith('.app') ? /^node_modules\/node-pty\/prebuilds\/darwin-(x64|arm64)\/(pty\.node|spawn-helper)$/
    : owner.endsWith('.exe') ? /^node_modules\/node-pty\/prebuilds\/win32-x64\/([\w-]+\.(node|dll|exe)|conpty\/[\w.]+)$/
      : /^node_modules\/node-pty\/build\/Release\/pty\.node$/;
  const stray = loose.filter((p) => !native.test(p));
  if (stray.length > 0) fail(`outside the archive, where nothing checks them: ${stray.join(', ')}`);
  if (loose.some((p) => p.endsWith('/pty.node'))) ok(`carries node-pty's native part: ${loose.join(', ')}`);
  else fail('node-pty has no native part beside the archive: the app could not open a shell');
  if (new Set(loose.map((p) => p.split('/')[3])).size > 1) fail('node-pty is here for more than one architecture');
  for (const helper of loose.filter((p) => p.endsWith('spawn-helper'))) {
    if ((fs.statSync(path.join(unpacked, helper)).mode & 0o111) === 0) fail(`${helper} is not executable: no shell would start`);
  }

  const junk = listing.filter((p) => FORBIDDEN_FILE.test(p) || FORBIDDEN_DIR.test(p));
  if (junk.length === 0) ok('no TypeScript, source maps, test directories or .git');
  else fail(`${junk.length} files that do not belong in a build: ${junk.slice(0, 5).join(', ')}`);

  const shipped = BUILD_ONLY.filter((d) => has(`/node_modules/${d}`));
  if (shipped.length === 0) ok('no build-only dependencies');
  else fail(`build-only dependencies in the archive: ${shipped.join(', ')}`);

  console.log(`  info  ${listing.length} entries`);

  /* ----------------------------------------------------------------------------- the CLI */

  const cli = path.join(path.dirname(asar), 'bin', owner.endsWith('.exe') ? 'kubectlman.exe' : 'kubectlman');
  if (!fs.existsSync(cli)) {
    fail('the CLI is not beside the archive, and an assistant has nothing to start');
  } else if (rel.includes('-arm64') && process.arch !== 'arm64') {
    console.log('  info  the CLI is for Apple Silicon and this machine is not: not started');
  } else {
    try {
      const { version } = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
      const says = execFileSync(cli, ['--version'], { encoding: 'utf8' }).trim();
      if (says !== version) fail(`the CLI says it is ${says}, and the app is ${version}`);
      const tools = await toolsOf(cli, ['mcp']);
      if (tools.includes('overview')) ok(`the CLI starts, is ${says}, and serves an assistant ${tools.length} tools`);
      else fail(`the CLI offers an assistant only: ${tools.join(', ')}`);
    } catch (e) { fail(`the CLI does not work: ${e.message}`); }
  }

  /* ------------------------------------------------------------------------------- fuses */

  const binary = binaryFor(asar);
  if (binary === undefined || !fs.existsSync(binary)) {
    fail(`no Electron binary found beside ${rel}`);
    continue;
  }
  const wire = await getCurrentFuseWire(binary);
  const isLinux = !binary.endsWith('.exe') && !binary.endsWith('.app');
  const want = {
    [FuseV1Options.RunAsNode]: FuseState.DISABLE,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: FuseState.DISABLE,
    [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.DISABLE,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: FuseState.DISABLE,
    [FuseV1Options.OnlyLoadAppFromAsar]: FuseState.ENABLE,
  };
  /*
    Electron implements embedded asar integrity on macOS and Windows only, so afterpack.cjs sets it
    there and does not touch it on Linux. "Does not touch it" is NOT the same as INHERIT: a stock
    Electron binary ships that fuse already DISABLE, which is what this check asserted wrongly and
    what the Linux leg of run 49775601213 failed on. What matters on Linux is only that nobody
    turned it ON, pointing a fuse at integrity hashes that electron-builder never wrote.
  */
  const integrity = FuseV1Options.EnableEmbeddedAsarIntegrityValidation;
  if (isLinux) {
    if (wire[integrity] === FuseState.ENABLE) {
      fail('fuse EnableEmbeddedAsarIntegrityValidation is ENABLE on Linux, where Electron does not'
        + ' implement it and no integrity hashes exist: this app would refuse to start');
    } else {
      ok('fuses: EnableEmbeddedAsarIntegrityValidation is not enabled on Linux');
    }
  } else {
    want[integrity] = FuseState.ENABLE;
  }
  const names = Object.fromEntries(
    Object.entries(FuseV1Options).filter(([, v]) => typeof v === 'number').map(([k, v]) => [v, k]),
  );
  const states = Object.fromEntries(Object.entries(FuseState).map(([k, v]) => [v, k]));
  const wrong = Object.entries(want).filter(([k, v]) => wire[k] !== v);
  if (wrong.length === 0) {
    ok(`fuses: ${Object.keys(want).map((k) => `${names[k]}=${states[want[k]]}`).join(' ')}`);
  } else {
    for (const [k, v] of wrong) {
      fail(`fuse ${names[k]} is ${states[wire[k]] ?? wire[k]}, expected ${states[v]}`);
    }
  }
}

/* -------------------------------------------------------------- what a user would download */

console.log('\nDistributables:');
const distributables = fs.readdirSync(releaseDir, { withFileTypes: true })
  .filter((e) => e.isFile() && /\.(dmg|zip|exe|AppImage|deb|rpm|snap)$/.test(e.name))
  .map((e) => [e.name, fs.statSync(path.join(releaseDir, e.name)).size])
  .sort((a, b) => a[0].localeCompare(b[0]));
if (distributables.length === 0) console.log('  (none — this was an unpacked build)');
for (const [name, size] of distributables) console.log(`  ${human(size).padStart(10)}  ${name}`);

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll artifact checks passed.');
