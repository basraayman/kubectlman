import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import {
  cachedLoginShell, discoverBinaries, installRecordPath, isSystemDefaultPath, managedKuberc,
  dropInjectedPathEntries, pickBinary, resolvePath, runLoginShell, type Binary,
} from '../src/binaries.js';
import { assertStillVerified } from '../src/download.js';
import { sha256File } from '../src/verify.js';

describe('isSystemDefaultPath', () => {
  it.each([
    '/usr/bin:/bin:/usr/sbin:/sbin',
    '/bin:/usr/bin',
    '/usr/sbin:/sbin/',
    '/usr/local/bin:/usr/bin:/bin',
    '',
  ])('treats %j as system defaults only', (p) => {
    expect(isSystemDefaultPath(p.split(':').filter(Boolean), 'darwin')).toBe(true);
  });

  it.each([
    '/usr/bin:/bin:/opt/homebrew/bin',
    '/home/u/.local/bin:/usr/bin',
    '/usr/bin:/usr/local/google-cloud-sdk/bin',
  ])('treats %j as a user-curated PATH', (p) => {
    expect(isSystemDefaultPath(p.split(':'), 'linux')).toBe(false);
  });

  it('never claims a Windows PATH needs a login shell', () => {
    expect(isSystemDefaultPath(['C:\\Windows\\System32'], 'win32')).toBe(false);
  });
});

