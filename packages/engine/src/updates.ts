/**
 * Whether there is a newer kubectlman, and its installer. Asked only when somebody presses the button
 * for it, or has turned on `checkUpdates` in the preferences: it is the one request that says to
 * anybody that this app is in use. It carries no version and no identity.
 *
 * It stops at the installer. The builds are not signed, so nothing here could tell that a new version
 * is ours, and replacing the app is left to whoever opens the file.
 */

import { createHash } from 'node:crypto';
import { createReadStream, rmSync } from 'node:fs';
import fs, { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describeFetchFailure, fetchInto, SMALL_TIMEOUT_MS, type FetchLike } from './download.js';

const PROJECT = 'basraayman/kubectlman';
const RELEASES = `https://api.github.com/repos/${PROJECT}/releases?per_page=20`;

export interface Update {
  current: string;
  latest: string;
  newer: boolean;
  /** The release's page. Built here from the version, never taken from the answer. */
  url: string;
  /** For this machine. Absent when the release has none, or GitHub does not say what is in it. */
  installer?: Installer;
  /** What is new in it, point by point. Absent when the release does not start with a list. */
  changes?: Words[][];
}

/** Some words of a point, and what they are when they are not ordinary ones. */
export interface Words { text: string; as?: 'strong' | 'code' }

export interface Installer { name: string; size: number; sha256: string }

export interface Download {
  version: string;
  state: 'running' | 'ready' | 'failed';
  received: number;
  size: number;
  /** Why it failed. */
  reason?: string;
  /** Once it is ready: where it is, what to do with it, and what the button for that says. */
  file?: string;
  next?: string;
  openLabel?: string;
}

/** What is new, however much a release has to say. */
const MAX_POINTS = 5;
const MAX_POINT = 300;
/** Twice what one is now. */
const MAX_INSTALLER_BYTES = 400 * 1024 * 1024;
/** For 160 MB, a line of about 0.7 Mbit/s. */
const INSTALLER_TIMEOUT_MS = 30 * 60_000;
/** Where github.com sends a download. */
const fromGitHub = (host: string): boolean => host === 'github.com' || host.endsWith('.githubusercontent.com');

/** How the name of the installer for this machine ends, as `electron-builder.config.cjs` names them. */
export function installerFor(host: {
  platform: NodeJS.Platform; arch: string; cpu: string; appImage: boolean; has: (file: string) => boolean;
}): string | undefined {
  // An Intel build on Apple Silicon is told it runs on x64. The processor's name still says Apple.
  if (host.platform === 'darwin') return host.arch === 'arm64' || host.cpu.includes('Apple') ? 'mac-arm64.dmg' : 'mac-x64.dmg';
  if (host.platform === 'win32') return 'win-x64.exe';
  if (host.platform !== 'linux' || host.arch !== 'x64') return undefined;
  if (!host.appImage && host.has('/usr/bin/dpkg')) return 'linux-amd64.deb';
  if (!host.appImage && host.has('/usr/bin/rpm')) return 'linux-x86_64.rpm';
  return 'linux-x86_64.AppImage';
}

/** The program that opens an installer. On Windows that is Explorer, so that it outlives this app. */
export function openWith(platform: NodeJS.Platform, file: string, env: NodeJS.ProcessEnv): [string, string[]] {
  if (platform === 'darwin') return ['/usr/bin/open', [file]];
  if (platform === 'win32') return [path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'explorer.exe'), [file]];
  return ['/usr/bin/xdg-open', [path.posix.dirname(file)]];
}

