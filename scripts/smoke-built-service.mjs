/*
  Does the BUILT service actually run and serve its page?

  `npm test` cannot answer that. The tests import `src/*.ts` through vitest, which resolves
  TypeScript its own way, so they pass whether or not `tsc` can emit the engine and whether or not
  the emitted tree carries the page. That gap is the whole reason this file exists: the thing being
  shipped is `packages/engine/dist/`, and nothing else checks that it boots.

  What this asserts, against a child started as `node dist/main.js` with NO flags:

    1. It starts on plain Node and reaches a listening state (so the loader hook is not needed).
    2. It writes the port and token files the CLI and the desktop app discover it by.
    3. `GET /healthz` with the bearer answers 200 {ok:true}.
    4. `GET /` WITHOUT the bearer answers 401 and the authentication challenge — not the app. This
       is the security invariant the service rests on and it is cheap to check here.
    5. `GET /`, `/app.css` and the page's code WITH the bearer answer 200 with the real page. This is
       what proves `public/` reached the output: before the copy step existed, 3 and 4 passed and
       these three were ENOENT.
    6. The built CLI answers an assistant.

  The child gets a throwaway data directory (HOME, USERPROFILE, LOCALAPPDATA and XDG_DATA_HOME all
  point into it) so running this never replaces the launch token of a service you have open. It
  also means no kubeconfig and no targets, which is fine: nothing here runs a command.
*/
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { toolsOf } from './check-assistant.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const built = path.join(repo, 'packages', 'engine', 'dist');
const entry = path.join(built, 'main.js');
const READY_TIMEOUT_MS = 60_000;

const fail = (what) => { console.error(`smoke: FAIL  ${what}`); process.exitCode = 1; };
const ok = (what) => console.log(`smoke: ok    ${what}`);

if (!fs.existsSync(entry)) {
  console.error(`smoke: ${entry} is missing. Run \`npm run build\` first.`);
  process.exit(1);
}

