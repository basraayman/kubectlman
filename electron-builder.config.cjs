/*
  How kubectlman is packaged into something a stranger can download and run.

  The README tells a user how to install the result, and what has not been tried by hand.

  ──────────────────────────────────────────────────────────────────────────────────────────────
  THE APP DIRECTORY IS THE REPOSITORY ROOT, and that is a decision, not a default.

  `packages/app/dist/main.js` resolves the engine as `../../engine/dist/main.js`, so the two `dist`
  directories have to stay siblings under `packages/` inside the archive — which means the archive
  root is the repository root. Packaging `packages/app` on its own would put `dist/main.js` at the
  archive root and send that relative path outside it.

  What follows from that, and is the only awkward part of this file: the repository root's
  package.json is a WORKSPACE ROOT, not an Electron app. It has no `main`, no `dependencies`, and
  a `devDependencies` block naming typescript, vitest and electron-builder. So:

  - `extraMetadata.main` sets the entry in the packaged package.json without pretending in the
    repository that the workspace root is an app.
  - `files` is an explicit allowlist. With no `dependencies` at the root, electron-builder's own
    dependency collector finds nothing ("no node modules returned while searching directories"),
    which is correct for a workspace root and useless for packaging. `productionModules()` below
    does the walk instead, from the two packages that actually ship.

  ──────────────────────────────────────────────────────────────────────────────────────────────
  NOT SIGNED. Deliberately, and recorded: the README tells a user how to open it anyway.
  No `mac.identity`, no notarization, no `win.certificateFile`. The owner's decision is that
  unsigned is fine to start; the price is paid in the install instructions, which have to tell a
  user what Gatekeeper and SmartScreen will say before they click the download.
*/

const fs = require('node:fs');
const path = require('node:path');
const { Arch } = require('electron-builder');

const repo = __dirname;
const version = require('./package.json').version;

/* ------------------------------------------------------------------- what actually ships */

/**
 * The packages whose `dist/` goes into the archive, and whose runtime dependencies come with it.
 *
 * The CLI is NOT here. Nothing but Electron can run a program inside an asar, so it goes beside the
 * archive as one file of its own: `extraResources` below.
 */
const SHIPPED = ['app', 'engine'];

/**
 * Every production dependency of the shipped packages, transitively, as repository-relative
 * directories.
 *
 * Why this is hand-rolled rather than `npm ls --omit=dev`: it must agree with what is actually on
 * disk, including a dependency npm chose to nest rather than hoist, and it must not need the
 * network or a second lockfile. Walking the installed tree answers exactly that question.
 *
 * `peerDependencies` are deliberately not followed — they are satisfied by the dependent, so a
 * real one is already reachable through `dependencies` from somewhere else in this walk. An
 * `optionalDependencies` entry that is not installed is skipped rather than failing the build;
 * that is what optional means.
 */
function productionModules() {
  const found = new Map(); // absolute dir -> repo-relative dir
  const queue = SHIPPED.map((p) => path.join(repo, 'packages', p));

  /** `node_modules/<name>` as Node would find it from `from`: nearest first, walking up. */
  const locate = (from, name) => {
    for (let dir = from; ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, 'node_modules', name);
      if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
      if (dir === repo || dir === path.dirname(dir)) return undefined;
    }
  };

  while (queue.length > 0) {
    const dir = queue.pop();
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    for (const [name, optional] of [
      ...Object.keys(pkg.dependencies ?? {}).map((n) => [n, false]),
      ...Object.keys(pkg.optionalDependencies ?? {}).map((n) => [n, true]),
    ]) {
      const resolved = locate(dir, name);
      if (resolved === undefined) {
        if (optional) continue;
        throw new Error(
          `packaging: ${pkg.name} depends on ${name}, which is not installed. Run \`npm ci\`.`,
        );
      }
      if (found.has(resolved)) continue;
      found.set(resolved, path.relative(repo, resolved).split(path.sep).join('/'));
      queue.push(resolved);
    }
  }
  return [...found.values()].sort();
}

const read = (f) => JSON.parse(fs.readFileSync(path.join(repo, f), 'utf8'));

/**
 * Every package.json that claims a version has to claim the same one, because four of them do and
 * the artifact's name comes from one. A release built from a tree where they disagree is a
 * release whose `--version` and whose filename are different numbers.
 */
function checkVersions() {
  const files = ['package.json', ...SHIPPED.concat('cli').map((p) => `packages/${p}/package.json`)];
  const wrong = files
    .map((f) => [f, read(f).version])
    .filter(([, v]) => v !== version);
  if (wrong.length > 0) {
    throw new Error(
      `packaging: version is ${version} at the root, but ${wrong
        .map(([f, v]) => `${f} says ${v}`)
        .join(', ')}`,
    );
  }
}

