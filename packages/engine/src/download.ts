import { constants as fsc } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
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

/** Real kubectl is ~60 MB; this leaves ~2x headroom while bounding memory and disk. */
export const MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024;
const MAX_SMALL_BYTES = 4096;
export const SMALL_TIMEOUT_MS = 30_000;
export const BLOB_TIMEOUT_MS = 10 * 60_000;

const RELEASE_BASE = 'https://dl.k8s.io/release';

/** dl.k8s.io redirects to its CDN (cdn.dl.k8s.io); nothing else is trusted. */
function assertTrustedUrl(url: string): void {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error(`refusing untrusted download URL: ${url}`); }
  if (u.protocol !== 'https:' || (u.hostname !== 'dl.k8s.io' && !u.hostname.endsWith('.dl.k8s.io'))) {
    throw new Error(`refusing untrusted download URL: ${u.protocol}//${u.hostname}`);
  }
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

async function get(fetchLike: FetchLike, url: string, { maxBytes = MAX_SMALL_BYTES, timeoutMs = SMALL_TIMEOUT_MS }: Limits = {}): Promise<Buffer> {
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
    return await Promise.race([timeout, read(fetchLike, url, maxBytes, ac.signal)]);
  } finally {
    clearTimeout(timer);
  }
}

async function read(fetchLike: FetchLike, url: string, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const res = await fetchLike(url, { signal });
  if (!res.ok) {
    await res.cancel?.().catch(() => {});
    throw new Error(`download failed (${res.status}): ${url}`);
  }
  try {
    if (res.url !== undefined) assertTrustedUrl(res.url);
  } catch (e) {
    await res.cancel?.().catch(() => {});
    throw e;
  }
  const tooBig = () => new Error(`download exceeds ${maxBytes} bytes, aborted: ${url}`);
  if (!res.stream) {
    const all = await res.bytes();
    if (all.length > maxBytes) throw tooBig();
    return all;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res.stream()) {
    total += chunk.length;
    if (total > maxBytes) throw tooBig(); // leaving the loop cancels the stream
    chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }
  return Buffer.concat(chunks);
}

export async function listReleases(
  fetchLike: FetchLike,
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): Promise<{ stable: string; hostOs: string; hostArch: string }> {
  const hostOs = OS_NAMES[platform];
  const hostArch = ARCH_NAMES[arch];
  if (!hostOs || !hostArch) throw new Error(`no kubectl release for ${platform}/${arch}`);
  const stable = (await get(fetchLike, `${RELEASE_BASE}/stable.txt`)).toString('utf8').trim();
  if (!/^v\d+\.\d+\.\d+$/.test(stable)) throw new Error('stable channel returned an unexpected version');
  return { stable, hostOs, hostArch };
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
  const result = await v.verify(blob, { sha256 });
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
    throw new Error(`signature verification failed for kubectl ${version}; not installing`);
  }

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
      schema: 1, version, sha256, signature: result.signature, installedAt: new Date().toISOString(),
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
  return { path: dest, version, managed: true, sha256, signature: result.signature };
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
