/**
 * Version skew between the kubectl doing the work and the server it is pointed at, and which of
 * the discovered binaries a target's choice resolves to.
 *
 * Both are pure functions over data someone else fetched. That is deliberate: the skew check is
 * the thing a user reads and acts on, so it has to be testable without a cluster, and the
 * resolver decides which executable runs, so it has to be testable without a filesystem.
 *
 * **This module warns. It never installs and never changes a choice.** The owner's decision, in
 * his words: warn, do not act — say what is wrong and offer the fix.
 */

import { pickBinary, type Binary } from './binaries.js';
import type { BinaryChoice } from './prefs.js';

/* ------------------------------------------------------------------ version parsing */

/**
 * The major and minor of a `gitVersion` string, ignoring the patch and any suffix.
 *
 * Suffixes are the normal case in the wild, not an edge case: `v1.30.5-eks-1234`,
 * `v1.28.9-gke.1000`, `v1.39.0-alpha.0`. The support policy is stated in minors, so the patch and
 * the vendor suffix are not merely tolerated — they are irrelevant to the question and are
 * dropped rather than parsed. A leading `v` is optional because `kubectl version -o json` has
 * carried both spellings across releases.
 */
export function minorOf(gitVersion: string): { major: number; minor: number } | undefined {
  const m = /^v?(\d+)\.(\d+)(?:[.\-+].*)?$/.exec(gitVersion.trim());
  if (m === null) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]) };
}

/** `1.36` — how a minor is named in a channel URL and in a message. */
const name = (v: { major: number; minor: number }): string => `${v.major}.${v.minor}`;

export type SkewVerdict = {
  /** The versions as they were reported, verbatim. */
  client: string;
  server: string;
  clientMinor: string;
  serverMinor: string;
  /** Minors the client is ahead of the server; negative when it is behind. Majors must match. */
  delta: number;
  supported: boolean;
  /** One sentence, safe to render as text. Never contains anything a server chose. */
  message: string;
  /**
   * The minor to install, when the pair is not supported. The server's own, which is the one
   * choice that is in range whatever the server does next. A caller resolves it through the
   * `stable-<minor>` channel; nothing here installs it.
   */
  fix?: { minor: string };
};

/**
 * kubectl is supported within **one minor version** of kube-apiserver, either direction. That is
 * the whole rule, and this function is the only place it is written down.
 *
 * `undefined` means one of the two strings was not a version this can read — which is reported as
 * "could not be determined" rather than guessed at, because a wrong skew verdict is worse than
 * none: it is the kind of confident wrong answer the project's anti-goals name.
 */
export function checkSkew(client: string, server: string): SkewVerdict | undefined {
  const c = minorOf(client);
  const s = minorOf(server);
  if (c === undefined || s === undefined) return undefined;
  const base = { client, server, clientMinor: name(c), serverMinor: name(s) };

  if (c.major !== s.major) {
    return {
      ...base,
      // A major difference is not a number of minors; reporting one would invent a scale.
      delta: 0,
      supported: false,
      message:
        `kubectl ${name(c)} and the server ${name(s)} are different major versions.`
        + ' kubectl is only supported within one minor version of its server, so treat anything'
        + ' this reports as unreliable.',
      fix: { minor: name(s) },
    };
  }

  const delta = c.minor - s.minor;
  if (Math.abs(delta) <= 1) {
    return {
      ...base,
      delta,
      supported: true,
      message: delta === 0
        ? `kubectl ${name(c)} and the server ${name(s)} are the same minor version.`
        : `kubectl ${name(c)} is one minor version ${delta > 0 ? 'ahead of' : 'behind'}`
          + ` the server ${name(s)}, which is within the supported range.`,
    };
  }
  const n = Math.abs(delta);
  return {
    ...base,
    delta,
    supported: false,
    message:
      `kubectl ${name(c)} is ${n} minor versions ${delta > 0 ? 'ahead of' : 'behind'} the server`
      + ` ${name(s)}. kubectl supports one minor version either way, so some commands may fail or`
      + ` behave differently than they read. Installing the latest ${name(s)} would fix it.`,
    fix: { minor: name(s) },
  };
}

