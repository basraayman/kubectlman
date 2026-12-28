/**
 * The proxy chain: kubectl talks to a loopback listener we own, which forwards to
 * `kubectl proxy`, which holds the credentials.
 *
 *   kubectl --kubeconfig <generated> ──► layer B (this file, records) ──► layer A (kubectl proxy) ──► cluster
 *
 * The generated kubeconfig has no cluster credentials at all: they stay where kubectl keeps them,
 * in the user's own kubeconfig, read only by layer A. Layer B records a WireCall per exchange,
 * with each body passed through `redact` first. What the client receives is never altered; only
 * what is remembered is.
 *
 * Layer B is AUTHENTICATED. It requires this session's own secret as the first path segment of
 * every request (see `splitSessionPath` for why it travels there and not in a header), checks the
 * `Host` header exactly as the main service does, and refuses anything else with a 403 that is
 * neither forwarded nor recorded. Without that, any process on the machine could send layer B a
 * request and have layer A attach the user's real credentials to it.
 *
 * Bodies are recorded only if they are complete JSON under the size cap. Anything else (text
 * logs, a body cut off by the cap, a stream that does not parse) is withheld: the call is still
 * recorded, with the body replaced by a marker and `redacted` naming `body`. The query string is
 * not recorded, because it can carry field selectors and continue tokens.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';
import { isAllowedHost, secretMatches } from './auth.js';
import type { Binary } from './binaries.js';
import { kubercArgs } from './childenv.js';
import type { Target } from './kubeconfig.js';
import { credentialHelperPaths, redact, redactText } from './trace.js';
import { plainText, spawnInTerminal, type Child } from './pty.js';
import type { Door, SignIns } from './signin.js';

export { redact } from './trace.js';

export type WireCall = {
  id: string; verb: string; path: string; status: number; ms: number;
  requestBody?: unknown; responseBody?: unknown; redacted: string[];
  /**
   * The `Warning` headers the API server attached to this response, redacted, in order. Absent
   * when it sent none, which on a single-version cluster is most of the time.
   *
   * This is what the apiserver uses to say that a request touched a deprecated API, and it is
   * also how Pod Security, validating webhooks and the apiserver's own field validation report
   * back — which in practice is what populates it. Named `warnings` rather than `deprecations`
   * for that reason: the mechanism is one header and the app does not pretend to know which kind
   * of warning it is carrying.
   *
   * Untrusted, like every other byte a server sends: redacted on the way in and rendered as text.
   */
  warnings?: string[];
};

/**
 * Whether the cluster answered that it does not know who is asking: a token that has run out, or a
 * wrong one. Not an application's own 401, which reaches kubectl through the cluster's `/proxy/`.
 */
export const signInRefused = (calls: readonly Pick<WireCall, 'status' | 'path'>[]): boolean =>
  calls.some((c) => c.status === 401 && !/\/proxy(\/|$)/.test(c.path));

/**
 * Nobody was let in, as an answer says it. `why` is one reason for everything that didn't work because
 * of it, and `signInFailure` is what the sign-in program said.
 */
export type SignInTrouble = { why: string; says: { signInRefused?: true; signInFailure?: string } };
export function signInTrouble(session: Pick<ProxySession, 'calls' | 'signInFailure'>): SignInTrouble | undefined {
  const refused = signInRefused(session.calls()), signInFailure = session.signInFailure();
  if (!refused && signInFailure === undefined) return undefined;
  return {
    why: refused ? 'The cluster did not accept your sign-in' : 'You are not signed in to this cluster',
    says: { ...(refused && { signInRefused: true as const }), ...(signInFailure !== undefined && { signInFailure }) },
  };
}

/** What `kubectl proxy` writes about a request it could not send, behind what a sign-in program wrote. */
const NOT_SENT = /[EWIF]\d{4} \S+ +\d+ proxy_server\.go:\d+\] Error while proxying request: /;
const NO_CREDENTIALS = 'getting credentials: ';
const NOT_ALLOWED = `${NO_CREDENTIALS}plugin `;