describe('resolvePath', () => {
  const shellPath = async () => ({ shell: '/bin/zsh', path: '/opt/homebrew/bin:/usr/bin' });

  it('uses process PATH when it already contains more than the system defaults', async () => {
    let called = false;
    const r = await resolvePath({ PATH: '/usr/bin:/bin:/opt/tools/bin' }, {
      platform: 'linux', loginShell: async () => { called = true; return undefined; },
    });
    expect(r).toEqual({ path: ['/usr/bin', '/bin', '/opt/tools/bin'], source: 'process' });
    expect(called).toBe(false);
  });

  it('falls back to the login shell when PATH looks like a launchd default', async () => {
    const r = await resolvePath({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, { platform: 'darwin', loginShell: shellPath });
    expect(r).toEqual({ path: ['/opt/homebrew/bin', '/usr/bin'], source: 'login-shell', shell: '/bin/zsh' });
  });

  it('also falls back for a different system-default-only PATH', async () => {
    const r = await resolvePath({ PATH: '/usr/local/bin:/usr/bin:/bin' }, { platform: 'linux', loginShell: shellPath });
    expect(r.source).toBe('login-shell');
  });

  it('records a failed recovery so it is distinguishable from a rich PATH', async () => {
    const env = { PATH: '/usr/bin:/bin' };
    const failures = [
      [async () => undefined, { reason: 'unavailable' }],
      [async () => ({ shell: '/bin/zsh', failure: 'timeout' as const }), { shell: '/bin/zsh', reason: 'timeout' }],
      [async () => { throw new Error('secret stderr'); }, { reason: 'error' }],
    ] as const;
    for (const [loginShell, expected] of failures) {
      const r = await resolvePath(env, { platform: 'darwin', loginShell });
      expect(r).toEqual({ path: ['/usr/bin', '/bin'], source: 'process', recoveryFailed: expected });
      expect(JSON.stringify(r)).not.toContain('secret');
    }
    const rich = await resolvePath({ PATH: '/usr/bin:/opt/x/bin' }, { platform: 'darwin', loginShell: shellPath });
    expect(rich.recoveryFailed).toBeUndefined();
    expect('recoveryFailed' in rich).toBe(false);
  });

  it('prefers a configured PATH over both', async () => {
    let called = false;
    const r = await resolvePath({ PATH: '/usr/bin:/bin' }, {
      configured: ['/custom/bin'], platform: 'darwin',
      loginShell: async () => { called = true; return { shell: 's', path: '/x' }; },
    });
    expect(r).toEqual({ path: ['/custom/bin'], source: 'configured' });
    expect(called).toBe(false);
  });

  it('does not consult a login shell on Windows', async () => {
    let called = false;
    const r = await resolvePath({ PATH: 'C:\\Windows\\System32' }, {
      platform: 'win32', loginShell: async () => { called = true; return undefined; },
    });
    expect(called).toBe(false);
    expect(r.path).toEqual(['C:\\Windows\\System32']);
  });
});

describe('cachedLoginShell', () => {
  it('runs the shell once however many times it is asked', async () => {
    let runs = 0;
    const get = cachedLoginShell(async () => { runs++; return { shell: '/bin/sh', path: '/a' }; });
    const results = await Promise.all([get(), get()]);
    await get();
    expect(runs).toBe(1);
    expect(results[0]).toEqual({ shell: '/bin/sh', path: '/a' });
  });
});

describe('managedKuberc', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'km-kuberc-')); });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('denies all credential plugins and writes no allowlist when none are allowed', async () => {
    const file = await managedKuberc(dir, []);
    expect(path.dirname(file)).toBe(dir);
    const doc = parse(await fs.readFile(file, 'utf8'));
    expect(doc).toEqual({
      apiVersion: 'kubectl.config.k8s.io/v1beta1', kind: 'Preference', credentialPluginPolicy: 'DenyAll',
    });
    expect(await fs.readFile(file, 'utf8')).not.toMatch(/credentialPluginAllowlist/);
  });

  // kubectl takes an empty policy file for one that allows everything.
  it('never lets anybody read half of it, however often it is asked for', async () => {
    const file = await managedKuberc(dir, []);
    let done = false;
    const reads: string[] = [];
    const reader = (async () => { while (!done) reads.push(await fs.readFile(file, 'utf8')); })();
    for (let i = 0; i < 400; i++) await managedKuberc(dir, []);
    done = true;
    await reader;
    expect(reads.length).toBeGreaterThan(20);
    expect(new Set(reads).size).toBe(1);
  });

  it('puts right a file that somebody changed', async () => {
    const file = await managedKuberc(dir, []);
    await fs.writeFile(file, '');
    await managedKuberc(dir, []);
    expect(await fs.readFile(file, 'utf8')).toMatch(/DenyAll/);
  });

  it('writes an Allowlist with one command entry per allowed command', async () => {
    const cmds = ['/usr/bin/gke-gcloud-auth-plugin', 'C:\\Tools\\kubelogin.exe', "/odd path/it's: #here"];
    const file = await managedKuberc(dir, cmds);
    const doc = parse(await fs.readFile(file, 'utf8'));
    expect(doc.credentialPluginPolicy).toBe('Allowlist');
    // Sorted and deduplicated, because the file's NAME is derived from its contents and the same
    // allowlist has to produce the same name however the caller ordered it. kubectl matches each
    // entry independently, so order carries no meaning to it.
    expect(doc.credentialPluginAllowlist).toEqual([...cmds].sort().map((command) => ({ command })));
  });

  // The kuberc is written PER RUN with only the plugin that run's target needs, so two runs in
  // flight at once hold different policies. With one filename they would overwrite each other
  // between write and exec, and a DenyAll run could execute holding an allowlist it never asked
  // for -- or worse, the reverse. The name is derived from the contents instead: same policy,
  // same file (so a concurrent write is idempotent); different policy, different file.
  it('gives a different file to every distinct allowlist', async () => {
    const a = await managedKuberc(dir, ['/usr/bin/aws']);
    const b = await managedKuberc(dir, ['/usr/bin/kubelogin']);
    const c = await managedKuberc(dir, ['/usr/bin/aws', '/usr/bin/kubelogin']);
    const deny = await managedKuberc(dir, []);
    expect(new Set([a, b, c, deny]).size).toBe(4);
    // Each still says what it was asked to say, after all four writes.
    expect(parse(await fs.readFile(a, 'utf8')).credentialPluginAllowlist).toEqual([{ command: '/usr/bin/aws' }]);
    expect(parse(await fs.readFile(deny, 'utf8')).credentialPluginPolicy).toBe('DenyAll');
  });

  it('gives the same file to the same allowlist, whatever order it arrives in', async () => {
    const a = await managedKuberc(dir, ['/usr/bin/aws', '/usr/bin/kubelogin']);
    const b = await managedKuberc(dir, ['/usr/bin/kubelogin', '/usr/bin/aws']);
    expect(a).toBe(b);
  });

  it('keeps the plain `kuberc` name for DenyAll, which is nearly every run', async () => {
    expect(await managedKuberc(dir, [])).toBe(path.join(dir, 'kuberc'));
  });

  it('writes every kuberc 0600', async () => {
    const file = await managedKuberc(dir, ['/usr/bin/aws']);
    if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });
});

