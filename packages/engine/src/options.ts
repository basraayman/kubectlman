/**
 * What the service gets from whoever starts it, in parts. A part that is left out makes its routes
 * answer 503, so that a test, or a service that only shows things, brings no more than it uses.
 */

import type { Binary, ResolvedPath } from './binaries.js';
import type { CollectionsFolder } from './collectionsfolder.js';
import type { Launcher } from './connection.js';
import type { ReleaseList } from './download.js';
import type { Grants } from './gate.js';
import type { DroppedGrant, PluginReport } from './grants.js';
import type { Target, TargetsReport } from './kubeconfig.js';
import type { Kubeconfigs } from './kubeconfigs.js';
import type { Prefs } from './prefs.js';
import { runCommand } from './run.js';
import type { BinarySelection } from './skew.js';
import type { Updater } from './updates.js';

/**
 * What `POST /v1/run` needs in order to run anything. Supplied by whoever starts the service, so
 * that the route resolves a target, a binary, a PATH and a kuberc from ONE place and never
 * re-resolves any of them once a command has been classified.
 */
export interface RunDeps {
  targets(): Promise<Target[]> | Target[];
  /**
   * The kubectl this target runs with, resolved PER RUN and not captured at launch.
   *
   * `undefined` means there is no kubectl to run at all, and the route answers 503 with a reason
   * rather than 500. It is resolved per run because `POST /v1/binaries/install` can produce the
   * first kubectl on a machine that had none: a service that decided at launch that runs were
   * impossible would stay that way until a restart, which would make the install button look
   * broken at precisely the moment it had just worked.
   */
  binaryFor(target: Target): Promise<BinarySelection> | BinarySelection;
  /** The Helm for every target, when there is one. It can come later, by `POST /v1/helm`. */
  helm?(): Promise<Binary | undefined> | Binary | undefined;
  resolvedPath(): Promise<ResolvedPath> | ResolvedPath;
  /**
   * The managed kuberc for THIS run, which is why it takes the target. The credential-plugin
   * allowlist it carries names only the plugin this target needs, and only if it is granted — a
   * run against docker-desktop gets DenyAll even when `aws` is granted for an EKS context. A
   * kuberc written once at launch would instead hand every run the union of the user's decisions.
   */
  kubercPath(target: Target): Promise<string> | string;
  /** The program this target signs in with, when it has one and somebody allowed it. */
  signInProgram?(target: Target): Promise<string | undefined>;
  /**
   * The kubeconfig file(s) this target signs in with. Read by the proxy's layer A, never by the
   * command's child. Per target, because an added file is read alone: see `kubeconfigs.ts`.
   */
  kubeconfigPaths(target: Target): Promise<readonly string[]> | readonly string[];
  grants?(): Promise<Grants> | Grants;
  /** The parent environment the child environment is built from. Defaults to `process.env`. */
  env?(): NodeJS.ProcessEnv;
  /** The ceiling for one read, and the default when a request asks for none. */
  timeoutMs: number;
  /**
   * The ceiling for a command the gate asks about first; `timeoutMs` when absent. Longer, because
   * a delete waiting out a grace period or a finalizer is working rather than stuck, and killing
   * kubectl there reports a failure for a change the cluster goes on making.
   */
  changeTimeoutMs?: number;
  /** Seam for tests; defaults to `runCommand`. */
  run?: typeof runCommand;
}

/**
 * What the read-only views answer with. Separate from `RunDeps` because a service that cannot run
 * a command can still say what the kubeconfig offers and which kubectl it found — and because
 * nothing here executes anything, so the two capabilities are configured independently.
 *
 * `targets()` returns `readTargets`' whole report rather than its targets, so a refused context
 * reaches the page with its reason instead of vanishing. Whoever supplies it must derive
 * `RunDeps.targets` from the SAME call, or the list a user picks from and the list a run resolves
 * against can drift.
 */
export interface ViewDeps {
  targets(): Promise<TargetsReport> | TargetsReport;
  binaries(): Promise<BinariesReport> | BinariesReport;
}

/**
 * The credential-plugin surface: what the kubeconfig needs, what is granted, and the two ways to
 * change that. Separate from `ViewDeps` because it both reads and writes, and because a service
 * can usefully answer what the kubeconfig offers without being able to change a grant.
 *
 * Granting takes the command as the report shows it and resolves the path itself: see
 * `resolveGrantRequest` for why the path is never taken from the caller.
 */
