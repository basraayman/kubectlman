/**
 * How the desktop app finds the service.
 *
 * The design says an Electron window is a second front end onto the same service, not its host:
 * the service outlives any window, the CLI and an assistant use it as well as a window does, and
 * there is a single writer for collections. So the app's first question is never "how do I start
 * an engine" but "is one already running" — and only then, if not, "start one and wait".
 *
 * *How* it discovers a running service the design leaves to the builder. The mechanism here is the
 * port and token files in the data directory, for three reasons:
 *
 *   1. They already exist and are already the contract. The engine writes `token` (0600) before it
 *      listens and `port` (0600) once it has one, and `kubectlman` the CLI finds a service by
 *      reading exactly these two. A second discovery mechanism would be a second thing to keep in
 *      step, and the first disagreement between them would be a lost collection.
 *   2. They answer both halves at once. The port says where, and the token says how to talk to it
 *      — and the app needs the token anyway, because the service refuses an unauthenticated
 *      request for the UI and that exemption is not being added.
 *   3. They are not secrets the app chose. The token is the service's, issued per launch into a
 *      0600 file; the app reads it the same way the CLI does and never puts it in an argv, where
 *      every process on the machine would see it in `ps`.
 *
 * What the files cannot say is whether the service is still *alive*: nothing removes them when it
 * stops, so a stale pair outlives any crash or Ctrl-C. The files are therefore a hint and the
 * probe below is the authority.
 *
 * Nothing in this file imports `electron`, which is what lets it be tested by the same vitest run
 * as the engine.
 */

import os from 'node:os';
import path from 'node:path';

/**
 * The same layout as `dataDir` in packages/engine/src/paths.ts, and the third copy of it in this
 * repository — `packages/cli/src/index.ts` has the second. Each copy exists so that neither client
 * has to import the engine's TypeScript to find out where the engine put its files, and each is
 * pinned to the engine's by a test (`packages/app/test/app.test.ts` for this one). Three copies
 * kept in step by two tests is worth a shared module and does not have one; it is called out here
 * rather than left to be discovered.
 */
export function dataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  const override = env.KUBECTLMAN_DATA?.trim();
  if (override) {
    const rooted =
      platform === 'win32'
        ? /^[A-Za-z]:[\\/]/.test(override) || /^[\\/][\\/][^\\/]/.test(override)
        : path.posix.isAbsolute(override);
    if (!rooted) {
      throw new Error(
        `KUBECTLMAN_DATA must be an absolute path naming one directory, not ${JSON.stringify(override)}.`,
      );
    }
    return override;
  }
  switch (platform) {
    case 'darwin': return path.join(home, 'Library', 'Application Support', 'kubectlman');
    case 'win32': return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'kubectlman');
    default: return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'kubectlman');
  }
}

/** Where a service is and the bearer that opens it. Both read from the engine's own files. */
export type Launch = { port: number; token: string };

export interface DiscoveryIo {
  /** The engine's data directory — `dataDir()` in packages/engine/src/paths.ts. */
  dataDir: string;
  /** Reads one of the launch files, rejecting when it is not there. */
  readFile(file: string): Promise<string>;
  fetch: typeof fetch;
  sleep(ms: number): Promise<void>;
  now(): number;
}

/** How long one probe request may take. A loopback service answers in single-digit milliseconds. */
const PROBE_TIMEOUT_MS = 2000;

/**
 * The two files, parsed. `undefined` for anything that is not a usable pair, including a port
 * file holding a partial write — the engine writes it with a trailing newline, and a reader can
 * land between the open and the write.
 */
export async function readLaunchFiles(io: DiscoveryIo): Promise<Launch | undefined> {
  const read = async (name: string): Promise<string | undefined> => {
    try { return (await io.readFile(path.join(io.dataDir, name))).trim(); } catch { return undefined; }
  };
  const [rawPort, token] = await Promise.all([read('port'), read('token')]);
  if (token === undefined || token === '') return undefined;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  return { port, token };
}

