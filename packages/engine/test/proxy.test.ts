import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Binary } from '../src/binaries.js';
import type { Target } from '../src/kubeconfig.js';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { guardLateErrors, readUpstream, splitSessionPath, startProxySession, warningHeaders, whyNotReached, whyNotSignedIn, type ProxySession } from '../src/proxy.js';
import { createSignIns } from '../src/signin.js';

/**
 * Every layer-A stand-in below is a `#!/bin/sh` script, which Windows cannot execute. Guarded at
 * the file level rather than per describe: this was the one test file in the tree with no
 * platform guard at all, and the Windows leg of CI has never run, so it would have been the first
 * thing to fail. `splitSessionPath` is pure and is tested outside the guard.
 */
const posixOnly = process.platform !== 'win32';

const target: Target = { id: 't', context: 'ctx', namespace: 'default', server: 'https://example.invalid' };
const PW = 'aHVudGVyMg==';

let upstream: http.Server;
let upstreamPort: number;
let seen: http.IncomingMessage[];
let dir: string;
let session: ProxySession | undefined;
let upgraded: { destroy(): unknown }[];
/** What the cluster answers when somebody signs in. */
let onVersion: ((res: http.ServerResponse) => void) | undefined;

async function fakeKubectl(script: string): Promise<Binary> {
  const p = path.join(dir, 'kubectl');
  await fs.writeFile(p, script, { mode: 0o755 });
  return { path: p, version: 'v0', managed: false };
}
const okBinary = () =>
  fakeKubectl('#!/bin/sh\nprintf \'%s\\n\' "$@" > "$0.argv"\necho $$ > "$0.pid"\necho "Starting to serve on 127.0.0.1:$STUB_PORT"\nexec sleep 600\n');
/** A layer A that IGNORES SIGTERM, which is the case a bare `child.kill()` cannot end. */
const stubbornBinary = () =>
  fakeKubectl('#!/bin/sh\ntrap \'\' TERM\necho $$ > "$0.pid"\necho "Starting to serve on 127.0.0.1:$STUB_PORT"\nwhile true; do sleep 0.2; done\n');
/** The pid layer A reported for itself. `$$` survives the `exec`, so it is the live process. */
const proxyPid = async () => Number((await fs.readFile(path.join(dir, 'kubectl.pid'), 'utf8')).trim());
const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** The argv layer A was actually started with. */
const proxyArgv = async () => (await fs.readFile(path.join(dir, 'kubectl.argv'), 'utf8')).split('\n').filter(Boolean);
const kubercPath = () => path.join(dir, 'kuberc');
const start = async () =>
  (session = await startProxySession(target, await okBinary(), { PATH: process.env.PATH, STUB_PORT: String(upstreamPort) }, kubercPath()));

/** A request exactly as sent, with no session secret and no Host fixed up: the attacker's view. */
function raw(port: number, p: string, opts: http.RequestOptions = {}, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: body ? 'POST' : 'GET', ...opts }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A request the way the session's own kubectl sends one: secret in the path, loopback Host. */
function get(s: ProxySession, p: string, opts: http.RequestOptions = {}, body?: string) {
  return raw(s.capturePort, `/${s.sessionSecret}${p}`, {
    ...opts,
    headers: { host: `127.0.0.1:${s.capturePort}`, ...opts.headers },
  }, body);
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'proxytest-'));
  seen = [];
  upgraded = [];
  onVersion = undefined;
  upstream = http.createServer((req, res) => {
    seen.push(req);
    if (req.url === '/version' && onVersion !== undefined) return onVersion(res);
    if (req.url?.startsWith('/slow')) return void setTimeout(() => res.end('{}'), 60);
    if (req.url?.includes('/secrets')) {
      res.setHeader('content-type', 'application/json');
      return void res.end(JSON.stringify({ kind: 'Secret', metadata: { name: 'y' }, data: { password: PW } }));
    }
    if (req.url === '/unsigned') { res.statusCode = 500; return void res.end('getting credentials: exec: executable /x/aws failed with exit code 1'); }
    if (req.url === '/notfound') { res.statusCode = 404; return void res.end('{"kind":"Status"}'); }
    if (req.url === '/text') return void res.end('plain text ' + PW);
    if (req.url === '/garbage') {
      // The socket is taken over and the chunk framing deliberately broken after one good chunk.
      // A truncation is an `aborted`; a body the HTTP parser cannot read is an `error`, and the two
      // arrive on different events.
      const sock = res.socket!;
      sock.write('HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ntransfer-encoding: chunked\r\n\r\n');
      sock.write('4\r\none\n\r\n');
      setTimeout(() => sock.write('NOTAHEXSIZE\r\n'), 20);
      return;
    }
    if (req.url === '/dies') {
      // A response that starts and then has its socket pulled, which is what layer A dying under a
      // long-lived response looks like from layer B.
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('one\n');
      return void setTimeout(() => res.socket?.destroy(), 20);
    }
    if (req.url?.startsWith('/warn')) {
      // Two headers, the first carrying ", " inside its own quoted text -- the exact shape a real
      // PodSecurity admission warning has, and the one `headers.warning` cannot represent.
      res.appendHeader('Warning', '299 - "would violate PodSecurity: a != false (set a=false), unrestricted b (set b=[\\"ALL\\"])"');
      res.appendHeader('Warning', '299 - "v1 Widget is deprecated"');
      if (req.url === '/warn-malformed') res.appendHeader('Warning', 'not-the-shape-at-all');
      if (req.url === '/warn-secret') res.appendHeader('Warning', `299 - "helper at ${os.homedir()}/.aws/creds said no"`);
      res.setHeader('content-type', 'application/json');
      return void res.end('{}');
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ path: req.url }));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamPort = (upstream.address() as net.AddressInfo).port;
});
afterEach(async () => {
  await session?.stop();
  session = undefined;
  for (const u of upgraded) u.destroy();
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
  await fs.rm(dir, { recursive: true, force: true });
});

