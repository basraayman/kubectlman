/**
 * The launcher. One command — `npm start` — issues a launch token, resolves a PATH, finds a
 * kubectl, writes the managed kuberc, and serves the workbench and the API on loopback. It prints
 * one URL with the token in the fragment and then stays out of the way.
 *
 * The token goes in the FRAGMENT, not the query string: a fragment is not sent to the server, so
 * it cannot reach an access log, a proxy, a Referer header or a `req.url` anywhere. A query string
 * is sent on every request to the page and is the first thing any logger writes down.
 */

import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { issueToken } from './auth.js';
import {
  discoverBinaries, managedKuberc, resolvePath, type Binary, type ResolvedPath,
} from './binaries.js';
import { readTargets } from './kubeconfig.js';
import { dataDir, defaultPortPath, defaultTokenPath, historyDir } from './paths.js';
import { start, type BinariesReport, type ViewDeps } from './service.js';

/** kubectl's own precedence: `KUBECONFIG` when it is set, otherwise `~/.kube/config`. */
export function kubeconfigPaths(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  const fromEnv = (env.KUBECONFIG ?? '').split(path.delimiter).filter(Boolean);
  return fromEnv.length > 0 ? fromEnv : [path.join(home, '.kube', 'config')];
}

/**
 * Prefer a binary this app installed and verified over one found on PATH: a managed binary is
 * re-hashed against its recorded digest immediately before every exec, and a PATH binary carries
 * no digest at all. The receipt says which, every time, so the choice is visible rather than
 * assumed.
 */
export function pickBinary(binaries: readonly Binary[]): Binary | undefined {
  return binaries.find((b) => b.managed) ?? binaries[0];
}

/** The ceiling for one run. A caller may ask for less, never for more. */
const TIMEOUT_MS = 30_000;

async function main(): Promise<void> {
  const tokenPath = defaultTokenPath();
  const token = await issueToken(tokenPath);
  const dir = dataDir();
  const cacheDir = path.join(dir, 'binaries');
  const resolved: ResolvedPath = await resolvePath(process.env);
  // Discovered once: each candidate costs a `kubectl version --client` child, and a route that
  // re-ran that on every poll would spawn more processes than it reported.
  const binaries = await discoverBinaries(resolved, cacheDir);
  const selected = pickBinary(binaries);
  const files = kubeconfigPaths();
  // DenyAll. No credential plugin runs until the user grants one, so a context whose user has an
  // `exec` helper fails with kubectl's own error instead of quietly running a third-party binary.
  const kubercPath = await managedKuberc(dir, []);

  const report: BinariesReport = {
    binaries,
    resolved,
    ...(selected !== undefined && { selected: selected.path }),
  };
  const view: ViewDeps = {
    // Re-read per request, so the tree answers a kubeconfig that changed under it.
    targets: () => readTargets(files),
    binaries: () => report,
  };

  const svc = await start({
    tokenPath,
    bindHost: '127.0.0.1',
    port: Number(process.env.KUBECTLMAN_PORT ?? 0) || 0,
    view,
    historyDir: historyDir(),
    // Without a kubectl there is nothing to run: `POST /v1/run` then answers 503 and the page says
    // so, which is better than a service that accepts a command and fails on exec.
    ...(selected !== undefined && {
      run: {
        // The same call the page lists, so the target a user picks is the target a run resolves.
        targets: async () => (await view.targets()).targets,
        binaryFor: () => selected,
        resolvedPath: () => resolved,
        kubercPath: () => kubercPath,
        kubeconfigPaths: () => files,
        timeoutMs: TIMEOUT_MS,
      },
    }),
  });

  // So the CLI can find a service that chose its own port. Not secret (the port is in the URL
  // above); the token file beside it is what opens the door.
  await fs.writeFile(defaultPortPath(), `${svc.port}\n`, { mode: 0o600 });

  const { targets } = await view.targets();
  const where = selected === undefined
    ? 'no kubectl found on PATH — the workbench will load, but nothing can run'
    : `kubectl ${selected.version} at ${selected.path}`;
  process.stdout.write(`\n  open   ${svc.url}/#token=${token}\n`);
  process.stdout.write(
    `  engine ${where} · ${targets.length} target${targets.length === 1 ? '' : 's'}`
    + ` from ${files.join(path.delimiter)} · Ctrl-C to stop\n\n`,
  );

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void svc.close().then(() => process.exit(0), () => process.exit(1));
    });
  }
}

await main();
