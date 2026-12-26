import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { installedHelm, installRecordPath, readInstallRecord } from '../src/binaries.js';
import {
  assertStillVerified, describeFetchFailure, HISTORY_MINORS, hostPlatform, installHelm, installRelease, listChannels, listReleases,
  removeRelease, singleFlight, type FetchLike,
} from '../src/download.js';
import { sha256Hex, Sha256Verifier, type Verifier } from '../src/verify.js';

const BLOB = Buffer.from('#!/bin/sh\necho fake kubectl\n');
const BASE = 'https://dl.k8s.io/release';

function stubFetch(routes: Record<string, string | Buffer>): FetchLike {
  return async (url) => {
    const hit = Object.entries(routes).find(([suffix]) => url.endsWith(suffix));
    const body = hit ? Buffer.from(hit[1]) : undefined;
    return { ok: !!body, status: body ? 200 : 404, bytes: async () => body ?? Buffer.alloc(0) };
  };
}
const releaseFetch = (blob: Buffer = BLOB, digest = sha256Hex(BLOB)) =>
  stubFetch({ '.sha256': `${digest}  kubectl\n`, '/kubectl': blob, '/kubectl.exe': blob });

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kcm-dl-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

describe('installHelm', () => {
  /** One file of a tar: a block that says what it is, and its bytes in whole blocks. */
  const entry = (name: string, body: Buffer, type = '0'): Buffer => {
    const head = Buffer.alloc(512);
    head.write(name, 0);
    head.write(body.length.toString(8).padStart(11, '0'), 124);
    head.write(type, 156);
    return Buffer.concat([head, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
  };
  const HELM = Buffer.from('#!/bin/sh\necho fake helm\n'.repeat(40));
  const archive = (...entries: Buffer[]): Buffer => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
  const GOOD = archive(entry('linux-amd64/', Buffer.alloc(0), '5'), entry('linux-amd64/LICENSE', Buffer.from('words')), entry('linux-amd64/helm', HELM), entry('linux-amd64/README.md', Buffer.from('more')));
  const site = (blob: Buffer = GOOD, over: Record<string, string | Buffer> = {}): FetchLike => stubFetch({
    '/helm4-latest-version': 'v4.3.3\n', '.tar.gz.sha256sum': `${sha256Hex(GOOD)}  helm-v4.3.3-linux-amd64.tar.gz\n`, '/helm-v4.3.3-linux-amd64.tar.gz': blob, ...over,
  });
  const install = (f: FetchLike) => installHelm('linux', 'amd64', dir, new Sha256Verifier(), f);

  it('gets the newest Helm 4, checks it, and takes only the program out of it', async () => {
    const b = await install(site());
    expect(b).toEqual({ path: path.join(dir, 'v4.3.3', 'helm'), version: 'v4.3.3', managed: true, sha256: sha256Hex(HELM), signature: 'unavailable' });
    expect(await fs.readFile(b.path)).toEqual(HELM);
    expect((await fs.readdir(path.join(dir, 'v4.3.3'))).sort()).toEqual(['helm', 'helm.install.json']);
    await assertStillVerified(b);
    expect(await installedHelm(dir, 'linux')).toEqual(b);
  });

  it('installs nothing that was changed on the way, or that is no Helm', async () => {
    await expect(install(site(archive(entry('linux-amd64/helm', Buffer.from('evil')))))).rejects.toThrow(/digest/i);
    for (const [blob, why] of [[archive(entry('linux-amd64/README.md', HELM)), /no helm in it/], [archive(entry('linux-amd64/helm', HELM, '2')), /no helm in it/], [Buffer.from('not a zip'), /could not be unpacked/]] as const) {
      await expect(install(site(blob, { '.tar.gz.sha256sum': sha256Hex(blob) }))).rejects.toThrow(why);
    }
    for (const version of ['v3.19.0', 'v4.3.3-rc.1', '../v4.0.0', '<html>']) await expect(install(site(GOOD, { '/helm4-latest-version': version }))).rejects.toThrow(/unexpected version/);
    expect(await installedHelm(dir, 'linux')).toBeUndefined();
  });

  it('keeps one, the newest, and none that is not the one it wrote', async () => {
    await install(site());
    const newer = await install(site(GOOD, { '/helm4-latest-version': 'v4.10.0', '/helm-v4.10.0-linux-amd64.tar.gz': GOOD }));
    expect(newer.version).toBe('v4.10.0');
    expect(await fs.readdir(dir)).toEqual(['v4.10.0']);
    await fs.appendFile(newer.path, 'x');
    expect(await installedHelm(dir, 'linux')).toBeUndefined();
  });
});

describe('listReleases', () => {
  it('resolves the stable channel and the host os/arch', async () => {
    const r = await listReleases(stubFetch({ '/release/stable.txt': 'v1.37.4\n' }));
    expect(r.stable).toBe('v1.37.4');
    expect(r.hostOs).toBe(process.platform === 'win32' ? 'windows' : process.platform);
    expect(['amd64', 'arm64']).toContain(r.hostArch);
  });
  it('maps win32/x64 to windows/amd64', async () => {
    const r = await listReleases(stubFetch({ '/stable.txt': 'v1.2.3' }), 'win32', 'x64');
    expect([r.hostOs, r.hostArch]).toEqual(['windows', 'amd64']);
  });
  it('rejects a stable channel that is not a version', async () => {
    await expect(listReleases(stubFetch({ '/stable.txt': '<html>' }))).rejects.toThrow(/unexpected version/);
  });
  it('fails on an HTTP error', async () => {
    await expect(listReleases(stubFetch({}))).rejects.toThrow(/404/);
  });
});

describe('installRelease', () => {
  it('rejects a blob whose sha256 does not match, and installs nothing', async () => {
    const f = releaseFetch(Buffer.from('evil'));
    await expect(installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), f)).rejects.toThrow(/digest/i);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('installs atomically into a 0700 directory and records the digest', async () => {
    const b = await installRelease('v1.34.0', 'darwin', 'arm64', dir, new Sha256Verifier(), releaseFetch());
    if (process.platform !== 'win32') {
      expect((await fs.stat(path.dirname(b.path))).mode & 0o777).toBe(0o700);
    }
    expect(b.path.startsWith(dir)).toBe(true);
    expect(b.path).toBe(path.join(dir, 'v1.34.0', 'kubectl'));
    expect(b).toMatchObject({ managed: true, version: 'v1.34.0', sha256: sha256Hex(BLOB) });
    expect(await fs.readFile(b.path)).toEqual(BLOB);
    expect(await fs.readdir(dir)).toEqual(['v1.34.0']); // staging dir cleaned up
  });

  /**
   * The seam the whole-branch review found open: three tasks each did the right thing and nobody
   * carried the digest between them. This asserts the round trip end to end — install, then
   * discover, then re-verify — because every one of those three passed on its own while the chain
   * was broken.
   */
  it('writes an install record that discovery reads back as managed, so a run can re-verify it', async () => {
    const b = await installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), releaseFetch());
    const recorded: unknown = JSON.parse(await fs.readFile(installRecordPath(b.path), 'utf8'));
    expect(recorded).toMatchObject({ schema: 1, version: 'v1.34.0', sha256: b.sha256, signature: 'unavailable' });
    if (process.platform !== 'win32') {
      expect((await fs.stat(installRecordPath(b.path))).mode & 0o077).toBe(0);
    }

    // Discovery cannot run the fake blob to read a version, so the record is read directly: it is
    // the same function `discoverBinaries` calls, and the version it is asked about is the cache
    // directory's, which is where a copied record would be caught.
    const read = await readInstallRecord(b.path, 'v1.34.0');
    expect(read).toEqual({ record: expect.objectContaining({ sha256: b.sha256, signature: 'unavailable' }) });
    await expect(assertStillVerified({ ...b, sha256: b.sha256 })).resolves.toBeUndefined();

    // And the record cannot launder a different binary into managed status.
    await fs.writeFile(b.path, 'other bytes', { mode: 0o700 });
    expect(await readInstallRecord(b.path, 'v1.34.0')).toEqual({ unverifiable: 'digest-mismatch' });
  });

  it('refuses a signature state its policy table does not say to install', async () => {
    // The table is exhaustive at compile time only. A state from outside the type reads as
    // `undefined` in the table, and a check written as `=== "refuse"` would have installed it.
    const rogue: Verifier = {
      async verify() { return { digest: 'ok', signature: 'probably-fine' as 'ok' }; },
    };
    await expect(installRelease('v1.34.0', 'linux', 'amd64', dir, rogue, releaseFetch()))
      .rejects.toThrow(/signature verification failed/);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('records that the signature was not verified, so absence cannot read as success', async () => {
    const b = await installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), releaseFetch());
    expect(b.signature).toBe('unavailable');
    expect(b.signature).not.toBe('ok');
  });

  it('rejects an oversized stream and leaves nothing in the cache', async () => {
    let pulled = 0;
    const f: FetchLike = async (url) => {
      if (url.endsWith('.sha256')) {
        const d = Buffer.from(`${sha256Hex(BLOB)}\n`);
        return { ok: true, status: 200, bytes: async () => d };
      }
      return {
        ok: true, status: 200, bytes: async () => { throw new Error('must stream'); },
        stream: async function* () { for (;;) { pulled++; yield Buffer.alloc(1024); } },
      };
    };
    await expect(installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), f, { maxBytes: 10 * 1024 }))
      .rejects.toThrow(/exceeds/);
    expect(pulled).toBe(11); // aborted right after crossing the cap, not drained
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('rejects an oversized non-streaming body', async () => {
    await expect(installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), releaseFetch(), { maxBytes: 5 }))
      .rejects.toThrow(/exceeds/);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('requests the .exe on windows', async () => {
    const urls: string[] = [];
    const f: FetchLike = (u) => { urls.push(u); return releaseFetch()(u); };
    const b = await installRelease('v1.34.0', 'windows', 'amd64', dir, new Sha256Verifier(), f);
    expect(urls).toContain(`${BASE}/v1.34.0/bin/windows/amd64/kubectl.exe`);
    expect(path.basename(b.path)).toBe('kubectl.exe');
  });

  it.runIf(process.platform !== 'win32')('refuses to install over a symlink', async () => {
    const target = path.join(dir, 'victim');
    await fs.writeFile(target, 'precious');
    await fs.mkdir(path.join(dir, 'v1.34.0'));
    await fs.symlink(target, path.join(dir, 'v1.34.0', 'kubectl'));
    await expect(
      installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), releaseFetch()),
    ).rejects.toThrow(/symlink/);
    expect(await fs.readFile(target, 'utf8')).toBe('precious');
    expect((await fs.lstat(path.join(dir, 'v1.34.0', 'kubectl'))).isSymbolicLink()).toBe(true);
  });

  it.each([
    ['../evil', 'linux', 'amd64'],
    ['v1.34.0', 'linux/../x', 'amd64'],
    ['v1.34.0', 'linux', 'amd64;rm'],
  ])('rejects unsafe version/os/arch %j %j %j before any request', async (v, o, a) => {
    let called = false;
    const f: FetchLike = async () => { called = true; throw new Error('should not fetch'); };
    await expect(installRelease(v, o, a, dir, new Sha256Verifier(), f)).rejects.toThrow(/invalid/);
    expect(called).toBe(false);
  });
});

