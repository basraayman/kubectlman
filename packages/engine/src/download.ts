import { constants as fsc } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { installRecordPath, type Binary, type InstallRecord } from './binaries.js';
import { parseSha256, sha256Hex, type VerifyResult, type Verifier } from './verify.js';

export type FetchLike = (url: string, opts?: { signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  bytes(): Promise<Buffer>;
  /** Preferred when present: lets the size cap abort before the whole body is read. */
  stream?(): AsyncIterable<Uint8Array>;
  /** Final URL after redirects. When present it is validated before the body is trusted. */
  url?: string;
  /** Discard the unread body (non-ok or refused responses). */
  cancel?(): Promise<void>;
}>;

/** Real kubectl is ~60 MB, and so is helm; this leaves ~2x headroom while bounding memory and disk. */
export const MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024;
const MAX_SMALL_BYTES = 4096;
export const SMALL_TIMEOUT_MS = 30_000;
export const BLOB_TIMEOUT_MS = 10 * 60_000;

const RELEASE_BASE = 'https://dl.k8s.io/release';

/** dl.k8s.io redirects to its CDN (cdn.dl.k8s.io); nothing else is trusted. */
const fromKubernetes = (host: string): boolean => host === 'dl.k8s.io' || host.endsWith('.dl.k8s.io');
const HELM_BASE = 'https://get.helm.sh';
const fromHelm = (host: string): boolean => host === 'get.helm.sh';

function assertTrustedUrl(url: string, trusted: (host: string) => boolean): void {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error(`refusing untrusted download URL: ${url}`); }
  if (u.protocol !== 'https:' || !trusted(u.hostname)) {
    throw new Error(`refusing untrusted download URL: ${u.protocol}//${u.hostname}`);
  }
}

/**
 * What actually went wrong, out of a `fetch` rejection.
 *
 * Node's `fetch` rejects with a bare `TypeError: fetch failed` — or, mid-body, with the even less
 * helpful `terminated` — and puts the real error in `cause`. Reported as-is, an install that could
 * not resolve DNS, could not open a socket, or hit a TLS failure all read identically and tell the
 * user nothing they can act on. This is the one place that digs the cause out, so every caller
 * gets a message naming the actual failure.
 *
 * Measured: a CDN connect timeout surfaced as `TypeError: fetch failed` with
 * `cause.code = 'UND_ERR_CONNECT_TIMEOUT'`, and the route reported the word "terminated".
 */
export function describeFetchFailure(e: unknown): string {
  const err = e as { message?: unknown; cause?: { code?: unknown; message?: unknown } } | null;
  const cause = err?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : undefined;
  const detail = typeof cause?.message === 'string' && cause.message !== ''
    ? cause.message
    : typeof err?.message === 'string' ? err.message : 'unknown error';
  // The code first: it is the part that distinguishes DNS from TLS from a refused connection.
  return code === undefined ? detail : `${code}: ${detail}`;
}

export const defaultFetch: FetchLike = async (url, opts) => {
  const res = await fetch(url, { redirect: 'follow', ...(opts?.signal ? { signal: opts.signal } : {}) });
  return {
    ok: res.ok,
    status: res.status,
    url: res.url,
    bytes: async () => Buffer.from(await res.arrayBuffer()),
    cancel: async () => { await res.body?.cancel(); },
    ...(res.body ? { stream: () => res.body as unknown as AsyncIterable<Uint8Array> } : {}),
  };
};

const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'darwin', linux: 'linux', win32: 'windows',
};
const ARCH_NAMES: Partial<Record<NodeJS.Architecture, string>> = { x64: 'amd64', arm64: 'arm64' };

type Limits = { maxBytes?: number; timeoutMs?: number };

async function get(
  fetchLike: FetchLike, url: string, { maxBytes = MAX_SMALL_BYTES, timeoutMs = SMALL_TIMEOUT_MS }: Limits = {}, trusted = fromKubernetes,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await fetchInto(fetchLike, url, (chunk) => { chunks.push(chunk); }, { maxBytes, timeoutMs, trusted });
  return Buffer.concat(chunks);
}