describe.skipIf(process.platform === 'win32')('discoverBinaries', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'km-bin-')); });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  const fake = async (where: string, version: string) => {
    await fs.mkdir(where, { recursive: true });
    const file = path.join(where, process.platform === 'win32' ? 'kubectl.cmd' : 'kubectl');
    const body = process.platform === 'win32'
      ? `@echo {"clientVersion":{"gitVersion":"${version}"}}`
      : `#!/bin/sh\necho '{"clientVersion":{"gitVersion":"${version}"}}'\n`;
    await fs.writeFile(file, body, { mode: 0o755 });
    return file;
  };

  it('returns absolute paths with versions for kubectl found on PATH', async () => {
    const a = await fake(path.join(dir, 'a'), 'v1.30.2');
    const found = await discoverBinaries({ path: [path.join(dir, 'a'), path.join(dir, 'missing')], source: 'process' }, path.join(dir, 'cache'));
    expect(found).toEqual([{ path: a, version: 'v1.30.2', managed: false }]);
  });

  // The win32 fake is a .cmd that cannot log its environment without more machinery than the
  // assertion is worth; the invocation it pins is the same one on both platforms.
  it.skipIf(process.platform === 'win32')(
    'probes a version with KUBERC disabled and no --kuberc, which kubectl refuses together',
    async () => {
      // KUBERC=off and --kuberc are mutually exclusive: kubectl hard-errors when both are
      // present. This probe runs before any managed kuberc exists and makes no cluster call, so
      // `off` — which disables kuberc discovery entirely, aliases and defaults included — is the
      // right instrument here, and every invocation that DOES talk to a cluster carries --kuberc
      // with no KUBERC in its environment (childEnv never sets one).
      const where = path.join(dir, 'probe');
      await fs.mkdir(where, { recursive: true });
      const log = path.join(dir, 'probe.log');
      await fs.writeFile(
        path.join(where, 'kubectl'),
        `#!/bin/sh\n{ printf '%s\\n' "$@"; echo "KUBERC=$KUBERC"; } > ${JSON.stringify(log)}\necho '{"clientVersion":{"gitVersion":"v1.0.0"}}'\n`,
        { mode: 0o755 },
      );
      await discoverBinaries({ path: [where], source: 'process' }, path.join(dir, 'cache'));
      const lines = (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean);
      expect(lines).toContain('KUBERC=off');
      expect(lines.filter((l) => l.startsWith('--kuberc'))).toEqual([]);
    },
  );

  it('never resolves relative PATH entries', async () => {
    await fake(path.join(dir, 'rel'), 'v1.0.0');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const found = await discoverBinaries({ path: ['rel', '.', ''], source: 'process' }, path.join(dir, 'cache'));
      expect(found).toEqual([]);
    } finally { process.chdir(cwd); }
  });

  /** The install record `installRelease` writes beside a binary it put in the cache. */
  const record = async (binary: string, over: Record<string, unknown> = {}) => {
    const body = {
      schema: 1,
      version: path.basename(path.dirname(binary)),
      sha256: await sha256File(binary),
      signature: 'unavailable',
      installedAt: new Date().toISOString(),
      ...over,
    };
    await fs.writeFile(installRecordPath(binary), JSON.stringify(body), { mode: 0o600 });
  };

  it('lists a cached binary as managed, with its digest, when the install record checks out', async () => {
    const m = await fake(path.join(dir, 'cache', 'v1.29.0'), 'v1.29.0');
    await record(m);
    const p = await fake(path.join(dir, 'p'), 'v1.31.0');
    const found = await discoverBinaries({ path: [path.join(dir, 'p')], source: 'process' }, path.join(dir, 'cache'));
    expect(found).toEqual([
      { path: p, version: 'v1.31.0', managed: false },
      { path: m, version: 'v1.29.0', managed: true, sha256: await sha256File(m), signature: 'unavailable' },
    ]);
    // The digest survives the restart, which is the whole point: without it `assertStillVerified`
    // refuses a managed binary and every run answers 403.
    await expect(assertStillVerified(found[1]!)).resolves.toBeUndefined();
  });

  it('marks a cached binary with no install record unverifiable, not managed', async () => {
    const m = await fake(path.join(dir, 'cache', 'v1.29.0'), 'v1.29.0');
    const found = await discoverBinaries({ path: [], source: 'process' }, path.join(dir, 'cache'));
    expect(found).toEqual([
      { path: m, version: 'v1.29.0', managed: false, unverifiable: 'no-install-record' },
    ]);
    // Not managed, so the pre-exec re-check has nothing to refuse: it is runnable, and the
    // receipt is what says it was never verified.
    await expect(assertStillVerified(found[0]!)).resolves.toBeUndefined();
  });

  it('refuses to call a cached binary managed when the record does not match the file beside it', async () => {
    const m = await fake(path.join(dir, 'cache', 'v1.29.0'), 'v1.29.0');
    await record(m);
    // The laundering attempt: swap the binary and leave the record that vouched for the old one.
    await fs.writeFile(m, `#!/bin/sh\necho '{"clientVersion":{"gitVersion":"v1.29.0"}}'\n# swapped\n`, { mode: 0o755 });
    const found = await discoverBinaries({ path: [], source: 'process' }, path.join(dir, 'cache'));
    expect(found).toEqual([
      { path: m, version: 'v1.29.0', managed: false, unverifiable: 'digest-mismatch' },
    ]);
  });

  it('rejects a malformed, oversized, or wrong-version install record', async () => {
    const cases: [string, () => Promise<void>][] = [
      ['v1.1.0', async () => { await fs.writeFile(installRecordPath(bin), 'not json'); }],
      ['v1.1.0', async () => { await record(bin, { schema: 2 }); }],
      ['v1.1.0', async () => { await record(bin, { version: 'v9.9.9' }); }],
      ['v1.1.0', async () => { await record(bin, { sha256: 'short' }); }],
      ['v1.1.0', async () => { await record(bin, { signature: 'totally-fine' }); }],
      ['v1.1.0', async () => { await fs.writeFile(installRecordPath(bin), 'x'.repeat(5000)); }],
    ];
    let bin = await fake(path.join(dir, 'cache', 'v1.1.0'), 'v1.1.0');
    for (const [, write] of cases) {
      await fs.rm(installRecordPath(bin), { force: true });
      await write();
      const found = await discoverBinaries({ path: [], source: 'process' }, path.join(dir, 'cache'));
      expect(found[0]).toEqual({ path: bin, version: 'v1.1.0', managed: false, unverifiable: 'install-record-unreadable' });
    }
  });

  it('prefers PATH over a cache binary it cannot vouch for, and a verified one over both', async () => {
    const p: Binary = { path: '/p/kubectl', version: 'v1', managed: false };
    const u: Binary = { path: '/c/kubectl', version: 'v1', managed: false, unverifiable: 'no-install-record' };
    const m: Binary = { path: '/c2/kubectl', version: 'v1', managed: true, sha256: 'a'.repeat(64) };
    expect(pickBinary([u, p])).toBe(p);
    expect(pickBinary([u, p, m])).toBe(m);
    // An unverifiable binary is still returned when it is all there is: refusing it would leave
    // a user whose only kubectl is in the cache unable to run anything.
    expect(pickBinary([u])).toBe(u);
    expect(pickBinary([])).toBeUndefined();
  });

  it('skips candidates that fail to report a version and de-duplicates PATH entries', async () => {
    const bad = path.join(dir, 'bad');
    await fs.mkdir(bad);
    await fs.writeFile(path.join(bad, process.platform === 'win32' ? 'kubectl.cmd' : 'kubectl'),
      process.platform === 'win32' ? '@echo nope' : '#!/bin/sh\necho nope\n', { mode: 0o755 });
    const good = await fake(path.join(dir, 'good'), 'v1.2.3');
    const gd = path.join(dir, 'good');
    const found = await discoverBinaries({ path: [bad, gd, gd], source: 'process' }, path.join(dir, 'cache'));
    expect(found.map((b) => b.path)).toEqual([good]);
  });
});