describe('installRelease policy and transport safety', () => {
  const body = (b: Buffer) => ({ ok: true, status: 200, bytes: async () => b });

  it('refuses to install when the verifier reports a failed signature', async () => {
    const failing: Verifier = { verify: async () => ({ digest: 'ok', signature: 'failed' }) };
    await expect(installRelease('v1.34.0', 'linux', 'amd64', dir, failing, releaseFetch()))
      .rejects.toThrow(/signature verification failed/);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('installs when the signature is ok', async () => {
    const ok: Verifier = { verify: async () => ({ digest: 'ok', signature: 'ok' }) };
    const b = await installRelease('v1.34.0', 'linux', 'amd64', dir, ok, releaseFetch());
    expect(b.signature).toBe('ok');
  });

  it('times out a fetch that never answers', async () => {
    const hang: FetchLike = () => new Promise(() => {});
    await expect(installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), hang, { timeoutMs: 50 }))
      .rejects.toThrow(/timed out/);
  });

  it('times out a body that stalls mid-stream and passes the abort signal to fetch', async () => {
    let signal: AbortSignal | undefined;
    const f: FetchLike = async (url, o) => {
      signal = o?.signal;
      if (url.endsWith('.sha256')) return body(Buffer.from(sha256Hex(BLOB)));
      return {
        ok: true, status: 200, bytes: async () => BLOB,
        stream: async function* () { yield BLOB.subarray(0, 3); await new Promise(() => {}); },
      };
    };
    await expect(installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), f, { timeoutMs: 50 }))
      .rejects.toThrow(/timed out/);
    expect(signal?.aborted).toBe(true);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('cancels the body of a non-ok response', async () => {
    let cancelled = false;
    const f: FetchLike = async () => ({
      ok: false, status: 503, bytes: async () => Buffer.alloc(0), cancel: async () => { cancelled = true; },
    });
    await expect(installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), f)).rejects.toThrow(/503/);
    expect(cancelled).toBe(true);
  });

  it.each([
    ['a different host', 'https://evil.example.com/kubectl'],
    ['plain http', 'http://dl.k8s.io/release/v1.34.0/bin/linux/amd64/kubectl'],
    ['a lookalike suffix', 'https://evildl.k8s.io.attacker.net/kubectl'],
  ])('refuses a redirect to %s', async (_n, finalUrl) => {
    let cancelled = false;
    const f: FetchLike = async () => ({
      ok: true, status: 200, url: finalUrl, bytes: async () => BLOB,
      cancel: async () => { cancelled = true; },
    });
    await expect(installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), f))
      .rejects.toThrow(/untrusted download URL/);
    expect(cancelled).toBe(true);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('accepts the dl.k8s.io CDN host', async () => {
    const f: FetchLike = async (url) => {
      const r = await releaseFetch()(url);
      return { ...r, url: 'https://cdn.dl.k8s.io/release/v1.34.0/bin/linux/amd64/kubectl' };
    };
    await expect(installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), f)).resolves.toBeDefined();
  });
});

