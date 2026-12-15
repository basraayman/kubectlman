/**
 * The proxy chain: kubectl talks to a loopback listener we own, which forwards to
 * `kubectl proxy`, which holds the credentials.
 *
 *   kubectl --kubeconfig <generated> ──► layer B (this file, records) ──► layer A (kubectl proxy) ──► cluster
 *
 * The generated kubeconfig has no credentials at all: they stay where kubectl keeps them, in the
 * user's own kubeconfig, read only by layer A. Layer B records a WireCall per exchange, with each
 * body passed through `redact` first. What the client receives is never altered; only what is
 * remembered is.
 *
 * Bodies are recorded only if they are complete JSON under the size cap. Anything else (text
 * logs, a body cut off by the cap, a stream that does not parse) is withheld: the call is still
 * recorded, with the body replaced by a marker and `redacted` naming `body`. The query string is
 * not recorded, because it can carry field selectors and continue tokens.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';
import type { Binary } from './binaries.js';
import { kubercArgs } from './childenv.js';
import type { Target } from './kubeconfig.js';
import { credentialHelperPaths, redact, redactText } from './trace.js';

export { redact } from './trace.js';

export type WireCall = {
  id: string; verb: string; path: string; status: number; ms: number;
  requestBody?: unknown; responseBody?: unknown; redacted: string[];
};
export type ProxySession = {
  capturePort: number;
  kubeconfigPath: string;
  calls(): WireCall[];
  stop(): Promise<void>;
};

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const PORT_TIMEOUT_MS = 15_000;
const BODY_WITHHELD = '[withheld: body was not complete JSON within the size cap]';

/** Never passed upstream: layer A owns the credentials, and a caller must not be able to add or swap any. */
const STRIPPED_REQUEST = /^(authorization|proxy-authorization|cookie|impersonate-.*|x-remote-.*)$/i;
const HOP = new Set(['host', 'accept-encoding']);

class Capture {
  private chunks: Buffer[] = [];
  private size = 0;
  overflow = false;
  push(c: Buffer): void {
    if (this.overflow) return;
    this.size += c.length;
    if (this.size > MAX_BODY_BYTES) { this.overflow = true; this.chunks = []; return; }
    this.chunks.push(c);
  }
  /** `undefined` means there was no body to record. */
  record(urlPath: string): { body?: unknown; redacted: string[] } {
    if (this.size === 0) return { redacted: [] };
    if (this.overflow) return { body: BODY_WITHHELD, redacted: ['body'] };
    const parsed = parseJsonBody(Buffer.concat(this.chunks).toString('utf8'));
    if (parsed === undefined) return { body: BODY_WITHHELD, redacted: ['body'] };
    const r = redact(urlPath, parsed.value);
    return { body: r.body, redacted: r.redacted };
  }
}

/** One JSON document, or a stream of them one per line (a watch). Anything else is not recorded. */
function parseJsonBody(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    const lines = text.split('\n').filter((l) => l.trim() !== '');
    if (lines.length < 2) return undefined;
    try {
      return { value: lines.map((l) => JSON.parse(l) as unknown) };
    } catch {
      return undefined;
    }
  }
}

function forwardHeaders(h: http.IncomingHttpHeaders, upstreamPort: number): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) if (!STRIPPED_REQUEST.test(k) && !HOP.has(k.toLowerCase())) out[k] = v;
  out.host = `127.0.0.1:${upstreamPort}`;
  return out;
}

/**
 * Resolves with the port `kubectl proxy` chose, read from its "Starting to serve on" line. The
 * listeners come off as soon as it settles: stderr is kept only while it can still go into an
 * error, never for the life of the session.
 */