/* ------------------------------------------------------------------ choosing a binary */

/** Why a choice could not be honoured. Each is something the user can act on. */
export type UnmetChoice =
  /** Pinned to a version this app has not installed. */
  | 'version-not-installed'
  /** Pinned to a path that is not among the discovered binaries. */
  | 'path-not-found'
  /** There is no kubectl on this machine at all. */
  | 'none-at-all';

/**
 * Which kubectl ran, and **why that one**. Carried on the receipt beside `provenance`, which
 * answers a different question: `provenance` is what is known about these bytes, `selection` is
 * why these bytes and not another's. Collapsing them would let a deliberate pin read the same as
 * an accident.
 */
export type BinarySelection = {
  choice: BinaryChoice;
  /** One sentence, for the receipt and for the 503 when there is nothing to run. */
  reason: string;
  /** Absent when the choice could not be honoured. */
  binary?: Binary;
  unmet?: UnmetChoice;
};

/** The newest managed install, by (major, minor, patch). Undefined when nothing is installed. */
function newestManaged(binaries: readonly Binary[]): Binary | undefined {
  const key = (b: Binary): number[] => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(b.version);
    return m === null ? [-1, -1, -1] : [Number(m[1]), Number(m[2]), Number(m[3])];
  };
  // Compared numerically per segment: a string sort puts v1.9.0 above v1.10.0, which would make
  // "latest" mean "latest until the minor rolls over".
  return binaries.filter((b) => b.managed).sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    for (let i = 0; i < 3; i++) if (x[i]! !== y[i]!) return y[i]! - x[i]!;
    return 0;
  })[0];
}

/**
 * Resolve a target's choice against what was discovered.
 *
 * The three outcomes are the design, not an implementation detail:
 *
 * - **`latest`** takes the newest managed install; with none it falls back to `pickBinary`'s
 *   bootstrap pick and the reason says so. This is what makes "new targets default to the latest
 *   release" true without downloading anything on its own.
 * - **A pin that is present** is used, and the reason names the pin.
 * - **A pin that is absent does NOT fall back.** It returns `unmet` with no binary, so the run
 *   fails with a message naming the missing version instead of quietly running something else.
 *   That is the point: a silent substitution is the behaviour the owner ruled out, and it is also
 *   the one that would make a skew warning a lie.
 */
export function resolveBinary(choice: BinaryChoice, binaries: readonly Binary[]): BinarySelection {
  if (choice.kind === 'version') {
    const hit = binaries.find((b) => b.managed && b.version === choice.version);
    return hit !== undefined
      ? { choice, binary: hit, reason: `pinned to ${choice.version} for this target` }
      : {
        choice,
        unmet: 'version-not-installed',
        reason:
          `this target is pinned to kubectl ${choice.version}, which is not installed.`
          + ' Install it, or change this target\'s kubectl. Nothing else was substituted.',
      };
  }
  if (choice.kind === 'path') {
    const hit = binaries.find((b) => b.path === choice.path);
    return hit !== undefined
      ? { choice, binary: hit, reason: `pinned to the binary at ${choice.path} for this target` }
      : {
        choice,
        unmet: 'path-not-found',
        reason:
          `this target is pinned to the binary at ${choice.path}, which was not found.`
          + ' Pick another, or put it back. Nothing else was substituted.',
      };
  }
  const managed = newestManaged(binaries);
  if (managed !== undefined) {
    return {
      choice,
      binary: managed,
      reason: `set to latest: the newest kubectl this app has installed (${managed.version})`,
    };
  }
  const bootstrap = pickBinary(binaries);
  if (bootstrap === undefined) {
    return {
      choice,
      unmet: 'none-at-all',
      reason: 'no kubectl was found on your PATH and none has been installed yet',
    };
  }
  return {
    choice,
    binary: bootstrap,
    reason:
      'set to latest, but nothing has been installed yet, so the kubectl already on this machine'
      + ` was used (${bootstrap.version} at ${bootstrap.path})`,
  };
}