// POSIX only: the fake shells are sh scripts and the login shell is not used on Windows.
describe.skipIf(process.platform === 'win32')('runLoginShell', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'km-sh-')); });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  const script = async (body: string) => {
    const file = path.join(dir, 'fakeshell');
    await fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const M = '__KUBECTLMAN_PATH';

  it('extracts the PATH between the markers despite banners before and after', async () => {
    const shell = await script(`echo "banner host=secret-host"\necho ${M}_START__\necho /opt/a:/opt/b\necho ${M}_END__\necho "trailer"`);
    expect(await runLoginShell({ SHELL: shell, HOME: dir }, 2000)).toEqual({ shell, path: '/opt/a:/opt/b' });
  });

  it('reports an empty PATH between the markers as empty', async () => {
    const shell = await script(`echo ${M}_START__\necho\necho ${M}_END__`);
    expect(await runLoginShell({ SHELL: shell }, 2000)).toEqual({ shell, failure: 'empty' });
  });

  it('reports empty when the markers never appear', async () => {
    const shell = await script('echo only noise');
    expect(await runLoginShell({ SHELL: shell }, 2000)).toEqual({ shell, failure: 'empty' });
  });

  it('reports a nonexistent shell as an error without leaking output', async () => {
    const shell = path.join(dir, 'nope');
    expect(await runLoginShell({ SHELL: shell }, 2000)).toEqual({ shell, failure: 'error' });
  });

  it('rejects a relative SHELL as unavailable', async () => {
    expect(await runLoginShell({ SHELL: 'zsh' }, 2000)).toEqual({ failure: 'unavailable' });
  });

  it('is bounded even when the shell ignores SIGTERM and a grandchild holds stdout', async () => {
    const shell = await script('trap "" TERM\nsleep 5 &\nsleep 5');
    const start = Date.now();
    const r = await runLoginShell({ SHELL: shell }, 500);
    const elapsed = Date.now() - start;
    expect(r).toEqual({ shell, failure: 'timeout' });
    expect(elapsed).toBeLessThan(2000);
  });
});