/**
 * Why nobody is signed in, from what `kubectl proxy` wrote to stderr: the sign-in program's own words,
 * or kubectl's if it had none. Each request starts the program again, so only the last time counts.
 * `undefined` when it did not fail, or was not allowed to run, which the app asks about itself.
 */
export function whyNotSignedIn(stderr: string): string | undefined {
  const parts = stderr.split(NOT_SENT);
  const why = parts.at(-1)!;
  if (parts.length === 1 || !why.startsWith(NO_CREDENTIALS) || why.startsWith(NOT_ALLOWED)) return undefined;
  const before = parts.at(-2)!;
  // All but the first start with the end of what kubectl wrote about the request before.
  const words = (parts.length === 2 ? before : before.slice(before.indexOf('\n') + 1)).trim();
  return words || why.slice(NO_CREDENTIALS.length).trim();
}

/** Why the last request did not get to the cluster, when that is not about signing in. */
export function whyNotReached(stderr: string): string | undefined {
  const [, ...reasons] = stderr.split(NOT_SENT);
  const why = reasons.at(-1)?.split('\n')[0]!.trim();
  return why === undefined || why.startsWith(NO_CREDENTIALS) || why === 'context canceled' ? undefined : why;
}

/** The program that a cluster signs in with, and who sees to it. `forApp`: see `SignInFor`. */
export type SignInWith = { program: string; by: SignIns; forApp?: boolean | 'quiet' };

export type ProxySession = {
  capturePort: number;
  kubeconfigPath: string;
  /**
   * The per-session secret the capture listener requires, as the first path segment of every
   * request. Exposed so the runner can remove it from the child's own output: kubectl prints the
   * URL it failed to reach, secret included, and that output is stored.
   */
  sessionSecret: string;
  calls(): WireCall[];
  /**
   * Why the program that signs in did not, when nothing has reached the cluster since. For the user's
   * own screen, like `Display`: these are a program's own words, and they name accounts and folders.
   */
  signInFailure(): string | undefined;
  /** Why the cluster was not there, in the words of `kubectl proxy`, when nothing has answered yet. */
  unreachable(): string | undefined;
  stop(): Promise<void>;
};

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const PORT_TIMEOUT_MS = 15_000;
/** How much is kept of what `kubectl proxy` and the sign-in program write. The end is what matters. */
const MAX_SAID = 16 * 1024;
const BODY_WITHHELD = '[withheld: body was not complete JSON within the size cap]';

/** Never passed upstream: layer A owns the credentials, and a caller must not be able to add or swap any. */
const STRIPPED_REQUEST = /^(authorization|proxy-authorization|cookie|impersonate-.*|x-remote-.*)$/i;
const HOP = new Set(['host', 'accept-encoding']);

/* --------------------------------------------------------- authenticating the capture listener */

/**
 * The capture listener's secret travels as the FIRST PATH SEGMENT of the request, and the
 * generated kubeconfig's `server` carries it: `http://127.0.0.1:<port>/<secret>`. This is not the
 * obvious place for it, and the obvious places were measured not to work.
 *
 * client-go only reads a user's credentials when the transport is TLS — `clientcmd`'s
 * `ClientConfig()` guards the whole user block with "only try to read the auth information if we
 * are secure". Verified against kubectl v1.36.1 at `-v=9` against a logging listener: a generated
 * kubeconfig with `user: {token: …}` sends NO `Authorization` header over `http://`, and the same
 * is true of `username`/`password`. Over plain loopback HTTP there is no user-entry mechanism that
 * reaches the wire at all. Serving layer B over TLS instead would need a per-session certificate,
 * which Node cannot generate without hand-rolling X.509.
 *
 * A path segment does reach the wire — the same probe showed `GET /sess-abc123/api?timeout=2s`,
 * so kubectl joins the server URL's path with the API path exactly as it does for a hosted
 * control plane behind a path prefix. It is also the one mechanism that covers the UPGRADE path
 * (exec, attach, port-forward), where the request head is assembled by hand.
 *
 * The secret is stripped before the request is forwarded and before the path is recorded, so it
 * reaches neither layer A nor the trace.
 */
const SESSION_SECRET_BYTES = 32;