/**
 * The root's `dependencies` must be exactly the union of the shipped packages', because
 * electron-builder collects the runtime module tree from the root package.json and from nothing
 * else. This duplication is forced and is the one thing in this file that will rot silently: add
 * a dependency to the engine, forget the root, and the build still succeeds while the shipped app
 * dies on `Cannot find package`. It happened once during this work, which is why this exists.
 *
 * `scripts/check-artifact.mjs` catches the same class from the other end, by looking at what the
 * archive actually contains. Both are cheap; neither alone is enough.
 */
function checkDependencies() {
  const runtime = (file) => {
    const { dependencies = {}, optionalDependencies = {} } = read(file);
    return [...Object.entries(dependencies), ...Object.entries(optionalDependencies).map(([n, r]) => [`${n} (optional)`, r])];
  };
  const want = new Map();
  for (const p of SHIPPED) {
    for (const [name, range] of runtime(`packages/${p}/package.json`)) {
      const seen = want.get(name);
      if (seen !== undefined && seen !== range) {
        throw new Error(`packaging: two shipped packages want ${name} at ${seen} and ${range}`);
      }
      want.set(name, range);
    }
  }
  const have = Object.fromEntries(runtime('package.json'));
  const complain = [];
  for (const [name, range] of want) {
    if (have[name] !== range) {
      complain.push(`the root should depend on ${name}@${range} and says ${have[name] ?? 'nothing'}`);
    }
  }
  for (const name of Object.keys(have)) {
    if (!want.has(name)) complain.push(`the root depends on ${name}, which nothing shipped needs`);
  }
  if (complain.length > 0) {
    throw new Error(
      `packaging: the root package.json's dependencies are what goes in the archive.\n  `
      + complain.join('\n  '),
    );
  }
}

checkVersions();
checkDependencies();
const modules = productionModules();
if (!modules.includes('node_modules/node-pty')) {
  throw new Error('packaging: node-pty is not installed, so this app could not open a shell. Run `npm ci`.');
}
console.log(
  `  packaging kubectlman ${version}: ${SHIPPED.map((p) => `packages/${p}/dist`).join(', ')} `
  + `and ${modules.length} production modules`,
);

/* -------------------------------------------------------------------------- the artifacts */

