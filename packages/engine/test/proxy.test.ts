import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Binary } from '../src/binaries.js';
import type { Target } from '../src/kubeconfig.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { guardLateErrors, readPort, startProxySession, type ProxySession } from '../src/proxy.js';

const target: Target = { id: 't', context: 'ctx', namespace: 'default', server: 'https://example.invalid' };
const PW = 'aHVudGVyMg==';

let upstream: http.Server;
let upstreamPort: number;
let seen: http.IncomingMessage[];
let dir: string;
let session: ProxySession | undefined;
let upgraded: { destroy(): unknown }[];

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

function get(port: number, p: string, opts: http.RequestOptions = {}, body?: string): Promise<{ status: number; body: string }> {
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

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'proxytest-'));
  seen = [];
  upgraded = [];
  upstream = http.createServer((req, res) => {
    seen.push(req);
    if (req.url?.startsWith('/slow')) return void setTimeout(() => res.end('{}'), 60);
    if (req.url?.includes('/secrets')) {
      res.setHeader('content-type', 'application/json');
      return void res.end(JSON.stringify({ kind: 'Secret', metadata: { name: 'y' }, data: { password: PW } }));
    }
    if (req.url === '/notfound') { res.statusCode = 404; return void res.end('{"kind":"Status"}'); }
    if (req.url === '/text') return void res.end('plain text ' + PW);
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

describe('startProxySession', () => {
  it('forwards a request to the upstream and records one call with a real status and duration', async () => {
    const s = await start();
    const r = await get(s.capturePort, '/slow');
    expect(r.status).toBe(200);
    const [c] = s.calls();
    expect(s.calls()).toHaveLength(1);
    expect(c).toMatchObject({ verb: 'GET', path: '/slow', status: 200, responseBody: {} });
    expect(c!.ms).toBeGreaterThanOrEqual(50);
    await get(s.capturePort, '/notfound');
    expect(s.calls().find((x) => x.path === '/notfound')?.status).toBe(404);
  });

  it('correlates concurrent requests independently', async () => {
    const s = await start();
    await Promise.all(['/api/v1/namespaces', '/api/v1/nodes', '/version'].map((p) => get(s.capturePort, p)));
    const calls = s.calls();
    expect(calls.map((c) => c.path).sort()).toEqual(['/api/v1/namespaces', '/api/v1/nodes', '/version']);
    expect(new Set(calls.map((c) => c.id)).size).toBe(3);
    for (const c of calls) expect(c.responseBody).toEqual({ path: c.path });
  });

  it('redacts a Secret response before it is recorded, but still delivers it to the client', async () => {
    const s = await start();
    const r = await get(s.capturePort, '/api/v1/namespaces/x/secrets/y');
    expect(r.body).toContain(PW);
    const [c] = s.calls();
    expect(JSON.stringify(c)).not.toContain(PW);
    expect(c!.redacted).toContain('data');
  });

  it('redacts a Secret request body', async () => {
    const s = await start();
    await get(s.capturePort, '/api/v1/namespaces/x/secrets', { headers: { 'content-type': 'application/json' } }, JSON.stringify({ kind: 'Secret', data: { p: PW } }));
    expect(JSON.stringify(s.calls())).not.toContain(PW);
  });

  it('withholds a body it cannot parse rather than recording it', async () => {
    const s = await start();
    await get(s.capturePort, '/text');
    const [c] = s.calls();
    expect(JSON.stringify(c)).not.toContain(PW);
    expect(c!.redacted).toContain('body');
  });

  it('does not forward credential or impersonation headers upstream', async () => {
    const s = await start();
    await get(s.capturePort, '/version', { headers: { Authorization: 'Bearer t', 'Impersonate-User': 'root', Cookie: 'c', Accept: 'application/json' } });
    const h = seen[0]!.headers;
    expect(h.authorization).toBeUndefined();
    expect(h['impersonate-user']).toBeUndefined();
    expect(h.cookie).toBeUndefined();
    expect(h.accept).toBe('application/json');
  });

  it('writes a generated kubeconfig containing no credentials', async () => {
    const s = await start();
    const text = await fs.readFile(s.kubeconfigPath, 'utf8');
    expect(text).toContain(`http://127.0.0.1:${s.capturePort}`);
    expect(text).not.toMatch(/token|client-key|exec|password/);
    expect((await fs.stat(s.kubeconfigPath)).mode & 0o077).toBe(0);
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
    await expect(get(s.capturePort, '/version')).resolves.toBeDefined();
  });

  it('pipes an upgrade request through to the upstream', async () => {
    upstream.on('upgrade', (req, sock) => {
      upgraded.push(sock);
      sock.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: SPDY/3.1\r\n\r\n');
      sock.on('data', (d) => sock.write(d));
    });
    const s = await start();
    const echoed = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: s.capturePort, path: '/api/v1/namespaces/x/pods/p/exec', headers: { Connection: 'Upgrade', Upgrade: 'SPDY/3.1' } });
      req.on('upgrade', (_res, sock) => { sock.write('ping'); sock.on('data', (d) => { sock.destroy(); resolve(d.toString()); }); });
      req.on('error', reject);
      req.end();
    });
    expect(echoed).toBe('ping');
    expect(s.calls().find((c) => c.path.endsWith('/exec'))?.status).toBe(101);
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
    expect(Date.now() - started).toBeLessThan(500);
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

describe('readPort listener cleanup', () => {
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
    const p = readPort(c, []);
    expect(counts(c)).toEqual([1, 1, 1, 1]);
    c.stderr.emit('data', Buffer.from('exec: executable /Users/jane.doe/helper failed'));
    c.stdout.emit('data', Buffer.from('Starting to serve on 127.0.0.1:4321\n'));
    await expect(p).resolves.toBe(4321);
    expect(counts(c)).toEqual([0, 0, 0, 0]);
  });
  it('removes every listener when it fails, and the error carries no helper path', async () => {
    const c = fakeChild();
    const p = readPort(c, ['/opt/acct-9/helper']);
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
    const p = readPort(c, []);
    c.emit('error', new Error('spawn failed'));
    expect(await p.then(() => undefined, (e: Error) => e)).toBeInstanceOf(Error);
    expect(c.signals).toEqual(['SIGTERM']);
    expect(counts(c)).toEqual([0, 0, 0, 1]); // the ending's own listener, while it waits
    await new Promise((r) => setTimeout(r, 1200));
    expect(c.signals).toEqual(['SIGTERM', 'SIGKILL']);
  }, 10_000);
});

describe('late child errors', () => {
  it('a child error after the port was read does not throw as an unhandled event', async () => {
    const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true }) as unknown as ChildProcess;
    const p = readPort(c, []);
    c.stdout!.emit('data', Buffer.from('Starting to serve on 127.0.0.1:1\n'));
    await p;
    expect(() => c.emit('error', new Error('late'))).toThrow(); // readPort alone leaves it unhandled
    guardLateErrors(c);
    expect(() => c.emit('error', new Error('late'))).not.toThrow();
  });

  it('survives kill() emitting an error synchronously on the failure path, with the guard attached first', async () => {
    const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }) as unknown as ChildProcess;
    (c as unknown as { kill: () => boolean }).kill = () => { c.emit('error', new Error('EPERM')); return true; };
    guardLateErrors(c);
    const p = readPort(c, []);
    expect(() => c.emit('exit', 1)).not.toThrow();
    await expect(p).rejects.toThrow(/exited with code 1/);
  });
});