export interface PluginDeps {
  report(): Promise<PluginReport & { dropped: DroppedGrant[] }> | (PluginReport & { dropped: DroppedGrant[] });
  grant(command: string): Promise<void> | void;
  revoke(command: string): Promise<boolean> | boolean;
}

/**
 * Reading and replacing the stored preferences. A thin seam over `prefs.ts`, here rather than in
 * `ViewDeps` because it writes, and because the directory it writes to is whoever started the
 * service's business and not this module's.
 */
export interface PrefsDeps {
  read(): Promise<Prefs> | Prefs;
  write(prefs: Prefs): Promise<void> | void;
  /**
   * Where this app keeps things, for the preferences window to show. Home paths, which is why it
   * is served only to the local page behind the bearer -- the same terms a receipt's `env` and
   * `path` are already on.
   */
  locations(): { dataDir: string; historyDir: string; binariesDir: string };
}

/** `discoverBinaries`' output, the PATH it was found on, and the one a run would use. */
export type BinariesReport = {
  binaries: Binary[];
  resolved: ResolvedPath;
  /** Path of the binary `RunDeps.binaryFor` would return, when there is one. */
  selected?: string;
};

/**
 * Downloading and removing a kubectl. Separate from `ViewDeps` because these routes touch the
 * network and write a binary to disk, and a service can
 * usefully list what it found without being able to install anything: omit this and the three
 * routes answer 503, which is exactly what 0.1.0 did.
 *
 * `install` takes a version and nothing else. It is deliberately not given a URL, a path, an os
 * or an arch — the host platform is resolved server-side and the version is matched against an
 * allowlist, because it becomes both a URL segment and a path segment.
 */
export interface BinaryDeps {
  /** What dl.k8s.io offers for this host. */
  releases(): Promise<ReleaseList>;
  /** Download, verify and install one release. Throws with a reason; installs nothing on failure. */
  install(version: string): Promise<Binary>;
  /** Remove one installed release. False when it was not installed. */
  remove(version: string): Promise<boolean>;
}

/** The one Helm for all clusters. `RunDeps.helm` has to answer with the same one. */
export interface HelmDeps {
  installed(): Promise<Binary | undefined>;
  /** Download, verify and install the newest one. Throws with a reason; installs nothing on failure. */
  install(): Promise<Binary>;
  remove(): Promise<void>;
}

/** This app itself: which version it is, whether there is a newer one, and its installer. */
export type AppDeps = Updater;

export interface ServiceOptions {
  tokenPath: string;
  bindHost: '127.0.0.1';
  /** Port to listen on; 0 or omitted lets the OS choose. */
  port?: number;
  /** Omit to serve a service that cannot run commands: `POST /v1/run` then answers 503. */
  run?: RunDeps;
  /** Opens a web address in the browser: one that a sign-in program gave, or a port that is forwarded. */
  openLink?(link: string): Promise<void>;
  /** Omit to serve a service that does not know its own version: its two routes then answer 503. */
  app?: AppDeps;
  /** What an assistant has to start to use this. Omit and its route answers 503. */
  assistant?: Launcher;
  /** Omit to serve a service with no views: the two read-only routes then answer 503. */
  view?: ViewDeps;
  /** Omit and the credential-plugin routes answer 503: nothing can be granted or listed. */
  plugins?: PluginDeps;
  /** The kubeconfig files that somebody added. Absent, and the ones kubectl reads are all there is. */
  kubeconfigs?: Omit<Kubeconfigs, 'report' | 'pathsFor'>;
  /**
   * Omit and the three kubectl-download routes answer 503. A service configured without this
   * cannot reach the network at all, which is what every release up to 0.1.0 shipped.
   */
  binaries?: BinaryDeps;
  helm?: HelmDeps;
  /** Omit and the two preferences routes answer 503: nothing is stored and nothing is read. */
  prefs?: PrefsDeps;
  /**
   * Where run history is kept (see `historyDir()`). Omit and nothing is recorded and the history
   * routes answer 503: there is deliberately no default, because any default would be a path
   * this module chose.
   */
  historyDir?: string;
  /**
   * Where the user's saved work is kept. Omit and the collection and environment routes answer
   * 503 — the same shape as `historyDir`, and for the same reason: a default here would be a
   * directory this module chose to write the user's files into.
   *
   * Apart, because they are shared differently. A collection is made to be committed, and can be in a
   * folder that somebody chose for that. An environment holds the values somebody pastes a token into,
   * so it stays in `environmentsDir()`.
   */
  workspace?: { collections: CollectionsFolder; environmentsDir: string };
}
