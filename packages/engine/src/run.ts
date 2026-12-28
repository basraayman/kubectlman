/**
 * Run one frozen command and assemble the receipt: what was executed, in what environment, and
 * what came back.
 *
 * The order is fixed and load-bearing, and nothing re-resolves after it starts:
 *
 *   interpolate -> freeze -> classify -> approve -> re-verify the binary -> proxy session -> exec
 *
 * The first two belong to the caller (`interpolate` and `freeze` in command.ts; the HTTP route
 * does them), because a variable that becomes a verb must be refused before anything here sees
 * it. From `classify` on, this file executes EXACTLY the argv it classified, with the app's own
 * `--request-timeout` and `--kuberc` added afterwards — after classification, because the gate
 * rejects both flags for every caller and would refuse its own, and positioned by `insertFlags`
 * before any `--`, because kubectl stops reading flags at that separator and a `--kuberc` it
 * never receives is a kuberc it discovers from the user's home directory, aliases included.
 *
 * ## Show versus store
 *
 * In a workbench the response body is the deliverable, and the user already holds the credentials
 * the command reads: redaction's boundaries are the STORED TRACE and the MCP RESPONSE, not the
 * user's own screen. So the receipt carries both, under names that say which is which:
 *
 *   `stdout` / `stderr`   redacted, or a marker plus a reason. Store this. Send this onward.
 *   `command` / `argv`    the command line with credential flag values replaced. Store this.
 *   `display`             the child's own bytes and the verbatim command line. Show this. Never
 *                         store it, never hand it to a model; `storable()` is what drops it.
 *
 * Standard input is a third form and the simplest: it is never in the receipt at all. The one
 * argv shape that reads it is `-f -`, whose input is a document the user is editing, and the
 * receipt records `stdinBytes` -- the fact and the size -- so a run can be read later without the
 * trace holding a copy of somebody's manifest. See `RunRequest.stdin`.
 *
 * The command line is on that list because `--from-literal=password=hunter2` is a secret the user
 * typed, and the argv is remembered for every run. It is redacted HERE, as the receipt is built,
 * rather than inside `storable()`: a boundary one caller can bypass is not a boundary, and this
 * way the verbatim pair exists in exactly one field, the one field that is documented as unstorable
 * and that `storable()` drops. `storable()` stays the only function a store needs to call.
 *
 * An over-cap or withheld stream therefore still reaches the caller for display, while the trace
 * records the marker and `redaction.<stream>.withheld` says which of the three reasons applied.
 * They are not interchangeable: `oversize` is benign, `secret-context` is not, and a caller that
 * acts on one must not be able to mistake it for the other.
 */

