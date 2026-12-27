/**
 * The launcher. One command — `npm start` — issues a launch token, resolves a PATH, finds a
 * kubectl, writes the managed kuberc, and serves the workbench and the API on loopback. It prints
 * one URL with the token in the fragment and then stays out of the way.
 *
 * The token goes in the FRAGMENT, not the query string: a fragment is not sent to the server, so
 * it cannot reach an access log, a proxy, a Referer header or a `req.url` anywhere. A query string
 * is sent on every request to the page and is the first thing any logger writes down.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { issueToken } from './auth.js';
import { createCollectionsFolder } from './collectionsfolder.js';
import type { Launcher } from './connection.js';
import {
  discoverBinaries, managedKuberc, pickBinary, resolvePath, type Binary, type ResolvedPath,
  installedHelm,
} from './binaries.js';
import {
  defaultFetch, installRelease, listChannels, removeRelease, singleFlight,
  hostPlatform, installHelm,
} from './download.js';
import {
  allowedCommandsFor, grantPlugin, pluginReport, readPluginGrants, revokePlugin,
} from './grants.js';
import type { Target } from './kubeconfig.js';
import { createKubeconfigs } from './kubeconfigs.js';
import type { BinariesReport, BinaryDeps, HelmDeps, PrefsDeps, ViewDeps } from './options.js';
import { readPrefs, writePrefs, type BinaryChoice } from './prefs.js';
import { resolveBinary, type BinarySelection } from './skew.js';
import {
  collectionsDir, dataDir, defaultPortPath, defaultTokenPath, environmentsDir, historyDir, namesOneFile,
} from './paths.js';
import { start } from './service.js';
import { createUpdater, installerFor, openLinkWith, openWith, ownVersion } from './updates.js';
import { Sha256Verifier } from './verify.js';

/** The desktop app says which program of its own it is. From source it is the built CLI. */
function assistantLauncher(): Launcher {
  const fromSource = [process.versions.electron ? 'node' : process.execPath, fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url)), 'mcp'];
  const [command, ...args] = process.env.KUBECTLMAN_LAUNCHER === undefined ? fromSource : JSON.parse(process.env.KUBECTLMAN_LAUNCHER) as string[];
  const here = dataDir();
  return { command: command!, args, ...(here !== dataDir({}) && { dataDir: here }) };
}

/** Leave something to the program for it. Not waited for: an installer runs for as long as it likes. */
const opener = (openWith: (platform: NodeJS.Platform, what: string, env: NodeJS.ProcessEnv) => [string, string[]]) =>
  (what: string): Promise<void> => {
    const [command, args] = openWith(process.platform, what, process.env);
    return new Promise((done, fail) => {
      const child = spawn(command, args, { detached: true, stdio: 'ignore' });
      child.once('error', (e) => fail(new Error(`could not open ${what}: ${e.message}`)));
      child.once('spawn', () => { child.unref(); done(); });
    });
  };

/** The desktop app asks the system, because on Windows and Linux this folder can be anywhere. */
function downloadsDir(): string {
  const told = process.env.KUBECTLMAN_DOWNLOADS;
  return told !== undefined && namesOneFile(told) ? told : path.join(os.homedir(), 'Downloads');
}

/** kubectl's own precedence: `KUBECONFIG` when it is set, otherwise `~/.kube/config`. */
export function kubeconfigPaths(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  const fromEnv = (env.KUBECONFIG ?? '').split(path.delimiter).filter(Boolean);
  return fromEnv.length > 0 ? fromEnv : [path.join(home, '.kube', 'config')];
}

/**
 * The desktop app starts this as a child of its own, and shows a file dialog when asked. The page
 * can't ask it anything, on purpose, so the engine does. Undefined for anybody else's engine.
 */
function dialogOfTheApp(): ((ask: 'kubeconfig' | 'collections') => Promise<string | undefined>) | undefined {
  type Heard = (m: { data?: { ask?: unknown; chosen?: unknown } }) => void;
  type Port = { postMessage(m: unknown): void; on(e: 'message', then: Heard): void; off(e: 'message', then: Heard): void };
  const { parentPort } = process as { parentPort?: Port };
  if (parentPort === undefined) return undefined;
  return (ask) => new Promise((resolve) => {
    const heard: Heard = ({ data }) => {
      if (data?.ask !== ask) return;
      parentPort.off('message', heard);
      resolve(typeof data.chosen === 'string' ? data.chosen : undefined);
    };
    parentPort.on('message', heard);
    parentPort.postMessage({ ask });
  });
}

/** The ceiling for one read, and for one command that changes something. See `RunDeps`. */
const TIMEOUT_MS = 30_000;
const CHANGE_TIMEOUT_MS = 10 * 60_000;

