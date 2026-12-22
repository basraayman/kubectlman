import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where the served page's files are, for a module sitting at `moduleUrl`.
 *
 * Two layouts have to work and they differ by exactly one directory level:
 *
 * - `npm start` runs `src/service.ts`, whose page is one level up at `packages/engine/public/`.
 * - `node dist/main.js` runs `dist/service.js`, and the build copies the page in beside it, so
 *   there the page is at `dist/public/`.
 *
 * The NEARER candidate wins. That ordering is the point and not an accident: if `../public/` were
 * tried first, a built tree sitting in a checkout would serve whatever the working copy's
 * `public/` currently holds, so `node dist/main.js` would not be reproducible from its own
 * directory — which is the one property building it was for. Preferring `./public/` means a
 * shipped `dist/` serves the page it was built with, and a source tree (which has no
 * `src/public/`) falls through to the only one it has.
 *
 * `exists` is a parameter so both branches are testable without a built tree on disk; nothing in
 * the product passes it.
 */
export function resolvePublicDir(
  moduleUrl: string,
  exists: (dir: string) => boolean = (dir) => fs.existsSync(dir),
): string {
  const here = path.dirname(fileURLToPath(moduleUrl));
  const candidates = [path.join(here, 'public'), path.join(here, '..', 'public')];
  // Neither present is a broken install. Name the repository layout in the ENOENT that follows,
  // since that is the one a reader can go and look at.
  return candidates.find(exists) ?? candidates[1]!;
}

/**
 * Whether a path names one file wherever it is read from — what `path.isAbsolute` means on POSIX
 * and does NOT mean on Windows.
 *
 * Node calls `\configs\app.yaml` absolute. Windows reads it against the process's CURRENT DRIVE,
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
 *
 * `KUBECTLMAN_DATA` moves the whole directory, on every platform. The platform defaults below are
 * each that platform's own convention, so honouring `XDG_DATA_HOME` on macOS would be wrong; what
 * was missing was any knob at all there. Without one, a second engine overwrites the first's
 * `port` and `token`, and since those two files are how the CLI and the desktop app FIND a running
 * engine, the first instance keeps running and holding its port while nothing can reach it.
 *
 * A relative value throws rather than falling back. The caller asked for a different directory, and
 * quietly writing the launch token and the credential-plugin grants into the one they were trying
 * to stay out of is the outcome the override exists to prevent.
 */
export function dataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  const override = env.KUBECTLMAN_DATA?.trim();
  if (override) {
    if (!namesOneFile(override, platform)) {
      throw new Error(
        `KUBECTLMAN_DATA must be an absolute path naming one directory, not ${JSON.stringify(override)}. ` +
          (platform === 'win32'
            ? 'On Windows that means a drive letter or a UNC share: a rooted path with no drive is read against the current drive.'
            : 'It must start with a separator.'),
      );
    }
    return override;
  }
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

/**
 * Collections: the user's own work, as files meant to be read, diffed and committed.
 *
 * Under `dataDir()` and beside `runs/` rather than inside it. Beside, because a receipt carries
 * cluster output and a collection is made to be shared, so `git init` here picks up collections
 * and nothing else. Under, because `KUBECTLMAN_DATA` is documented as moving all of it, and a
 * second location that the override did not move would make that sentence false.
 */
export function collectionsDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return path.join(dataDir(env, platform, home), 'collections');
}

/**
 * Environments: named sets of variable values.
 *
 * NOT in the collection directory, and that is the point. A collection is the thing a person
 * commits and sends to somebody; a variable value is the one place in this feature where a person
 * will paste a token however often they are told not to. Keeping them apart means sharing a
 * collection cannot carry the values with it.
 */
export function environmentsDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return path.join(dataDir(env, platform, home), 'environments');
}

/** The port the running service chose, written at launch so the CLI can find it. */
export function defaultPortPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return path.join(dataDir(env, platform, home), 'port');
}

/**
 * Write a small file whole: to a temporary one beside it, then renamed over it, so a crash in the
 * middle leaves the previous file and not half of the new one. Only the user can read it.
 */
export async function replaceFile(file: string, text: string): Promise<void> {
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.promises.writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
}