import crypto from 'node:crypto';
import { execFile, type ChildProcess, type ExecFileOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { Binary, ResolvedPath } from './binaries.js';
import { childEnv, kubercArgs } from './childenv.js';
import { copyTarget, freeze, insertFlags, locateCommandName, quoteCommand } from './command.js';
import { helmShape, redactHelm } from './helm.js';
import { assertStillVerified } from './download.js';
import {
  asksForTerminal, checkApproval, classify, classifyForAssistant, documentationOutput, NEEDS_TERMINAL, type Classification, type Grants,
} from './gate.js';
import type { Target } from './kubeconfig.js';
import { endWithEngine, helperLiterals, signInRefused, startProxySession, type ProxySession, type SignInWith, type WireCall } from './proxy.js';
import { approvalWords, isHelm, isKubectl, isOurs, pipelineText, typedIn, readsOtherFiles, startPipeline, storableLine, weigh, type Pipeline, type Ran } from './pipeline.js';
import type { BinarySelection } from './skew.js';
import type { StreamRecord } from './stream.js';
import { redactArgv, redactText, typedValues, type RedactTextOptions, type WithheldReason } from './trace.js';

/** What a stream lost on its way into the receipt, and why nothing of it was kept. */
export type StreamRedaction = {
  /** Field paths and categories removed, as `redactText` reported them. */
  redacted: string[];
  /**
   * Set only when the stream was not retained at all. The three reasons are distinct because a
   * caller treats them differently: `oversize` means "too big to scan, and the bytes are in
   * `display`"; `secret-context` means "this command reads Secrets, so nothing is kept"; `bare-values`
   * means the same of a format that leaves out the names, and `-o json` would have been kept;
   * `unscannable` means "it looked like a document and could not be read".
   */
  withheld?: WithheldReason;
};

/**
 * The child's own bytes, and the command line with nothing removed. For the user's screen only:
 * the receipt's `stdout`/`stderr`/`command`/`argv` are what may be stored or sent onward.
 * `storable()` removes this.
 */
export type Display = {
  /** The command as the user wrote it, their own spacing and quoting included. */
  command: string;
  /** Exactly what was executed, credential flag values included. */
  argv: string[];
  stdout: string;
  stderr: string;
  /** What the program that signs in to the cluster said, when it failed and nothing got there. */
  signInFailure?: string;
};

/**
 * What is actually known about the binary that ran. Deliberately not a single "verified" flag:
 * signature verification is blocked upstream (`@sigstore/verify` needs a timestamp that
 * `dl.k8s.io` does not publish), so `signature: 'unavailable'` means only the checksum was
 * checked — and that checksum comes from the same origin as the binary, which detects corruption
 * and not a compromised origin. `summary` is one sentence a UI may show verbatim; it must never
 * read as "verified publisher".
 */
export type Provenance = {
  /**
   * `unverifiable`: found in this app's own download cache with no usable install record, so it
   * is neither something we can vouch for nor something the user put on their PATH. Named rather
   * than folded into `path`, because "the app's cache holds a kubectl it has no record of" is a
   * different fact about the machine from "you have a kubectl on your PATH".
   */
  source: 'managed' | 'path' | 'unverifiable';
  /** `rechecked`: re-hashed against the install-time digest immediately before this exec. */
  digest: 'rechecked' | 'not-recorded';
  signature: 'ok' | 'unavailable' | 'failed' | 'not-recorded';
  summary: string;
};

export type Receipt = {
  /**
   * The command as the user resolved it, after interpolation, with credential flag values replaced
   * (see `redactArgv`). Rendered from the frozen argv, so it re-freezes to exactly what the gate
   * classified, minus the app's flags. `display.command` is the user's own text.
   */
  command: string;
  /**
   * What was executed, the app's spliced `--request-timeout` and `--kuberc` included, with
   * credential flag values replaced. `display.argv` is the verbatim line.
   */
  argv: string[];
  binary: Binary;
  provenance: Provenance;
  /**
   * Which kubectl ran and **why that one**: the target's choice and one sentence explaining it.
   *
   * Separate from `provenance`, which answers a different question. `provenance` is what is known
   * about these bytes; `selection` is why these bytes rather than another's. A pinned-and-verified
   * install and an accidental one would otherwise read identically.
   *
   * Optional because `runCommand` is called directly by tests and by callers that have no notion
   * of a per-target choice. The service always supplies it.
   */
  selection?: BinarySelection;
  target: Target;
  path: string[];
  pathSource: ResolvedPath['source'];
  /** The child environment, built from scratch. Carries no KUBERC, no KUBECTL_*, no credentials. */
  env: Record<string, string>;
  pid?: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /**
   * Somebody stopped it. What it printed until then is here, and what it had already asked the
   * cluster to do is not undone.
   */
  cancelled?: true;
  /**
   * A copy out of a container that ended well and brought nothing. kubectl v1.36.1 ends with 0 for a
   * file that isn't there, and mostly says nothing either.
   */
  nothingArrived?: true;
  /** The child outgrew the output buffer and was stopped; what is here is the beginning of it. */
  truncated: boolean;
  /** For a line of more than one program: how each of them ended. `argv` is the first kubectl's. */
  pipe?: Ran[];
  /** The file the output went into, and how much of it there was. `stdout` is empty then. */
  wrote?: { path: string; bytes: number };
  /**
   * How many bytes were written to the child's standard input, when any were. The FACT and the
   * size; never the content, which is the user's own document. See `RunRequest.stdin`.
   */
  stdinBytes?: number;
  durationMs: number;
  /** Redacted. Safe to store and to send onward. See "Show versus store" above. */
  stdout: string;
  stderr: string;
  redaction: { stdout: StreamRedaction; stderr: StreamRedaction };
  /** NOT for storage: see `Display`. */
  display: Display;
  calls: WireCall[];
  /** The cluster did not accept the sign-in. Absent when it did. */
  signInRefused?: true;
  /** Why the cluster was not there: `dial tcp 10.0.0.1:6443: connect: connection refused`. */
  unreachable?: string;
  /**
   * Present only for a run whose output arrived over time: why it ended and how much came through.
   * The output itself is NOT here and was never collected -- `stdout`/`stderr` carry a marker and
   * `redaction.<stream>.withheld` is `streamed`. See `stream.ts`.
   */
  stream?: StreamRecord;
};

/**
 * The receipt without the bytes that must not be stored. Run history writes this, never the
 * receipt. The remaining fields are already redacted by construction; this drops the one field
 * that is not, and re-applies the (idempotent) pass to BOTH the argv and the command text, so
 * that a receipt assembled by hand cannot carry a credential past this point either. Redacting
 * only the argv left `command` carrying `--from-literal=password=hunter2` beside a clean argv,
 * which is the opposite of the property this function is for.
 */
export function storable(r: Receipt): Omit<Receipt, 'display'> {
  // An ALLOWLIST, field by field. A spread here would store any field added to `Receipt` (or
  // smuggled onto an object at runtime) by default. Written out, a new `Receipt` field is a
  // compile error in this return type until someone decides whether it may be stored, and an
  // unknown runtime field is simply not copied.
  return {
    command: storableCommand(r.command, r.argv),
    argv: redactArgv(r.argv),
    binary: r.binary,
    provenance: r.provenance,
    // Stored: "which kubectl and why" is exactly the question run history exists to answer later,
    // and it carries no credential -- a cache path and a version string.
    ...(r.selection !== undefined && { selection: r.selection }),
    target: r.target,
    path: r.path,
    pathSource: r.pathSource,
    env: r.env,
    ...(r.pid !== undefined && { pid: r.pid }),
    exitCode: r.exitCode,
    signal: r.signal,
    timedOut: r.timedOut,
    ...(r.cancelled !== undefined && { cancelled: r.cancelled }),
    ...(r.nothingArrived !== undefined && { nothingArrived: r.nothingArrived }),
    truncated: r.truncated,
    ...(r.pipe !== undefined && { pipe: r.pipe }),
    ...(r.wrote !== undefined && { wrote: r.wrote }),
    // The count, which is a fact about the run. The bytes are not here and never were.
    ...(r.stdinBytes !== undefined && { stdinBytes: r.stdinBytes }),
    durationMs: r.durationMs,
    stdout: r.stdout,
    stderr: r.stderr,
    redaction: r.redaction,
    calls: r.calls,
    // Why a long-lived run ended, and how much of it there was. No output, because there is none:
    // what this replaces is the field a 40 MB follow would otherwise have filled.
    ...(r.stream !== undefined && { stream: r.stream }),
  };
}

/**
 * The command text with credential values removed, via the argv it freezes to: the text form has
 * quoting and the argv does not, and replacing a short value inside free text either misses it or
 * shreds the line. Text this app did not produce may not freeze at all; there is then no way to
 * show it credential-free, so it is replaced by the rendering of the argv, which is.
 */
export function storableCommand(command: string, argv: readonly string[]): string {
  try {
    return storableLine(command) ?? quoteCommand(redactArgv(freeze(command)));
  } catch {
    return quoteCommand(redactArgv(argv));
  }
}

export type RunRequest = {
  /** The frozen argv: interpolated, `kubectl` already removed, and not re-resolved after this. */
  argv: string[];
  /** The whole line, when there is more to it than one kubectl. `argv` is then the first one in it. */
  pipe?: Pipeline;
  target: Target;
  binary: Binary;
  /** The Helm for the lines that have one in them. */
  helm?: Binary;
  /** Why this binary, for the receipt. The service passes `resolveBinary`'s answer through. */
  selection?: BinarySelection;
  resolved: ResolvedPath;
  /** The app-managed kuberc. Travels in argv, never in the environment. */
  kubercPath: string;
  /** The user's kubeconfig file(s). Only the proxy's layer A reads them; the child never does. */
  kubeconfigPaths: readonly string[];
  /** The launch secret an approval is keyed by, which is the service's own token. */
  secret: string;
  approval?: string;
  grants?: Grants;
  /** An assistant asked for it, which is asked about more: see `classifyForAssistant`. */
  assistant?: true;
  /** The bound on this run. `--request-timeout` is derived from it; the SIGKILL comes after. */
  timeoutMs: number;
  /** Stops the run when it fires: the child is killed and the receipt says `cancelled`. */
  signal?: AbortSignal;
  /**
   * The command text the argv came from, kept verbatim under `display.command`; the receipt's own
   * `command` is rendered from the redacted argv instead. Reconstructed from the argv if absent.
   */
  command?: string;
  /** Where the other programs of a line run. The home folder, when nobody says. */
  cwd?: string;
  /** The parent environment: HOME, USER, TMPDIR and the user's KUBECONFIG are read from it. */
  env?: NodeJS.ProcessEnv;
  /** The program this cluster signs in with, when it has one and may run. It goes before the command. */
  signIn?: SignInWith;
  /** A proxy session to reuse. One started here is stopped here; one passed in is left alone. */
  session?: ProxySession;
  /**
   * Bytes to write to the child's standard input, for the one argv shape that reads it: `-f -`.
   *
   * **Never stored, and not in the receipt.** It is a document the user is editing — a manifest
   * that may hold a `stringData` block — so what the receipt records is `stdinBytes`, the fact
   * and the size, and nothing of the content. That is the same ruling `display` is on, reached
   * the other way round: `display` exists because the user's screen may show what a trace may
   * not, and this exists because the user's buffer is theirs and a trace has no business
   * remembering it.
   *
   * This is DATA, not a command. The gate classifies the argv exactly as it would without it, and
   * `apply --dry-run=server` is a confirm either way.
   */
  stdin?: string;
};

/** Why a command did not run. `kind` is machine-readable because the HTTP status depends on it. */
export class RefusedError extends Error {
  constructor(
    readonly kind: 'rejected' | 'confirmation-required' | 'unverified' | 'cancelled',
    readonly reason: string,
    readonly argv: readonly string[],
    /** What a yes has to be about, when that is what is missing: see `whatIsAsked`. */
    readonly approve: readonly string[] = [],
  ) {
    super(reason);
    this.name = 'RefusedError';
  }
}

/**
 * How long after its own deadline a child is SIGKILLed. kubectl's `--request-timeout` is the
 * polite bound and normally produces a clean error with a readable message; the kill is the
 * backstop for a child that ignores it, so it has to come slightly later or it would race the
 * very error it exists to allow.
 */
const KILL_GRACE_MS = 1000;
/** Node's own timeout, as a second backstop in case the timer above is starved. */
const TIMEOUT_BACKSTOP_MS = 1000;
/** Twice the redaction cap: above the cap nothing is retained anyway, so more buffer buys nothing. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** kubectl parses a Go duration; whole seconds, and never zero, which means "no timeout". */
function requestTimeoutArg(timeoutMs: number): string {
  return `--request-timeout=${Math.max(1, Math.round(timeoutMs / 1000))}s`;
}


/**
 * The one case where "no timeout" is the right answer: a command whose output arrives over time.
 *
 * Measured against kubectl v1.36.1 and a docker-desktop cluster: `logs -f --request-timeout=4s`
 * follows for four seconds and then stops with `net/http: request canceled (Client.Timeout or
 * context cancellation while reading body)` — the flag bounds the whole streamed response, not
 * the time to first byte. So the derivation above, applied to a follow, would end every stream at
 * the run deadline with an error that reads like a cluster fault.
 *
 * What bounds a stream instead is this process: the socket closing, an explicit stop, the service
 * shutting down, or the ceiling in `stream.ts` — each of which ends in SIGTERM and then SIGKILL.
 * A caller cannot reach this flag: the gate rejects `--request-timeout` for everybody, and this is
 * spliced in after classification exactly as the bounded form is.
 */
export const NO_REQUEST_TIMEOUT = '--request-timeout=0';

/**
 * Everything a yes is about: the cluster with its address and namespace, what is fed to the command,
 * and its words. A context is only a name in a file that other programs write to, and a manifest
 * can change after the question, so the words alone say too little. The first four are always there, so
 * a command cannot pass for a cluster.
 */
export function whatIsAsked({ argv, pipe, target, stdin }: Pick<RunRequest, 'argv' | 'pipe' | 'target' | 'stdin'>): string[] {
  const fed = stdin === undefined ? '' : crypto.createHash('sha256').update(stdin).digest('hex');
  return [target.id, target.server, target.namespace, fed, ...(pipe === undefined ? argv : approvalWords(pipe))];
}

/**
 * Whether the approval presented authorises exactly this. An absent, empty or malformed
 * approval is a DENIAL on this branch, not an exception: `checkApproval` throws when the launch
 * secret is missing or too short to be one, and a thrown TypeError is not an authorization
 * decision. Nothing downstream may depend on a caller remembering to wrap this in a try.
 */
function approved(asked: readonly string[], approval: unknown, secret: string): boolean {
  if (typeof approval !== 'string' || approval === '') return false;
  try {
    return checkApproval(asked, approval, secret);
  } catch {
    return false;
  }
}

/**
 * What is known about one binary's bytes. Exported because the install route reports the SAME
 * words the receipt will: a page that said "verified" on install and "signature unavailable" in
 * the receipt would be two answers to one question, and the honest one would be the quiet one.
 */
export function provenanceOf(binary: Binary): Provenance {
  if (binary.unverifiable !== undefined) {
    return {
      source: 'unverifiable',
      digest: 'not-recorded',
      signature: 'not-recorded',
      summary:
        `found in this app's download cache with no usable install record (${binary.unverifiable}),`
        + ' so nothing about it was verified by this app and its digest could not be re-checked',
    };
  }
  if (!binary.managed) {
    return {
      source: 'path',
      digest: 'not-recorded',
      signature: 'not-recorded',
      summary: 'found on PATH and never verified by this app',
    };
  }
  const signature = binary.signature ?? 'not-recorded';
  return {
    source: 'managed',
    digest: 'rechecked',
    signature,
    summary:
      signature === 'ok'
        ? 'installed by this app, re-checked against its recorded digest before running, and its signature was verified at install time'
        : 'installed by this app and re-checked against the SHA-256 published beside it; the signature was not verified, so this detects corruption of the download, not a compromised origin',
  };
}

/** SIGKILL, because a hung child ignores SIGTERM and would sit out the rest of its deadline. */
function kill(child: ChildProcess): void {
  try {
    child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
}

type ChildResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  pid?: number;
  /** The child never started (ENOENT, EACCES): there is no run to write a receipt about. */
  startFailure?: string;
};

/**
 * One `execFile` with an argv array and an absolute path. Never a shell, in any form: no
 * `shell: true`, no command string, and nothing that would re-split the words `freeze` settled.
 *
 * The child is SIGKILLed at its deadline. `killSignal: 'SIGKILL'` is not a detail: with the
 * default SIGTERM a hung kubectl was measured running 8035 ms past a 1000 ms deadline, against
 * 1004 ms with it. Only the child is signalled, not its process group — `execFile` does not
 * forward `detached` to `spawn` (verified), so the child shares this process's group and killing
 * that group would kill the service. A grandchild would therefore survive, which this child
 * cannot have: its kubeconfig is the generated credential-free one, so it runs no credential
 * plugin. Layer A, which does, is the proxy session's own child.
 */
function spawnChild(
  file: string, argv: string[], env: NodeJS.ProcessEnv, timeoutMs: number, stdin?: string, signal?: AbortSignal,
): Promise<ChildResult> {
  return new Promise((resolve) => {
    let killedByDeadline = false;
    let cancelled = false;
    const options: ExecFileOptionsWithStringEncoding = {
      encoding: 'utf8',
      env,
      timeout: timeoutMs + TIMEOUT_BACKSTOP_MS,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
    };
    const child = execFile(file, argv, options, (error, stdout, stderr) => {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
      const err = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
      // A maxBuffer stop also arrives as `killed`, so it is checked first: it is truncation, not
      // a timeout, and reporting it as a timeout would misstate why the output is short.
      const truncated = err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      resolve({
        stdout,
        stderr,
        exitCode: child.exitCode,
        signal: child.signalCode,
        timedOut: !cancelled && (killedByDeadline || (err?.killed === true && !truncated)),
        cancelled,
        truncated,
        ...(child.pid !== undefined && { pid: child.pid }),
        // No pid and an error means the binary never ran: not an exit code of any kind.
        ...(child.pid === undefined && err !== null && { startFailure: err.code ?? 'unknown' }),
      });
    });
    const deadline = setTimeout(() => {
      killedByDeadline = true;
      kill(child);
    }, timeoutMs);
    // SIGKILL here too: kubectl has nothing to tidy up, and one that ignored a polite signal
    // would leave a Stop button that does not stop.
    const cancel = (): void => {
      cancelled = true;
      kill(child);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    // An ENOENT or EACCES on the binary arrives here as well as in the callback; the callback
    // settles the promise, so this only keeps the event from going unhandled.
    child.on('error', () => {});
    endWithEngine(child);
    if (stdin !== undefined) {
      // EPIPE is the NORMAL case, not an exception: kubectl that rejects the argv exits before
      // reading a byte, and an unhandled 'error' on a pipe takes the process down. The callback
      // above settles the promise either way, so there is nothing to do but not crash.
      child.stdin?.on('error', () => {});
      child.stdin?.end(stdin);
    } else {
      // Closed rather than left open: a kubectl that decides to read stdin with nothing to give
      // it would otherwise wait for its own deadline.
      child.stdin?.end();
    }
  });
}

type PipeResult = { ran: Ran[]; source: string | undefined; wrote: number | undefined };

/** Helm writes down that it was stopped, so that the release is not left as one that is still being changed. */
const HELM_GRACE_MS = 10_000;

/**
 * Where a line runs that does not say so. For Helm it is a folder with no charts in it: `charts/web`
 * is one of a repository, and Helm would take a folder with that name first.
 */
const folderOf = (req: RunRequest): string => req.cwd ?? (req.helm === undefined ? os.homedir() : path.dirname(req.helm.path));

/** What starting a line of programs takes, from what `prepareExec` made ready. */
export const pipeStart = (req: RunRequest, argvs: string[][], env: NodeJS.ProcessEnv): Parameters<typeof startPipeline>[1] => {
  const parent = req.env ?? process.env;
  return {
    kubectl: req.binary.path, ...(req.helm !== undefined && { helm: req.helm.path }), argvs, cwd: folderOf(req),
    // In which letters are letters, and in what order. A desktop app is started without one.
    env: { ...env, LC_ALL: parent.LC_ALL || parent.LANG || 'C.UTF-8' },
    ...(req.stdin !== undefined && { text: req.stdin }),
  };
};

/** `spawnChild` for a line of programs: until the end of it, a deadline or a stop, whichever is first. */
async function runPipeline(
  pipe: Pipeline, start: Parameters<typeof startPipeline>[1], timeoutMs: number, signal?: AbortSignal,
): Promise<ChildResult & PipeResult> {
  const child = await startPipeline(pipe, start);
  let ended: 'timedOut' | 'cancelled' | 'truncated' | undefined;
  let last: NodeJS.Timeout | undefined;
  const end = (why: typeof ended): void => {
    ended ??= why;
    child.kill(pipe.steps.some(isHelm) ? 'SIGTERM' : 'SIGKILL');
    last ??= setTimeout(() => child.kill('SIGKILL'), HELM_GRACE_MS);
  };
  const cancel = (): void => end('cancelled');
  const deadline = setTimeout(() => end('timedOut'), timeoutMs);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted === true) cancel();
  const read = (from: Readable): (() => string) => {
    const chunks: Buffer[] = [];
    let size = 0;
    from.on('data', (chunk: Buffer) => {
      if (size <= MAX_OUTPUT_BYTES) chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) end('truncated');
    });
    return () => Buffer.concat(chunks).toString('utf8');
  };
  const [stdout, stderr] = [read(child.stdout!), read(child.stderr!)];
  await new Promise<void>((resolve) => { child.once('close', () => resolve()); });
  clearTimeout(deadline);
  clearTimeout(last);
  signal?.removeEventListener('abort', cancel);
  return {
    stdout: stdout(), stderr: stderr(), exitCode: child.exitCode, signal: child.signalCode,
    timedOut: ended === 'timedOut', cancelled: ended === 'cancelled', truncated: ended === 'truncated',
    ...(child.pid !== undefined && { pid: child.pid }),
    ran: child.ran(), source: child.source(), wrote: child.wrote(),
  };
}