describe.skipIf(!posixOnly)('startProxySession', () => {
  it('forwards a request to the upstream and records one call with a real status and duration', async () => {
    const s = await start();
    const r = await get(s, '/slow');
    expect(r.status).toBe(200);
    const [c] = s.calls();
    expect(s.calls()).toHaveLength(1);
    expect(c).toMatchObject({ verb: 'GET', path: '/slow', status: 200, responseBody: {} });
    expect(c!.ms).toBeGreaterThanOrEqual(50);
    await get(s, '/notfound');
    expect(s.calls().find((x) => x.path === '/notfound')?.status).toBe(404);
  });

  it('correlates concurrent requests independently', async () => {
    const s = await start();
    await Promise.all(['/api/v1/namespaces', '/api/v1/nodes', '/version'].map((p) => get(s, p)));
    const calls = s.calls();
    expect(calls.map((c) => c.path).sort()).toEqual(['/api/v1/namespaces', '/api/v1/nodes', '/version']);
    expect(new Set(calls.map((c) => c.id)).size).toBe(3);
    for (const c of calls) expect(c.responseBody).toEqual({ path: c.path });
  });

  it('redacts a Secret response before it is recorded, but still delivers it to the client', async () => {
    const s = await start();
    const r = await get(s, '/api/v1/namespaces/x/secrets/y');
    expect(r.body).toContain(PW);
    const [c] = s.calls();
    expect(JSON.stringify(c)).not.toContain(PW);
    expect(c!.redacted).toContain('data');
  });

  it('redacts a Secret request body', async () => {
    const s = await start();
    await get(s, '/api/v1/namespaces/x/secrets', { headers: { 'content-type': 'application/json' } }, JSON.stringify({ kind: 'Secret', data: { p: PW } }));
    expect(JSON.stringify(s.calls())).not.toContain(PW);
  });

  it('withholds a body it cannot parse rather than recording it', async () => {
    const s = await start();
    await get(s, '/text');
    const [c] = s.calls();
    expect(JSON.stringify(c)).not.toContain(PW);
    expect(c!.redacted).toContain('body');
  });

  it('does not forward credential or impersonation headers upstream', async () => {
    const s = await start();
    await get(s, '/version', { headers: { Authorization: 'Bearer t', 'Impersonate-User': 'root', Cookie: 'c', Accept: 'application/json' } });
    const h = seen[0]!.headers;
    expect(h.authorization).toBeUndefined();
    expect(h['impersonate-user']).toBeUndefined();
    expect(h.cookie).toBeUndefined();
    expect(h.accept).toBe('application/json');
  });

  it('writes a generated kubeconfig with this session secret and no cluster credentials', async () => {
    const s = await start();
    const text = await fs.readFile(s.kubeconfigPath, 'utf8');
    expect(text).toContain(`http://127.0.0.1:${s.capturePort}/${s.sessionSecret}`);
    expect(text).not.toMatch(/token|client-key|exec|password/);
    expect((await fs.stat(s.kubeconfigPath)).mode & 0o077).toBe(0);
    // Long enough that it cannot be guessed, and fresh per session.
    expect(s.sessionSecret).toMatch(/^[0-9a-f]{64}$/);
    const other = await startProxySession(target, await okBinary(), { PATH: process.env.PATH, STUB_PORT: String(upstreamPort) }, kubercPath());
    try {
      expect(other.sessionSecret).not.toBe(s.sessionSecret);
    } finally {
      await other.stop();
    }
  });

  it('binds the capture listener to 127.0.0.1 only', async () => {
    const s = await start();
    const others = Object.values(os.networkInterfaces()).flat().filter((i) => i && !i.internal && i.family === 'IPv4');
    for (const i of others) {
      await expect(new Promise((res, rej) => {
        const sock = net.connect({ host: i!.address, port: s.capturePort }, () => { sock.destroy(); res('connected'); });
        sock.on('error', rej);
      })).rejects.toBeDefined();
    }
    await expect(get(s, '/version')).resolves.toBeDefined();
  });

  it('pipes an upgrade request through to the upstream', async () => {
    upstream.on('upgrade', (req, sock) => {
      upgraded.push(sock);
      sock.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: SPDY/3.1\r\n\r\n');
      sock.on('data', (d) => sock.write(d));
    });
    const s = await start();
    const echoed = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: s.capturePort, path: `/${s.sessionSecret}/api/v1/namespaces/x/pods/p/exec`, headers: { host: `127.0.0.1:${s.capturePort}`, Connection: 'Upgrade', Upgrade: 'SPDY/3.1' } });
      req.on('upgrade', (_res, sock) => { sock.write('ping'); sock.on('data', (d) => { sock.destroy(); resolve(d.toString()); }); });
      req.on('error', reject);
      req.end();
    });
    expect(echoed).toBe('ping');
    expect(s.calls().find((c) => c.path.endsWith('/exec'))?.status).toBe(101);
  });

  /**
   * The whole-branch review's second blocker. Layer B accepted any request from any local process
   * and forwarded it to layer A, which attaches the user's real credentials: a DELETE of a
   * production pod, a read of kube-system Secrets and a pod exec were all served with no auth at
   * all. These assert the refusal, which is behaviour that did not exist before, so there was
   * nothing to test.
   */
  describe('refuses what it should', () => {
    const upstreamSaw = () => seen.map((r) => r.url);

    it('refuses a request with no session secret, and neither forwards nor records it', async () => {
      const s = await start();
      for (const p of [
        '/api/v1/namespaces/prod/pods/web-1',
        '/api/v1/namespaces/kube-system/secrets',
        '/version',
        '/',
      ]) {
        const r = await raw(s.capturePort, p, { headers: { host: `127.0.0.1:${s.capturePort}` } });
        expect([p, r.status]).toEqual([p, 403]);
      }
      expect(upstreamSaw()).toEqual([]);
      expect(s.calls()).toEqual([]);
    });

    it('refuses every method, not only reads', async () => {
      const s = await start();
      for (const method of ['DELETE', 'POST', 'PUT', 'PATCH']) {
        const r = await raw(s.capturePort, '/api/v1/namespaces/prod/pods/web-1', {
          method, headers: { host: `127.0.0.1:${s.capturePort}` },
        });
        expect([method, r.status]).toEqual([method, 403]);
      }
      expect(upstreamSaw()).toEqual([]);
    });

    it('refuses a wrong secret, a truncated one, and one that is merely a prefix of the path', async () => {
      const s = await start();
      const wrong = [
        `/${'0'.repeat(64)}/version`,
        `/${s.sessionSecret.slice(0, -1)}/version`,
        `/${s.sessionSecret}x/version`,
        `/x${s.sessionSecret}/version`,
        // Not a segment boundary: the secret is the FIRST segment or nothing.
        `/api/${s.sessionSecret}/version`,
        // Percent-encoding is not decoded before the comparison, so it cannot sneak past it.
        `/${encodeURIComponent(s.sessionSecret)}%2fversion`,
      ];
      for (const p of wrong) {
        const r = await raw(s.capturePort, p, { headers: { host: `127.0.0.1:${s.capturePort}` } });
        expect([p, r.status]).toEqual([p, 403]);
      }
      expect(upstreamSaw()).toEqual([]);
    });

    it('applies the service’s own Host check, so a rebound name reaches neither layer', async () => {
      const s = await start();
      for (const host of ['localhost:1', `localhost:${s.capturePort}`, 'evil.example', `evil.example:${s.capturePort}`, '127.0.0.1']) {
        const r = await raw(s.capturePort, `/${s.sessionSecret}/version`, { headers: { host } });
        expect([host, r.status]).toEqual([host, 403]);
      }
      expect(upstreamSaw()).toEqual([]);
    });

    it('refuses an unauthenticated upgrade rather than piping it to the credentials', async () => {
      const s = await start();
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port: s.capturePort, path: '/api/v1/namespaces/prod/pods/web-1/exec',
          headers: { host: `127.0.0.1:${s.capturePort}`, Connection: 'Upgrade', Upgrade: 'SPDY/3.1' },
        });
        req.on('upgrade', () => resolve(101));
        req.on('response', (res) => { res.resume(); resolve(res.statusCode ?? 0); });
        req.on('error', reject);
        req.end();
      });
      expect(status).toBe(403);
      expect(upstreamSaw()).toEqual([]);
      expect(s.calls()).toEqual([]);
    });

    it('strips the secret before forwarding and before recording it', async () => {
      const s = await start();
      await get(s, '/api/v1/nodes?watch=true');
      expect(seen[0]!.url).toBe('/api/v1/nodes?watch=true');
      expect(JSON.stringify(s.calls())).not.toContain(s.sessionSecret);
      expect(s.calls()[0]!.path).toBe('/api/v1/nodes');
    });
  });

  /** Layer A asks nobody for a password. On a port, every program on the machine could use it. */
  it('has kubectl proxy listen where only this user can reach it, and on no port', async () => {
    const binary = await fakeKubectl(`#!${process.execPath}
const net = require('node:net');
require('node:fs').writeFileSync(__filename + '.argv', process.argv.slice(2).join('\\n'));
const at = process.argv.find((a) => a.startsWith('--unix-socket=')).slice(14);
net.createServer((c) => {
  const u = net.connect(${upstreamPort}, '127.0.0.1');
  for (const s of [c, u]) s.on('error', () => {});
  c.pipe(u).pipe(c);
}).listen(at, () => console.log('Starting to serve on ' + at));
`);
    session = await startProxySession(target, binary, { PATH: process.env.PATH }, kubercPath());
    const argv = await proxyArgv();
    expect(argv.filter((a) => /^--(port|address)/.test(a))).toEqual([]);
    const at = argv.find((a) => a.startsWith('--unix-socket='))!.slice(14);
    expect((await fs.stat(path.dirname(at))).mode & 0o777).toBe(0o700);

    expect((await get(session, '/api/v1/pods')).body).toBe('{"path":"/api/v1/pods"}');
    expect(seen[0]!.headers.host).toBe('127.0.0.1');
    upstream.on('upgrade', (_req, sock) => { upgraded.push(sock); sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\nhello'); });
    const { capturePort, sessionSecret } = session;
    const said = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: capturePort, path: `/${sessionSecret}/exec`,
        headers: { host: `127.0.0.1:${capturePort}`, connection: 'Upgrade', upgrade: 'x' } });
      req.on('upgrade', (_res, sock, head) => { sock.destroy(); resolve(head.toString()); });
      req.on('error', reject);
      req.end();
    });
    expect(said).toBe('hello');

    await session.stop();
    session = undefined;
    await expect(fs.stat(path.dirname(at))).rejects.toThrow(/ENOENT/);
  });

  it('leaves no folder behind when kubectl proxy does not start', async () => {
    // A temporary folder of its own: other tests are making and removing these in the real one.
    vi.stubEnv('TMPDIR', dir);
    try {
      await expect(startProxySession(target, await fakeKubectl('#!/bin/sh\nexit 1\n'), { PATH: process.env.PATH }, kubercPath())).rejects.toThrow(/exited with code 1/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await fs.readdir(dir)).filter((n) => n.startsWith('kubectlman-'))).toEqual([]);
  });

  it('passes no --reject-paths on an ordinary run, so kubectl’s default list stands', async () => {
    await start();
    const argv = await proxyArgv();
    // No `--reject-paths` at all: kubectl's own default list — which refuses the pod `exec` and
    // `attach` subresources — applies untouched. `--reject-paths=` (empty) is the one spelling
    // that switches the filter off; nothing here does that.
    expect(argv.filter((a) => a.startsWith('--reject-paths'))).toEqual([]);
    // And the accepted host set is narrowed to the single address layer B forwards with.
    expect(argv).toContain('--accept-hosts=^127\\.0\\.0\\.1$');
  });

  it('re-opens exec for an exec-classified run, and nothing else of what kubectl refuses by itself', async () => {
    session = await startProxySession(
      target, await okBinary(), { PATH: process.env.PATH, STUB_PORT: String(upstreamPort) }, kubercPath(),
      { subresource: 'exec' },
    );
    const argv = await proxyArgv();
    // kubectl's own list, in its own unescaped-dot spelling, without the one. It is narrowed, never
    // blanked: attach stays refused, and so does running something through a node, as in kubectl 1.38.
    expect(argv.filter((a) => a.startsWith('--reject-paths'))).toEqual(['--reject-paths=^/api/.*/pods/.*/attach,^/api/.*/nodes/.*/proxy/run']);
    expect(argv).toContain('--accept-hosts=^127\\.0\\.0\\.1$');
  });

  it('re-opens attach for a run that attaches, and keeps exec shut', async () => {
    session = await startProxySession(
      target, await okBinary(), { PATH: process.env.PATH, STUB_PORT: String(upstreamPort) }, kubercPath(),
      { subresource: 'attach' },
    );
    expect((await proxyArgv()).filter((a) => a.startsWith('--reject-paths'))).toEqual(['--reject-paths=^/api/.*/pods/.*/exec,^/api/.*/nodes/.*/proxy/run']);
  });

  it('starts layer A with the managed kuberc, which is the invocation that runs credential plugins', async () => {
    await start();
    // Not optional in the signature: without it kubectl discovers ~/.kube/kuberc, whose aliases
    // rewrite commands and whose defaults add flags.
    expect(await proxyArgv()).toContain(`--kuberc=${kubercPath()}`);
  });

  it('stop() does not return until the child is gone, even when it ignores SIGTERM', async () => {
    // A `stop()` that reports success while layer A still serves is the wrong failure direction
    // for the one process holding the user's real credentials and a bound loopback port -- and the
    // directory it then deleted holds the kubeconfig that child may still have open.
    session = await startProxySession(target, await stubbornBinary(), { PATH: process.env.PATH, STUB_PORT: String(upstreamPort) }, kubercPath());
    const pid = await proxyPid();
    const kubeconfig = session.kubeconfigPath;
    expect(isRunning(pid)).toBe(true);

    const started = Date.now();
    await session.stop();
    session = undefined;

    // TERM is ignored by this child, so the only thing that can have ended it is the escalation.
    expect(isRunning(pid)).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    // And the directory went after the child did, because stop() cannot finish before it.
    await expect(fs.stat(kubeconfig)).rejects.toThrow();
  }, 15_000);

  it('stop() returns as soon as a child that honours SIGTERM is gone', async () => {
    await start();
    const pid = await proxyPid();
    const kubeconfig = session!.kubeconfigPath;
    const started = Date.now();
    await session!.stop();
    session = undefined;
    expect(isRunning(pid)).toBe(false);
    // The grace is a bound on the pathological case, not a delay every stop pays.
    expect(Date.now() - started).toBeLessThan(900);
    await expect(fs.stat(kubeconfig)).rejects.toThrow();
  });

  it('stop() is safe to call twice, which every caller’s finally does', async () => {
    await start();
    const pid = await proxyPid();
    await session!.stop();
    await session!.stop();
    session = undefined;
    expect(isRunning(pid)).toBe(false);
  });

  it('rejects when kubectl proxy exits without announcing a port, and does not echo its stderr unredacted', async () => {
    const bin = await fakeKubectl('#!/bin/sh\necho "exec: executable /Users/jane.doe/helper failed" >&2\nexit 3\n');
    const err = await startProxySession(target, bin, {}, kubercPath()).then(() => undefined, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).not.toContain('jane.doe');
  });

  it('removes helper commands from the user kubeconfig out of a startup error', async () => {
    const kc = path.join(dir, 'user-config');
    await fs.writeFile(kc, 'users:\n- name: u\n  user:\n    exec:\n      command: aws-acct-123456789-login\n');
    const bin = await fakeKubectl('#!/bin/sh\necho "getting credentials: aws-acct-123456789-login blew up" >&2\nexit 3\n');
    const err = await startProxySession(target, bin, { KUBECONFIG: kc }, kubercPath()).then(() => undefined, (e: Error) => e);
    expect(err!.message).toContain('blew up');
    expect(err!.message).not.toContain('acct-123456789');
  });
});