async function main(): Promise<void> {
  const tokenPath = defaultTokenPath();
  const token = await issueToken(tokenPath);
  const dir = dataDir();
  const cacheDir = path.join(dir, 'binaries');
  const resolved: ResolvedPath = await resolvePath(process.env);
  /*
   * Discovery is CACHED, and refreshed only when something changed it. Each candidate costs a
   * `kubectl version --client` child, so a route that re-ran it on every poll would spawn more
   * processes than it reported -- which is why it was done once at launch and never again.
   *
   * Installing and removing are exactly the events that invalidate it, so they refresh it rather
   * than leaving the page to poll a list that cannot change on its own.
   */
  let binaries: Binary[] = await discoverBinaries(resolved, cacheDir);
  let selected = pickBinary(binaries);
  const refreshBinaries = async (): Promise<void> => {
    binaries = await discoverBinaries(resolved, cacheDir);
    selected = pickBinary(binaries);
  };
  const files = kubeconfigPaths();
  const ask = dialogOfTheApp();
  const home = os.homedir();
  const kubeconfigs = createKubeconfigs({ dir, usual: files, home, ...(ask && { choose: () => ask('kubeconfig') }) });
  const collections = createCollectionsFolder({ dir, own: collectionsDir(), home, ...(ask && { choose: () => ask('collections') }) });

  /**
   * The managed kuberc for one run: the credential plugin THIS target needs, and only if the user
   * has granted it. Everything else gets `DenyAll`, which is still what a fresh install produces
   * for every target, because `credential-plugins.json` does not exist yet.
   *
   * Written per run rather than once at launch, which is the least-privilege half of the design:
   * a run against docker-desktop carries an empty allowlist even when `aws` is granted for an EKS
   * context, so a granted-but-unneeded plugin is not live for commands that never needed it.
   *
   * Both the targets and the grants are re-read here rather than captured at launch. The grant
   * store is edited by `POST /v1/plugins/grant` while the service is running, and the kubeconfig
   * is already re-read per request for the same reason; a grant that needed a restart to take
   * effect would be a grant the user could not trust they had made.
   */
  const kubercFor = async (target: Target): Promise<string> => {
    const { credentialPlugins } = await kubeconfigs.report();
    const { granted } = await readPluginGrants(dir);
    return managedKuberc(dir, allowedCommandsFor(target.id, credentialPlugins, granted, resolved.path));
  };

  /**
   * The credential-plugin surface, reading the same kubeconfig and the same PATH that `kubercFor`
   * does. Built from one place so that what the user is shown before granting and what a run is
   * actually given cannot disagree.
   */
  const plugins = {
    report: async () => {
      const { credentialPlugins } = await kubeconfigs.report();
      const { granted, dropped } = await readPluginGrants(dir);
      return { ...pluginReport(credentialPlugins, granted, resolved.path), dropped };
    },
    grant: (command: string) => grantPlugin(dir, command),
    revoke: (command: string) => revokePlugin(dir, command),
  };

  /**
   * Preferences, re-read per request rather than captured at launch, for the same reason the
   * grants and the kubeconfig are: a choice that needed a restart to take effect would be a
   * choice the user could not trust they had made.
   */
  const prefs: PrefsDeps = {
    read: () => readPrefs(dir),
    write: (p) => writePrefs(dir, p),
    locations: () => ({ dataDir: dir, historyDir: historyDir(), binariesDir: cacheDir }),
  };

  /**
   * Which kubectl this target runs with, and why. The choice comes from preferences, the
   * candidates from the cached discovery, and `resolveBinary` puts them together -- including the
   * refusal to substitute anything for a pin the user set. The sentence it returns is what the
   * receipt shows and what a 503 says.
   */
  const binaryFor = async (target: Target): Promise<BinarySelection> => {
    const { kubectl } = await readPrefs(dir);
    const choice: BinaryChoice = kubectl[target.id] ?? { kind: 'latest' };
    return resolveBinary(choice, binaries);
  };

  const view: ViewDeps = {
    // Re-read per request, so the tree answers a kubeconfig that changed under it.
    targets: () => kubeconfigs.report(),
    // Built per request from the cached discovery, so an install that refreshed it is visible
    // without a restart. Nothing re-runs `kubectl version --client` here.
    binaries: (): BinariesReport => ({
      binaries,
      resolved,
      ...(selected !== undefined && { selected: selected.path }),
    }),
  };

  /**
   * Downloading a kubectl. `installRelease` is given this app's own cache directory, the host's
   * own os/arch and a version the route has already matched against an allowlist; the caller
   * supplies none of those.
   *
   * `Sha256Verifier` is the only verifier that exists. It reports `signature: 'unavailable'`,
   * which `installRelease`'s policy table accepts and which every surface displaying the result
   * states plainly -- see `GET /v1/releases`.
   */
  const installing = singleFlight<Binary>();
  const binaryDeps: BinaryDeps = {
    releases: () => listChannels(defaultFetch),
    install: (version) => installing(version, async () => {
      const { hostOs, hostArch } = await listChannels(defaultFetch);
      const b = await installRelease(version, hostOs, hostArch, cacheDir, new Sha256Verifier());
      await refreshBinaries();
      return b;
    }),
    remove: async (version) => {
      const gone = await removeRelease(version, cacheDir);
      if (gone) await refreshBinaries();
      return gone;
    },
  };

  const helmDir = path.join(cacheDir, 'helm');
  let helm = installedHelm(helmDir);
  const helmDeps: HelmDeps = {
    installed: () => helm,
    install: () => installing('helm', async () => {
      const { hostOs, hostArch } = hostPlatform();
      const b = await installHelm(hostOs, hostArch, helmDir, new Sha256Verifier());
      helm = Promise.resolve(b);
      return b;
    }),
    remove: async () => {
      await fs.rm(helmDir, { recursive: true, force: true });
      helm = Promise.resolve(undefined);
    },
  };

  const version = await ownVersion();
  const svc = await start({
    tokenPath,
    bindHost: '127.0.0.1',
    port: Number(process.env.KUBECTLMAN_PORT ?? 0) || 0,
    view,
    plugins,
    kubeconfigs,
    binaries: binaryDeps,
    helm: helmDeps,
    app: createUpdater({
      version,
      fetch: defaultFetch,
      dir: downloadsDir(),
      suffix: installerFor({
        platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model ?? '',
        appImage: process.env.APPIMAGE !== undefined, has: existsSync,
      }),
      platform: process.platform,
      open: opener(openWith),
    }),
    openLink: opener(openLinkWith),
    assistant: assistantLauncher(),
    prefs,
    historyDir: historyDir(),
    /*
     * The user's saved work, in two directories: collections are made to be committed, so `git init`
     * in that one picks up collections and no receipt, and environment values are kept out of it
     * because they are the one thing here somebody pastes a token into.
     */
    workspace: { collections, environmentsDir: environmentsDir() },
    /*
     * Always configured, even with no kubectl on the machine. `binaryFor` answers `undefined`
     * then and the route says so with a reason -- and it stops answering `undefined` the moment
     * `POST /v1/binaries/install` produces one, with no restart. Gating the whole capability at
     * launch, which is what 0.1.0 did, would have left the new install button apparently broken.
     */
    run: {
      // The same call the page lists, so the target a user picks is the target a run resolves.
      targets: async () => (await view.targets()).targets,
      binaryFor,
      helm: () => helm,
      resolvedPath: () => resolved,
      kubercPath: kubercFor,
      signInProgram: async (target) => {
        const { credentialPlugins } = await kubeconfigs.report();
        const { granted } = await readPluginGrants(dir);
        if (allowedCommandsFor(target.id, credentialPlugins, granted, resolved.path).length === 0) return undefined;
        return credentialPlugins.find((p) => p.context === target.id)?.command;
      },
      kubeconfigPaths: (target) => kubeconfigs.pathsFor(target),
      timeoutMs: TIMEOUT_MS,
      changeTimeoutMs: CHANGE_TIMEOUT_MS,
    },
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

  /*
   * A target needing an ungranted credential plugin is information, not an error — but it is
   * information nobody would look for until a run failed, and kubectl's own failure
   * (`plugin "aws" not allowed: policy set to "DenyAll"`) reads like a broken install rather than
   * a decision waiting to be made. So it is said once, at launch, with the command to resolve it.
   */
  const { plugins: needed, dropped } = await plugins.report();
  const ungranted = needed.filter((p) => !p.granted);
  if (ungranted.length > 0) {
    process.stdout.write(
      `  plugins ${ungranted.length} target group${ungranted.length === 1 ? '' : 's'} authenticate`
      + ' with a credential plugin that is not granted, so those contexts cannot reach a cluster yet:\n',
    );
    for (const p of ungranted) {
      process.stdout.write(
        `          ${p.command}${p.resolved !== undefined && p.resolved !== p.command ? ` → ${p.resolved}` : ''}`
        + `  (${p.contexts.join(', ')})\n`,
      );
    }
    process.stdout.write('          see `kubectlman plugins`, which says what granting one means\n\n');
  }
  for (const d of dropped) {
    // Not merely cosmetic: kubectl refuses a kuberc containing a non-normalised path and then
    // fails EVERY command, so an entry like this is dropped on the way out and said out loud.
    process.stdout.write(
      `  plugins ignoring the granted command ${JSON.stringify(d.command)} in`
      + ` ${path.join(dir, 'credential-plugins.json')}: it is not an absolute, normalised path,`
      + ' and kubectl refuses a kuberc that contains one\n\n',
    );
  }

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void svc.close().then(() => process.exit(0), () => process.exit(1));
    });
  }
}

await main();