/** What a receipt says about the other programs and the file. */
export function pipeFacts(pipe: Pipeline | undefined, child: { ran?: Ran[]; wrote?: number | undefined }): Pick<Receipt, 'pipe' | 'wrote'> {
  if (pipe === undefined) return {};
  const file = pipe.output !== undefined && pipe.output !== 'nowhere' ? pipe.output.path : undefined;
  return {
    ...(child.ran !== undefined && { pipe: child.ran }),
    ...(file !== undefined && child.wrote !== undefined && { wrote: { path: file, bytes: child.wrote } }),
  };
}

/**
 * What other programs made of kubectl's output. A credential in it is recognised by what stands around
 * it, and `grep` takes that away, so it is looked for in what kubectl printed. Nothing there means
 * nothing here. And a line that is still in the cleaned text is one that was fine.
 */
function redactFiltered(
  text: string, source: string | undefined, opts: Pick<RedactTextOptions, 'literals' | 'address'> & { secretContext: boolean; bare: boolean; description: boolean },
): ReturnType<typeof redactText> {
  if (opts.secretContext || text === '') return redactText(text, opts);
  const before = source === undefined
    ? { text: '[redacted: there was too much of it to look through]', redacted: ['oversize'], withheld: 'oversize' as const }
    : redactText(source, opts);
  if (before.withheld !== undefined) return before;
  if (before.redacted.length > 0) {
    const fine = new Set(before.text.split('\n').map((l) => l.trim()));
    if (!text.split('\n').every((l) => fine.has(l.trim()))) return redactText(text, { ...opts, secretContext: true });
  }
  return redactText(text, { ...opts, documentation: true });
}