/**
 * The generated kubeconfig has to work with a REAL client-go, because the mechanism carrying the
 * session secret was chosen against measured kubectl behaviour and not from the docs: a `token:`
 * in the user entry is silently dropped over plain HTTP (clientmd only reads the user block when
 * the transport is TLS), so the secret rides the server URL's path instead. A stand-in client
 * would happily send either, which is exactly why one cannot settle this.
 */
const realKubectl = await (async (): Promise<string | undefined> => {
  if (!posixOnly) return undefined;
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!entry) continue;
    const candidate = path.join(entry, 'kubectl');
    try {
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch { /* not here */ }
  }
  return undefined;
})();

describe.skipIf(realKubectl === undefined)('the generated kubeconfig, driven by a real kubectl', () => {
  it('authenticates to the capture listener and is forwarded with the secret removed', async () => {
    const s = await start();
    await new Promise<void>((resolve) => {
      execFile(
        realKubectl!,
        ['get', 'pods', '--request-timeout=5s'],
        { env: { PATH: '/usr/bin:/bin', KUBECONFIG: s.kubeconfigPath, HOME: os.tmpdir() } },
        () => resolve(),
      );
    });
    // It reached the listener, was admitted, and arrived upstream without the secret in the path.
    expect(seen.length).toBeGreaterThan(0);
    for (const r of seen) {
      expect(r.url!.startsWith('/')).toBe(true);
      expect(r.url).not.toContain(s.sessionSecret);
    }
    expect(seen.some((r) => r.url!.startsWith('/api'))).toBe(true);
    expect(s.calls().length).toBeGreaterThan(0);
    expect(JSON.stringify(s.calls())).not.toContain(s.sessionSecret);
  }, 20_000);
});

