import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  allowedCommandsFor, grantConsent, grantPlugin, isGrantableCommand, pluginGrantsPath,
  pluginReport, readPluginGrants, resolveGrantRequest, resolvePluginCommand, revokePlugin,
} from '../src/grants.js';

describe('isGrantableCommand', () => {
  // Measured against kubectl v1.36.1: an allowlist entry that is not filepath.Clean-stable is a
  // STARTUP ERROR for every kubectl invocation carrying that kuberc --
  //   error occurred while applying preferences non-normalized file path: "X" vs "Y"
  // -- including `kubectl version --client` and a run whose target needs no plugin at all. So an
  // ungrantable command must never reach the file, and must never leave it either.
  it.each([
    '/usr/local/bin/aws',
    '/opt/homebrew/bin/gke-gcloud-auth-plugin',
    "/odd path/it's#here/aws",
  ])('accepts the normalised absolute path %j', (c) => {
    expect(isGrantableCommand(c, 'darwin')).toBe(true);
  });

  it.each([
    ['', 'empty: kubectl says "empty allowlist entry #1"'],
    ['aws', 'a bare name: PATH would decide what runs, and PATH is not the grant'],
    ['./bin/aws', 'relative'],
    ['../aws', 'relative, upward'],
    ['bin/aws', 'relative with a separator'],
    ['/usr/bin/./aws', 'not normalised: kubectl refuses the whole kuberc'],
    ['/usr/bin/../bin/aws', 'not normalised'],
    ['/usr/bin/aws/', 'trailing slash: kubectl refuses the whole kuberc'],
    ['/usr//bin/aws', 'doubled separator'],
    ['/usr/bin/aws\n/usr/bin/other', 'a newline, which would smuggle a second entry'],
    ['/usr/bin/aws\0x', 'a NUL'],
  ])('refuses %j (%s)', (c) => {
    expect(isGrantableCommand(c, 'darwin')).toBe(false);
  });

  it('judges Windows paths by Windows rules', () => {
    expect(isGrantableCommand('C:\\Tools\\kubelogin.exe', 'win32')).toBe(true);
    // Go's filepath.Clean rewrites `/` to `\` on Windows, so kubectl would call this
    // non-normalised and refuse the kuberc.
    expect(isGrantableCommand('C:/Tools/kubelogin.exe', 'win32')).toBe(false);
    expect(isGrantableCommand('kubelogin.exe', 'win32')).toBe(false);
  });
});