/**
 * The environment layer A runs in: the one process that reads the user's kubeconfig and the only
 * one that may run a credential plugin.
 *
 * Factored out because `openSession` has to build exactly the same thing `runCommand` does. Two
 * spellings of "the environment the proxy runs in" would be two answers to which kubeconfig layer
 * A reads, and the quiet one would be wrong.
 */
function proxyEnvFor(req: SessionRequest): NodeJS.ProcessEnv {
  return childEnv(
    req.resolved,
    req.kubercPath,
    req.kubeconfigPaths.join(path.delimiter),
    req.env ?? process.env,
  );
}

/** What starting a proxy session needs: a target, a binary and the paths, without an argv. */
export type SessionRequest =
  Pick<RunRequest, 'target' | 'binary' | 'resolved' | 'kubercPath' | 'kubeconfigPaths' | 'env' | 'signIn' | 'signal' | 'assistant'>;

/**
 * One proxy session for a SEQUENCE of runs against the same target.
 *
 * `runCommand` starts its own and stops it in `finally`, which is right for one command and wrong
 * for three: every session costs a `kubectl proxy` startup and, on a context with a credential
 * plugin, one helper invocation. Capability discovery runs three reads that belong together, and
 * paying that three times is the difference between a feature people use and one they turn off.
 *
 * **The caller stops what it starts.** `runCommand` leaves a session it was handed alone, so a
 * caller that forgets leaves a `kubectl proxy` running until the service exits.
 */