/*
  Which `public/` does the built service read?

  The serving checks below cannot answer that, and this is the trap the whole copy step is about:
  `dist/` sits INSIDE `packages/engine/`, so the old `../public/` resolution finds the source
  tree's page from the built tree and serves it happily. Every check in this file would pass while
  `dist/` was not self-contained at all — it would be borrowing the repository it sits in, and
  would answer ENOENT the moment it was copied anywhere on its own.

  So ask the emitted module directly, for the module that does the reading. Importing the built
  `paths.js` also proves the emit is loadable without the resolve hook.
*/
{
  const { resolvePublicDir } = await import(pathToFileURL(path.join(built, 'paths.js')).href);
  const got = resolvePublicDir(pathToFileURL(path.join(built, 'service.js')).href);
  const want = path.join(built, 'public');
  if (path.resolve(got) !== want) fail(`the built service would read its page from ${got}, not ${want}`);
  else if (!fs.existsSync(path.join(want, 'index.html'))) fail(`${want} has no index.html`);
  else ok('the built service reads its page from inside dist/, so dist/ is the whole application');
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kubectlman-smoke-'));
const dataDir = process.platform === 'darwin'
  ? path.join(home, 'Library', 'Application Support', 'kubectlman')
  : process.platform === 'win32'
    ? path.join(home, 'AppData', 'Local', 'kubectlman')
    : path.join(home, '.local', 'share', 'kubectlman');

const child = spawn(process.execPath, [entry], {
  cwd: repo,
  env: {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    KUBECONFIG: path.join(home, 'no-such-kubeconfig'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let output = '';
child.stdout.on('data', (b) => { output += b; });
child.stderr.on('data', (b) => { output += b; });
child.once('exit', (code, signal) => {
  if (!stopping) {
    console.error(`smoke: the service exited early (code ${code}, signal ${signal}):\n${output}`);
    cleanup();
    process.exit(1);
  }
});

let stopping = false;
function cleanup() {
  stopping = true;
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
  // Windows refuses to remove a directory while anything still holds a handle in it, and the
  // child has only just been signalled. `maxRetries` is there for exactly that; a temp directory
  // that outlives the run is not worth failing a CI leg over, so the throw is swallowed too.
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch { /* the OS will clear %TEMP% eventually */ }
}

const readOr = (name) => {
  try { return fs.readFileSync(path.join(dataDir, name), 'utf8').trim(); } catch { return undefined; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll the files the service writes, then the service itself. Both halves have to be true. */
async function waitReady() {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const port = Number(readOr('port'));
    const token = readOr('token');
    if (Number.isInteger(port) && port > 0 && token) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(2000),
        });
        if (res.status === 200 && (await res.json())?.ok === true) return { port, token };
      } catch { /* not listening yet */ }
    }
    await sleep(200);
  }
  return undefined;
}

const ready = await waitReady();
if (ready === undefined) {
  console.error(`smoke: the built service never became ready in ${READY_TIMEOUT_MS} ms:\n${output}`);
  cleanup();
  process.exit(1);
}
const { port, token } = ready;
ok(`node dist/main.js started on plain Node ${process.versions.node} with no flags`);
ok(`wrote port and token into ${dataDir}`);

try {
  const tools = await toolsOf(process.execPath, [path.join(repo, 'packages', 'cli', 'dist', 'index.js'), 'mcp']);
  if (tools.includes('overview')) ok(`the built CLI serves an assistant ${tools.length} tools`);
  else fail(`the built CLI offers an assistant only: ${tools.join(', ')}`);
} catch (e) { fail(`the built CLI does not serve an assistant: ${e.message}`); }
ok('GET /healthz with the bearer answered 200 {ok:true}');

const get = (urlPath, headers = {}) => fetch(`http://127.0.0.1:${port}${urlPath}`, {
  headers, signal: AbortSignal.timeout(5000),
});
const bearer = { authorization: `Bearer ${token}` };

const challenge = await get('/');
const challengeBody = await challenge.text();
if (challenge.status !== 401) fail(`GET / unauthenticated answered ${challenge.status}, wanted 401`);
else if (challengeBody.includes('class="rail"')) fail('GET / unauthenticated served the app');
else if (!challengeBody.includes('Authenticating')) fail('GET / unauthenticated did not serve the challenge');
else ok('GET / without the bearer answered 401 and the challenge, not the app');

for (const [urlPath, needle] of [
  ['/', 'class="rail"'],
  ['/app.css', '--'],
  ['/page/boot.js', 'import '],
  ['/page/api.js', 'Bearer'],
  // The vendored files. They are the only part of the page made by a build step rather
  // than copied, so the built tree is the only place it can be shown that the step ran and that
  // `copy-public.mjs` carried the subdirectory across -- which is the whole point of this script.
  ['/vendor/monaco/monaco.js', 'self.monaco='],
  ['/vendor/monaco/monaco.css', '.monaco-editor'],
  ['/vendor/xterm/xterm.js', 'FitAddon'],
  ['/vendor/xterm/xterm.css', '.xterm'],
]) {
  const res = await get(urlPath, bearer);
  const body = await res.text();
  if (res.status !== 200) fail(`GET ${urlPath} with the bearer answered ${res.status}, wanted 200`);
  else if (!body.includes(needle)) fail(`GET ${urlPath} did not look like the page (no ${JSON.stringify(needle)})`);
  else ok(`GET ${urlPath} with the bearer served ${body.length} bytes of the real page`);
}

// Read from the package.json beside `dist/`, which is a path only a built tree can get wrong.
const said = await (await get('/v1/version', bearer)).json();
const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
if (said.version !== version) fail(`GET /v1/version answered ${JSON.stringify(said)}, wanted ${version}`);
else ok(`GET /v1/version answered ${version}`);

cleanup();
if (process.exitCode) console.error('\nsmoke: the built service is not shippable.');
else console.log('\nsmoke: the built service serves its own page.');