describe('splitSessionPath', () => {
  it.each([
    ['/abc/api/v1/pods', 'abc', '/api/v1/pods'],
    ['/abc/api?timeout=5s', 'abc', '/api?timeout=5s'],
    ['/abc', 'abc', '/'],
    ['/abc/', 'abc', '/'],
    ['/abc?x=1', 'abc', '/?x=1'],
    ['/', '', '/'],
    // The query may itself contain a slash; only the path is split.
    ['/abc/api?fieldSelector=a/b', 'abc', '/api?fieldSelector=a/b'],
  ])('splits %j into %j + %j', (url, segment, rest) => {
    expect(splitSessionPath(url)).toEqual({ segment, rest });
  });

  it('understands origin-form only, so anything else fails closed', () => {
    // An absolute-form or authority-form request line never yields a segment, so it can never
    // match the secret. Refusing beats parsing a form this listener has no business serving.
    for (const url of ['http://127.0.0.1:1/abc/api', '127.0.0.1:1', '', 'abc/api', '*']) {
      expect(splitSessionPath(url)).toBeUndefined();
    }
  });
});

describe('readUpstream listener cleanup', () => {
  const fakeChild = () => {
    const signals: string[] = [];
    const c = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(),
      // As a real ChildProcess reads before it exits, which is what the ending checks.
      exitCode: null as number | null, signalCode: null as string | null,
      kill: (sig?: string) => { signals.push(sig ?? 'SIGTERM'); return true; },
      signals,
    });
    return c as unknown as ChildProcess & { stdout: EventEmitter; stderr: EventEmitter; exitCode: number | null; signals: string[] };
  };
  const counts = (c: ReturnType<typeof fakeChild>) =>
    [c.stdout.listenerCount('data'), c.stderr.listenerCount('data'), c.listenerCount('error'), c.listenerCount('exit')];

  it('removes every listener once the port is read, so later stderr is not retained', async () => {
    const c = fakeChild();
    const p = readUpstream(c, []);
    expect(counts(c)).toEqual([1, 1, 1, 1]);
    c.stderr.emit('data', Buffer.from('exec: executable /Users/jane.doe/helper failed'));
    c.stdout.emit('data', Buffer.from('Starting to serve on 127.0.0.1:4321\n'));
    await expect(p).resolves.toEqual({ host: '127.0.0.1', port: 4321 });
    expect(counts(c)).toEqual([0, 0, 0, 0]);
  });
  it('removes every listener when it fails, and the error carries no helper path', async () => {
    const c = fakeChild();
    const p = readUpstream(c, ['/opt/acct-9/helper']);
    c.stderr.emit('data', Buffer.from('exec: executable /opt/acct-9/helper failed'));
    c.exitCode = 1; // node sets this before it emits
    c.emit('exit', 1);
    const err = await p.then(() => undefined, (e: Error) => e);
    expect(err!.message).not.toContain('acct-9');
    expect(counts(c)).toEqual([0, 0, 0, 0]);
    // A child that has already exited is not signalled at all.
    expect(c.signals).toEqual([]);
  });

  it('escalates a startup failure to SIGKILL, since nothing holds that child afterwards', async () => {
    // The failure paths that leave the child ALIVE are an 'error' event and the port timeout, and
    // `startProxySession` throws on both, so there is no stop() to clean up later. A bare kill()
    // there left a proxy that ignores SIGTERM running with nobody holding a reference to it.
    const c = fakeChild();
    const p = readUpstream(c, []);
    c.emit('error', new Error('spawn failed'));
    expect(await p.then(() => undefined, (e: Error) => e)).toBeInstanceOf(Error);
    expect(c.signals).toEqual(['SIGTERM']);
    expect(counts(c)).toEqual([0, 0, 0, 1]); // the ending's own listener, while it waits
    await new Promise((r) => setTimeout(r, 1200));
    expect(c.signals).toEqual(['SIGTERM', 'SIGKILL']);
  }, 10_000);
});

