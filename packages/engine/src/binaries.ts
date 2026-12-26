import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { stringify } from 'yaml';
import { replaceFile } from './paths.js';
import { sha256File } from './verify.js';

const execFileP = promisify(execFile);

export type ResolvedPath = {
  path: string[];
  source: 'process' | 'login-shell' | 'configured';
  /** The login shell that supplied the PATH, when source is 'login-shell'. */
  shell?: string;
  /**
   * Set when the inherited PATH looked like a GUI launch, recovery from the
   * login shell was attempted, and it failed; `path` is then the inherited PATH.
   * Only a category and the shell name: never the shell's output.
   */
  recoveryFailed?: { shell?: string; reason: LoginShellFailureReason };
};

/**
 * Why a binary sitting in this app's own download cache cannot be vouched for. Each of these
 * means the same thing operationally — we hold no usable record of having installed it — and the
 * distinction exists so the receipt can say which, rather than only that something is wrong.
 */
export type UnverifiableReason =
  /** No install record beside it at all: the app did not put it there, or the record was removed. */
  | 'no-install-record'
  /** A record that is missing, malformed, or describes a different version. */
  | 'install-record-unreadable'
  /** A record whose digest does not match the file beside it: the binary was replaced. */
  | 'digest-mismatch';

export type Binary = {
  path: string;
  version: string;
  /**
   * True only when this app installed the binary AND still holds the install record proving which
   * bytes it installed — so `assertStillVerified` has something to re-hash against. A binary in
   * the cache whose record is gone is NOT managed: see `unverifiable`.
   */
  managed: boolean;
  /**
   * Hex SHA-256 recorded when we installed and verified the binary, read back from the install
   * record and re-checked against the file at discovery. Absent for binaries discovered on PATH,
   * which we never verified.
   */
  sha256?: string;
  /**
   * Signature state recorded at install time. 'unavailable' means only the
   * checksum was verified: it comes from the same origin as the binary, so it
   * detects corruption but not a compromised origin. Absent for PATH binaries.
   * Anything that displays a managed binary must not present 'unavailable' as
   * full verification.
   */
  signature?: 'ok' | 'unavailable' | 'failed';
  /**
   * Set when the binary was found in the download cache but carries no usable install record.
   * Such a binary is neither managed nor a PATH find: it is runnable, because refusing it would
   * leave a user whose only kubectl is in the cache with no way to run anything, but it is never
   * PREFERRED (see `pickBinary`) and the receipt says plainly that nothing about it was verified.
   */
  unverifiable?: UnverifiableReason;
};

/**
 * Which of the discovered binaries a run should use. Prefer one this app installed and verified
 * over one found on PATH: a managed binary is re-hashed against its recorded digest immediately
 * before every exec, and a PATH binary carries no digest at all. The receipt says which, every
 * time, so the choice is visible rather than assumed.
 *
 * The middle rung is the one that matters. A binary sitting in the download cache with no usable
 * install record is NOT managed and must not be promoted as if it were: it ranks BELOW a PATH
 * binary, because the user chose what is on their PATH and nobody chose this. It is still
 * returned when it is the only candidate — refusing it there would leave a user whose only
 * kubectl is in the cache unable to run anything, which is the failure the install record exists
 * to end. The order is written out rather than left to the order `discoverBinaries` returns.
 */
export function pickBinary(binaries: readonly Binary[]): Binary | undefined {
  return binaries.find((b) => b.managed)
    ?? binaries.find((b) => b.unverifiable === undefined)
    ?? binaries[0];
}

export type LoginShellResult = { shell: string; path: string };
export type LoginShellFailureReason = 'timeout' | 'error' | 'empty' | 'unavailable';
export type LoginShellFailure = { shell?: string; failure: LoginShellFailureReason };
export type LoginShellOutcome = LoginShellResult | LoginShellFailure | undefined;

const POSIX_SYSTEM_DEFAULTS = new Set([
  '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin', '/usr/local/sbin',
]);

const trimTrailingSlashes = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p);