describe('resolvePluginCommand', () => {
  // kubectl resolves BOTH sides -- the kubeconfig's exec.command and the allowlist entry -- and
  // then compares exact strings. Measured: a bare `km-standin` in the kubeconfig matched an
  // absolute allowlist entry when PATH resolved it there, and stopped matching when PATH resolved
  // it elsewhere. So this must resolve against the same PATH the child will get.
  const onPath = (p: string) => ['/opt/homebrew/bin/aws', '/usr/bin/aws'].includes(p);

  it('resolves a bare name against the PATH entries, first match wins', () => {
    expect(resolvePluginCommand('aws', ['/nope', '/opt/homebrew/bin', '/usr/bin'], 'darwin', onPath))
      .toEqual({ command: '/opt/homebrew/bin/aws' });
  });

  it('reports a bare name that resolves nowhere, rather than guessing one', () => {
    expect(resolvePluginCommand('aws', ['/nope'], 'darwin', onPath)).toEqual({ unresolved: 'not-on-path' });
  });

  it('uses an absolute command as written, without consulting PATH', () => {
    expect(resolvePluginCommand('/usr/bin/aws', [], 'darwin', onPath)).toEqual({ command: '/usr/bin/aws' });
  });

  it('normalises an absolute command, because kubectl compares normalised paths', () => {
    expect(resolvePluginCommand('/usr/bin/./aws', [], 'darwin', onPath)).toEqual({ command: '/usr/bin/aws' });
  });

  it('refuses a relative command outright: it would resolve against a working directory', () => {
    expect(resolvePluginCommand('./bin/aws', ['/usr/bin'], 'darwin', onPath)).toEqual({ unresolved: 'relative' });
  });

  it('skips relative PATH entries rather than resolving them against a working directory', () => {
    // The `exists` predicate deliberately says YES to the relative entry's resolution against the
    // current directory. If that entry were not skipped, it would win — it comes first — and name
    // a binary chosen by wherever the service happens to be standing. An earlier version of this
    // test used a predicate that said no to both, and so passed whether or not the skip was there.
    const here = (p: string) => p === path.resolve('relative/aws') || p === '/usr/bin/aws';
    expect(resolvePluginCommand('aws', ['relative', '/usr/bin'], 'darwin', here))
      .toEqual({ command: '/usr/bin/aws' });
  });

  it('does not follow symlinks: kubectl compares the lookup result, not the target', async () => {
    // Measured: an allowlist entry naming a symlink's TARGET does not match a kubeconfig naming
    // the symlink. So neither side may be dereferenced here.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'km-link-'));
    try {
      await fs.writeFile(path.join(dir, 'real'), '#!/bin/sh\n', { mode: 0o755 });
      await fs.symlink(path.join(dir, 'real'), path.join(dir, 'aws'));
      expect(resolvePluginCommand('aws', [dir], 'darwin')).toEqual({ command: path.join(dir, 'aws') });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('requires an execute bit, as Go\'s LookPath does', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'km-exec-'));
    try {
      await fs.writeFile(path.join(dir, 'aws'), 'x', { mode: 0o644 });
      expect(resolvePluginCommand('aws', [dir], process.platform)).toEqual({ unresolved: 'not-on-path' });
      await fs.chmod(path.join(dir, 'aws'), 0o755);
      expect(resolvePluginCommand('aws', [dir], process.platform)).toEqual({ command: path.join(dir, 'aws') });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the grant store', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'km-grants-')); });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('grants nothing on a fresh install', async () => {
    expect(await readPluginGrants(dir)).toEqual({ granted: [], dropped: [] });
  });

  it('records a grant and reads it back', async () => {
    await grantPlugin(dir, '/usr/local/bin/aws');
    expect((await readPluginGrants(dir)).granted).toEqual(['/usr/local/bin/aws']);
  });

  it('writes the file 0600, beside the token and the port', async () => {
    await grantPlugin(dir, '/usr/local/bin/aws');
    const file = pluginGrantsPath(dir);
    expect(path.dirname(file)).toBe(dir);
    if (process.platform !== 'win32') {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    }
  });

  it('is idempotent: granting twice leaves one entry', async () => {
    await grantPlugin(dir, '/usr/local/bin/aws');
    await grantPlugin(dir, '/usr/local/bin/aws');
    expect((await readPluginGrants(dir)).granted).toEqual(['/usr/local/bin/aws']);
  });

  it('revokes, and says whether there was anything to revoke', async () => {
    await grantPlugin(dir, '/usr/local/bin/aws');
    await grantPlugin(dir, '/usr/local/bin/kubelogin');
    expect(await revokePlugin(dir, '/usr/local/bin/aws')).toBe(true);
    expect((await readPluginGrants(dir)).granted).toEqual(['/usr/local/bin/kubelogin']);
    expect(await revokePlugin(dir, '/usr/local/bin/aws')).toBe(false);
  });

  it('refuses to grant a command kubectl would reject, so one grant cannot break every run', async () => {
    await expect(grantPlugin(dir, 'aws')).rejects.toThrow(/absolute/i);
    await expect(grantPlugin(dir, '/usr/bin/./aws')).rejects.toThrow(/normalis/i);
    await expect(grantPlugin(dir, '')).rejects.toThrow();
    expect(await readPluginGrants(dir)).toEqual({ granted: [], dropped: [] });
  });

  it('drops an ungrantable entry a hand-edited file carries, naming it rather than failing', async () => {
    // The file is the user's; they can edit it. One non-normalised entry in the kuberc is a
    // startup error for EVERY kubectl invocation, so a bad entry must be dropped on the way out,
    // not passed through to kubectl.
    await fs.writeFile(pluginGrantsPath(dir), JSON.stringify({
      schema: 1,
      granted: [
        { command: '/usr/bin/./aws', grantedAt: 'x' },
        { command: '/usr/local/bin/kubelogin', grantedAt: 'x' },
        { command: 'aws', grantedAt: 'x' },
      ],
    }));
    const r = await readPluginGrants(dir);
    expect(r.granted).toEqual(['/usr/local/bin/kubelogin']);
    expect(r.dropped.map((d) => d.command)).toEqual(['/usr/bin/./aws', 'aws']);
  });

  it('treats an unreadable or foreign file as granting nothing, never as granting everything', async () => {
    for (const body of ['', 'not json', '[]', '{"schema":2,"granted":[{"command":"/usr/bin/aws"}]}', '{"granted":"all"}', 'null']) {
      await fs.writeFile(pluginGrantsPath(dir), body);
      expect((await readPluginGrants(dir)).granted).toEqual([]);
    }
  });

  it('ignores junk entries inside an otherwise good file', async () => {
    await fs.writeFile(pluginGrantsPath(dir), JSON.stringify({
      schema: 1,
      granted: [null, 42, { command: 7 }, {}, { command: '/usr/local/bin/aws', grantedAt: 'x' }],
    }));
    expect((await readPluginGrants(dir)).granted).toEqual(['/usr/local/bin/aws']);
  });

  it('keeps the list sorted and duplicate-free, so the kuberc it produces is stable', async () => {
    await grantPlugin(dir, '/usr/local/bin/kubelogin');
    await grantPlugin(dir, '/opt/homebrew/bin/aws');
    expect((await readPluginGrants(dir)).granted)
      .toEqual(['/opt/homebrew/bin/aws', '/usr/local/bin/kubelogin']);
  });
});

describe('pluginReport: what is needed, what is granted, and what granting would mean', () => {
  const needs = [
    { context: 'eks-prod', command: 'aws', interactive: false },
    { context: 'eks-staging', command: 'aws', interactive: false },
    { context: 'gke', command: '/opt/homebrew/bin/gke-gcloud-auth-plugin', interactive: true },
    { context: 'broken', command: 'kubelogin', interactive: false },
  ];
  const onPath = (p: string) => p === '/opt/homebrew/bin/aws';
  const report = (granted: string[]) =>
    pluginReport(needs, granted, ['/opt/homebrew/bin', '/usr/bin'], 'darwin', onPath);

  it('resolves each needed command to the absolute path a grant would name', () => {
    expect(report([]).plugins).toEqual([
      {
        command: 'aws', resolved: '/opt/homebrew/bin/aws', granted: false,
        contexts: ['eks-prod', 'eks-staging'], interactive: false,
      },
      {
        command: '/opt/homebrew/bin/gke-gcloud-auth-plugin',
        resolved: '/opt/homebrew/bin/gke-gcloud-auth-plugin',
        granted: false, contexts: ['gke'], interactive: true,
      },
      { command: 'kubelogin', unresolved: 'not-on-path', granted: false, contexts: ['broken'], interactive: false },
    ]);
  });

  it('marks a command granted only when the resolved path is the granted one', () => {
    expect(report(['/opt/homebrew/bin/aws']).plugins.map((p) => [p.command, p.granted]))
      .toEqual([['aws', true], ['/opt/homebrew/bin/gke-gcloud-auth-plugin', false], ['kubelogin', false]]);
    // The same basename at a different path is NOT the granted binary; kubectl agrees.
    expect(report(['/usr/bin/aws']).plugins[0]?.granted).toBe(false);
  });

  it('never calls an unresolvable command granted, whatever is in the store', () => {
    expect(report(['/usr/bin/kubelogin', '/opt/homebrew/bin/kubelogin']).plugins[2])
      .toMatchObject({ command: 'kubelogin', granted: false });
  });

  it('lists a grant that matches no context, so a stale grant is visible and revocable', () => {
    expect(report(['/usr/local/bin/oidc-login']).unusedGrants).toEqual(['/usr/local/bin/oidc-login']);
    expect(report(['/opt/homebrew/bin/aws']).unusedGrants).toEqual([]);
  });

  it('has nothing to report when the kubeconfig needs nothing', () => {
    expect(pluginReport([], [], ['/usr/bin'], 'darwin', onPath))
      .toEqual({ plugins: [], unusedGrants: [] });
  });
});

describe('allowedCommandsFor: the allowlist ONE run gets', () => {
  const needs = [
    { context: 'eks', command: 'aws', interactive: false },
    { context: 'gke', command: '/opt/gke', interactive: false },
  ];
  const onPath = (p: string) => p === '/opt/homebrew/bin/aws';
  const granted = ['/opt/homebrew/bin/aws', '/opt/gke'];
  const forCtx = (c: string, g = granted) =>
    allowedCommandsFor(c, needs, g, ['/opt/homebrew/bin'], 'darwin', onPath);

  it('names only the plugin that context needs, not every granted plugin', () => {
    expect(forCtx('eks')).toEqual(['/opt/homebrew/bin/aws']);
    expect(forCtx('gke')).toEqual(['/opt/gke']);
  });

  it('is empty for a context that needs no plugin, however much is granted', () => {
    expect(forCtx('docker-desktop')).toEqual([]);
  });

  it('is empty for a needed plugin that is not granted: DenyAll is the default', () => {
    expect(forCtx('eks', [])).toEqual([]);
    expect(forCtx('eks', ['/opt/gke'])).toEqual([]);
  });

  it('is empty when the needed command resolves somewhere other than the grant', () => {
    expect(allowedCommandsFor('eks', needs, granted, ['/usr/bin'], 'darwin', (p) => p === '/usr/bin/aws'))
      .toEqual([]);
  });
});

describe('grantConsent: what the user is told, at the point of granting', () => {
  const status = {
    command: 'aws', resolved: '/opt/homebrew/bin/aws', granted: false,
    contexts: ['eks-prod', 'eks-staging'], interactive: false,
  };

  it('names the exact binary, that it runs as the user, and when', () => {
    const text = grantConsent(status).join(' ');
    expect(text).toContain('/opt/homebrew/bin/aws');
    expect(text).toContain('as you');
    expect(text).toContain('eks-prod, eks-staging');
  });

  it('says the allowlist does not pin the arguments, which is the measured behaviour', () => {
    expect(grantConsent(status).join(' ')).toMatch(/matches the binary and nothing else/);
  });

  it('says who inherits the grant: whoever can write that file', () => {
    expect(grantConsent(status).join(' ')).toMatch(/write to \/opt\/homebrew\/bin\/aws/);
  });

  it('tells the user how to revoke it, with the command that works', () => {
    expect(grantConsent(status).join(' ')).toContain('kubectlman plugins revoke /opt/homebrew/bin/aws');
  });

  it('warns that an interactive helper cannot prompt here, and only when it is one', () => {
    expect(grantConsent(status).join(' ')).not.toMatch(/interactiveMode/);
    expect(grantConsent({ ...status, interactive: true }).join(' ')).toMatch(/interactiveMode: Always/);
  });

  it('explains why an unresolvable command cannot be granted at all', () => {
    expect(grantConsent({ command: 'aws', unresolved: 'not-on-path', granted: false, contexts: ['c'], interactive: false }).join(' '))
      .toMatch(/no executable by that name is on the PATH/);
    expect(grantConsent({ command: './aws', unresolved: 'relative', granted: false, contexts: ['c'], interactive: false }).join(' '))
      .toMatch(/relative path/);
  });

  it('says nothing reassuring: no "safe", "secure", "only" or "trusted"', () => {
    const text = grantConsent(status).join(' ').toLowerCase();
    for (const word of ['safe', 'secure', 'trusted', 'don\'t worry', 'simply']) {
      expect(text).not.toContain(word);
    }
  });
});

describe('resolveGrantRequest: only a plugin the kubeconfig needs can be granted', () => {
  const report = pluginReport(
    [{ context: 'eks', command: 'aws', interactive: false },
      { context: 'bad', command: 'kubelogin', interactive: false }],
    [], ['/opt/homebrew/bin'], 'darwin', (p) => p === '/opt/homebrew/bin/aws',
  );

  it('accepts the command as the kubeconfig writes it and grants the resolved path', () => {
    expect(resolveGrantRequest('aws', report)).toMatchObject({ command: '/opt/homebrew/bin/aws' });
  });

  it('accepts the resolved path the report showed', () => {
    expect(resolveGrantRequest('/opt/homebrew/bin/aws', report)).toMatchObject({ command: '/opt/homebrew/bin/aws' });
  });

  it('refuses a binary no context needs, so a caller cannot grant an arbitrary program', () => {
    // The path written into the allowlist is computed from the kubeconfig and the app's own PATH.
    // It is never taken from the caller, which is what stops `/bin/sh` being granted by a typo or
    // by anything local that has the bearer token.
    for (const hostile of ['/bin/sh', '/usr/bin/aws', 'sh', '', '../../bin/sh']) {
      expect(resolveGrantRequest(hostile, report)).toEqual({ refused: 'unknown' });
    }
  });

  it('refuses a needed command that resolves nowhere, rather than inventing a path', () => {
    expect(resolveGrantRequest('kubelogin', report)).toEqual({ refused: 'unresolved' });
  });
});
