/**
 * Which credential plugins the user has granted, and how a kubeconfig's `exec.command` becomes
 * the absolute path a grant is about.
 *
 * ## What kubectl's allowlist actually matches, measured against v1.36.1
 *
 * This was the open question the feature rested on, and the answer is neither of the two obvious
 * ones. kubectl resolves **both** sides -- the kubeconfig's `exec.command` and the allowlist
 * entry's `command` -- through `exec.LookPath` when they are not absolute, and then compares the
 * results as **exact strings**. Measured, with a stand-in plugin:
 *
 *   kubeconfig `command`      allowlist `command`                 plugin ran
 *   ----------------------    --------------------------------   ----------
 *   /e/bin/km-standin         /e/bin/km-standin                   yes
 *   /e/bin/km-standin         km-standin  (PATH has /e/bin)       yes
 *   km-standin                /e/bin/km-standin                   yes
 *   /e/other/km-standin       /e/bin/km-standin                   NO    (same basename)
 *   /e/other/km-standin       km-standin  (PATH has /e/bin)       NO
 *   /e/linkdir/km-link        /e/real/km-real  (its symlink target) NO
 *   /e/bin/km-standin         /e/bin  ..  /e/bin/*  ..  km-stand*  NO    (no prefix, no glob)
 *
 * Three consequences shape everything here:
 *
 *  1. **A grant is an absolute path.** Granting a bare name would hand the decision to PATH, which
 *     can change between granting and running; the grant would then name a binary nobody chose.
 *     So `isGrantableCommand` requires an absolute path, and discovery resolves bare names itself
 *     so the user is shown the exact file before granting it.
 *  2. **Resolution must use the PATH the child will get.** It is `resolved.path`, the same list
 *     `discoverBinaries` walks -- which is why npm's injected `node_modules/.bin` entries are
 *     dropped there and not in `childEnv`.
 *  3. **Symlinks are not dereferenced,** by either side. A grant for a symlink's target does not
 *     cover the symlink, and vice versa, so neither is resolved here either.
 *
 * `args` and `env` on an allowlist entry are parsed and **ignored**: an entry naming deliberately
 * wrong args still ran the plugin. The design's "command only" assumption is now measured rather
 * than assumed, and it means a grant covers the binary whatever arguments the kubeconfig gives it.
 *
 * ## Why an invalid entry is a hazard and not an inconvenience
 *
 * An allowlist entry that is not `filepath.Clean`-stable makes kubectl fail at **startup**:
 *
 *     error occurred while applying preferences non-normalized file path: "X" vs "Y"
 *
 * exit 1, on *every* invocation carrying that kuberc -- `kubectl version --client` included, and a
 * run whose target needs no credential plugin at all. An empty entry does the same
 * (`misconfigured credential plugin allowlist: empty allowlist entry #1`). So one bad line in this
 * file would stop the whole app, which is why `isGrantableCommand` guards both the write and the
 * read: a hand-edited file loses the bad entry instead of taking everything down with it.
 */

import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

/** One granted credential plugin. `grantedAt` is informational; nothing branches on it. */
export type PluginGrant = { command: string; grantedAt: string };

export type DroppedGrant = { command: string; reason: 'not-grantable' };

export type PluginGrants = {
  /** Absolute, normalised, sorted, duplicate-free. Safe to write straight into a kuberc. */
  granted: string[];
  /** Entries the file carried that must not reach kubectl. Reported so a UI can say why. */
  dropped: DroppedGrant[];
};

/** Beside `token` and `port`, with the same 0600 and the same per-user directory. */
export const pluginGrantsPath = (dir: string): string => path.join(dir, 'credential-plugins.json');

/** A grant list is small by construction; a large file at this path is not one. */
const MAX_BYTES = 256 * 1024;

/**
 * Whether a command may be written into the allowlist: absolute, and byte-for-byte what the
 * platform's path normaliser produces. Both halves are load-bearing — see the header. A bare name
 * is refused on purpose: PATH, not the grant, would decide what runs.
 */
export function isGrantableCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (command === '' || /[\0\n\r]/.test(command)) return false;
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (!p.isAbsolute(command)) return false;
  // `resolve` of an already-absolute path is `Clean`: it collapses `.`, `..`, doubled and
  // trailing separators, and on Windows rewrites `/` to `\` exactly as Go's filepath.Clean does.
  return p.resolve(command) === command;
}

/** Why a kubeconfig's `exec.command` could not be turned into the path a grant would name. */
export type UnresolvedPlugin = 'relative' | 'not-on-path';
export type ResolvedPlugin = { command: string } | { unresolved: UnresolvedPlugin };