describe('assertStillVerified', () => {
  it('fails closed for a managed binary that lost its digest', async () => {
    const p = path.join(dir, 'kubectl');
    await fs.writeFile(p, 'whatever');
    await expect(assertStillVerified({ path: p, version: 'v1', managed: true })).rejects.toThrow(/digest missing/);
  });
  it('passes for an untouched install', async () => {
    const b = await installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), releaseFetch());
    await expect(assertStillVerified(b)).resolves.toBeUndefined();
  });
  it('throws when the cached binary changed after install', async () => {
    const b = await installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), releaseFetch());
    await fs.writeFile(b.path, 'tampered');
    await expect(assertStillVerified(b)).rejects.toThrow(/digest/i);
  });
  it('returns without error for a PATH binary that was never verified', async () => {
    const p = path.join(dir, 'kubectl');
    await fs.writeFile(p, 'whatever');
    await expect(assertStillVerified({ path: p, version: 'v1', managed: false })).resolves.toBeUndefined();
  });

  // Symlink creation needs elevated privilege on Windows.
  it.skipIf(process.platform === 'win32')(
    'refuses a managed binary whose path became a symlink, even one pointing at the right bytes',
    async () => {
      const real = path.join(dir, 'real');
      await fs.writeFile(real, BLOB);
      const link = path.join(dir, 'kubectl');
      await fs.symlink(real, link);
      await expect(
        assertStillVerified({ path: link, version: 'v1', managed: true, sha256: sha256Hex(BLOB) }),
      ).rejects.toThrow(/symlink/);
    },
  );

  it('refuses a managed binary whose path is a directory', async () => {
    const p = path.join(dir, 'kubectl-dir');
    await fs.mkdir(p);
    await expect(
      assertStillVerified({ path: p, version: 'v1', managed: true, sha256: sha256Hex(BLOB) }),
    ).rejects.toThrow(/digest check failed/);
  });
});