/**
 * A long-lived response is the case layer B had never had: `logs -f` holds one open for as long as
 * the user watches it. Measured against the real chain before this existed: SIGKILL layer A under a
 * follow and `kubectl logs -f --request-timeout=0` sat there with its stdin, stdout and the pod all
 * fine, waiting on a response that no longer had anything behind it, until the stream's one-hour
 * ceiling. `ures.pipe(res)` does not end `res` when the source dies, and `ures` had no `error`
 * listener at all, so an ECONNRESET there would have been an unhandled event on the server.
 *
 * Destroyed rather than ended: ending writes the terminating chunk, which tells the client the body
 * finished, and it did not. kubectl reads the truncated connection as `unexpected EOF` and exits 1,
 * which is the truth and what the stream then reports.
 */
describe.skipIf(!posixOnly)('an upstream that dies mid-response', () => {
  /** Resolves with how the client's response ended, or 'hung' if it did not end at all. */
  const howItEnds = (s: ProxySession, p: string) =>
    new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve('hung'), 2000);
      const settle = (how: string) => { clearTimeout(timer); resolve(how); };
      const req = http.request({ host: '127.0.0.1', port: s.capturePort, path: `/${s.sessionSecret}${p}`,
        headers: { host: `127.0.0.1:${s.capturePort}` } }, (res) => {
        res.on('data', () => {});
        res.on('end', () => settle('ended'));
        res.on('aborted', () => settle('aborted'));
        res.on('error', (e: NodeJS.ErrnoException) => settle('error:' + String(e.code)));
      });
      req.on('error', (e: NodeJS.ErrnoException) => settle('request-error:' + String(e.code)));
      req.end();
    });

  it('does not leave the client waiting on a response with nothing behind it', async () => {
    const s = await start();
    expect(await howItEnds(s, '/dies')).not.toBe('hung');
  }, 10_000);

  /** The other event: a body the HTTP parser cannot read, rather than one that stops arriving. */
  it('does not leave the client waiting on a body that cannot be parsed either', async () => {
    const s = await start();
    expect(await howItEnds(s, '/garbage')).not.toBe('hung');
  }, 10_000);

  it('records the call it had already started', async () => {
    const s = await start();
    await howItEnds(s, '/dies');
    expect(s.calls().map((c) => c.path)).toEqual(['/dies']);
  }, 10_000);

  it('does not append its own bytes to a response the cluster had already begun', async () => {
    const s = await start();
    const seenBytes: string[] = [];
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      const req = http.request({ host: '127.0.0.1', port: s.capturePort, path: `/${s.sessionSecret}/dies`,
        headers: { host: `127.0.0.1:${s.capturePort}` } }, (res) => {
        res.on('data', (c: Buffer) => seenBytes.push(c.toString()));
        for (const ev of ['end', 'aborted', 'error']) res.on(ev, () => { clearTimeout(timer); resolve(); });
      });
      req.on('error', () => { clearTimeout(timer); resolve(); });
      req.end();
    });
    // Whatever the client got, it is the cluster's own bytes. `upstream unavailable` is a body for
    // a request that never started, not a sentence to splice into a log the user is reading.
    expect(seenBytes.join('')).toBe('one\n');
  }, 10_000);
});

