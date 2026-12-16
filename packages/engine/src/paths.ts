import os from 'node:os';
import path from 'node:path';

/**
 * Whether a path names one file wherever it is read from — what `path.isAbsolute` means on POSIX
 * and does NOT mean on Windows.
 *
 * Node calls `\\configs\\app.yaml` absolute. Windows reads it against the process's CURRENT DRIVE,
 * and Go's `filepath.IsAbs` agrees with Windows by requiring a volume name. So a rooted path with
 * no drive letter names a different file on every drive, which is the same hazard a relative path
 * carries: `D:` is as much "where the reader happens to be standing" as `.` is. A drive letter
 * followed by a separator, or a UNC share, is the only Windows spelling that pins one file.
 *
 * Two places in this engine turn on the question, and both read it from here so they cannot
 * disagree: which argv values get resolved against the caller's working directory
 * (`isRelativeFilePath` in command.ts) and which commands may be granted to kubectl's credential
 * plugin allowlist (`isGrantableCommand` in grants.ts).
 */
export function namesOneFile(
  value: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return path.posix.isAbsolute(value);
  return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/][\\/][^\\/]/.test(value);
}

/**
 * Per-user application data directory. On Windows, chmod cannot enforce
 * 0600, so the real protection for the token is its location: %LOCALAPPDATA%
 * is ACL'd to the owning user by default.
 */
export function dataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  switch (platform) {
    case 'darwin':
      return path.join(home, 'Library', 'Application Support', 'kubectlman');
    case 'win32':
      return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'kubectlman');
    default:
      return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'kubectlman');
  }
}

export function defaultTokenPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return path.join(dataDir(env, platform, home), 'token');
}

/** Run history: command output, so it lives with the token and never in a repo or collection. */
export function historyDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return path.join(dataDir(env, platform, home), 'runs');
}

/** The port the running service chose, written at launch so the CLI can find it. */
export function defaultPortPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return path.join(dataDir(env, platform, home), 'port');
}