export async function openSession(req: SessionRequest, subresource?: 'exec' | 'attach'): Promise<ProxySession> {
  const { signIn, signal, assistant } = req;
  return startProxySession(req.target, req.binary, proxyEnvFor(req), req.kubercPath, {
    ...(subresource && { subresource }), ...(signIn && { signIn }), ...(signal && { signal }), ...(assistant && { assistant }),
  });
}

/**
 * Everything that must happen before a child is spawned, with the argv it may be spawned with.
 *
 * Factored out so that a SECOND transport cannot be a second way to reach kubectl. `runCommand`
 * and `startStream` both call this and neither owns a copy of the order, which is the property
 * worth having: interpolate and freeze upstream, then classify, approve, re-verify the binary,
 * open the proxy session, and only then splice the app's own flags into the words the gate read.
 * A streaming route that re-implemented the prefix would be a route where one of those steps could
 * go missing without anything failing.
 */
export type Prepared = {
  decision: Classification;
  /** EXACTLY what is to be executed. Nothing re-resolves it after this point. */
  executed: string[];
  /** The same for every program of a line with more than one. */
  argvs: string[][];
  env: NodeJS.ProcessEnv;
  session: ProxySession;
  /** True when this call started the session, so the caller must stop it. */
  ownSession: boolean;
  /** Exact strings to remove from the child's own output: the helper paths and this session's. */
  literals: string[];
  address: NonNullable<RedactTextOptions['address']>;
  /** Whether this argv's stdout is API schema documentation, asked of the gate and not of the bytes. */
  documentation: boolean;
  /** Whether what kubectl prints here is a description of objects. */
  description: boolean;
};