describe('late child errors', () => {
  it('a child error after the port was read does not throw as an unhandled event', async () => {
    const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true }) as unknown as ChildProcess;
    const p = readUpstream(c, []);
    c.stdout!.emit('data', Buffer.from('Starting to serve on 127.0.0.1:1\n'));
    await p;
    expect(() => c.emit('error', new Error('late'))).toThrow(); // readUpstream alone leaves it unhandled
    guardLateErrors(c);
    expect(() => c.emit('error', new Error('late'))).not.toThrow();
  });

  it('survives kill() emitting an error synchronously on the failure path, with the guard attached first', async () => {
    const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }) as unknown as ChildProcess;
    (c as unknown as { kill: () => boolean }).kill = () => { c.emit('error', new Error('EPERM')); return true; };
    guardLateErrors(c);
    const p = readUpstream(c, []);
    expect(() => c.emit('exit', 1)).not.toThrow();
    await expect(p).rejects.toThrow(/exited with code 1/);
  });
});

/**
 * `Warning` is how the apiserver says a request touched a deprecated API, and how Pod Security,
 * validating webhooks and field validation report back. Parsed outside the posix guard because it
 * is pure.
 */
/** As kubectl 1.36.1 and 1.38.0 write it, after whatever the sign-in program wrote. */
const notSent = (why: string): string => `E1226 10:52:00.403396   16951 proxy_server.go:147] Error while proxying request: ${why}\n`;
const SIGNED_OUT = 'ERROR: You do not currently have an active account selected.\nPlease run:\n\n  $ gcloud auth login';
const FAILED = notSent('getting credentials: exec: executable /x/gke-gcloud-auth-plugin failed with exit code 1');