describe('hostPlatform', () => {
  it('maps the three supported platforms and refuses the rest', () => {
    expect(hostPlatform('darwin', 'arm64')).toEqual({ hostOs: 'darwin', hostArch: 'arm64' });
    expect(hostPlatform('win32', 'x64')).toEqual({ hostOs: 'windows', hostArch: 'amd64' });
    expect(hostPlatform('linux', 'x64')).toEqual({ hostOs: 'linux', hostArch: 'amd64' });
    expect(() => hostPlatform('freebsd', 'x64')).toThrow(/no kubectl release for freebsd/);
    expect(() => hostPlatform('linux', 'ia32')).toThrow(/no kubectl release for linux/);
  });
});

describe('listChannels', () => {
  const channels = (extra: Record<string, string> = {}) => stubFetch({
    '/release/stable.txt': 'v1.37.4\n',
    '/release/stable-1.37.txt': 'v1.37.4\n',
    '/release/stable-1.36.txt': 'v1.36.9\n',
    '/release/stable-1.35.txt': 'v1.35.14\n',
    ...extra,
  });

  it('offers the newest patch of each published minor, newest first', async () => {
    const r = await listChannels(channels(), 'linux', 'x64');
    expect(r.channels).toEqual([
      { minor: '1.37', version: 'v1.37.4' },
      { minor: '1.36', version: 'v1.36.9' },
      { minor: '1.35', version: 'v1.35.14' },
    ]);
    expect(r.stable).toBe('v1.37.4');
    expect([r.hostOs, r.hostArch]).toEqual(['linux', 'amd64']);
  });

  it('skips a minor that is no longer published rather than failing the whole listing', async () => {
    // stable-1.36 is absent from the stub, so it 404s.
    const r = await listChannels(stubFetch({
      '/release/stable.txt': 'v1.37.4\n',
      '/release/stable-1.37.txt': 'v1.37.4\n',
      '/release/stable-1.35.txt': 'v1.35.14\n',
    }), 'linux', 'x64');
    expect(r.channels.map((c) => c.minor)).toEqual(['1.37', '1.35']);
  });

  it('skips a channel answering something that is not a release version', async () => {
    const r = await listChannels(channels({ '/release/stable-1.36.txt': 'v1.36.0-rc.1\n' }), 'linux', 'x64');
    expect(r.channels.map((c) => c.version)).toEqual(['v1.37.4', 'v1.35.14']);
  });

  it('asks for exactly HISTORY_MINORS channels and never for latest.txt', async () => {
    const asked: string[] = [];
    const spy: FetchLike = async (url) => {
      asked.push(url);
      const body = url.endsWith('/stable.txt') ? 'v1.37.4\n' : 'v1.0.0\n';
      return { ok: true, status: 200, bytes: async () => Buffer.from(body) };
    };
    await listChannels(spy, 'linux', 'x64');
    expect(asked.filter((u) => /stable-\d+\.\d+\.txt$/.test(u))).toHaveLength(HISTORY_MINORS);
    // latest.txt tracks pre-releases (measured: v1.39.0-alpha.0), so nothing here may read it.
    expect(asked.some((u) => u.includes('latest.txt'))).toBe(false);
    for (const u of asked) expect(u.startsWith('https://dl.k8s.io/release/')).toBe(true);
  });

  it('does not walk past 1.0', async () => {
    const r = await listChannels(stubFetch({ '/release/stable.txt': 'v1.2.3', '/release/stable-1.2.txt': 'v1.2.3' }), 'linux', 'x64');
    expect(r.channels).toEqual([{ minor: '1.2', version: 'v1.2.3' }]);
  });

  it('propagates a non-404 failure instead of silently offering a short list', async () => {
    const failing: FetchLike = async (url) => url.endsWith('/stable.txt')
      ? { ok: true, status: 200, bytes: async () => Buffer.from('v1.37.4') }
      : { ok: false, status: 503, bytes: async () => Buffer.alloc(0) };
    await expect(listChannels(failing, 'linux', 'x64')).rejects.toThrow(/503/);
  });
});