/** A request's first path segment and everything after it, query string included. */
export function splitSessionPath(url: string): { segment: string; rest: string } | undefined {
  // Only origin-form (`/path`) is understood. An absolute-form or authority-form request line
  // never matches, which is the fail-closed answer rather than a parse to get wrong.
  if (!url.startsWith('/')) return undefined;
  const q = url.indexOf('?');
  const route = q === -1 ? url : url.slice(0, q);
  const query = q === -1 ? '' : url.slice(q);
  const next = route.indexOf('/', 1);
  return {
    segment: next === -1 ? route.slice(1) : route.slice(1, next),
    rest: (next === -1 ? '/' : route.slice(next)) + query,
  };
}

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

/* ------------------------------------------------------------------- the Warning header */

/** Bounds on what one call may contribute to the trace. A header is attacker-influenced text. */
const MAX_WARNINGS = 16;
const MAX_WARNING_CHARS = 2048;

/**
 * `warn-code SP warn-agent SP warn-text`, where warn-text is an RFC 9110 quoted-string. Kubernetes
 * sends `299 - "…"`. A quoted-pair is any backslash-escaped character, so `\"` inside the text does
 * not end it.
 */
const WARNING_SHAPE = /^\d{3} \S+ "((?:[^"\\]|\\[\s\S])*)"/;

/**
 * The `Warning` headers of one response, in order, as plain text.
 *
 * **Read from `rawHeaders`, never from `headers.warning`.** Node joins duplicate `Warning` values
 * into one string with `", "`, and a real Kubernetes admission warning contains `", "` inside its
 * own quoted text — measured against a v1.36.1 apiserver:
 *
 *     Warning: 299 - "would violate PodSecurity \"restricted:latest\":
 *     allowPrivilegeEscalation != false (container \"c\" must set …=false), unrestricted
 *     capabilities (container \"c\" must set …=[\"ALL\"]), runAsNonRoot != true (…), …"
 *
 * so splitting that joined value on `", "` turns one warning into four, each of them truncated
 * mid-sentence. `rawHeaders` keeps every header line exactly as it arrived, which is the only
 * representation that can tell two warnings from one.
 *
 * The quoted text is returned on its own: the code and the agent (`299 - `) say nothing a reader
 * of a receipt needs. A value that does not match the shape is returned **verbatim** rather than
 * dropped — a server that sends a malformed warning has still said something, and silently losing
 * it would be the worse failure in a tool whose purpose is showing what happened.
 */
export function warningHeaders(rawHeaders: readonly string[]): string[] {
  const out: string[] = [];
  // rawHeaders is a flat [name, value, name, value, …] list, so names sit on even offsets.
  for (let i = 0; i + 1 < rawHeaders.length && out.length < MAX_WARNINGS; i += 2) {
    if (rawHeaders[i]!.toLowerCase() !== 'warning') continue;
    const value = rawHeaders[i + 1]!;
    const m = WARNING_SHAPE.exec(value);
    // Unescape the quoted-pairs the quoted-string introduced, and nothing else.
    const text = m ? m[1]!.replace(/\\([\s\S])/g, '$1') : value;
    if (text !== '') out.push(text.slice(0, MAX_WARNING_CHARS));
  }
  return out;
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

function forwardHeaders(h: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) if (!STRIPPED_REQUEST.test(k) && !HOP.has(k.toLowerCase())) out[k] = v;
  out.host = '127.0.0.1'; // what `--accept-hosts` lets in
  return out;
}

/** Where layer A listens, in the words of `net.connect`. */
type Upstream = { host: string; port: number } | { path: string };

/**
 * Resolves with where `kubectl proxy` listens, read from its "Starting to serve on" line. The
 * listeners come off as soon as it settles.
 */