describe('dropInjectedPathEntries', () => {
  // Measured, not assumed: `npm start` prepends FIVE node_modules/.bin directories, walking up
  // from the package to the filesystem root, plus npm's own node-gyp-bin. Four of those five do
  // not exist, and any process running as the user can create them — so with credential plugins
  // allowed, `/Users/<me>/node_modules/.bin/aws` is a plantable path that sits AHEAD of
  // /opt/homebrew/bin/aws on the child's PATH.
  const npmInjected = [
    '/Users/me/git/proj/node_modules/.bin',
    '/Users/me/git/node_modules/.bin',
    '/Users/me/node_modules/.bin',
    '/Users/node_modules/.bin',
    '/node_modules/.bin',
    '/Users/me/.hermes/node/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin',
  ];

  it('removes every node_modules/.bin npm injects, and keeps the real PATH', () => {
    expect(dropInjectedPathEntries([...npmInjected, '/opt/homebrew/bin', '/usr/bin'], 'darwin'))
      .toEqual(['/opt/homebrew/bin', '/usr/bin']);
  });

  it('removes them on Windows too, with either separator', () => {
    expect(dropInjectedPathEntries(
      ['C:\\p\\node_modules\\.bin', 'C:/p/node_modules/.bin', 'C:\\Windows\\System32'],
      'win32',
    )).toEqual(['C:\\Windows\\System32']);
  });

  it('keeps a directory that merely mentions node_modules but is not an injected bin dir', () => {
    const keep = ['/opt/node_modules', '/opt/.bin', '/opt/node_modules/.binary', '/opt/node_modules/.bin/sub'];
    expect(dropInjectedPathEntries(keep, 'darwin')).toEqual(keep);
  });

  it('tolerates a trailing slash, which a shell profile writes often enough', () => {
    expect(dropInjectedPathEntries(['/p/node_modules/.bin/', '/usr/bin'], 'darwin')).toEqual(['/usr/bin']);
  });
});

describe('resolvePath drops npm-injected entries', () => {
  // Why here and not only in childEnv: resolved.path is ALSO what discoverBinaries walks for
  // kubectl and what a credential-plugin grant is resolved against. One sanitising point, so
  // grant-time and run-time resolution cannot disagree.
  it('drops them from an inherited PATH', async () => {
    const r = await resolvePath(
      { PATH: '/proj/node_modules/.bin:/opt/homebrew/bin:/usr/bin' },
      { platform: 'linux', loginShell: async () => undefined },
    );
    expect(r.path).toEqual(['/opt/homebrew/bin', '/usr/bin']);
  });

  it('drops them from a login shell PATH', async () => {
    const r = await resolvePath({ PATH: '/usr/bin:/bin' }, {
      platform: 'darwin',
      loginShell: async () => ({ shell: '/bin/zsh', path: '/n/node_modules/.bin:/opt/homebrew/bin' }),
    });
    expect(r.path).toEqual(['/opt/homebrew/bin']);
  });

  it('drops them from a configured PATH as well: a grant must mean the same thing everywhere', async () => {
    const r = await resolvePath({}, { configured: ['/c/node_modules/.bin', '/usr/bin'], platform: 'linux' });
    expect(r).toEqual({ path: ['/usr/bin'], source: 'configured' });
  });

  it('leaves a PATH with nothing injected exactly as it was', async () => {
    const r = await resolvePath({ PATH: '/opt/homebrew/bin:/usr/bin:/bin' }, { platform: 'linux' });
    expect(r.path).toEqual(['/opt/homebrew/bin', '/usr/bin', '/bin']);
  });
});