describe('whyNotSignedIn', () => {
  it('is what the sign-in program said, once, however many requests asked for it', () => {
    expect(whyNotSignedIn(`${SIGNED_OUT}\n${FAILED}`.repeat(5))).toBe(SIGNED_OUT);
  });

  it('is that too when the program does not end its last line', () => {
    expect(whyNotSignedIn(`${SIGNED_OUT}${FAILED}`.repeat(2))).toBe(SIGNED_OUT);
  });

  it('is what kubectl makes of a program that said nothing', () => {
    expect(whyNotSignedIn(FAILED.repeat(2))).toBe('exec: executable /x/gke-gcloud-auth-plugin failed with exit code 1');
    const missing = 'exec: executable aws not found\n\nIt looks like you are trying to use a client-go credential plugin that is not installed.\n\nInstall it from https://example.com';
    expect(whyNotSignedIn(notSent(`getting credentials: ${missing}`))).toBe(missing);
  });

  it('is nothing for a program that was not allowed, which the app asks about itself', () => {
    expect(whyNotSignedIn(notSent('getting credentials: plugin "/x/aws" not allowed: policy set to "DenyAll"'))).toBeUndefined();
    expect(whyNotSignedIn(notSent('getting credentials: plugin path "/x/aws" is not permitted by the credential plugin allowlist'))).toBeUndefined();
  });

  it('is nothing when the program did sign in, whatever it said, and the cluster was not there', () => {
    expect(whyNotSignedIn('')).toBeUndefined();
    expect(whyNotSignedIn('this version is old\n')).toBeUndefined();
    expect(whyNotSignedIn(`this version is old\n${notSent('dial tcp 10.0.0.1:443: i/o timeout')}`)).toBeUndefined();
  });
});

describe('whyNotReached', () => {
  it('is the reason of the last request that did not get there', () => {
    expect(whyNotReached(notSent('dial tcp 10.0.0.1:443: i/o timeout') + notSent('dial tcp 127.0.0.1:1: connect: connection refused')))
      .toBe('dial tcp 127.0.0.1:1: connect: connection refused');
  });

  it('is nothing when all is well, when nobody was signed in, and when somebody stopped it', () => {
    for (const fine of ['', 'this version is old\n', FAILED, notSent('context canceled')]) expect(whyNotReached(fine)).toBeUndefined();
  });
});

describe.skipIf(!posixOnly)('a session in which the sign-in program fails', () => {
  const failing = async (says: string) => (session = await startProxySession(
    target,
    await fakeKubectl('#!/bin/sh\nprintf \'%s\' "$STUB_SAYS" >&2\necho "Starting to serve on 127.0.0.1:$STUB_PORT"\nexec sleep 600\n'),
    { PATH: process.env.PATH, STUB_PORT: String(upstreamPort), STUB_SAYS: says }, kubercPath(),
  ));

  it('knows what the program said', async () => {
    const s = await failing(`${SIGNED_OUT}\n${FAILED}`);
    await get(s, '/unsigned');
    expect(s.signInFailure()).toBe(SIGNED_OUT);
  });

  it('does not bring it up once the cluster has answered', async () => {
    const s = await failing(`${SIGNED_OUT}\n${FAILED}`);
    await get(s, '/unsigned');
    await get(s, '/api');
    expect(s.signInFailure()).toBeUndefined();
  });

  it('keeps the end of a long story', async () => {
    const s = await failing(`${'x'.repeat(100_000)} and that was it\n${FAILED}`);
    await get(s, '/unsigned');
    expect(s.signInFailure()).toMatch(/x and that was it$/);
    expect(s.signInFailure()!.length).toBeLessThan(20_000);
  });
});

/** The program goes first, and the command has all its time left when it starts. */
describe.skipIf(!posixOnly)('a session for a cluster that signs in with a program', () => {
  const NOBODY = 'getting credentials: exec: executable /x/aws failed with exit code 1';
  const fails = (res: http.ServerResponse): void => { res.statusCode = 500; res.end(NOBODY); };
  const says = (words: string): string => `printf '%s\\n' '${words}' 'E1226 10:52:00.403396   16951 proxy_server.go:147] Error while proxying request: ${NOBODY}' >&2\n`;
  const serves = '#!/bin/sh\necho $$ > "$0.pid"\necho "Starting to serve on 127.0.0.1:$STUB_PORT"\n';
  const env = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, STUB_PORT: String(upstreamPort) });
  const urls = (): (string | undefined)[] => seen.map((r) => r.url);

  it('signs in before the command starts, which does not count as a call of that command', async () => {
    session = await startProxySession(target, await okBinary(), env(), kubercPath(), { signIn: { program: 'aws', by: createSignIns() } });
    expect(urls()).toEqual(['/version']);
    expect(session.calls()).toEqual([]);
    expect((await get(session, '/api')).status).toBe(200);
    expect(session.calls().map((c) => c.path)).toEqual(['/api']);
    expect(session.signInFailure()).toBeUndefined();
  });

  it('answers for the cluster when nobody gets signed in, and does not run the program again', async () => {
    onVersion = fails;
    const binary = await fakeKubectl(`${serves}${says('Please run: aws sso login')}exec sleep 600\n`);
    session = await startProxySession(target, binary, env(), kubercPath(), { signIn: { program: 'aws', by: createSignIns() } });
    expect(session.signInFailure()).toBe('Please run: aws sso login');
    expect(isRunning(await proxyPid())).toBe(false);
    const answer = await get(session, '/api/v1/pods');
    expect(answer).toEqual({ status: 500, body: 'getting credentials: nobody is signed in' });
    expect(session.calls()).toMatchObject([{ path: '/api/v1/pods', status: 500 }]);
    expect(urls()).toEqual(['/version']);
    expect(session.signInFailure()).toBe('Please run: aws sso login');
  });

  it('gives the program a terminal when it wants one, and what is typed gets there', async () => {
    let held: http.ServerResponse | undefined;
    // The program starts with the first request to each proxy. What it says before that has nobody to hear it.
    const asked = path.join(dir, 'asked');
    onVersion = (res) => { void fs.writeFile(asked, ''); if (urls().length === 1) fails(res); else held = res; };
    // The script is `kubectl proxy` and the program in one, so there is no program under it to find.
    const by = createSignIns({ programs: async () => [99999999] });
    const leave = by.watch(() => {});
    const asks = `while [ ! -f '${asked}' ]; do sleep 0.05; done; rm '${asked}'\n` + 'if [ -t 0 ]; then printf "Code: "; read code; echo "got $code"; else ' + says('no terminal').trim() + '; fi\nexec sleep 600\n';
    const starting = startProxySession(target, await fakeKubectl(serves + asks), env(), kubercPath(), { signIn: { program: 'aws', by } });
    await vi.waitFor(() => { expect(by.list()[0]).toMatchObject({ targetId: 't', terminal: true, said: expect.stringMatching(/Code: $/) as string }); }, { timeout: 8000 });
    by.get(by.list()[0]!.id)!.write('123456\r');
    await vi.waitFor(() => { expect(by.list()[0]!.said).toMatch(/got 123456/); });
    held!.end('{}');
    session = await starting;
    leave();
    expect(session.signInFailure()).toBeUndefined();
    expect((await get(session, '/api')).status).toBe(200);
  });

  it('leaves nothing behind when it is stopped while the program waits', async () => {
    onVersion = () => {};
    const by = createSignIns({ programs: async () => [process.pid] });
    const mine = new AbortController();
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const starting = startProxySession(target, await okBinary(), env(), kubercPath(), { signIn: { program: 'aws', by }, signal: mine.signal });
    await vi.waitFor(() => { expect(urls()).toEqual(['/version']); });
    mine.abort();
    session = await starting;
    kill.mockRestore();
    expect(session.signInFailure()).toBe('Stopped before anybody was signed in.');
    expect(isRunning(await proxyPid())).toBe(false);
  });
});

