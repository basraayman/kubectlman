/*
  The CLI as one file that needs nothing installed: a Node "single executable application".

      node scripts/build-cli.mjs            for this machine
      node scripts/build-cli.mjs win32 x64  for another one

  It goes into every installer. Nobody should have to install Node to use the CLI or to let an
  assistant use the app, and the app's own program cannot stand in for one: `RunAsNode` is off on
  purpose (packages/app/src/fuses.ts), and on macOS a copy of the app running for an assistant would
  keep the app itself from opening.

  The JavaScript is bundled, and put into the official Node binary for that system, of the same
  version as the Node that runs this. That binary is checked against the checksums nodejs.org
  publishes beside it.
*/

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import postject from 'postject';

const repo = fileURLToPath(new URL('../', import.meta.url));
const dist = path.join(repo, 'packages', 'cli', 'dist');
const cache = path.join(repo, 'node_modules', '.cache', 'kubectlman-node');

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** The official Node for that system, downloaded once. */
async function nodeFor(platform, arch) {
  const windows = platform === 'win32';
  const name = `node-${process.version}-${platform}-${arch}`;
  const kept = path.join(cache, windows ? `${name}.exe` : name);
  if (fs.existsSync(kept)) return kept;

  const from = `https://nodejs.org/dist/${process.version}`;
  const file = windows ? `win-${arch}/node.exe` : `${name}.tar.gz`;
  const [bytes, sums] = await Promise.all([download(`${from}/${file}`), download(`${from}/SHASUMS256.txt`)]);
  const want = sums.toString().split('\n').map((line) => line.split(/\s+/)).find(([, of]) => of === file)?.[0];
  const got = crypto.createHash('sha256').update(bytes).digest('hex');
  if (want === undefined || got !== want) throw new Error(`${file} does not match the checksum nodejs.org publishes for it`);

  fs.mkdirSync(cache, { recursive: true });
  if (windows) {
    fs.writeFileSync(kept, bytes);
  } else {
    const archive = path.join(cache, `${name}.tar.gz`);
    fs.writeFileSync(archive, bytes);
    execFileSync('tar', ['-xzf', archive, '-C', cache, '--strip-components', '2', `${name}/bin/node`]);
    fs.renameSync(path.join(cache, 'node'), kept);
    fs.rmSync(archive);
  }
  return kept;
}

export async function buildCli(platform = process.platform, arch = process.arch) {
  const { version } = JSON.parse(fs.readFileSync(path.join(repo, 'packages', 'cli', 'package.json'), 'utf8'));
  const work = path.join(dist, 'sea');
  fs.mkdirSync(work, { recursive: true });
  const bundle = path.join(work, 'cli.cjs');
  await build({
    stdin: { contents: `import { run } from './index.js'; run(${JSON.stringify(version)});`, resolveDir: dist },
    outfile: bundle, bundle: true, platform: 'node', format: 'cjs', target: `node${process.versions.node}`,
    // Nothing in it is found beside its own file: there is no such place in a single one.
    define: { 'import.meta.url': '""' }, logLevel: 'warning',
  });
  const blob = path.join(work, 'cli.blob');
  const config = path.join(work, 'sea.json');
  fs.writeFileSync(config, JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true }));
  execFileSync(process.execPath, ['--experimental-sea-config', config], { stdio: ['ignore', 'ignore', 'inherit'] });

  const to = path.join(dist, 'bin', `${platform}-${arch}`, platform === 'win32' ? 'kubectlman.exe' : 'kubectlman');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(await nodeFor(platform, arch), to);
  fs.chmodSync(to, 0o755);
  // A changed program does not match its signature, and macOS on Apple Silicon runs nothing without one.
  if (platform === 'darwin') execFileSync('codesign', ['--remove-signature', to]);
  await postject.inject(to, 'NODE_SEA_BLOB', fs.readFileSync(blob), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ...(platform === 'darwin' && { machoSegmentName: 'NODE_SEA' }),
  });
  if (platform === 'darwin') execFileSync('codesign', ['--sign', '-', to]);
  console.log(`  the CLI for ${platform}-${arch}: ${(fs.statSync(to).size / 1024 ** 2).toFixed(0)} MB, of which ${(fs.statSync(bundle).size / 1024).toFixed(0)} KB is ours`);
  return to;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildCli(...process.argv.slice(2));
}