/**
 * True when the PATH holds nothing beyond the platform's system defaults, which
 * means the process was almost certainly launched by a GUI (Dock, launchd, a
 * desktop file) rather than a shell, so the user's real PATH is not in it.
 * Windows has no login-shell concept, so it is never "default-only".
 */
export function isSystemDefaultPath(
  entries: string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') return false;
  return entries.every((e) => POSIX_SYSTEM_DEFAULTS.has(trimTrailingSlashes(e)));
}

/**
 * Directories npm puts on PATH for a script it runs, which must not be on the PATH a credential
 * plugin is resolved against.
 *
 * `npm start` prepends one `node_modules/.bin` per directory from the package up to the
 * filesystem root — measured on this repository, six entries:
 *
 *     <repo>/node_modules/.bin   /Users/<me>/git/node_modules/.bin   /Users/<me>/node_modules/.bin
 *     /Users/node_modules/.bin   /node_modules/.bin                  .../@npmcli/run-script/lib/node-gyp-bin
 *
 * Only the first of those exists. The rest are paths **any process running as the user can
 * create**, sitting AHEAD of `/opt/homebrew/bin` — so once a credential plugin is allowed to run,
 * `/Users/<me>/node_modules/.bin/aws` is what `command: aws` resolves to. The first is no better:
 * any dependency that ships a bin named `aws`, `kubelogin` or `gke-gcloud-auth-plugin` becomes
 * the credential helper, and a transitive dependency is nobody's decision.
 *
 * This is done in `resolvePath` rather than in `childEnv` on purpose. `resolved.path` is also
 * what `discoverBinaries` walks for kubectl and what a plugin grant is resolved against, and
 * grant-time and run-time resolution MUST agree — a grant resolved against one PATH and checked
 * against another is a grant that means nothing.
 */
export function dropInjectedPathEntries(
  entries: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  // Windows accepts both separators in a PATH entry, and npm writes `\` there.
  const split = (e: string) => (platform === 'win32' ? e.split(/[\\/]+/) : e.split('/'));
  return entries.filter((entry) => {
    const parts = split(entry).filter((p) => p !== '');
    const last = parts.at(-1);
    if (last === '.bin' && parts.at(-2) === 'node_modules') return false;
    // npm's own shim directory, injected by the same mechanism.
    return !(last === 'node-gyp-bin' && parts.at(-2) === 'lib');
  });
}

const START = '__KUBECTLMAN_PATH_START__';
const END = '__KUBECTLMAN_PATH_END__';

/**
 * Ask the user's login shell for its PATH. argv array only. The bound is
 * unconditional: interactive shells ignore SIGTERM, so the child is killed with
 * SIGKILL, and an outer timer settles the result even if the child or a
 * grandchild keeps a pipe open. Shell output is parsed for the PATH between
 * markers and is never logged or placed in an error.
 */
export async function runLoginShell(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 5000,
): Promise<LoginShellOutcome> {
  const shell = env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
  if (!path.isAbsolute(shell)) return { failure: 'unavailable' };
  return new Promise<LoginShellOutcome>((resolve) => {
    let settled = false;
    const settle = (o: LoginShellOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(o);
    };
    const child = execFile(
      shell,
      ['-l', '-i', '-c', `echo ${START}; printenv PATH; echo ${END}`],
      {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        // PATH is deliberately omitted: it is the thing being recovered, and
        // the shell's profile rebuilds it. HOME/USER/SHELL let the profile load.
        env: { HOME: env.HOME, USER: env.USER, SHELL: shell, TERM: 'dumb' },
        windowsHide: true,
        maxBuffer: 1 << 20,
      },
      (err, stdout) => {
        if (err) {
          settle({ shell, failure: (err as { killed?: boolean }).killed === true ? 'timeout' : 'error' });
          return;
        }
        const m = new RegExp(`${START}\\r?\\n([^\\r\\n]*)\\r?\\n${END}`).exec(stdout);
        const p = m?.[1]?.trim();
        settle(p ? { shell, path: p } : { shell, failure: 'empty' });
      },
    );
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      settle({ shell, failure: 'timeout' });
    }, timeoutMs + 250);
    child.on('error', () => settle({ shell, failure: 'error' }));
  });
}