module.exports = {
  appId: 'com.github.basraayman.kubectlman',
  productName: 'kubectlman',
  copyright: 'Copyright © 2026 Bas Raayman. Apache-2.0.',

  directories: { output: 'release', buildResources: 'build' },

  // The workspace root's package.json is not an app entry; see the header.
  extraMetadata: { main: 'packages/app/dist/main.js' },

  /*
    An ALLOWLIST. Anything not named here is not in the archive — which is the point: `npm test`,
    `.git`, `node_modules/typescript`, the 23 MB of `@sigstore` the engine only needs to build, and
    every `.ts` file in the repository are all absent because nothing adds them, rather than
    present until a `!` pattern remembers to remove them.

    `scripts/check-artifact.mjs` checks the result rather than trusting this list.
  */
  files: [
    'package.json',
    ...SHIPPED.map((p) => `packages/${p}/dist/**/*`),
    ...SHIPPED.map((p) => `packages/${p}/package.json`),
    // What an assistant talks to. It is in the CLI, with the libraries it needs.
    '!packages/engine/dist/mcp.js',
    ...modules.map((m) => `${m}/**/*`),
    // Carried by dependencies and never read at runtime. The licence files stay.
    '!**/node_modules/**/{test,tests,__tests__,example,examples,.github}/**',
    // `.ts` also matches `.d.ts`; `.cts` and `.mts` are spelled out because it does not match
    // those, which `scripts/check-artifact.mjs` noticed and this comment exists to remember.
    '!**/node_modules/**/*.{md,markdown,map,ts,cts,mts,flow,tsbuildinfo}',
    '!**/node_modules/**/.*',
    // Of node-pty, what runs: its JavaScript, and the native parts for the platform being built.
    '!node_modules/node-pty/{src,deps,scripts,third_party,typings,build,prebuilds,binding.gyp}{,/**/*}',
    'node_modules/node-pty/build/Release/*.node',
    'node_modules/node-pty/prebuilds/${platform}-${arch}/*',
    '!node_modules/node-pty/prebuilds/**/*.pdb',
    '!node_modules/node-pty/lib/**/*.test.js',
    // Headers for compiling it, which has been done by now.
    '!node_modules/node-addon-api{,/**/*}',
    '!**/*.tsbuildinfo',
  ],

  // Left to itself it unpacks the whole of any package that has something native in it.
  asar: { smartUnpack: false },
  /*
    The engine runs from INSIDE the asar, as a `utilityProcess` on Electron's own Node. Verified
    rather than assumed: check-artifact.mjs asserts it on every build.

    Only node-pty's native parts are unpacked, because the system loads those and it cannot look
    inside an archive. An unpacked file is NOT covered by the embedded asar integrity check the fuse
    below turns on, so nothing else may join them: check-artifact.mjs lists what may be there.
  */
  asarUnpack: ['node_modules/node-pty/{build,prebuilds}/**/*'],
  // node-pty is N-API: what was built or published for Node is what Electron loads.
  npmRebuild: false,

  /*
    The CLI, which is also what an assistant starts: one file, with a Node of its own in it. Beside
    the archive and not in it, because the system runs it and not Electron.
  */
  beforePack: async ({ electronPlatformName, arch }) => {
    const { buildCli } = await import('./scripts/build-cli.mjs');
    await buildCli(electronPlatformName, Arch[arch]);
  },
  extraResources: [{ from: 'packages/cli/dist/bin/${platform}-${arch}', to: 'bin' }],

  // Fuses, including the two that only exist once there is an asar to point them at.
  afterPack: './scripts/afterpack.cjs',

  mac: {
    category: 'public.app-category.developer-tools',
    target: [
      { target: 'dmg', arch: ['arm64', 'x64'] },
      { target: 'zip', arch: ['arm64', 'x64'] },
    ],
    /*
      UNSIGNED, and `null` says so out loud rather than letting electron-builder look for an
      identity in the keychain and quietly use whatever it finds. electron-builder still ad-hoc
      signs, which arm64 macOS requires of every binary it will execute at all.
    */
    identity: null,
    darkModeSupport: true,
    /*
      The app opens one window onto a loopback HTTP service and spawns kubectl. It asks the OS for
      nothing else, and `setPermissionRequestHandler` in main.ts refuses every web permission, so
      there is no entitlement here to grant one. No hardened runtime: that is a signing feature,
      and this is not signed.
    */
    extendInfo: {
      // No document types, no URL schemes, no background agent. It is a window.
      LSMultipleInstancesProhibited: true,
    },
  },

  dmg: {
    // The two-icon "drag me to Applications" window, which is the only install instruction most
    // macOS users read.
    contents: [
      { x: 140, y: 190, type: 'file' },
      { x: 400, y: 190, type: 'link', path: '/Applications' },
    ],
    window: { width: 540, height: 380 },
  },

  win: {
    target: [
      { target: 'nsis', arch: ['x64'] },
      { target: 'zip', arch: ['x64'] },
    ],
    // UNSIGNED. No certificateFile, no certificateSubjectName: SmartScreen will say so.
  },

  nsis: {
    oneClick: false,
    perMachine: false, // Per-user, so no UAC prompt and no admin rights needed.
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: false,
    createStartMenuShortcut: true,
    shortcutName: 'kubectlman',
    // Leave the run history and credential-plugin grants in %LOCALAPPDATA% alone on uninstall.
    // They are the user's cluster data, not ours to delete, and the engine owns that directory.
    deleteAppDataOnUninstall: false,
  },

  linux: {
    /*
      deb and rpm both refuse to build without one, and it ends up in package metadata that gets
      indexed and scraped. A GitHub noreply address publishes nothing that the repository does not
      already say out loud. Change it if you would rather be reachable at something else.
    */
    maintainer: 'Bas Raayman <basraayman@users.noreply.github.com>',
    category: 'Development',
    synopsis: 'A local workbench for kubectl',
    description:
      'Type a real kubectl command, pick a target, and get back a receipt: the exact argv that '
      + 'ran, the binary and where it came from, the exit code, and every Kubernetes API call the '
      + 'command made.',
    target: [
      { target: 'AppImage', arch: ['x64'] },
      { target: 'deb', arch: ['x64'] },
      { target: 'rpm', arch: ['x64'] },
    ],
    /*
      `StartupWMClass` is what a Linux desktop matches a running window against to decide which
      launcher icon it belongs to. Electron sets WM_CLASS from `app.getName()`, which main.ts sets
      to `kubectlman`, so naming it here is what stops the window appearing under a generic icon
      instead of this one. Nobody here can check that, which is the reason to set it rather than
      rely on a default matching.
    */
    desktop: {
      entry: { Keywords: 'kubernetes;kubectl;k8s;cluster;', StartupWMClass: 'kubectlman' },
    },
  },

  // kubectl is the one thing this app cannot work without, and it does not install one.
  deb: { depends: ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils'] },

  // Artifact names a human can tell apart in a downloads folder. `${arch}` matters on macOS,
  // where picking the wrong one is the difference between an app that opens and one that does not.
  artifactName: '${productName}-${version}-${os}-${arch}.${ext}',

  // Nothing here publishes. The release workflow uploads with `gh release upload`, so a failed
  // upload is a failed step rather than a half-made release electron-builder opened on its own.
  publish: null,
};