/** The program that opens a web address in the browser. */
export function openLinkWith(platform: NodeJS.Platform, link: string, env: NodeJS.ProcessEnv): [string, string[]] {
  if (platform === 'darwin') return ['/usr/bin/open', [link]];
  // Not Explorer, which cuts an address at a comma, and not `start`, which gives it to a shell.
  if (platform === 'win32') return [path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', link]];
  return ['/usr/bin/xdg-open', [link]];
}

function nextStep(platform: NodeJS.Platform, file: string): { next: string; openLabel: string } {
  if (platform === 'darwin') return { next: 'Open it, quit kubectlman, and drag the new one onto Applications.', openLabel: 'Open' };
  if (platform === 'win32') return { next: 'Open it, quit kubectlman, and follow the installer.', openLabel: 'Open' };
  const install = file.endsWith('.deb') ? 'sudo apt install' : file.endsWith('.rpm') ? 'sudo dnf install' : undefined;
  return {
    next: install === undefined ? 'Use it in place of the one you start now.' : `Quit kubectlman and run: ${install} '${file}'`,
    openLabel: 'Open the folder',
  };
}

/** `packages/engine/package.json`, which is beside `src/` and `dist/` alike and is packaged. */
export async function ownVersion(): Promise<string> {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

const numbers = (version: string): number[] => version.split('.').map(Number);

function compare(a: string, b: string): number {
  const [x, y] = [numbers(a), numbers(b)];
  return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
}

/** @param suffix how the name of the installer for this machine ends: `installerFor`. */
export async function checkForUpdate(fetchLike: FetchLike, current: string, suffix: string | undefined): Promise<Update> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchLike(RELEASES, { signal: AbortSignal.timeout(SMALL_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`could not reach api.github.com: ${describeFetchFailure(e)}`);
  }
  if (!res.ok) {
    await res.cancel?.().catch(() => {});
    throw new Error(`api.github.com answered ${res.status}`);
  }
  let list: unknown;
  try {
    list = JSON.parse((await res.bytes()).toString('utf8'));
  } catch {
    throw new Error('the answer from api.github.com could not be read');
  }
  // `/releases/latest` leaves pre-releases out, and so far every release is one.
  const releases = (Array.isArray(list) ? list as { tag_name?: unknown; draft?: unknown; assets?: unknown; body?: unknown }[] : [])
    .filter((r) => r.draft !== true)
    .flatMap((r) => {
      const version = /^v(\d+\.\d+\.\d+)$/.exec(String(r.tag_name))?.[1];
      return version === undefined ? [] : [{ version, assets: r.assets, body: r.body }];
    })
    .sort((a, b) => compare(a.version, b.version));
  const newest = releases.at(-1);
  if (newest === undefined) throw new Error('api.github.com listed no releases');
  const latest = newest.version;
  const installer = suffix === undefined ? undefined : installerIn(newest.assets, `kubectlman-${latest}-${suffix}`);
  const changes = changesIn(newest.body);
  return {
    current, latest, newer: compare(latest, current) > 0,
    url: `https://github.com/${PROJECT}/releases/tag/v${latest}`,
    ...(installer !== undefined && { installer }),
    ...(changes.length > 0 && { changes }),
  };
}

/** The list a release starts with, which `scripts/release-notes.mjs` puts there. It knows `**` and backticks. */
function changesIn(body: unknown): Words[][] {
  const lines = String(body ?? '').split(/\r?\n/);
  const end = lines.findIndex((line) => !line.startsWith('- '));
  return lines.slice(0, end === -1 ? undefined : end).slice(0, MAX_POINTS).map((line) => {
    const point = line.slice(2);
    return (point.length > MAX_POINT ? `${point.slice(0, MAX_POINT)}…` : point)
      .split(/(\*\*[^*]+\*\*|`[^`]+`)/)
      .filter((part) => part !== '')
      .map((part): Words => (/^\*\*[^*]+\*\*$/.test(part) ? { text: part.slice(2, -2), as: 'strong' }
        : /^`[^`]+`$/.test(part) ? { text: part.slice(1, -1), as: 'code' } : { text: part }));
  });
}

/** The file with this name, if GitHub lists it with a believable size and a checksum. */
function installerIn(assets: unknown, name: string): Installer | undefined {
  const found = (Array.isArray(assets) ? assets as { name?: unknown; size?: unknown; digest?: unknown }[] : []).find((a) => a.name === name);
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(String(found?.digest))?.[1];
  const size = Number(found?.size);
  return sha256 !== undefined && Number.isSafeInteger(size) && size > 0 && size <= MAX_INSTALLER_BYTES ? { name, size, sha256 } : undefined;
}

export interface Updater {
  version: string;
  /** Asks GitHub. Throws with a reason. */
  check(): Promise<Update>;
  /** What the last check found, and how the download of it is going. Asks nobody. */
  status(): { update?: Update; download?: Download };
  /** Start downloading what the last check found. Throws when that is nothing. */
  download(): void;
  /** Open what was downloaded. Throws with a reason. */
  open(): Promise<void>;
}

export function createUpdater({ version, fetch, dir, suffix, platform, open }: {
  version: string;
  fetch: FetchLike;
  /** Where the installer goes. */
  dir: string;
  suffix: string | undefined;
  platform: NodeJS.Platform;
  open: (file: string) => Promise<void>;
}): Updater {
  let update: Update | undefined;
  let download: (Download & { sha256: string }) | undefined;

  return {
    version,
    check: async () => {
      update = await checkForUpdate(fetch, version, suffix);
      if (download?.state !== 'running' && download?.version !== update.latest) download = undefined;
      return update;
    },
    status: () => {
      const { sha256: _, ...shown } = download ?? { sha256: '' };
      return { ...(update && { update }), ...(download && { download: shown as Download }) };
    },
    download: () => {
      if (download?.state === 'running') return;
      if (!update?.newer || update.installer === undefined) throw new Error('there is nothing to download: look for a newer version first');
      const { name, size, sha256 } = update.installer;
      const file = path.join(dir, name);
      const now: Download & { sha256: string } = { version: update.latest, state: 'running', received: 0, size, sha256 };
      download = now;
      save(fetch, `https://github.com/${PROJECT}/releases/download/v${update.latest}/${name}`, file, { size, sha256 }, (bytes) => { now.received += bytes; })
        .then(
          () => { Object.assign(now, { state: 'ready', received: size, file, ...nextStep(platform, file) }); },
          (e: unknown) => { Object.assign(now, { state: 'failed', reason: (e as Error).message }); },
        );
    },
    open: async () => {
      if (download?.state !== 'ready') throw new Error('it has not been downloaded');
      // Anything that runs as this user can write in that folder, and some time has gone by.
      if (await sha256Of(download.file!) !== download.sha256) throw new Error(`${download.file} was changed after it was downloaded`);
      await open(download.file!);
    },
  };
}

/** The checksum of a file, or undefined when there is none. Not through a link: that names some other file. */
async function sha256Of(file: string): Promise<string | undefined> {
  const st = await fs.lstat(file).catch(() => undefined);
  if (st === undefined) return undefined;
  if (!st.isFile()) throw new Error(`${file} is not a file`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Download to `file`, which gets its name when all of it is there and is what it should be. */
async function save(fetchLike: FetchLike, url: string, file: string, { size, sha256 }: Omit<Installer, 'name'>, got: (bytes: number) => void): Promise<void> {
  if (await sha256Of(file) === sha256) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Beside where it goes, so that the rename is one step, and closed to everybody else. Always the
  // same name, so that what a crash left there goes when the next one starts.
  const tmp = path.join(path.dirname(file), '.kubectlman-update');
  const clear = (): void => rmSync(tmp, { recursive: true, force: true });
  clear();
  await fs.mkdir(tmp, { mode: 0o700 });
  process.once('exit', clear);
  try {
    const part = path.join(tmp, path.basename(file));
    const out = await fs.open(part, 'wx', 0o600);
    const hash = createHash('sha256');
    try {
      await fetchInto(fetchLike, url, async (chunk) => {
        hash.update(chunk);
        await out.appendFile(chunk);
        got(chunk.length);
      }, { maxBytes: size, timeoutMs: INSTALLER_TIMEOUT_MS, trusted: fromGitHub });
    } finally {
      await out.close();
    }
    if (hash.digest('hex') !== sha256) throw new Error('what arrived is not the file GitHub has: the checksum is different. Try again');
    // An AppImage is run as it is.
    await fs.chmod(part, file.endsWith('.AppImage') ? 0o755 : 0o644);
    await fs.rename(part, file);
  } finally {
    process.off('exit', clear);
    clear();
  }
}