describe('removeRelease', () => {
  const install = () => installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), releaseFetch());

  it('removes the version directory and leaves the rest of the cache alone', async () => {
    const b = await install();
    await installRelease('v1.35.0', 'linux', 'amd64', dir, new Sha256Verifier(), releaseFetch());
    expect(await removeRelease('v1.34.0', dir)).toBe(true);
    await expect(fs.stat(path.dirname(b.path))).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual(['v1.35.0']);
  });

  it('takes the install record with it', async () => {
    const b = await install();
    await removeRelease('v1.34.0', dir);
    await expect(fs.stat(installRecordPath(b.path))).rejects.toThrow();
  });

  it('reports false for a version that was never installed', async () => {
    expect(await removeRelease('v1.34.0', dir)).toBe(false);
  });

  it('refuses a version that is not a release version, since it becomes a path segment', async () => {
    for (const bad of ['../..', 'v1.34', 'latest', '', 'v1.34.0/../..', 'v1.34.0-rc.1']) {
      await expect(removeRelease(bad, dir)).rejects.toThrow(/invalid kubectl version/);
    }
  });

  it('refuses a symlinked version directory rather than following it out of the cache', async () => {
    if (process.platform === 'win32') return;
    const outside = path.join(dir, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'keep'), 'x');
    await fs.symlink(outside, path.join(dir, 'v1.34.0'));
    await expect(removeRelease('v1.34.0', dir)).rejects.toThrow(/not a directory/);
    expect(await fs.readdir(outside)).toEqual(['keep']);
  });
});

