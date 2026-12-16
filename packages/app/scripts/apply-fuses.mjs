/*
  Applies `FUSES` (src/fuses.ts — read that for what each one is and why) to an Electron binary,
  and prints the wire before and after so the result is something you can see rather than trust.

    npm run app:fuses                 # the development binary in node_modules/electron
    npm run app:fuses -- --check      # print the current wire and change nothing
    npm run app:fuses -- --check <p>  # ...for some other binary

  `npm ci` restores an unflipped binary, so this is run again after a reinstall. Packaging will
  apply the same module from its own hook and will not need this script.
*/
import path from 'node:path';
import { createRequire } from 'node:module';
import { FuseV1Options, FuseState, flipFuses, getCurrentFuseWire } from '@electron/fuses';
import { FUSES } from '../dist/fuses.js';

const require = createRequire(import.meta.url);

const NAMES = Object.fromEntries(
  Object.entries(FuseV1Options).filter(([, v]) => typeof v === 'number').map(([k, v]) => [v, k]),
);
const STATES = Object.fromEntries(Object.entries(FuseState).map(([k, v]) => [v, k]));

const args = process.argv.slice(2);
const check = args.includes('--check');
// `require('electron')` from Node — not from inside Electron — is the absolute path to the binary.
const binary = args.find((a) => !a.startsWith('--')) ?? require('electron');
if (typeof binary !== 'string') {
  throw new Error('electron did not resolve to a binary path; was the binary download skipped?');
}

const show = async (when) => {
  const wire = await getCurrentFuseWire(binary);
  const rows = Object.entries(wire)
    .filter(([k]) => k !== 'version')
    .map(([k, v]) => `    ${String(NAMES[k] ?? k).padEnd(38)} ${STATES[v] ?? v}`);
  console.log(`  ${when} ${path.basename(binary)}:\n${rows.join('\n')}`);
};

if (check) {
  await show('fuses in');
} else {
  await show('before, in');
  await flipFuses(binary, FUSES);
  await show('after, in');
  console.log('\n  ELECTRON_RUN_AS_NODE is DISABLE. This binary is no longer a Node interpreter.');
}