/** Hand each piece of a download to `take`, in order, waiting for it. Throws with a reason. */
export async function fetchInto(
  fetchLike: FetchLike,
  url: string,
  take: (chunk: Buffer) => void | Promise<void>,
  { maxBytes, timeoutMs, trusted }: Required<Limits> & { trusted: (host: string) => boolean },
): Promise<void> {
  const ac = new AbortController();
  let timer!: NodeJS.Timeout;
  // Races the whole request so a stalled origin is an error even if the fetch ignores the signal.
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new Error(`download timed out after ${timeoutMs} ms: ${url}`));
    }, timeoutMs);
  });
  timeout.catch(() => {});
  try {
    await Promise.race([timeout, read(fetchLike, url, take, maxBytes, trusted, ac.signal)]);
  } finally {
    clearTimeout(timer);
  }
}

async function read(
  fetchLike: FetchLike, url: string, take: (chunk: Buffer) => void | Promise<void>,
  maxBytes: number, trusted: (host: string) => boolean, signal: AbortSignal,
): Promise<void> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchLike(url, { signal });
  } catch (e) {
    // The HOST, not the whole URL: it is the part a user can check, and a release URL carries
    // nothing secret either way. Wrapped here rather than in `defaultFetch` so that every
    // implementation of `FetchLike` reports a reachability failure the same way.
    throw new Error(`could not reach ${new URL(url).host}: ${describeFetchFailure(e)}`);
  }
  if (!res.ok) {
    await res.cancel?.().catch(() => {});
    throw new Error(`download failed (${res.status}): ${url}`);
  }
  try {
    if (res.url !== undefined) assertTrustedUrl(res.url, trusted);
  } catch (e) {
    await res.cancel?.().catch(() => {});
    throw e;
  }
  const tooBig = () => new Error(`download exceeds ${maxBytes} bytes, aborted: ${url}`);
  if (!res.stream) {
    const all = await res.bytes();
    if (all.length > maxBytes) throw tooBig();
    await take(all);
    return;
  }
  let total = 0;
  try {
    for await (const chunk of res.stream()) {
      total += chunk.length;
      if (total > maxBytes) throw tooBig(); // leaving the loop cancels the stream
      if (signal.aborted) return;
      await take(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    }
  } catch (e) {
    // The size cap is this function's own refusal and already says what it means; anything else
    // is the connection dying part-way, which `fetch` reports as the bare word `terminated`.
    if (e instanceof Error && e.message.startsWith('download exceeds')) throw e;
    throw new Error(
      `download of ${url} failed after ${total} bytes: ${describeFetchFailure(e)}`,
    );
  }
}

/** The os/arch segments of a release URL for this host, or a refusal naming the platform. */
export function hostPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): { hostOs: string; hostArch: string } {
  const hostOs = OS_NAMES[platform];
  const hostArch = ARCH_NAMES[arch];
  if (!hostOs || !hostArch) throw new Error(`no kubectl release for ${platform}/${arch}`);
  return { hostOs, hostArch };
}

export async function listReleases(
  fetchLike: FetchLike,
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): Promise<{ stable: string; hostOs: string; hostArch: string }> {
  const { hostOs, hostArch } = hostPlatform(platform, arch);
  const stable = (await get(fetchLike, `${RELEASE_BASE}/stable.txt`)).toString('utf8').trim();
  if (!/^v\d+\.\d+\.\d+$/.test(stable)) throw new Error('stable channel returned an unexpected version');
  return { stable, hostOs, hostArch };
}

/** One published minor channel: `stable-1.34.txt` answering `v1.34.13`. */
export type ReleaseChannel = { minor: string; version: string };

export type ReleaseList = {
  /** What `stable.txt` says. This is what "latest" means throughout; see below. */
  stable: string;
  hostOs: string;
  hostArch: string;
  /** The newest patch of each recent minor, newest first, `stable` included. */
  channels: ReleaseChannel[];
};

/**
 * How many minors back to offer. Kubernetes supports three at a time and kubectl is supported
 * within one minor of its server, so eight covers every cluster anyone is realistically pointing
 * this at, including the neglected ones, without turning the list into an archive.
 */
export const HISTORY_MINORS = 8;

/** Like `get`, but a 404 is "that channel is not published" rather than a failure. */
async function getOptional(fetchLike: FetchLike, url: string, limits: Limits = {}): Promise<Buffer | undefined> {
  try {
    return await get(fetchLike, url, limits);
  } catch (e) {
    if (/^download failed \(404\)/.test((e as Error).message)) return undefined;
    throw e;
  }
}