/**
 * @param appFlags the flags this app adds AFTER classification, because the gate rejects both of
 *   them for every caller and would refuse its own. The deadline flag differs between a bounded
 *   run and a stream (see `NO_REQUEST_TIMEOUT`), which is the only thing the two transports do
 *   differently before the spawn.
 * @param terminal the caller has one, with somebody at it. No, unless it says so: `runCommand` never
 *   does, so nothing that goes through it can open a shell.
 */
export async function prepareExec(req: RunRequest, appFlags: readonly string[], terminal = false): Promise<Prepared> {
  const argv = [...req.argv];
  const grants = req.grants ?? { plugins: [] };
  const { pipe } = req;
  const decision: Classification = pipe !== undefined ? weigh(pipe, grants, process.platform, req.assistant === true)
    : (req.assistant === true ? classifyForAssistant : classify)(argv, grants);
  /** What the answer names as the command. */
  const words = pipe === undefined ? argv : approvalWords(pipe);

  if (decision.decision === 'reject') {
    throw new RefusedError('rejected', decision.reason, words);
  }
  // The gate says whether it may run. Whether anybody is there to type is not in the argv.
  const interactive = pipe === undefined && asksForTerminal(argv);
  if (interactive && !terminal) throw new RefusedError('rejected', NEEDS_TERMINAL, argv);
  const asked = whatIsAsked(req);
  if (decision.decision === 'confirm' && !approved(asked, req.approval, req.secret)) {
    throw new RefusedError('confirmation-required', decision.reason, words, asked);
  }

  // Immediately before exec, so a binary swapped after it was verified does not run.
  try {
    await assertStillVerified(req.binary);
    if (req.helm !== undefined && pipe?.steps.some(isHelm)) await assertStillVerified(req.helm);
  } catch (e) {
    throw new RefusedError('unverified', (e as Error).message, argv);
  }

  const parentEnv = req.env ?? process.env;
  // Layer A is the only process that reads the user's kubeconfig, and the only one that may run
  // a credential plugin; it gets the managed kuberc for exactly that reason.
  const proxyEnv = proxyEnvFor(req);
  // From the SAME kubeconfig list layer A is given, not from the parent environment: with one
  // `~/.kube/config` and no exported KUBECONFIG — the default, and the GUI-launch case — reading
  // the parent gave an empty list, and every exact-string removal of a helper path, an account
  // id or a static token/password silently did nothing.
  const helpers = await helperLiterals(proxyEnv);
  // The word cobra dispatches on is the verb, and it is `locateCommandName` that finds it, not
  // `locateVerb`: a flag before the verb moves the dispatched word (see command.ts).
  const commands = pipe === undefined ? [argv] : pipe.steps.filter(isKubectl).map((s) => s.argv);
  const verbOf = (words: readonly string[]): string | undefined => {
    const at = locateCommandName(words);
    return at.kind === 'name' ? words[at.index] : undefined;
  };
  const doors = new Set(commands.map((words) => {
    const verb = verbOf(words);
    // `cp` is tar at both ends, and the one in the container is started with exec.
    return verb === 'exec' || verb === 'cp' ? 'exec' as const : verb === 'attach' || asksForTerminal(words) ? 'attach' as const : undefined;
  }));
  doors.delete(undefined);
  if (doors.size > 1) throw new RefusedError('rejected', 'exec and attach cannot be in the same line', words);
  const [subresource] = doors;
  const ownSession = req.session === undefined;
  const session = req.session ?? await openSession(req, subresource);
  try {
    // Checked before the spawn as well, because the listener inside `spawnChild` can only stop a child
    // that exists -- and a delete stopped a moment too early, or while signing in, must not run.
    if (req.signal?.aborted === true) {
      throw new RefusedError('cancelled', 'stopped before it started, so nothing was run', argv);
    }
    return {
      decision,
      // Before the first `--`, or kubectl never sees them: see insertFlags.
      executed: commands.length === 0 ? argv : insertFlags(argv, appFlags),
      argvs: (pipe?.steps ?? []).map((s) => (isKubectl(s) ? insertFlags(s.argv, appFlags) : s.argv)),
      env: childEnv(req.resolved, req.kubercPath, session.kubeconfigPath, parentEnv),
      session,
      ownSession,
      // The capture listener's own secret goes in too, for where it stands without the address. It dies
      // with the session, but a stored trace should not carry a secret just because it expired.
      literals: [...helpers, session.sessionSecret],
      // `Get "http://127.0.0.1:1234/<secret>/api?timeout=5s": dial tcp ...`
      address: { ours: `http://127.0.0.1:${session.capturePort}/${session.sessionSecret}`, theirs: req.target.server.replace(/\/$/, '') },
      // Stated from the argv, never recognised from the bytes: `kubectl explain` prints the schema
      // of a resource type, so its output is documentation and is not reduced as a document.
      //
      // Asked of the gate rather than answered here. This read the VERB and nothing else, which
      // made the one path that returns input rather than a marker rest on kubectl refusing
      // `explain --raw` — see `documentationOutput`, which checks the flags against the generated
      // table. The `allow` guard stays as well: a confirmed explain has something in it the gate
      // wanted a human to look at, which is not a stream to pass through unreduced.
      documentation: pipe === undefined && decision.decision === 'allow' && documentationOutput(argv),
      // What Helm says in words is read the same way: it ends with the notes of a chart, and those can have a password in them.
      description: commands.length > 0 ? commands.every((words) => verbOf(words) === 'describe') : helmShape(argv) === undefined,
    };
  } catch (e) {
    // Nothing above throws today, and a session left running until the service exits is exactly
    // the failure this guard costs nothing to prevent.
    if (ownSession) await session.stop();
    throw e;
  }
}