/**
 * Is a kubectlman service answering on that port with that token?
 *
 * Both halves are asked, and the unauthenticated one is not ceremony. The files are stale after
 * any crash, so the port may now belong to something else entirely; `200 {ok:true}` alone is a
 * shape plenty of local services produce. A service that answers `/healthz` **401 without a
 * bearer** and **200 {ok:true} with one** is this one. It also means every launch re-checks, on
 * the live service, that it still refuses an unauthenticated caller.
 *
 * This is not a defence against a local process squatting the port — one running as you can read
 * the 0600 token file directly, and the threat model says so plainly. It is a defence against
 * attaching to the wrong thing, which is the failure that actually happens.
 */
export async function probe(io: DiscoveryIo, launch: Launch): Promise<boolean> {
  const ask = async (headers: Record<string, string>): Promise<Response | undefined> => {
    try {
      return await io.fetch(`http://127.0.0.1:${launch.port}/healthz`, {
        headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
    } catch { return undefined; }
  };
  const anonymous = await ask({});
  if (anonymous?.status !== 401) return false;
  const authenticated = await ask({ authorization: `Bearer ${launch.token}` });
  if (authenticated?.status !== 200) return false;
  try {
    return (await authenticated.json() as { ok?: unknown } | null)?.ok === true;
  } catch { return false; }
}

/** A service that is running right now, or `undefined`. One read, one probe, no waiting. */
export async function attach(io: DiscoveryIo): Promise<Launch | undefined> {
  const launch = await readLaunchFiles(io);
  if (launch === undefined) return undefined;
  return (await probe(io, launch)) ? launch : undefined;
}

/**
 * Poll until a service answers, the deadline passes, or `signal` says to stop. Used after starting
 * one: the files appear before it listens, so "the files are there" is not "it is up".
 *
 * The files are re-read on every attempt rather than once, because a service starting now writes a
 * new token over whatever a dead one left behind.
 *
 * `signal` exists because the deadline is the wrong answer to the commonest failure. A service
 * that cannot start at all — a missing or broken engine build — is dead in milliseconds, and
 * waiting out the full timeout before saying so leaves the window on "Starting the service…" for
 * three quarters of a minute. Found by running it with the engine's `dist/` moved away: the window
 * said nothing for fourteen seconds and would have said nothing for forty-five. The caller aborts
 * on the child's `exit`, so a dead service is reported as soon as it dies.
 */
export async function waitForService(
  io: DiscoveryIo,
  timeoutMs: number,
  intervalMs = 150,
  signal?: { aborted: boolean },
): Promise<Launch | undefined> {
  const deadline = io.now() + timeoutMs;
  for (;;) {
    const launch = await attach(io);
    if (launch !== undefined) return launch;
    // Checked AFTER one attempt, not before: a service that wrote its files and then exited is
    // not this app's to judge — if something is answering, attach to it.
    if (signal?.aborted === true) return undefined;
    if (io.now() >= deadline) return undefined;
    await io.sleep(intervalMs);
  }
}

/**
 * The URL the window opens, with the launch token in the fragment.
 *
 * The same URL the browser front end gets, and the same origin, which is the point: the window is
 * a second front end onto one service, so it authenticates the way the first one does. A fragment
 * is never sent to a server, so it reaches no access log, no proxy, no `Referer` and no `req.url`
 * — and because it is built here and handed straight to `loadURL`, it reaches no argv either.
 */
export function windowUrl(launch: Launch): string {
  return `${origin(launch)}/#token=${launch.token}`;
}

/** The one origin the window may ever be at. Everything else is blocked; see main.ts. */
export function origin(launch: Launch): string {
  return `http://127.0.0.1:${launch.port}`;
}

/**
 * Whether a URL the renderer is trying to reach is the service itself.
 *
 * Compared as a parsed origin, never as a string prefix: `http://127.0.0.1:60133.example.com/` and
 * `http://127.0.0.1:601330/` both start with the origin text and are neither the host nor the
 * port. An unparseable URL, and every scheme that is not plain http, is not the service.
 */
export function isServiceUrl(url: string, launch: Launch): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  return parsed.protocol === 'http:'
    && parsed.hostname === '127.0.0.1'
    && parsed.port === String(launch.port);
}