/**
 * The kubectl releases this app will offer to install: the newest patch of each of the last
 * `HISTORY_MINORS` minors, read from dl.k8s.io's own `stable-<major>.<minor>.txt` channels.
 *
 * ## Why the channels and not the GitHub API
 *
 * `assertTrustedUrl` pins every download to `dl.k8s.io`, and the obvious way to enumerate
 * releases — `api.github.com/repos/kubernetes/kubernetes/releases` — would introduce a second
 * trusted origin, a rate limit, and a JSON shape to validate, in order to learn something the
 * release server already publishes as seven bytes of text. The channels go through the same
 * `get()`, so they inherit the same host pin, the same 4 KB cap and the same timeout.
 *
 * ## "Latest" is `stable.txt`. It is NOT `latest.txt`
 *
 * Measured on 2026-12-16: `stable.txt` answered `v1.37.4` and **`latest.txt` answered
 * `v1.39.0-alpha.0`**. `latest.txt` tracks pre-releases, so treating the owner's "latest" as that
 * file would install an alpha onto a workstation — and `installRelease`'s own
 * `/^v\d+\.\d+\.\d+$/` allowlist would then refuse the very version it had been told to fetch.
 * `latest.txt` is deliberately not read anywhere in this app.
 *
 * A channel that 404s is skipped rather than failing the listing: which minors are still
 * published is the release team's business and changes without notice. A channel answering
 * something that is not a release version is skipped for the same reason it is never installed.
 */
export async function listChannels(
  fetchLike: FetchLike,
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
  limits: Limits = {},
): Promise<ReleaseList> {
  const { stable, hostOs, hostArch } = await listReleases(fetchLike, platform, arch);
  const [major, minor] = stable.slice(1).split('.').map(Number) as [number, number, number];
  const wanted: string[] = [];
  for (let m = minor; m > minor - HISTORY_MINORS && m >= 0; m--) wanted.push(`${major}.${m}`);
  const found = await Promise.all(wanted.map(async (m): Promise<ReleaseChannel | undefined> => {
    const body = await getOptional(fetchLike, `${RELEASE_BASE}/stable-${m}.txt`, limits);
    if (body === undefined) return undefined;
    const version = body.toString('utf8').trim();
    return /^v\d+\.\d+\.\d+$/.test(version) ? { minor: m, version } : undefined;
  }));
  return { stable, hostOs, hostArch, channels: found.filter((c): c is ReleaseChannel => c !== undefined) };
}

/**
 * Run at most one `work()` per key at a time; a caller arriving while one is in flight joins it
 * and gets the same result rather than starting a second.
 *
 * Installing is what this is for. Two concurrent installs of the SAME version would both stage a
 * copy and then race on the rename into the cache, and the loser's `flag: 'wx'` on the install
 * record would surface as a bewildering `EEXIST` rather than as either a success or a refusal.
 * Joining is the right semantic here and not merely the safe one: both callers want the same
 * bytes at the same path, so there is nothing to disagree about.
 *
 * Keyed, not global: installing v1.37.4 must not block installing v1.33.13, and a long download
 * holding a global lock would make the second request look hung.
 *
 * A rejection is NOT cached — the entry is cleared in `finally`, so a failed install can be
 * retried immediately. Caching it would turn one network blip into a permanent refusal.
 */