export function readUpstream(child: Child, literals: readonly string[], socketPath?: string): Promise<Upstream> {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const settle = () => {
      clearTimeout(timer);
      child.stdout!.off('data', onOut);
      child.stderr?.off('data', onErr);
      child.off('error', onError);
      child.off('exit', onExit);
      out = err = '';
    };
    const fail = (why: string) => {
      // stderr from a credential plugin can name the helper; it must not travel in an Error.
      const detail = redactText(child.stderr === null ? plainText(out) : err, { literals, secretContext: false }).text.trim().slice(0, 500);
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
      if (m) { settle(); resolve({ host: '127.0.0.1', port: Number(m[1]) }); }
      else if (socketPath !== undefined && out.split(/\r?\n/).slice(0, -1).includes(`Starting to serve on ${socketPath}`)) { settle(); resolve({ path: socketPath }); }
    };
    const onErr = (d: Buffer) => { if (err.length < 64 * 1024) err += d.toString(); };
    const onError = (e: Error) => fail(`failed to start (${e.message})`);
    const onExit = (code: number | null) => fail(`exited with code ${code} before reporting a port`);
    const timer = setTimeout(() => fail('did not report a port in time'), PORT_TIMEOUT_MS);
    child.stdout!.on('data', onOut);
    child.stderr?.on('data', onErr);
    child.on('error', onError);
    child.on('exit', onExit);
  });
}

/** Layer A, serving. */
type LayerA = Door & { at: Upstream; /** What it and the sign-in program wrote to stderr. */ said(): string };

/**
 * @param terminal the program that signs in gets one, to ask something on. kubectl passes its own on to it.
 */
async function startLayerA(
  binary: Binary, args: readonly string[], env: NodeJS.ProcessEnv, literals: readonly string[], socketPath: string | undefined, terminal: boolean,
): Promise<LayerA> {
  const child: Child = terminal ? await spawnInTerminal(binary.path, args, env, { cols: 100, rows: 12 })
    : spawn(binary.path, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  // Before anything can fail: readUpstream's failure path kills the child after detaching its own listener,
  // and kill() can emit 'error' synchronously.
  guardLateErrors(child);
  endWithEngine(child);
  let said = '';
  let listener = (_: string): void => {};
  const hear = (text: string): void => { said = (said + text).slice(-MAX_SAID); listener(text); };
  child.stderr?.setEncoding('utf8').on('data', hear);
  const at = await readUpstream(child, literals, socketPath);
  // A terminal has one screen for both.
  if (child.stderr === null) child.stdout!.setEncoding('utf8').on('data', hear);
  else child.stdout!.resume();
  return {
    child,
    at,
    said: () => plainText(said),
    listen: (fn) => { listener = fn; },
    signIn: (signal) => new Promise((resolve) => {
      // Any request would do. This one is small, and nobody needs a permission for it.
      const req = http.get({ ...('path' in at ? { socketPath: at.path } : at), path: '/version', headers: { host: '127.0.0.1' }, signal }, async (res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of res) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 500 || !body.startsWith(NO_CREDENTIALS) || body.startsWith(NOT_ALLOWED)) return resolve(undefined);
        // What the program wrote comes along another way, and can be later.
        for (let i = 0; i < 20 && whyNotSignedIn(plainText(said)) === undefined; i++) await new Promise((r) => { setTimeout(r, 25); });
        resolve(whyNotSignedIn(plainText(said)) ?? body.slice(NO_CREDENTIALS.length).trim());
      });
      // Nobody answered, which is for the command to say.
      req.once('error', () => resolve(undefined));
    }),
  };
}

/** readUpstream detaches its own listeners when it settles; an unhandled 'error' event would take the process down. */
export function guardLateErrors(child: Child): void {
  child.on('error', () => {});
}

const children = new Set<Child>();
/** Each session's own, with its socket and a kubeconfig that only leads to its proxy. */
const folders = new Set<string>();
let watching = false;

/**
 * Tie a child to this process: when the engine goes, however it goes, so does the child.
 *
 * Closing the service stops the runs somebody started. It does not know about the questions the
 * engine asks a cluster for itself, and one of those caught in flight left its `kubectl proxy`
 * behind, which attaches the user's credentials for whoever reaches it. SIGKILL,
 * because an `exit` handler gets no second look. Only an engine that is itself killed with SIGKILL
 * gets past this.
 */