describe('warningHeaders', () => {
  it('returns the quoted text of each Warning, dropping the code and agent', () => {
    expect(warningHeaders(['Warning', '299 - "v1 Widget is deprecated"'])).toEqual(['v1 Widget is deprecated']);
  });

  it('keeps two warnings separate even when one contains ", " -- what headers.warning cannot do', () => {
    const raw = [
      'Warning', '299 - "a != false (set a=false), unrestricted b (set b=[\\"ALL\\"])"',
      'Warning', '299 - "second"',
    ];
    expect(warningHeaders(raw)).toEqual(['a != false (set a=false), unrestricted b (set b=["ALL"])', 'second']);
    // The property this exists for, stated as a test: Node's own joining is lossy here, so a
    // parser reading `headers.warning` and splitting it would see THREE warnings where the server
    // sent two, two of them cut mid-sentence.
    expect(raw.filter((_, i) => i % 2 === 1).join(', ').split(', ')).toHaveLength(3);
  });

  it('unescapes quoted-pairs and nothing else', () => {
    expect(warningHeaders(['Warning', '299 - "says \\"hi\\" and a back\\\\slash"']))
      .toEqual(['says "hi" and a back\\slash']);
  });

  it('matches the header name case-insensitively and ignores every other header', () => {
    expect(warningHeaders(['Content-Type', 'application/json', 'WARNING', '299 - "x"', 'Audit-Id', 'y']))
      .toEqual(['x']);
  });

  it('keeps a malformed value verbatim rather than dropping what the server said', () => {
    expect(warningHeaders(['Warning', 'not the shape at all'])).toEqual(['not the shape at all']);
    expect(warningHeaders(['Warning', '299 - unquoted text'])).toEqual(['299 - unquoted text']);
  });

  it('drops an empty one and tolerates an odd-length raw list', () => {
    expect(warningHeaders(['Warning', '299 - ""'])).toEqual([]);
    expect(warningHeaders(['Warning'])).toEqual([]);
    expect(warningHeaders([])).toEqual([]);
  });

  it('bounds both the count and the size, because this is text a server chose', () => {
    const many = Array.from({ length: 40 }, () => ['Warning', '299 - "x"']).flat();
    expect(warningHeaders(many)).toHaveLength(16);
    const long = warningHeaders(['Warning', `299 - "${'y'.repeat(9000)}"`]);
    expect(long[0]).toHaveLength(2048);
  });
});

describe.skipIf(!posixOnly)('Warning headers on a recorded call', () => {
  it('records each one, in order, and leaves the client response untouched', async () => {
    const s = await start();
    const r = await get(s, '/warn');
    expect(r.status).toBe(200);
    const [c] = s.calls();
    expect(c!.warnings).toEqual([
      'would violate PodSecurity: a != false (set a=false), unrestricted b (set b=["ALL"])',
      'v1 Widget is deprecated',
    ]);
  });

  it('leaves the field absent when the server sent none', async () => {
    const s = await start();
    await get(s, '/api/v1/nodes');
    expect(s.calls()[0]).not.toHaveProperty('warnings');
  });

  it('keeps a malformed warning beside the well-formed ones', async () => {
    const s = await start();
    await get(s, '/warn-malformed');
    expect(s.calls()[0]!.warnings).toContain('not-the-shape-at-all');
    expect(s.calls()[0]!.warnings).toHaveLength(3);
  });

  it('redacts a warning before recording it: a header is text the server chose', async () => {
    const s = await start();
    await get(s, '/warn-secret');
    const w = s.calls()[0]!.warnings!.join('\n');
    expect(w).not.toContain(os.homedir());
    expect(w).toContain('[redacted]');
  });
});