export function singleFlight<T>(): (key: string, work: () => Promise<T>) => Promise<T> {
  const inFlight = new Map<string, Promise<T>>();
  return (key, work) => {
    const running = inFlight.get(key);
    if (running !== undefined) return running;
    // Started inside the same synchronous turn as the `set`, so nothing can interleave between
    // the lookup above and the registration below.
    const p = (async () => {
      try {
        return await work();
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, p);
    return p;
  };
}

/**
 * Delete one installed release: `<cacheDir>/<version>/` and nothing else.
 *
 * The version is matched against the same allowlist `installRelease` uses, because it becomes a
 * path segment here exactly as it becomes a URL segment there — and this one deletes. Returns
 * whether there was anything to remove, so a caller can tell "gone" from "was never there"
 * without racing a stat against the removal.
 */
export async function removeRelease(version: string, cacheDir: string): Promise<boolean> {
  if (!/^v\d+\.\d+\.\d+$/.test(version)) throw new Error(`invalid kubectl version: ${version}`);
  const dir = path.join(cacheDir, version);
  // Refuse a symlinked version directory rather than following it out of the cache.
  let present: boolean;
  try {
    const st = await fs.lstat(dir);
    if (!st.isDirectory()) throw new Error(`refusing to remove: ${dir} is not a directory`);
    present = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    present = false;
  }
  if (present) await fs.rm(dir, { recursive: true, force: true });
  return present;
}

/**
 * Download, verify, then atomically move kubectl to `<cacheDir>/<version>/kubectl`.
 * Everything fetched is untrusted until the verifier accepts it; it is staged in
 * a private temp directory inside cacheDir (same filesystem, so rename is atomic).
 */
export async function installRelease(
  version: string,
  os: string,
  arch: string,
  cacheDir: string,
  v: Verifier,
  fetchLike: FetchLike = defaultFetch,
  limits: Limits = {},
): Promise<Binary> {
  // These become URL and path segments: allowlist them, never sanitise.
  if (!/^v\d+\.\d+\.\d+$/.test(version)) throw new Error(`invalid kubectl version: ${version}`);
  if (!['darwin', 'linux', 'windows'].includes(os)) throw new Error(`invalid os: ${os}`);
  if (!['amd64', 'arm64'].includes(arch)) throw new Error(`invalid arch: ${arch}`);
  const exe = os === 'windows' ? 'kubectl.exe' : 'kubectl';
  const url = `${RELEASE_BASE}/${version}/bin/${os}/${arch}/${exe}`;

  const sha256 = parseSha256((await get(fetchLike, `${url}.sha256`, limits.timeoutMs === undefined ? {} : { timeoutMs: limits.timeoutMs })).toString('utf8'));
  // Held in memory (bounded by maxBytes) so nothing touches disk before it is verified.
  const blob = await get(fetchLike, url, { maxBytes: MAX_DOWNLOAD_BYTES, timeoutMs: BLOB_TIMEOUT_MS, ...limits });
  const signature = accepted(await v.verify(blob, { sha256 }), `kubectl ${version}`);
  return place(blob, exe, { version, sha256, signature }, cacheDir);
}

/** The signature state of a download that may be installed. Throws for one that may not. */
function accepted(result: VerifyResult, what: string): VerifyResult['signature'] {
  // Policy, stated explicitly. 'unavailable' is accepted for now because no
  // signature verifier exists yet; the state is recorded on the Binary so it is
  // never mistaken for success. A new verifier must revisit this table.
  const policy: Record<VerifyResult['signature'], 'install' | 'refuse'> = {
    ok: 'install', unavailable: 'install', failed: 'refuse',
  };
  // Tested for the one value that INSTALLS, not for the one that refuses. The table is exhaustive
  // at compile time only: a signature state from outside the type reads as `undefined` here, and
  // `=== 'refuse'` would then have been false and installed it. At the supply-chain boundary the
  // default must be the refusal.
  if (policy[result.signature] !== 'install') {
    throw new Error(`signature verification failed for ${what}; not installing`);
  }
  return result.signature;
}

/** Move a verified program to `<cacheDir>/<version>/<exe>`, with the record of what it is beside it. */
async function place(
  blob: Buffer, exe: string, { version, sha256, signature }: Pick<InstallRecord, 'version' | 'sha256' | 'signature'>, cacheDir: string,
): Promise<Binary> {
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const versionDir = path.join(cacheDir, version);
  await fs.mkdir(versionDir, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(versionDir)).isDirectory()) throw new Error(`refusing to install: ${versionDir} is not a directory`);

  const dest = path.join(versionDir, exe);
  const tmp = await fs.mkdtemp(path.join(cacheDir, '.install-'));
  try {
    const staged = path.join(tmp, exe);
    await fs.writeFile(staged, blob, { mode: 0o700, flag: 'wx' });
    // The install record, written beside the binary: the ONLY thing that carries this digest past
    // the end of this process. `discoverBinaries` reads it back and re-checks it against the file;
    // without it a cached binary is discovered with no digest at all, and the re-verification
    // before exec — which must fail closed — then refuses every run.
    const record: InstallRecord = {
      schema: 1, version, sha256, signature, installedAt: new Date().toISOString(),
    };
    const stagedRecord = path.join(tmp, `${exe}.install.json`);
    await fs.writeFile(stagedRecord, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    try {
      if ((await fs.lstat(dest)).isSymbolicLink()) throw new Error(`refusing to install over a symlink: ${dest}`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    await fs.rename(staged, dest);
    // After the binary, deliberately. If this rename fails the install throws, and what is left
    // behind is a binary with no record: discovery then calls it unverifiable, which is the safe
    // direction. The other order would leave a record vouching for a file that is not there.
    await fs.rename(stagedRecord, installRecordPath(dest));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
  return { path: dest, version, managed: true, sha256, signature };
}

/** The bytes of one ordinary file in a tar, or undefined. */
function fileInTar(tar: Buffer, wanted: string): Buffer | undefined {
  const text = (from: number, length: number): string => tar.toString('latin1', from, from + length).split('\0')[0]!;
  for (let at = 0; at + 512 <= tar.length;) {
    const size = Number.parseInt(text(at + 124, 12), 8) || 0;
    if (text(at, 100) === wanted && ['0', ''].includes(text(at + 156, 1))) return tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

/**
 * The newest Helm 4, for all clusters. It comes as an archive with a digest of its own, which is what
 * is verified. The digest that is kept is the one of the program in it, to check that before it runs.
 */
export async function installHelm(os: string, arch: string, dir: string, v: Verifier, fetchLike: FetchLike = defaultFetch): Promise<Binary> {
  const version = (await get(fetchLike, `${HELM_BASE}/helm4-latest-version`, {}, fromHelm)).toString('utf8').trim();
  if (!/^v4\.\d+\.\d+$/.test(version)) throw new Error(`unexpected version from get.helm.sh: ${version.slice(0, 40)}`);
  const url = `${HELM_BASE}/helm-${version}-${os}-${arch}.tar.gz`;
  const digest = parseSha256((await get(fetchLike, `${url}.sha256sum`, {}, fromHelm)).toString('utf8'));
  const archive = await get(fetchLike, url, { maxBytes: MAX_DOWNLOAD_BYTES, timeoutMs: BLOB_TIMEOUT_MS }, fromHelm);
  const signature = accepted(await v.verify(archive, { sha256: digest }), `helm ${version}`);
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: 4 * MAX_DOWNLOAD_BYTES });
  } catch (e) {
    throw new Error(`helm ${version} could not be unpacked: ${(e as Error).message}`);
  }
  const exe = os === 'windows' ? 'helm.exe' : 'helm';
  const program = fileInTar(tar, `${os}-${arch}/${exe}`);
  if (program === undefined) throw new Error(`the download of helm ${version} has no helm in it`);
  const installed = await place(program, exe, { version, sha256: sha256Hex(program), signature }, dir);
  for (const old of await fs.readdir(dir)) if (/^v4\./.test(old) && old !== version) await fs.rm(path.join(dir, old), { recursive: true, force: true });
  return installed;
}

/**
 * Re-hash an installed binary, immediately before it is executed. Binaries we never verified
 * (no sha256) have nothing to re-check.
 *
 * The file is opened ONCE and both the type check and the read come off that handle: an lstat
 * followed by a separate read is a window in which the path can be repointed between the two, so
 * the bytes hashed would not be the bytes stat'ed. `O_NOFOLLOW` refuses a symlink at the path
 * itself (POSIX only; on Windows it is not defined, and the stat below still rejects anything
 * that is not a regular file). The remaining window — between this read and the exec, which
 * resolves the path again — cannot be closed without exec'ing the handle, which Node cannot do.
 */
export async function assertStillVerified(binary: Binary): Promise<void> {
  // A PATH binary was never verified by us: nothing to re-check. A managed one
  // must carry its digest; losing it must fail closed, not pass.
  //
  // A cached binary whose install record is gone (`unverifiable`) arrives here as NOT managed, so
  // it returns early like a PATH find. That is deliberate: it was never verified either, the
  // receipt says so, and `pickBinary` never prefers it. Throwing instead would mean a user whose
  // only kubectl is in the cache could not run anything at all — which is the failure this whole
  // record exists to end, not one to re-create one layer down.
  if (!binary.managed) return;
  if (!binary.sha256) throw new Error(`digest missing for managed binary ${binary.path}; cannot re-verify`);
  const nofollow = fsc.O_NOFOLLOW ?? 0;
  let handle: FileHandle;
  try {
    handle = await fs.open(binary.path, fsc.O_RDONLY | nofollow);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EMLINK') throw new Error(`digest check failed: ${binary.path} is a symlink`);
    throw new Error(`digest check failed: ${binary.path} could not be opened (${code ?? 'unknown'})`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`digest check failed: ${binary.path} is not a regular file`);
    if (sha256Hex(await handle.readFile()) !== binary.sha256.toLowerCase()) {
      throw new Error(`digest mismatch: ${binary.path} changed since it was verified`);
    }
  } finally {
    await handle.close();
  }
}
