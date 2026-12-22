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
 *     so the user is shown the exact file before granting it. On Windows "absolute" means **names
 *     a volume** -- a drive letter or a UNC share -- and not merely what `path.win32.isAbsolute`
 *     accepts: see `namesOneFile` in `paths.ts`. A rooted path with no drive hands the same
 *     decision to the current drive, which changes as readily as PATH does.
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
import { namesOneFile } from './paths.js';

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
 *
 * "Absolute" is `namesOneFile` (paths.ts), not `path.win32.isAbsolute`, which accepts a rooted path
 * with no volume. Go's `filepath.IsAbs` -- the one kubectl uses -- refuses one, and Go is right
 * about why: `\usr\local\bin\aws` is read against the process's CURRENT DRIVE, so it names a
 * different binary on every drive. That is the hazard a bare name carries, with the current drive
 * in PATH's place. The case that found it was a POSIX path reaching the Windows build:
 * `/usr/local/bin/aws` was accepted as absolute and then refused one line later as "not
 * normalised", with a replacement suggested by `path.win32.resolve` -- which is not
 * `filepath.Clean`; it reads the process's own directory and drive -- so the suggestion carried
 * whatever drive the service happened to be started from.
 */
export function isGrantableCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (command === '' || /[\0\n\r]/.test(command)) return false;
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (!namesOneFile(command, platform)) return false;
  // `resolve` of a path that already names a volume is `Clean` and nothing more: it collapses
  // `.`, `..`, doubled and trailing separators, and on Windows rewrites `/` to `\` exactly as
  // Go's filepath.Clean does. It is only `Clean` because of the check above -- `resolve` of a
  // drive-less path reads the process's current directory and drive, which `Clean` never does.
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
 *
 * This asks `p.isAbsolute`, deliberately, where `isGrantableCommand` asks the narrower
 * `namesOneFile`: the two answer different questions. This one is "what will kubectl run", and
 * kubectl runs as a child of this process, so a drive-less `\usr\bin\aws` really does resolve
 * against this process's drive — `resolve` then produces the volume-rooted path the child will
 * open. Granting asks "which one file does this name", and a path whose answer depends on the
 * drive names no one file, whoever reads it.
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
        : !namesOneFile(command, platform)
          ? platform === 'win32' && path.win32.isAbsolute(command)
            ? `"${command}" is not an absolute path on Windows: it names no drive, so which binary it is depends on the drive this process is on. Grant the path with its drive letter`
            : `"${command}" is not an absolute path; a grant names one exact binary, because PATH would otherwise decide which binary runs`
          : `"${command}" is not normalised; kubectl refuses a kuberc containing it and would then fail every command. Grant "${p.resolve(command)}" instead`,
    );
  }
  const entries = (await readFile(dir)).filter((e) => e.command !== command);
  entries.push({ command, grantedAt: now() });
  entries.sort((a, b) => (a.command < b.command ? -1 : a.command > b.command ? 1 : 0));
  await write(dir, entries);
}

/* -------------------------------------------------------------- needed versus granted */

/** One credential plugin the current kubeconfig needs, and where it stands. */
export type PluginStatus = {
  /** Verbatim from the kubeconfig, so the user recognises their own file. */
  command: string;
  /** The absolute path a grant names. Absent when the command could not be resolved. */
  resolved?: string;
  /** Why it could not be resolved. A command nobody can resolve can never be granted. */
  unresolved?: UnresolvedPlugin;
  granted: boolean;
  /** Every context that needs it, in kubeconfig order. */
  contexts: string[];
  /** The helper may prompt (`interactiveMode: Always`); it cannot, run under the proxy. */
  interactive: boolean;
};

export type PluginReport = {
  plugins: PluginStatus[];
  /**
   * Granted commands no context currently needs. Still in force, so they are listed rather than
   * hidden: a grant the user cannot see is a grant they cannot revoke.
   */
  unusedGrants: string[];
};

/**
 * Join what the kubeconfig needs with what the user has granted. Grouped by the command as
 * written, because that is what the user reads in their own file; two contexts naming the same
 * bare `aws` are one decision, not two.
 */
export function pluginReport(
  needs: readonly { context: string; command: string; interactive: boolean }[],
  granted: readonly string[],
  pathEntries: readonly string[],
  platform: NodeJS.Platform = process.platform,
  exists?: (p: string) => boolean,
): PluginReport {
  const grantSet = new Set(granted);
  const used = new Set<string>();
  const byCommand = new Map<string, PluginStatus>();
  for (const need of needs) {
    let status = byCommand.get(need.command);
    if (status === undefined) {
      const r = resolvePluginCommand(need.command, pathEntries, platform, exists);
      const isGranted = 'command' in r && grantSet.has(r.command);
      if (isGranted) used.add((r as { command: string }).command);
      status = {
        command: need.command,
        ...('command' in r ? { resolved: r.command } : { unresolved: r.unresolved }),
        granted: isGranted,
        contexts: [],
        interactive: false,
      };
      byCommand.set(need.command, status);
    }
    status.contexts.push(need.context);
    // One warning for the group if ANY context asks for an interactive helper.
    if (need.interactive) status.interactive = true;
  }
  return {
    plugins: [...byCommand.values()],
    unusedGrants: granted.filter((g) => !used.has(g)),
  };
}

