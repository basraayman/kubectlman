/*
  The text of a release: what is new, as the README has it at the top, and under it the message of the
  tag, which comes in on stdin. The app shows that same list when it finds this version
  (`changesIn` in packages/engine/src/updates.ts).

  GitHub breaks a line in the text of a release where the file does, so each point goes on one line.
*/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url));
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8').replaceAll('\r\n', '\n');
const { version } = JSON.parse(read('package.json'));

const list = read('README.md').split(`\n## New in ${version}\n\n`)[1]?.split('\n\n')[0].replace(/\n +/g, ' ');
if (!list?.startsWith('- ')) {
  console.error(`README.md has no list under "## New in ${version}". Say there what is new, in five points at most.`);
  process.exit(1);
}
process.stdout.write(`${list}\n\n${fs.readFileSync(0, 'utf8')}`);