export function endWithEngine(child: Child): void {
  if (!watching) {
    watching = true;
    process.on('exit', () => {
      for (const c of children) c.kill('SIGKILL');
      for (const dir of folders) {
        // Again when it isn't empty: a file that was on its way can arrive in between.
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 }); } catch { /* in use, which Windows does not allow */ }
      }
    });
  }
  children.add(child);
  child.once('exit', () => children.delete(child));
}

async function removeFolder(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
  folders.delete(dir);
}

/**
 * How long layer A gets to exit on its own after each signal. `kubectl proxy` goes on the first
 * SIGTERM in milliseconds; the grace exists only for the case where something does not, which is
 * the only case where any of this matters.
 */
const STOP_GRACE_MS = 1000;

const hasExited = (child: Child): boolean =>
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
export async function endProxyChild(child: Child): Promise<void> {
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
 * @param opts.subresource the one this run needs, of the two kubectl proxy refuses by default. The
 *   list is re-opened for it and still refuses the other. Omitted: no `--reject-paths` argument at
 *   all, and kubectl's default list applies.
 * @param opts.signIn the program this cluster signs in with, if it has one and may run. That goes
 *   first then. When nobody gets signed in there is no layer A, and every request fails as it
 *   would have there: asking again for each one is the last thing a person needs.
 */
export async function startProxySession(
  target: Target,
  binary: Binary,
  env: NodeJS.ProcessEnv,
  kubercPath: string,
  opts?: { subresource?: 'exec' | 'attach'; signIn?: SignInWith; assistant?: boolean; signal?: AbortSignal },
): Promise<ProxySession> {
  const literals = await helperLiterals(env);
  const sessionSecret = crypto.randomBytes(SESSION_SECRET_BYTES).toString('hex');
  /**
   * Layer A, narrowed as far as it can be narrowed.
   *
   * kubectl proxy ships a default reject list that refuses the pod `exec` and `attach`
   * subresources, and since 1.38 a node's `run`. A run that needs one of the first two, and was
   * confirmed, gets that list without the one it needs. Every other run passes no `--reject-paths` at
   * all and kubectl's default applies, untouched.
   *
   * On purpose, only for such a run, and narrowed rather than blanked
   * (`--reject-paths=` empty is the one spelling that switches the filter off, and nothing here
   * does that), and behind the capture listener's authentication, which is in place.
   *
   * `--accept-hosts` is narrowed from kubectl's default (`localhost`, `127.0.0.1`, `[::1]`) to the
   * single literal address layer B forwards with. Measured against v1.36.1: the pattern is matched
   * against the host WITHOUT its port, on a socket as well as on a port, and `localhost` is then
   * refused with 403.
   *
   * ## Who else can reach it
   *
   * Layer A HAS NO AUTHENTICATION OF ITS OWN: `kubectl proxy` attaches the user's real credentials
   * to whatever reaches it. So it listens on a Unix socket in a folder only this user can open, and
   * for them it grants nothing their kubeconfig does not.
   *
   * On Windows Node cannot connect to such a socket, so there it is a loopback port, which any
   * process on the machine can find by scanning and use for as long as the run lasts. `/portforward`
   * is not in kubectl's default reject list and stays reachable, because the gate offers it.
   */
  // `mkdtemp` makes it 0700. The path stays far under the 104 bytes a socket's may be on a Mac.
  // Sync, so that the engine can't end between making it and knowing about it.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kubectlman-capture-'));
  folders.add(dir);
  const open = (terminal: boolean): Promise<LayerA> => {
    const socketPath = process.platform === 'win32' ? undefined : path.join(dir, terminal ? 'proxy-tty' : 'proxy');
    return startLayerA(binary, [
      'proxy', `--context=${target.context}`,
      ...(socketPath === undefined ? ['--address=127.0.0.1', '--port=0'] : [`--unix-socket=${socketPath}`]),
      '--accept-hosts=^127\\.0\\.0\\.1$',
      // The one re-open, narrowed to refuse the other. See the comment above for why it is never blanked.
      ...(opts?.subresource === undefined ? [] : [`--reject-paths=^/api/.*/pods/.*/${opts.subresource === 'exec' ? 'attach' : 'exec'},^/api/.*/nodes/.*/proxy/run`]),
      ...kubercArgs(kubercPath),
    ], env, literals, socketPath, terminal);
  };
  const got = await (opts?.signIn === undefined ? open(false).then((door) => ({ door })) : opts.signIn.by.through({
    targetId: target.id, program: opts.signIn.program, ...(opts.signIn.forApp && { forApp: opts.signIn.forApp }),
    ...(opts.assistant === true && { assistant: true }), ...(opts.signal !== undefined && { signal: opts.signal }),
  }, open)).catch(async (e: Error) => {
    await removeFolder(dir);
    throw e;
  });
  const layerA = 'door' in got ? got.door : undefined;
  const failure = 'failure' in got ? got.failure : undefined;

  const recorded: WireCall[] = [];
  const sockets = new Set<Duplex>();

  /**
   * Whether this request may be forwarded, and the upstream URL with the session secret removed.
   *
   * Layer B used to accept any request from any local process and forward it verbatim to layer A,
   * which attaches the user's real credentials — so `DELETE /api/v1/namespaces/prod/pods/web-1`
   * and `GET /api/v1/namespaces/kube-system/secrets` were served to anything that found the port.
   * The plan called that safe "because layer B is the only thing that ever connects to layer A",
   * which was circular: layer B restricted nothing, it only recorded. The gate refuses the user
   * the `proxy` verb for opening "a second, unauthenticated loopback listener", and this was the
   * first one.
   *
   * Two checks, both the ones the main service already applies. The `Host` check is `isAllowedHost`
   * itself, so a rebound DNS name reaches neither layer. `capturePort` is read late because the
   * port is not known until `listen` resolves.
   */
  let capturePort = -1;
  const admit = (req: http.IncomingMessage): { url: string; route: string } | undefined => {
    if (!isAllowedHost(req.headers.host, capturePort)) return undefined;
    const split = splitSessionPath(req.url ?? '');
    if (split === undefined || !secretMatches(split.segment, sessionSecret)) return undefined;
    return { url: split.rest, route: split.rest.split('?')[0]! };
  };

  const server = http.createServer((req, res) => {
    const admitted = admit(req);
    if (admitted === undefined) {
      // Nothing is recorded: the request never reached the cluster, and a path an unknown caller
      // chose is not something to write into the trace. Nothing is said about which check failed.
      req.resume();
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('forbidden');
      return;
    }
    const id = crypto.randomUUID();
    const started = performance.now();
    const urlPath = admitted.route;
    const reqCap = new Capture();
    const resCap = new Capture();
    let status = 0;
    let warnings: string[] = [];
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
      if (warnings.length > 0) call.warnings = warnings;
      recorded.push(call);
    };
    if (layerA === undefined) {
      req.resume();
      status = 500;
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(`${NO_CREDENTIALS}nobody is signed in`);
      finish();
      return;
    }
    const { at } = layerA;
    const up = http.request({ ...('path' in at ? { socketPath: at.path } : at), method: req.method, path: admitted.url, headers: forwardHeaders(req.headers) }, (ures) => {
      status = ures.statusCode ?? 0;
      /*
       * Recorded here, where the response head is in hand, and redacted with the same literals
       * the bodies get. A warning is text the SERVER chose, so it is scrubbed before it is
       * remembered and rendered as text afterwards.
       *
       * `headerValue` turns off the document reducers, and it is not an optimisation: without it
       * the most common warning a cluster sends is mangled, because a real PodSecurity message
       * contains `drop=["ALL"]` and the free-text structure detector truncates the line there.
       * See `RedactTextOptions.headerValue`. `secretContext` stays false: a header cannot carry a
       * Secret body, and the decision about those is `redact()`'s.
       *
       * `withheld` is not consulted: `redactText` returns its marker AS the text when it fails
       * closed, so a withheld warning is still recorded as the marker. An empty result is dropped
       * rather than recorded as a blank warning.
       */
      warnings = warningHeaders(ures.rawHeaders)
        .map((w) => redactText(w, { literals, secretContext: false, headerValue: true }).text.trim())
        .filter((w) => w !== '');
      // Unaltered: what the client receives is never changed, only what is remembered.
      res.writeHead(status, ures.headers);
      ures.on('data', (c: Buffer) => resCap.push(c));
      ures.on('end', finish);
      /*
       * A response that starts and then stops having anything behind it. `pipe` ends the
       * destination on `end` and on nothing else, so without this the client is left holding an
       * open response for as long as it cares to wait. That was only ever a lost socket until
       * `logs -f` arrived: measured against the real chain, SIGKILL on layer A under a follow left
       * `kubectl logs -f --request-timeout=0` waiting until the stream's one-hour ceiling.
       *
       * Destroyed rather than ended, because ending writes the terminating chunk and says the body
       * finished. It did not. kubectl reads the truncation as `unexpected EOF` and exits 1, which
       * is what the user should see.
       *
       * `error` is listened for as well as `aborted`, and removing it fails nothing: a truncated
       * body and an unparseable one both arrive here as `aborted`, and no upstream in the tests
       * produces the other event. It stays because an `error` with no listener is not a lost
       * response, it is an unhandled event that takes the engine down.
       */
      const cut = () => { finish(); res.destroy(); };
      ures.on('aborted', cut);
      ures.on('error', cut);
      ures.pipe(res);
    });
    up.on('error', () => {
      status ||= 502;
      /*
       * Only a request that never produced a response head gets a body of our own. Past that point
       * the client is reading the cluster's bytes, and `upstream unavailable` spliced into them
       * would be this app inventing a line in a log the user is reading.
       */
      if (res.headersSent) { finish(); res.destroy(); return; }
      res.writeHead(502, { 'content-type': 'text/plain' });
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
    const admitted = admit(req);
    if (admitted === undefined || layerA === undefined) {
      // An upgrade cannot be answered with a tidy response once the socket is this far along; the
      // honest end is a refusal line and a closed socket, and nothing recorded.
      client.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      client.destroy();
      return;
    }
    const id = crypto.randomUUID();
    const started = performance.now();
    const upstream = net.connect(layerA.at);
    let status = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      recorded.push({ id, verb: req.method ?? 'GET', path: admitted.route, status,
        ms: Math.round(performance.now() - started), redacted: [] });
    };
    const headers = forwardHeaders(req.headers);
    const lines = [`${req.method} ${admitted.url} HTTP/1.1`];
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
  capturePort = (server.address() as net.AddressInfo).port;

  const kubeconfigPath = path.join(dir, 'kubeconfig');
  // No CLUSTER credentials by construction: the user entry is empty, and nothing here reads the
  // real kubeconfig. The secret in the server path is this session's own, not the user's: it
  // authenticates the child to the capture listener and is never forwarded to layer A, so holding
  // it grants nothing beyond talking to a listener that lives for one run.
  await fs.writeFile(kubeconfigPath, stringify({
    apiVersion: 'v1', kind: 'Config', 'current-context': 'capture',
    clusters: [{ name: 'capture', cluster: { server: `http://127.0.0.1:${capturePort}/${sessionSecret}` } }],
    users: [{ name: 'capture', user: {} }],
    contexts: [{ name: 'capture', context: { cluster: 'capture', user: 'capture', namespace: target.namespace } }],
  }), { mode: 0o600 });

  return {
    capturePort,
    kubeconfigPath,
    sessionSecret,
    calls: () => recorded.slice(),
    signInFailure() {
      if (layerA === undefined) return failure;
      const last = recorded.at(-1)?.status ?? 0;
      return last >= 200 && last < 500 ? undefined : whyNotSignedIn(layerA.said());
    },
    unreachable() {
      if (layerA === undefined || recorded.some((c) => c.status > 0 && c.status < 500)) return undefined;
      const why = whyNotReached(layerA.said());
      return why === undefined ? undefined : redactText(why, { literals, secretContext: false }).text;
    },
    async stop() {
      // Awaited, and before the removal below: that directory holds the kubeconfig this child may
      // still have open, and `stop()` resolving while it serves is the one outcome its caller
      // cannot detect.
      if (layerA !== undefined) await endProxyChild(layerA.child);
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      await removeFolder(dir);
    },
  };
}