/**
 * What granting one plugin actually does, in the words shown at the point of granting. Written
 * here rather than in the CLI or the page so that both say the same thing, and so that every
 * sentence is one the measurements support.
 *
 * It is not reassuring on purpose. Each clause is a fact:
 *  - the binary runs as the user, because that is what an exec credential plugin is;
 *  - it is handed the kubeconfig's own `args` and `env` for that user, which the app never reads;
 *  - the allowlist matches the COMMAND ONLY -- measured: an entry with deliberately wrong args
 *    still ran the plugin -- so the grant does not pin the arguments and a later edit to them is
 *    covered by the same grant;
 *  - the grant is the exact path, so whoever can write that file inherits the grant.
 */
export function grantConsent(status: PluginStatus): string[] {
  if (status.resolved === undefined) {
    return [
      `"${status.command}" cannot be granted: ${
        status.unresolved === 'relative'
          ? 'it is a relative path, so which file it names depends on the working directory.'
          : 'no executable by that name is on the PATH this app resolved, so there is nothing to grant.'
      }`,
    ];
  }
  const where = status.contexts.length === 1
    ? `the context ${status.contexts[0]}`
    : `the contexts ${status.contexts.join(', ')}`;
  const lines = [
    `Granting this runs ${status.resolved} on this machine, as you, every time a command targets ${where}.`,
    `It is given the arguments and environment your kubeconfig sets for that user, which this app`
    + ` does not read, and whatever it returns is used to authenticate to the cluster.`,
    `kubectl's allowlist matches the binary and nothing else -- not its arguments -- so editing`
    + ` that user's exec args later needs no new grant.`,
    `Anything that can write to ${status.resolved} can therefore run as part of your cluster`
    + ` authentication. Take it back in Preferences, under Sign-in, or with:`
    + ` kubectlman plugins revoke ${status.resolved}`,
  ];
  if (status.interactive) {
    lines.push(
      `This helper declares interactiveMode: Always, meaning it expects to prompt. It runs with no`
      + ` terminal here, so if it needs to ask you something it will fail instead of asking.`,
    );
  }
  return lines;
}

/** Why a command named for granting cannot be granted. */
export type GrantRefusal = 'unknown' | 'unresolved';

/**
 * Turn the command a caller named -- as the report showed it, either verbatim from the kubeconfig
 * or already resolved -- into the absolute path to grant.
 *
 * It must be a plugin some context in the CURRENT kubeconfig needs. That is the point: the path
 * written into the allowlist is computed here from the kubeconfig and the app's own PATH, never
 * taken from the caller, so neither a typo nor a hostile local client can grant `/bin/sh`. A grant
 * for a binary nothing asks for would also be invisible in the report that is supposed to show it.
 */
export function resolveGrantRequest(
  command: string,
  report: PluginReport,
): { command: string; status: PluginStatus } | { refused: GrantRefusal } {
  const match = report.plugins.find((p) => p.command === command || p.resolved === command);
  if (match === undefined) return { refused: 'unknown' };
  if (match.resolved === undefined) return { refused: 'unresolved' };
  return { command: match.resolved, status: match };
}

/**
 * The allowlist for ONE run: the plugin that run's target needs, and only if it is granted.
 *
 * This is the whole of the least-privilege claim, so it is worth being exact about. A run against
 * docker-desktop gets `DenyAll` even when `aws` is granted, because the kuberc it is handed names
 * nothing. Returning every granted command instead would mean each run carries the union of the
 * user's decisions, and a grant made for one cluster would be live for all of them.
 *
 * Empty means `DenyAll`, which is also what a context with no `exec` user, an ungranted plugin, or
 * a command that resolves somewhere other than the grant all produce. Fail-closed in every
 * direction: the only way to a non-empty list is a needed command that resolves to a granted path.
 */
export function allowedCommandsFor(
  context: string,
  needs: readonly { context: string; command: string }[],
  granted: readonly string[],
  pathEntries: readonly string[],
  platform: NodeJS.Platform = process.platform,
  exists?: (p: string) => boolean,
): string[] {
  const out = new Set<string>();
  for (const need of needs) {
    if (need.context !== context) continue;
    const r = resolvePluginCommand(need.command, pathEntries, platform, exists);
    // Checked again rather than trusted: this is the last point before the path is written into a
    // file kubectl reads, and a non-normalised entry there stops every command the app runs.
    if ('command' in r && granted.includes(r.command) && isGrantableCommand(r.command, platform)) {
      out.add(r.command);
    }
  }
  return [...out].sort();
}

/** Revoke one grant. `false` means there was nothing to revoke, which is not an error. */
export async function revokePlugin(dir: string, command: string): Promise<boolean> {
  const entries = await readFile(dir);
  const kept = entries.filter((e) => e.command !== command);
  if (kept.length === entries.length) return false;
  await write(dir, kept);
  return true;
}
