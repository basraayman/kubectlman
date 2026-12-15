import os from 'node:os';
import path from 'node:path';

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