/** Which writing of a file this is, to tell a new one from the one before. A folder says nothing about what is in it. */
async function writtenAt(file: string): Promise<string | undefined> {
  const st = await fs.stat(file, { bigint: true }).catch(() => undefined);
  return st === undefined ? undefined : st.isDirectory() ? 'folder' : `${st.ino} ${st.mtimeNs} ${st.size}`;
}

/**
 * Run a classified command and return its receipt. Throws `RefusedError` instead of running when
 * the gate rejects the argv, when a command needing confirmation has no valid approval, or when
 * the binary no longer matches the digest recorded when it was installed.
 */
export async function runCommand(req: RunRequest): Promise<Receipt> {
  const argv = [...req.argv];
  const {
    decision, executed, argvs, env, session, ownSession, literals, address, documentation, description,
  } = await prepareExec(req, [requestTimeoutArg(req.timeoutMs), ...kubercArgs(req.kubercPath)]);

  try {
    const { pipe } = req;
    /** The program the receipt is about: kubectl, unless there is none in the line. */
    const helm = pipe === undefined || pipe.steps.some(isKubectl) ? undefined : req.helm;
    const copyTo = pipe === undefined ? copyTarget(argv) : undefined;
    const before = copyTo === undefined ? undefined : await writtenAt(copyTo);
    const otherFiles = pipe !== undefined && await readsOtherFiles(pipe, folderOf(req));
    const started = performance.now();
    const child: ChildResult & Partial<PipeResult> = pipe === undefined
      ? await spawnChild(req.binary.path, executed, env, req.timeoutMs + KILL_GRACE_MS, req.stdin, req.signal)
      : await runPipeline(pipe, pipeStart(req, argvs, env), req.timeoutMs + KILL_GRACE_MS, req.signal);
    const durationMs = Math.round(performance.now() - started);
    if (child.startFailure !== undefined) {
      // A receipt would claim a run that never happened, with an exit code of null and no output.
      throw new Error(`could not run ${req.binary.path} (${child.startFailure})`);
    }

    const after = copyTo === undefined ? undefined : await writtenAt(copyTo);
    const nothingArrived = copyTo !== undefined && child.exitCode === 0 && after !== 'folder' && after === before;

    const { stdout: secretContext, bare = false } = decision.touchesSecrets;
    const out = pipe === undefined || isOurs(pipe.steps.at(-1)!)
      ? redactText(child.stdout, { literals, address, secretContext, bare, documentation, description })
      : redactFiltered(child.stdout, child.source, { literals, address, secretContext: secretContext || otherFiles, bare: bare && !otherFiles, description });
    const err = redactText(child.stderr, { literals, address, secretContext: decision.touchesSecrets.stderr });
    const typed = pipe === undefined ? typedValues(argv, redactArgv(argv)) : typedIn(pipe);
    const signInFailure = session.signInFailure(), unreachable = session.unreachable();
    const untyped = (text: string): string => typed.reduce((t, value) => t.replaceAll(value, '[redacted]'), text);
    for (const part of [out, err]) {
      const text = untyped(part.text);
      if (text !== part.text) Object.assign(part, { text, redacted: [...part.redacted, 'typed'] });
    }

    return {
      // Rendered from the redacted argv rather than redacted as text: a canonical rendering cannot
      // disagree with the argv beside it, and replacing a short value inside free text either
      // misses it or shreds the line. The user's own text is under `display`.
      command: pipe === undefined ? quoteCommand(redactArgv(argv)) : pipelineText(pipe, true),
      argv: helm === undefined ? redactArgv(executed) : redactHelm(executed),
      ...pipeFacts(pipe, child),
      binary: helm ?? req.binary,
      provenance: provenanceOf(helm ?? req.binary),
      ...(req.selection !== undefined && helm === undefined && { selection: req.selection }),
      target: req.target,
      path: [...req.resolved.path],
      pathSource: req.resolved.source,
      env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>,
      ...(child.pid !== undefined && { pid: child.pid }),
      exitCode: child.exitCode,
      signal: child.signal,
      timedOut: child.timedOut,
      ...(child.cancelled && { cancelled: true as const }),
      ...(nothingArrived && { nothingArrived: true as const }),
      truncated: child.truncated,
      ...(req.stdin !== undefined && { stdinBytes: Buffer.byteLength(req.stdin, 'utf8') }),
      durationMs,
      stdout: out.text,
      stderr: err.text,
      redaction: {
        stdout: { redacted: out.redacted, ...(out.withheld !== undefined && { withheld: out.withheld }) },
        stderr: { redacted: err.redacted, ...(err.withheld !== undefined && { withheld: err.withheld }) },
      },
      display: {
        command: req.command ?? quoteCommand(argv),
        argv: executed,
        stdout: child.stdout,
        stderr: child.stderr,
        ...(signInFailure !== undefined && { signInFailure }),
      },
      calls: typed.length === 0 ? session.calls() : JSON.parse(untyped(JSON.stringify(session.calls()))) as WireCall[],
      ...(signInRefused(session.calls()) && { signInRefused: true as const }),
      ...(unreachable !== undefined && { unreachable }),
    };
  } finally {
    if (ownSession) await session.stop();
  }
}