describe('singleFlight', () => {
  it('joins a caller arriving while the same key is in flight, running the work once', async () => {
    const run = singleFlight<string>();
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const work = async () => { started++; await gate; return 'done'; };
    const a = run('v1.37.4', work);
    const b = run('v1.37.4', work);
    release();
    expect(await Promise.all([a, b])).toEqual(['done', 'done']);
    expect(started).toBe(1);
  });

  it('does not block a different key', async () => {
    const run = singleFlight<string>();
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = async () => { started++; await gate; return 'slow'; };
    const held = run('v1.37.4', slow);
    // A different version resolves while the first is still held.
    expect(await run('v1.33.13', async () => { started++; return 'fast'; })).toBe('fast');
    release();
    await held;
    expect(started).toBe(2);
  });

  it('does not cache a rejection: a failed install can be retried at once', async () => {
    const run = singleFlight<string>();
    await expect(run('v1.37.4', async () => { throw new Error('network'); })).rejects.toThrow('network');
    expect(await run('v1.37.4', async () => 'second try')).toBe('second try');
  });

  it('runs the work again once the first has settled', async () => {
    const run = singleFlight<number>();
    let n = 0;
    expect(await run('k', async () => ++n)).toBe(1);
    expect(await run('k', async () => ++n)).toBe(2);
  });

  it('serialises two real installs of the same version into one', async () => {
    const run = singleFlight<Awaited<ReturnType<typeof installRelease>>>();
    const go = () => run('v1.34.0', () => installRelease('v1.34.0', 'linux', 'amd64', dir, new Sha256Verifier(), releaseFetch()));
    const [a, b] = await Promise.all([go(), go()]);
    expect(a).toBe(b);
    expect(await fs.readdir(path.join(dir, 'v1.34.0'))).toEqual(['kubectl', 'kubectl.install.json']);
    // No staging directory survived either call.
    expect((await fs.readdir(dir)).filter((f) => f.startsWith('.install-'))).toEqual([]);
  });
});

/**
 * Node's `fetch` rejects with a bare `TypeError: fetch failed` and hides the real error in
 * `cause`; mid-body it rejects with the single word `terminated`. Both reached a user as a word
 * they could do nothing with, which is what this is for.
 */
describe('download failures say what actually went wrong', () => {
  it('names the cause code and message out of a fetch rejection', () => {
    const e = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    });
    expect(describeFetchFailure(e)).toBe('UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error');
  });

  it('falls back to the outer message when there is no cause', () => {
    expect(describeFetchFailure(new Error('terminated'))).toBe('terminated');
    expect(describeFetchFailure(undefined)).toBe('unknown error');
    expect(describeFetchFailure({ cause: {} })).toBe('unknown error');
  });

  it('names the host when the connection could not be made at all', async () => {
    const failing: FetchLike = async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND' } });
    };
    await expect(listReleases(failing)).rejects.toThrow(/dl\.k8s\.io/);
  });

  it('says how far a body got when the connection dies part-way', async () => {
    const dying: FetchLike = async () => ({
      ok: true,
      status: 200,
      url: 'https://dl.k8s.io/release/stable.txt',
      bytes: async () => Buffer.alloc(0),
      // eslint-disable-next-line require-yield
      stream: async function* () {
        yield new Uint8Array([1, 2, 3]);
        throw new Error('terminated');
      },
    });
    await expect(listReleases(dying)).rejects.toThrow(/failed after 3 bytes: terminated/);
  });

  it('still reports the size cap as the size cap, not as a connection failure', async () => {
    const huge: FetchLike = async () => ({
      ok: true,
      status: 200,
      url: 'https://dl.k8s.io/release/stable.txt',
      bytes: async () => Buffer.alloc(0),
      stream: async function* () { yield new Uint8Array(1 << 16); },
    });
    await expect(listReleases(huge)).rejects.toThrow(/download exceeds 4096 bytes/);
  });
});