/** Wrap a login-shell runner so it executes at most once. */
export function cachedLoginShell(
  run: () => Promise<LoginShellOutcome>,
): () => Promise<LoginShellOutcome> {
  let pending: Promise<LoginShellOutcome> | undefined;
  return () => (pending ??= run());
}

const defaultLoginShell = cachedLoginShell(() => runLoginShell());

export async function resolvePath(
  env: NodeJS.ProcessEnv,
  opts: {
    configured?: string[];
    platform?: NodeJS.Platform;
    loginShell?: () => Promise<LoginShellOutcome>;
  } = {},
): Promise<ResolvedPath> {
  const platform = opts.platform ?? process.platform;
  // Sanitised even when the user configured it explicitly: a grant names one absolute binary, and
  // it must name the same one however the PATH was obtained.
  if (opts.configured && opts.configured.length > 0) {
    return { path: dropInjectedPathEntries(opts.configured, platform), source: 'configured' };
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  const inherited = dropInjectedPathEntries(
    (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean),
    platform,
  );
  if (platform !== 'win32' && isSystemDefaultPath(inherited, platform)) {
    let outcome: LoginShellOutcome;
    try {
      outcome = await (opts.loginShell ?? defaultLoginShell)();
    } catch {
      outcome = { failure: 'error' };
    }
    if (outcome && 'path' in outcome) {
      return {
        path: dropInjectedPathEntries(outcome.path.split(':').filter(Boolean), platform),
        source: 'login-shell',
        shell: outcome.shell,
      };
    }
    const reason = outcome?.failure ?? 'unavailable';
    return {
      path: inherited,
      source: 'process',
      recoveryFailed: outcome?.shell ? { shell: outcome.shell, reason } : { reason },
    };
  }
  return { path: inherited, source: 'process' };
}

/**
 * Write the kuberc that governs credential plugins. With nothing allowed the policy is DenyAll:
 * kubectl rejects `Allowlist` with no list as a startup error, so that combination is never
 * written. Allowlist items match on `command` only — measured, not assumed: an entry carrying
 * deliberately wrong `args` still ran the plugin, so `args` and `env` here would be decoration.
 * Callers pass absolute, normalised paths; see `isGrantableCommand` for why that matters.
 *
 * ## Why the file name is derived from the contents
 *
 * This is written PER RUN, with only the plugin that run's target needs. Two runs in flight at
 * once therefore hold different policies, and with one fixed filename they would overwrite each
 * other between the write and the exec — a run could execute holding an allowlist it never asked
 * for. Naming the file after its contents removes the race rather than locking around it: the
 * same policy is always the same file, so a concurrent write is idempotent, and a different policy
 * is a different file, so nothing is clobbered. The set of files is bounded by the number of
 * distinct allowlists the user's grants can produce.
 *
 * Left alone when it is right already, and otherwise put there whole: kubectl takes an empty policy
 * file, which is what one is in the middle of being written, for one that allows everything.
 *
 * DenyAll keeps the plain `kuberc` name: it is nearly every run, and it is the name the rest of
 * the code and the documentation already use.
 */
export async function managedKuberc(dir: string, allowedCommands: string[]): Promise<string> {
  const sorted = [...new Set(allowedCommands)].sort();
  const doc: Record<string, unknown> = {
    apiVersion: 'kubectl.config.k8s.io/v1beta1',
    kind: 'Preference',
    credentialPluginPolicy: sorted.length === 0 ? 'DenyAll' : 'Allowlist',
  };
  if (sorted.length > 0) {
    doc.credentialPluginAllowlist = sorted.map((command) => ({ command }));
  }
  await fs.mkdir(dir, { recursive: true });
  const name = sorted.length === 0
    ? 'kuberc'
    // Length-prefixed, so ['a','bc'] and ['ab','c'] cannot hash alike.
    : `kuberc-${createHash('sha256')
      .update(sorted.map((c) => `${Buffer.byteLength(c, 'utf8')}:${c}`).join('\n'))
      .digest('hex').slice(0, 16)}`;
  const file = path.join(dir, name);
  const text = stringify(doc);
  if (await fs.readFile(file, 'utf8').catch(() => undefined) !== text) await replaceFile(file, text);
  return file;
}

const exeName = (platform: NodeJS.Platform) => (platform === 'win32' ? 'kubectl.exe' : 'kubectl');

/* ------------------------------------------------------------------ the install record */

/**
 * What `installRelease` wrote down beside the binary. This is the ONLY thing that carries the
 * install-time digest across a restart: the digest is produced during a download, the TOCTOU
 * re-check before every exec needs it, and nothing in between kept it. Without this file a
 * cached binary was discovered as `managed` with no digest, `assertStillVerified` refused it, and
 * every run answered 403 with no way out but deleting the cache.
 *
 * It is not a trust anchor, and must not be read as one. Anyone who can write into the cache
 * directory can write both a binary and a record that matches it; what protects the cache is that
 * it lives under the user's own data directory at mode 0700. What this file does buy, and the
 * reason the digest is CHECKED here rather than believed, is that a record cannot vouch for bytes
 * it does not describe: swap the binary and leave the record, and discovery sees the mismatch and
 * refuses to call it managed instead of promoting it over the user's own kubectl on PATH.
 */
export type InstallRecord = {
  /** Bumped if the fields change; an unknown schema is treated as unreadable. */
  schema: 1;
  /** The version this record is for, cross-checked against the cache directory it sits in. */
  version: string;
  sha256: string;
  signature: 'ok' | 'unavailable' | 'failed';
  /** Informational only; nothing branches on it. */
  installedAt: string;
};

/** A record is small by construction; a large file at this path is not one. */
const MAX_RECORD_BYTES = 4096;

export const installRecordPath = (binaryPath: string): string => `${binaryPath}.install.json`;

const SIGNATURE_STATES: ReadonlySet<string> = new Set(['ok', 'unavailable', 'failed']);

/**
 * Read and validate the install record beside a cached binary. Returns the reason it cannot be
 * used, never a partially-trusted record: every field is checked, and the digest is compared
 * against the file itself before the record is believed about anything.
 */
export async function readInstallRecord(
  binaryPath: string,
  version: string,
): Promise<{ record: InstallRecord } | { unverifiable: UnverifiableReason }> {
  let text: string;
  try {
    const handle = await fs.open(installRecordPath(binaryPath), 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return { unverifiable: 'install-record-unreadable' };
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (e) {
    return {
      unverifiable: (e as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'no-install-record'
        : 'install-record-unreadable',
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { unverifiable: 'install-record-unreadable' };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { unverifiable: 'install-record-unreadable' };
  }
  const r = raw as Record<string, unknown>;
  // The version must match the directory the record sits in, so a record cannot be copied from
  // one cached version to vouch for another.
  if (r.schema !== 1 || r.version !== version) return { unverifiable: 'install-record-unreadable' };
  if (typeof r.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.sha256)) {
    return { unverifiable: 'install-record-unreadable' };
  }
  if (typeof r.signature !== 'string' || !SIGNATURE_STATES.has(r.signature)) {
    return { unverifiable: 'install-record-unreadable' };
  }

  // Checked, not believed: a record that does not describe the file beside it vouches for nothing.
  let actual: string;
  try {
    actual = await sha256File(binaryPath);
  } catch {
    return { unverifiable: 'install-record-unreadable' };
  }
  if (actual !== r.sha256) return { unverifiable: 'digest-mismatch' };

  return {
    record: {
      schema: 1,
      version,
      sha256: r.sha256,
      signature: r.signature as InstallRecord['signature'],
      installedAt: typeof r.installedAt === 'string' ? r.installedAt : '',
    },
  };
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

async function clientVersion(binary: string, platform: NodeJS.Platform): Promise<string | undefined> {
  try {
    const { stdout } = await execFileP(
      binary,
      ['version', '--client', '-o', 'json', '--request-timeout=5s'],
      {
        timeout: 10_000,
        windowsHide: true,
        // Minimal env: no user kuberc, kubeconfig, proxy or TLS settings.
        env: platform === 'win32'
          ? { KUBERC: 'off', SystemRoot: process.env.SystemRoot }
          : { KUBERC: 'off', HOME: process.env.HOME },
      },
    );
    const v = (JSON.parse(stdout) as { clientVersion?: { gitVersion?: unknown } }).clientVersion?.gitVersion;
    return typeof v === 'string' && v ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The newest Helm this app downloaded, when it is still the one it wrote. */
export async function installedHelm(dir: string, platform: NodeJS.Platform = process.platform): Promise<Binary | undefined> {
  const versions = (await fs.readdir(dir).catch(() => [])).filter((v) => /^v4\.\d+\.\d+$/.test(v)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const version of versions) {
    const file = path.join(dir, version, platform === 'win32' ? 'helm.exe' : 'helm');
    const read = await readInstallRecord(file, version);
    if ('record' in read) return { path: file, version, managed: true, sha256: read.record.sha256, signature: read.record.signature };
  }
  return undefined;
}

/**
 * Find kubectl binaries: every absolute PATH entry (walked here, never left to
 * the OS to search, which on Windows includes the current directory) plus
 * downloads at `<cacheDir>/<version>/kubectl`.
 *
 * A cached binary is `managed` only if the install record beside it reads back cleanly AND its
 * digest still matches the file. Anything else in the cache is reported with an `unverifiable`
 * reason: still runnable, never preferred, and never described as verified. Returning it as
 * `managed` with no digest is what made every run answer 403.
 */
export async function discoverBinaries(
  resolved: ResolvedPath,
  cacheDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<Binary[]> {
  const name = exeName(platform);
  /** `cached` carries the cache directory's version, which the install record must agree with. */
  const candidates: { path: string; cached?: string }[] = [];
  const seen = new Set<string>();
  const add = (p: string, cached?: string) => {
    if (seen.has(p)) return;
    seen.add(p);
    candidates.push({ path: p, ...(cached !== undefined && { cached }) });
  };

  for (const entry of resolved.path) {
    if (!path.isAbsolute(entry)) continue;
    const candidate = path.join(entry, name);
    if (await isFile(candidate)) add(candidate);
  }
  let versions: string[] = [];
  try {
    versions = (await fs.readdir(cacheDir)).sort();
  } catch { /* no cache yet */ }
  for (const v of versions) {
    const candidate = path.join(cacheDir, v, name);
    if (await isFile(candidate)) add(candidate, v);
  }

  const results = await Promise.all(
    candidates.map(async (c): Promise<Binary | undefined> => {
      const version = await clientVersion(c.path, platform);
      if (!version) return undefined;
      if (c.cached === undefined) return { path: c.path, version, managed: false };
      const read = await readInstallRecord(c.path, c.cached);
      if ('unverifiable' in read) {
        return { path: c.path, version, managed: false, unverifiable: read.unverifiable };
      }
      return {
        path: c.path,
        version,
        managed: true,
        sha256: read.record.sha256,
        signature: read.record.signature,
      };
    }),
  );
  return results.filter((b): b is Binary => b !== undefined);
}

/** Whether kubectl would find a plugin for this word: `kubectl-<word>`, or a longer name that starts with it. */
export async function hasPlugin(word: string, dirs: readonly string[]): Promise<boolean> {
  // kubectl writes a dash in a command as an underscore in the name of the file.
  const file = `kubectl-${word.replaceAll('-', '_')}`;
  const names = await Promise.all(dirs.filter((d) => path.isAbsolute(d)).map((d) => fs.readdir(d).catch(() => [])));
  return names.flat().some((n) => n === file || n.startsWith(`${file}-`) || n.startsWith(`${file}.`));
}
