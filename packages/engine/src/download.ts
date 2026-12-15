import fs from 'node:fs/promises';
import path from 'node:path';
import type { Binary } from './binaries.js';
import { parseSha256, sha256Hex, type Verifier } from './verify.js';

export type FetchLike = (url: string) => Promise<{
  ok: boolean;
  status: number;
  bytes(): Promise<Buffer>;
  /** Preferred when present: lets the size cap abort before the whole body is read. */
  stream?(): AsyncIterable<Uint8Array>;
}>;

/** Real kubectl is ~60 MB; this leaves headroom while bounding memory and disk. */
export const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const MAX_SMALL_BYTES = 4096;

const RELEASE_BASE = 'https://dl.k8s.io/release';

export const defaultFetch: FetchLike = async (url) => {
  const res = await fetch(url, { redirect: 'follow' });
  return {
    ok: res.ok,
    status: res.status,
    bytes: async () => Buffer.from(await res.arrayBuffer()),
    ...(res.body ? { stream: () => res.body as unknown as AsyncIterable<Uint8Array> } : {}),
  };
};

const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'darwin', linux: 'linux', win32: 'windows',
};
const ARCH_NAMES: Partial<Record<NodeJS.Architecture, string>> = { x64: 'amd64', arm64: 'arm64' };

async function get(fetchLike: FetchLike, url: string, maxBytes = MAX_SMALL_BYTES): Promise<Buffer> {
  const res = await fetchLike(url);
  if (!res.ok) throw new Error(`download failed (${res.status}): ${url}`);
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
    chunks.push(Buffer.from(chunk));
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
  maxBytes: number = MAX_DOWNLOAD_BYTES,
): Promise<Binary> {
  // These become URL and path segments: allowlist them, never sanitise.
  if (!/^v\d+\.\d+\.\d+$/.test(version)) throw new Error(`invalid kubectl version: ${version}`);
  if (!['darwin', 'linux', 'windows'].includes(os)) throw new Error(`invalid os: ${os}`);
  if (!['amd64', 'arm64'].includes(arch)) throw new Error(`invalid arch: ${arch}`);
  const exe = os === 'windows' ? 'kubectl.exe' : 'kubectl';
  const url = `${RELEASE_BASE}/${version}/bin/${os}/${arch}/${exe}`;

  const sha256 = parseSha256((await get(fetchLike, `${url}.sha256`)).toString('utf8'));
  // Held in memory (bounded by maxBytes) so nothing touches disk before it is verified.
  const blob = await get(fetchLike, url, maxBytes);
  const result = await v.verify(blob, { sha256 });

  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const versionDir = path.join(cacheDir, version);
  await fs.mkdir(versionDir, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(versionDir)).isDirectory()) throw new Error(`refusing to install: ${versionDir} is not a directory`);

  const dest = path.join(versionDir, exe);
  const tmp = await fs.mkdtemp(path.join(cacheDir, '.install-'));
  try {
    const staged = path.join(tmp, exe);
    await fs.writeFile(staged, blob, { mode: 0o700, flag: 'wx' });
    try {
      if ((await fs.lstat(dest)).isSymbolicLink()) throw new Error(`refusing to install over a symlink: ${dest}`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    await fs.rename(staged, dest);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
  return { path: dest, version, managed: true, sha256, signature: result.signature };
}

/** Re-hash an installed binary. Binaries we never verified (no sha256) have nothing to re-check. */
export async function assertStillVerified(binary: Binary): Promise<void> {
  if (binary.sha256 === undefined) return;
  if ((await fs.lstat(binary.path)).isSymbolicLink()) throw new Error(`digest check failed: ${binary.path} is a symlink`);
  if (sha256Hex(await fs.readFile(binary.path)) !== binary.sha256.toLowerCase()) {
    throw new Error(`digest mismatch: ${binary.path} changed since it was verified`);
  }
}
