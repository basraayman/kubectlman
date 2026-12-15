import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { stringify } from 'yaml';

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

export type Binary = {
  path: string;
  version: string;
  managed: boolean;
  /**
   * Hex SHA-256 recorded when we installed and verified the binary. Absent for
   * binaries discovered on PATH, which we never verified.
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
};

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
  if (opts.configured && opts.configured.length > 0) {
    return { path: [...opts.configured], source: 'configured' };
  }
  const platform = opts.platform ?? process.platform;
  const delimiter = platform === 'win32' ? ';' : ':';
  const inherited = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  if (platform !== 'win32' && isSystemDefaultPath(inherited, platform)) {
    let outcome: LoginShellOutcome;
    try {
      outcome = await (opts.loginShell ?? defaultLoginShell)();
    } catch {
      outcome = { failure: 'error' };
    }
    if (outcome && 'path' in outcome) {
      return { path: outcome.path.split(':').filter(Boolean), source: 'login-shell', shell: outcome.shell };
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
 * Write the kuberc that governs credential plugins. With nothing allowed the
 * policy is DenyAll: kubectl rejects `Allowlist` with no list as a startup
 * error, so that combination is never written. Allowlist items match on
 * `command` only; callers pass absolute resolved paths.
 */
export async function managedKuberc(dir: string, allowedCommands: string[]): Promise<string> {
  const doc: Record<string, unknown> = {
    apiVersion: 'kubectl.config.k8s.io/v1beta1',
    kind: 'Preference',
    credentialPluginPolicy: allowedCommands.length === 0 ? 'DenyAll' : 'Allowlist',
  };
  if (allowedCommands.length > 0) {
    doc.credentialPluginAllowlist = allowedCommands.map((command) => ({ command }));
  }
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'kuberc');
  await fs.writeFile(file, stringify(doc), { mode: 0o600 });
  return file;
}

const exeName = (platform: NodeJS.Platform) => (platform === 'win32' ? 'kubectl.exe' : 'kubectl');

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

/**
 * Find kubectl binaries: every absolute PATH entry (walked here, never left to
 * the OS to search, which on Windows includes the current directory) plus
 * managed downloads at `<cacheDir>/<version>/kubectl`.
 */
export async function discoverBinaries(
  resolved: ResolvedPath,
  cacheDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<Binary[]> {
  const name = exeName(platform);
  const candidates: { path: string; managed: boolean }[] = [];
  const seen = new Set<string>();
  const add = (p: string, managed: boolean) => {
    if (seen.has(p)) return;
    seen.add(p);
    candidates.push({ path: p, managed });
  };

  for (const entry of resolved.path) {
    if (!path.isAbsolute(entry)) continue;
    const candidate = path.join(entry, name);
    if (await isFile(candidate)) add(candidate, false);
  }
  let versions: string[] = [];
  try {
    versions = (await fs.readdir(cacheDir)).sort();
  } catch { /* no cache yet */ }
  for (const v of versions) {
    const candidate = path.join(cacheDir, v, name);
    if (await isFile(candidate)) add(candidate, true);
  }

  const results = await Promise.all(
    candidates.map(async (c) => {
      const version = await clientVersion(c.path, platform);
      return version ? { path: c.path, version, managed: c.managed } : undefined;
    }),
  );
  return results.filter((b): b is Binary => b !== undefined);
}