export function readPort(child: ChildProcess, literals: readonly string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const settle = () => {
      clearTimeout(timer);
      child.stdout!.off('data', onOut);
      child.stderr!.off('data', onErr);
      child.off('error', onError);
      child.off('exit', onExit);
      out = err = '';
    };
    const fail = (why: string) => {
      // stderr from a credential plugin can name the helper; it must not travel in an Error.
      const detail = redactText(err, { literals, secretContext: false }).text.trim().slice(0, 500);
      settle();
      // Not awaited: `fail` rejects now, and nothing is left holding this child afterwards —
      // `startProxySession` throws, so there is no `stop()` to clean up later. The escalation
      // runs to completion on its own.
      void endProxyChild(child);
      reject(new Error(`kubectl proxy ${why}: ${detail}`));
    };
    const onOut = (d: Buffer) => {
      out += d.toString();
      const m = /Starting to serve on 127\.0\.0\.1:(\d+)/.exec(out);
      if (m) { settle(); resolve(Number(m[1])); }
    };
    const onErr = (d: Buffer) => { if (err.length < 64 * 1024) err += d.toString(); };
    const onError = (e: Error) => fail(`failed to start (${e.message})`);
    const onExit = (code: number | null) => fail(`exited with code ${code} before reporting a port`);
    const timer = setTimeout(() => fail('did not report a port in time'), PORT_TIMEOUT_MS);
    child.stdout!.on('data', onOut);
    child.stderr!.on('data', onErr);
    child.on('error', onError);
    child.on('exit', onExit);
  });
}

/** readPort detaches its own listeners when it settles; an unhandled 'error' event would take the process down. */
export function guardLateErrors(child: ChildProcess): void {
  child.on('error', () => {});
}

/**
 * How long layer A gets to exit on its own after each signal. `kubectl proxy` goes on the first
 * SIGTERM in milliseconds; the grace exists only for the case where something does not, which is
 * the only case where any of this matters.
 */
const STOP_GRACE_MS = 1000;

const hasExited = (child: ChildProcess): boolean =>
  typeof child.exitCode === 'number' || typeof child.signalCode === 'string';

/**
 * End layer A, and do not return until it is gone: SIGTERM, then SIGKILL after the grace.
 *
 * `child.kill()` on its own is not an ending. It sends a default SIGTERM and returns immediately,
 * so a caller cannot tell a stopped proxy from a running one, and a signal that is ignored or
 * slow leaves the process serving. Layer A is the one process in this system that holds the
 * user's real credentials and a bound loopback port, which makes "reported stopped while still
 * serving" the wrong failure direction for it specifically — and the caller then deleted the
 * directory holding the kubeconfig that child may still have had open.
 *
 * This is the same shape the runner uses for the command child, where a `timeout` without
 * `killSignal: 'SIGKILL'` was measured leaving a hung child running 8 seconds past its deadline.
 * Returns once the child is gone, or once both signals have been sent and waited out, which is
 * everything a process can do about another one.
 */