const isExecutable = (p: string): boolean => {
  try {
    if (!fsSync.statSync(p).isFile()) return false;
  } catch {
    return false;
  }
  if (process.platform === 'win32') return true;
  try {
    fsSync.accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * The absolute path kubectl will run for a kubeconfig's `exec.command`, resolved the way Go's
 * `exec.LookPath` resolves it: a name containing a separator is used as written, a bare name is
 * searched for along `pathEntries` and the first executable hit wins.
 *
 * A relative command is refused rather than resolved. `readTargets` already refuses such a
 * context outright, and resolving one here against this process's working directory would name a
 * different file from the one kubectl would run.
 */
export function resolvePluginCommand(
  command: string,
  pathEntries: readonly string[],
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = isExecutable,
): ResolvedPlugin {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (command === '') return { unresolved: 'not-on-path' };
  const hasSeparator = platform === 'win32' ? /[\\/]/.test(command) : command.includes('/');
  if (hasSeparator) {
    return p.isAbsolute(command) ? { command: p.resolve(command) } : { unresolved: 'relative' };
  }
  for (const entry of pathEntries) {
    // A relative PATH entry would resolve against a working directory nobody chose; kubectl's own
    // lookup would accept it, and `discoverBinaries` skips such entries for the same reason.
    if (!p.isAbsolute(entry)) continue;
    const candidate = p.resolve(p.join(entry, command));
    if (exists(candidate)) return { command: candidate };
  }
  return { unresolved: 'not-on-path' };
}

/* ------------------------------------------------------------------------------- the file */

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

async function readFile(dir: string): Promise<PluginGrant[]> {
  let text: string;
  try {
    const handle = await fs.open(pluginGrantsPath(dir), 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) return [];
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  // An unknown schema grants NOTHING. The other direction — reading a file this version does not
  // understand as if it granted something — is the one that must not be possible.
  if (!isObj(raw) || raw.schema !== 1 || !Array.isArray(raw.granted)) return [];
  const out: PluginGrant[] = [];
  for (const entry of raw.granted) {
    if (!isObj(entry) || typeof entry.command !== 'string') continue;
    out.push({
      command: entry.command,
      grantedAt: typeof entry.grantedAt === 'string' ? entry.grantedAt : '',
    });
  }
  return out;
}

/**
 * Every granted command, filtered to the ones kubectl can be given. A dropped entry is reported
 * rather than silently discarded, because the user wrote it and is owed the reason.
 */
export async function readPluginGrants(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<PluginGrants> {
  const entries = await readFile(dir);
  const granted = new Set<string>();
  const dropped: DroppedGrant[] = [];
  for (const e of entries) {
    if (isGrantableCommand(e.command, platform)) granted.add(e.command);
    else dropped.push({ command: e.command, reason: 'not-grantable' });
  }
  return { granted: [...granted].sort(), dropped };
}

async function write(dir: string, entries: readonly PluginGrant[]): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    pluginGrantsPath(dir),
    `${JSON.stringify({ schema: 1, granted: entries }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

/**
 * Grant one credential plugin, by absolute path. Throws rather than writing anything kubectl would
 * reject: a single bad entry in this file is a startup error for every kubectl invocation the app
 * makes, so this is the wrong place to be forgiving.
 */
export async function grantPlugin(
  dir: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
  now: () => string = () => new Date().toISOString(),
): Promise<void> {
  if (!isGrantableCommand(command, platform)) {
    const p = platform === 'win32' ? path.win32 : path.posix;
    throw new Error(
      command === ''
        ? 'a credential plugin grant needs a command'
        : !p.isAbsolute(command)
          ? `"${command}" is not an absolute path; a grant names one exact binary, because PATH would otherwise decide which binary runs`
          : `"${command}" is not normalised; kubectl refuses a kuberc containing it and would then fail every command. Grant "${p.resolve(command)}" instead`,
    );
  }
  const entries = (await readFile(dir)).filter((e) => e.command !== command);
  entries.push({ command, grantedAt: now() });
  entries.sort((a, b) => (a.command < b.command ? -1 : a.command > b.command ? 1 : 0));
  await write(dir, entries);
}

/** Revoke one grant. `false` means there was nothing to revoke, which is not an error. */
export async function revokePlugin(dir: string, command: string): Promise<boolean> {
  const entries = await readFile(dir);
  const kept = entries.filter((e) => e.command !== command);
  if (kept.length === entries.length) return false;
  await write(dir, kept);
  return true;
}