export async function endProxyChild(child: ChildProcess): Promise<void> {
  if (hasExited(child)) return;
  // Attached once, before the first signal: a child that goes on the TERM must not be missed
  // between the two waits. Removed on the way out, so nothing of this outlives the call.
  let onExit!: () => void;
  const exited = new Promise<'exited'>((resolve) => {
    onExit = () => resolve('exited');
    child.once('exit', onExit);
  });
  try {
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      child.kill(signal);
      let timer: NodeJS.Timeout | undefined;
      try {
        const waited = new Promise<'waited'>((resolve) => {
          timer = setTimeout(() => resolve('waited'), STOP_GRACE_MS);
        });
        if ((await Promise.race([exited, waited])) === 'exited') return;
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    child.off('exit', onExit);
  }
}

/**
 * Credential helper commands from the kubeconfig(s) kubectl will read, so they can be removed by
 * exact string. Exported because the runner needs the same literals for the child's own output:
 * the child's KUBECONFIG is the credential-free generated one, so it cannot compute them itself.
 */
export async function helperLiterals(env: NodeJS.ProcessEnv): Promise<string[]> {
  const files = (env.KUBECONFIG ?? '').split(path.delimiter).filter(Boolean);
  const out: string[] = [];
  for (const f of files) {
    try {
      out.push(...credentialHelperPaths(await fs.readFile(f, 'utf8')));
    } catch {
      /* unreadable: the home-path rule and error-shape rules still apply */
    }
  }
  return out;
}

/**
 * @param kubercPath the app-managed kuberc. REQUIRED, and deliberately not optional: layer A is
 *   the kubectl invocation that actually runs credential plugins, so it is the one that most
 *   needs the managed policy, and an optional parameter let a call site run it with none and
 *   fall back to discovering the user's own `~/.kube/kuberc`. It travels in argv because KUBERC
 *   in the environment and `--kuberc` are mutually exclusive (see childenv.ts).
 */
export async function startProxySession(
  target: Target,
  binary: Binary,
  env: NodeJS.ProcessEnv,
  kubercPath: string,
): Promise<ProxySession> {
  const literals = await helperLiterals(env);
  // Layer A. `--reject-paths=` (empty) is a deliberate relaxation of kubectl proxy's default
  // reject list (which blocks exec/attach/portforward style paths) so that streaming verbs can
  // work in milestone 4 (see the milestone-1 plan, Task 7). It is safe only because the listener
  // is loopback and is fronted by layer B, which is the only thing that ever connects to it.
  const args = [
    'proxy', `--context=${target.context}`, '--address=127.0.0.1', '--port=0', '--reject-paths=',
    ...kubercArgs(kubercPath),
  ];
  const child = spawn(binary.path, args, {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Before anything can fail: readPort's failure path kills the child after detaching its own listener,
  // and kill() can emit 'error' synchronously.
  guardLateErrors(child);
  const upstreamPort = await readPort(child, literals);
  child.stdout!.resume();
  child.stderr!.resume();

  const recorded: WireCall[] = [];
  const sockets = new Set<Duplex>();

  const server = http.createServer((req, res) => {
    const id = crypto.randomUUID();
    const started = performance.now();
    const urlPath = (req.url ?? '/').split('?')[0]!;
    const reqCap = new Capture();
    const resCap = new Capture();
    let status = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const rq = reqCap.record(urlPath);
      const rs = resCap.record(urlPath);
      const call: WireCall = { id, verb: req.method ?? 'GET', path: urlPath, status, ms: Math.round(performance.now() - started),
        redacted: [...new Set([...rq.redacted, ...rs.redacted])].sort() };
      if (rq.body !== undefined) call.requestBody = rq.body;
      if (rs.body !== undefined) call.responseBody = rs.body;
      recorded.push(call);
    };
    const up = http.request({ host: '127.0.0.1', port: upstreamPort, method: req.method, path: req.url, headers: forwardHeaders(req.headers, upstreamPort) }, (ures) => {
      status = ures.statusCode ?? 0;
      res.writeHead(status, ures.headers);
      ures.on('data', (c: Buffer) => resCap.push(c));
      ures.on('end', finish);
      ures.on('aborted', finish);
      ures.pipe(res);
    });
    up.on('error', () => {
      status ||= 502;
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('upstream unavailable');
      finish();
    });
    res.on('close', finish);
    req.on('data', (c: Buffer) => reqCap.push(c));
    req.pipe(up);
  });

  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  // Upgrade (exec, attach, port-forward, and anything else that switches protocol): replay the
  // request head with credentials stripped, then pipe the two sockets. Bodies are not recorded.
  server.on('upgrade', (req, client, head) => {
    const id = crypto.randomUUID();
    const started = performance.now();
    const upstream = net.connect(upstreamPort, '127.0.0.1');
    let status = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      recorded.push({ id, verb: req.method ?? 'GET', path: (req.url ?? '/').split('?')[0]!, status,
        ms: Math.round(performance.now() - started), redacted: [] });
    };
    const headers = forwardHeaders(req.headers, upstreamPort);
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) for (const x of Array.isArray(v) ? v : [String(v)]) lines.push(`${k}: ${x}`);
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head.length > 0) upstream.write(head);
    upstream.once('data', (first: Buffer) => {
      status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(first.toString('latin1', 0, 32))?.[1] ?? 0);
      finish();
      client.write(first);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('close', () => { sockets.delete(s); finish(); (s === client ? upstream : client).destroy(); });
      s.on('error', () => s.destroy());
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const capturePort = (server.address() as net.AddressInfo).port;

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-capture-'));
  const kubeconfigPath = path.join(dir, 'kubeconfig');
  // No credentials by construction: the user entry is empty, and nothing here reads the real kubeconfig.
  await fs.writeFile(kubeconfigPath, stringify({
    apiVersion: 'v1', kind: 'Config', 'current-context': 'capture',
    clusters: [{ name: 'capture', cluster: { server: `http://127.0.0.1:${capturePort}` } }],
    users: [{ name: 'capture', user: {} }],
    contexts: [{ name: 'capture', context: { cluster: 'capture', user: 'capture', namespace: target.namespace } }],
  }), { mode: 0o600 });

  return {
    capturePort,
    kubeconfigPath,
    calls: () => recorded.slice(),
    async stop() {
      // Awaited, and before the removal below: that directory holds the kubeconfig this child may
      // still have open, and `stop()` resolving while it serves is the one outcome its caller
      // cannot detect.
      await endProxyChild(child);
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

