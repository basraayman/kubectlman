/**
 * Commands whose output arrives over time: whatever `streamsOutput` in command.ts says yes to.
 *
 * `run.ts` is execFile-and-wait. It cannot express a follow at all — the command does not finish,
 * so there is nothing to build a receipt from and nothing to show until there is. This file runs
 * the SAME prepared command with its output pumped out line by line, and writes the receipt at the
 * end instead of at the beginning.
 *
 * Three things it deliberately does not do.
 *
 * **It is not a second way to reach kubectl.** `prepareExec` is `run.ts`'s own prefix — classify,
 * approve, re-verify the binary, open the proxy session, splice the app's flags into the words the
 * gate read — and it is called here rather than copied. The one difference is the deadline flag
 * (`NO_REQUEST_TIMEOUT`, which is measured and explained there), and it is spliced in by the same
 * `insertFlags` at the same point. A `RefusedError` out of this module means exactly what it means
 * out of `runCommand`.
 *
 * **It does not buffer the output.** Each read is handed to a `StreamRedactor`, which scans
 * complete lines and holds the rest, and what comes back is what is sent on. Nothing accumulates:
 * a four-hour follow of a chatty pod costs a line of memory, and the receipt gets counts. A
 * version of this that collected the output and redacted it at the end would have held a Secret in
 * memory for four hours and sent it to the page before deciding to withhold it, which is the
 * failure mode redaction-at-capture exists to prevent.
 *
 * **It ends.** Five ways, each with its own reason on the receipt, and every one of them goes
 * through `end()` once: see `StreamEndReason`. A kubectl left running after the page that started
 * it has gone is the bug this file is mostly about.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { kubercArgs } from './childenv.js';
import { locateCommandName, outputShape, quoteCommand, showsChanges, type OutputShape } from './command.js';
import { endProxyChild, endWithEngine, signInRefused } from './proxy.js';
import { loadPty, spawnInTerminal, type Child, type Size, type TerminalChild } from './pty.js';
import { pipelineShape, pipelineText, startPipeline, type Piped } from './pipeline.js';
import {
  NO_REQUEST_TIMEOUT, pipeFacts, pipeStart, prepareExec, provenanceOf, RefusedError, type Receipt, type RunRequest,
} from './run.js';
import { asksForTerminal } from './gate.js';
import type { Checks } from './tests.js';
import { createStreamRedactor, MAX_STREAM_LINE_BYTES, redactArgv } from './trace.js';

/**
 * Why a stream ended. On the receipt, and in the last frame the page receives.
 *
 *   completed        kubectl exited by itself: the log ended, the pod was deleted, the cluster
 *                    went away mid-stream. `exitCode` says which, as it does for any run.
 *   stopped          somebody asked for it to stop.
 *   disconnected     the response socket closed, which is what a closed page looks like from here.
 *   service-stopped  the engine is shutting down.
 *   deadline         `MAX_STREAM_MS` elapsed.
 *
 * The last three are not interchangeable with `stopped`: "you stopped it", "your page went away"
 * and "the engine went away" are three different things to read in run history a day later, and a
 * single reason would have made all of them look like a decision somebody made.
 */
export type StreamEndReason =
  | 'completed' | 'stopped' | 'disconnected' | 'service-stopped' | 'deadline';

export type Forward = { local: number; remote: string };

/**
 * What a receipt says about a stream, in place of the output it does not hold.
 *
 * Bytes as DECODED: the child's stdio is read as UTF-8, so a byte that was not part of a valid
 * sequence is counted as the replacement character it became. For a log stream the two agree, and
 * the number is here to answer "how much came through", not to be an accounting record.
 */
export type StreamRecord = {
  reason: StreamEndReason;
  stdoutBytes: number;
  stderrBytes: number;
  /** Complete lines sent on, across both streams. */
  lines: number;
  /**
   * What kubectl said it forwarded, parsed from the `Forwarding from <host>:<local> -> <remote>`
   * line it prints on stdout — the fact a port-forward's receipt carries that a finished run's
   * does not: a local port the user did not choose. Absent unless kubectl printed the line.
   * argv is not a source, and a receipt never claims a port the child did not name.
   */
  forwards?: Forward[];
  /** It ran in a terminal, with somebody typing. Nothing of either side is kept. */
  terminal?: true;
};

/**
 * One message to whoever is watching. The transport is the caller's business: the HTTP route
 * writes one of these per line as NDJSON, and the tests push them into an array.
 *
 * `out.text` is REDACTED, and it is the only copy of the output that exists anywhere in this
 * process. That is a deliberate departure from the finished-run model, where the receipt carries
 * the child's own bytes under `display` for the user's own screen and the redacted pair for
 * storage: a stream has one channel, and the thing that must be true of it is that nothing
 * unscanned ever leaves this file.
 */
export type StreamFrame =
  | {
    type: 'started';
    id: string;
    /** The command as the user wrote it. */
    command: string;
    /** What is being executed, credential flag values replaced. */
    argv: string[];
    pid?: number;
    /** When this stream will end on its own, whatever else happens. In a terminal, from the last key. */
    ceilingMs: number;
    /** It has a terminal, so it can be typed into. */
    terminal?: true;
    /** What its stdout is, for whoever draws it: see `outputShape`. */
    shape?: OutputShape;
  }
  | { type: 'out'; stream: 'stdout' | 'stderr'; text: string }
  /** kubectl listens on this port of this computer now, and what comes in goes to that one of a pod. */
  | ({ type: 'forward' } & Forward)
  | {
    type: 'ended';
    id: string;
    reason: StreamEndReason;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    durationMs: number;
    stdoutBytes: number;
    stderrBytes: number;
    lines: number;
    /** What the redactors removed, per stream, so the page can say so without the receipt. */
    redacted: { stdout: string[]; stderr: string[] };
    /**
     * What kubectl said it forwarded, so the page can show the port at the end of the stream
     * without the receipt. The receipt's fact, by the same scan: no line, no field here either.
     */
    forwards?: Forward[];
    /** The cluster did not accept the sign-in. */
    signInRefused?: true;
    /** `Display.signInFailure`, for a screen: only on a verbatim stream. */
    signInFailure?: string;
    /** As on the receipt. */
    unreachable?: string;
  } & Partial<Checks>;

/** A stream that is running. */
export type LiveStream = {
  id: string;
  /** The command as the user wrote it, for a listing. */
  command: string;
  startedAt: string;
  /** When this one ends on its own, in milliseconds from its start. */
  ceilingMs: number;
  /** Stop it. Resolves once the child is gone; the reason given is the one the receipt carries. */
  stop(reason: StreamEndReason): Promise<void>;
  /** The receipt, once it has ended. Resolves exactly once, however it ended. */
  done: Promise<Receipt>;
  /** Stop reading from kubectl, which then has to wait, until `resume`. For a page that is behind. */
  pause(): void;
  resume(): void;
  /** What it forwards, as far as kubectl has said so. */
  forwards: readonly Forward[];
  /** Present when it has a terminal. */
  terminal?: Pick<TerminalChild, 'write' | 'resize'>;
};

/**
 * A stream ends on its own after this long, whatever anybody does.
 *
 * It is a bound on ABANDONMENT, not on use. A closed page closes its socket and that ends the
 * stream in milliseconds; what this covers is the case where the socket never closes because the
 * peer vanished without a FIN — a laptop that slept, a browser that was killed — in which case
 * nothing else in this file would ever fire. An hour is long enough that a person watching logs
 * through an incident does not meet it, and the last frame says plainly that this is why it
 * stopped, so starting again is one click.
 */
export const MAX_STREAM_MS = 60 * 60_000;

/** How long the stdio streams get to finish arriving after the child has gone. */
const DRAIN_MS = 500;

export type StreamRequest = RunRequest & {
  /**
   * Shorten the ceiling. Clamped to `MAX_STREAM_MS`, so a caller can only ever ask for less: the
   * route does not pass this at all, and a request body could not raise it if it did.
   */
  ceilingMs?: number;
  /**
   * Which channel the frames carry, and the stream's version of the split `run.ts` documents:
   * redaction's boundaries are the stored trace and the MCP response, not the user's own screen.
   *
   *   verbatim   the child's own bytes, which is what the page shows a finished run in Verbatim.
   *              Nothing of a stream is stored, so there is no stored copy for this to leak into.
   *   redacted   scanned line by line, for a caller that is not a person reading their own screen.
   *
   * A run carries both at once under two names. A stream has one channel and cannot, so the
   * caller picks, and the DEFAULT IS THE SAFE ONE: a future route that forgets to choose gets
   * redacted rather than a model being handed a private key out of somebody's log.
   *
   * The receipt's redaction categories are filled either way. Verbatim means the bytes are not
   * rewritten on their way to the page, not that nobody looked: a log that carried a private key
   * still says so in the run history, which is the only record that it happened at all.
   */
  output?: 'verbatim' | 'redacted';
  /**
   * The caller has a terminal of this size, and somebody at it. Worth nothing without `verbatim`:
   * a screen cannot be redacted line by line, and whoever wants it redacted is not a person at one.
   */
  terminal?: Size;
  /** The caller keeps a table up to date with what comes, and has to know what happened to each row. */
  changes?: boolean;
};

/** The marker a receipt carries where the output would be. Says what happened to it. */
const streamedMarker = (c: { bytes: number; lines: number }, verbatim: boolean): string =>
  `[streamed: ${c.bytes} bytes in ${c.lines} lines, sent to the page ${verbatim ? 'verbatim' : 'redacted'}`
  + ' as they arrived and not stored]';

/**
 * Start one. Resolves once the child is running and the `started` frame has been sent; rejects
 * with `RefusedError` for everything the gate refuses, having spawned nothing.
 *
 * @param send called for every frame, in order, from the `started` frame to the `ended` one. It
 *   must not throw: a transport that has gone away is the caller's business to notice (see
 *   `stop('disconnected')`), not something this loop can recover from mid-stream.
 * @param onEnd awaited as the LAST step of ending, after the child and layer A are gone, so that
 *   `stop()` resolving means everything about this stream is finished -- the caller's own teardown
 *   included. The HTTP route writes the run to history and closes the response here, and that
 *   ordering is load-bearing: `preClose` awaits `stopAll`, and a service that stopped waiting
 *   before the responses were closed would hang on the very connections it had just ended.
 */
export async function startStream(
  req: StreamRequest,
  send: (frame: StreamFrame) => void,
  onEnd?: (receipt: Receipt) => Promise<void> | void,
): Promise<LiveStream> {
  const argv = [...req.argv];
  const { pipe } = req;
  // What `grep` leaves of a line cannot be cleaned as it goes by, so only a person's own screen gets it.
  if (pipe !== undefined && req.output !== 'verbatim') {
    throw new RefusedError('rejected', 'a line with a pipe or a redirect that goes on until it is stopped only runs in the app’s own window', argv);
  }
  const size = pipe === undefined && req.output === 'verbatim' && asksForTerminal(argv) ? req.terminal : undefined;
  if (size !== undefined) {
    // Before anything is started for it.
    await loadPty().catch((e: Error) => {
      throw new RefusedError('rejected', `this machine cannot open a terminal for it: ${e.message}`, argv);
    });
  }
  const changes = req.changes === true && pipe === undefined && showsChanges(argv);
  const {
    decision, executed, argvs, env, session, ownSession, literals, address, documentation,
  } = await prepareExec(req, [
    ...(changes ? ['--output-watch-events=true'] : []), NO_REQUEST_TIMEOUT, ...kubercArgs(req.kubercPath),
  ], size !== undefined);

  const id = crypto.randomUUID();
  const ceilingMs = Math.min(req.ceilingMs ?? MAX_STREAM_MS, MAX_STREAM_MS);
  const command = req.command ?? (pipe === undefined ? quoteCommand(argv) : pipelineText(pipe));
  const startedAt = new Date().toISOString();
  const started = performance.now();

  let child: Child;
  let terminal: TerminalChild | undefined;
  let piped: Piped | undefined;
  try {
    if (pipe !== undefined) {
      child = piped = await startPipeline(pipe, { ...pipeStart(req, argvs, env), live: true });
    } else if (size !== undefined) {
      child = terminal = await spawnInTerminal(req.binary.path, executed, env, size);
      endWithEngine(child);
    } else {
      const reader = spawn(req.binary.path, executed, {
        env,
        // Without a manifest no stdin at all, rather than a pipe nobody writes to: a kubectl that decided
        // to read one would otherwise wait for a deadline this transport deliberately does not set.
        stdio: [req.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child = reader;
      endWithEngine(child);
      // Settled before anything else can happen to it. An ENOENT or EACCES on the binary arrives as
      // an 'error' event with no pid, and a stream whose child never started is not a stream: the
      // caller gets the failure instead of a receipt claiming a run that never happened.
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      reader.stdin?.on('error', () => {});
      reader.stdin?.end(req.stdin);
    }
  } catch (e) {
    if (ownSession) await session.stop();
    if (pipe !== undefined) throw e;
    throw new Error(`could not run ${req.binary.path} (${(e as NodeJS.ErrnoException).code ?? 'unknown'})`);
  }
  // From here on an 'error' event must not take the process down; the exit path settles everything.
  child.on('error', () => {});

  // Default redacted: see `output` on StreamRequest. A caller that says nothing gets the safe one.
  const verbatim = req.output === 'verbatim';

  const redactors = {
    stdout: createStreamRedactor({ literals, address, secretContext: decision.touchesSecrets.stdout, bare: decision.touchesSecrets.bare === true, documentation }),
    stderr: createStreamRedactor({ literals, address, secretContext: decision.touchesSecrets.stderr }),
  };
  /** Per stream, because each one's marker says how much of IT came through. */
  const counts = { stdout: { bytes: 0, lines: 0 }, stderr: { bytes: 0, lines: 0 } };
  /*
    Stdout, measured rather than assumed: kubectl v1.36.1 prints BOTH Forwarding lines -- the
    IPv4 bind and the [::1] bind -- on stdout, and nothing on stderr (docker-desktop, run
    directly and through this engine's own argv form). The scan follows the measurement.
    See createForwardScan.
  */
  const forwards = createForwardScan();
  const at = locateCommandName(argv);
  // A log can have a line in it that says the same.
  const forwarding = pipe === undefined && at.kind === 'name' && argv[at.index] === 'port-forward';

  for (const which of ['stdout', 'stderr'] as const) {
    const pipe = child[which];
    if (pipe === null) continue;
    // UTF-8 decoding is the stream's own: Node's StringDecoder holds an incomplete sequence back
    // until the rest of it arrives, so a multi-byte character split across two reads is not
    // mangled here. What this file holds back on top of that is an incomplete LINE, which is a
    // different boundary and the one redaction cares about.
    pipe.setEncoding('utf8');
    pipe.on('data', (chunk: string) => {
      counts[which].bytes += Buffer.byteLength(chunk, 'utf8');
      // Before the channel split, and on both paths: the toggle decides what the page sees, not
      // what the receipt knows. See createForwardScan.
      if (forwarding && which === 'stdout') for (const forward of forwards.push(chunk)) send({ type: 'forward', ...forward });
      /*
        Fed on both paths. On the redacted path its return value is what goes out. On the verbatim
        path the return value is dropped and only `categories()` is kept, so the receipt can still
        say a private key went past even though nothing rewrote it. Dropping the scan entirely
        there would be cheaper and would lose the only record that it happened.
      */
      const scanned = redactors[which].push(chunk);
      if (verbatim) {
        // Sent as it arrives, with no wait for a line ending. The line framing exists so a
        // redactor never scans half a secret; nothing is being scanned for output here, so
        // holding a partial line back would only add latency to somebody watching a log.
        counts[which].lines += countLines(chunk);
        send({ type: 'out', stream: which, text: chunk });
        return;
      }
      if (scanned === '') return;
      counts[which].lines += countLines(scanned);
      send({ type: 'out', stream: which, text: scanned });
    });
    pipe.on('error', () => {});
  }

  /** Resolves when the child has gone AND its stdio has finished arriving. */
  const closed = new Promise<void>((resolve) => { child.once('close', () => resolve()); });

  let ending: Promise<Receipt> | undefined;
  /*
   * `done` is a separate promise rather than `ending` itself, because `ending` does not exist
   * until something ends the stream and a caller holds `done` from the moment it starts. Settled
   * from inside `end`, so it resolves with whichever of the five reasons arrived first.
   */
  let settleDone!: (r: Receipt) => void;
  let failDone!: (e: unknown) => void;
  const done = new Promise<Receipt>((resolve, reject) => { settleDone = resolve; failDone = reject; });
  const ceiling = setTimeout(() => { void end('deadline'); }, ceilingMs);
  const pipes = [child.stdout, child.stderr].filter((p) => p !== null);
  const pause = (): void => { if (ending === undefined) for (const p of pipes) p.pause(); };
  const resume = (): void => { for (const p of pipes) p.resume(); };

  /**
   * The one exit. Whichever of the five reasons arrives first wins and the rest are no-ops,
   * including the child's own `close` — so a stop is recorded as a stop and not as the completion
   * its own SIGTERM produced a moment later.
   */
  function end(reason: StreamEndReason): Promise<Receipt> {
    if (ending !== undefined) return ending;
    ending = (async (): Promise<Receipt> => {
      clearTimeout(ceiling);
      resume();
      // SIGTERM, then SIGKILL after the grace, and does not return until the child is gone. The
      // same function layer A is ended with, deliberately: "end a child and mean it" is a thing
      // this project needs to do in exactly one way, and a second copy of it here would be a
      // second answer to how long a hung kubectl gets.
      await endProxyChild(child);
      // Bounded: a pipe held open by something that outlived the child must not hold the receipt.
      await Promise.race([closed, sleep(DRAIN_MS)]);
      for (const which of ['stdout', 'stderr'] as const) {
        // Always flushed, so the last partial line is scanned and its categories counted. Only
        // SENT on the redacted path: the verbatim path already sent those bytes as they arrived,
        // and sending the tail again would duplicate the end of every stream.
        const tail = redactors[which].flush();
        if (tail !== '' && !verbatim) {
          counts[which].lines += countLines(tail);
          send({ type: 'out', stream: which, text: tail });
        }
      }
      // The scan's own tail, flushed for the same reason the redactors' are: the last line
      // kubectl printed counts even when the stream ended before its newline.
      forwards.flush();
      const lines = counts.stdout.lines + counts.stderr.lines;
      const durationMs = Math.round(performance.now() - started);
      const redacted = { stdout: redactors.stdout.categories(), stderr: redactors.stderr.categories() };
      const refused = signInRefused(session.calls()) ? { signInRefused: true as const } : {};
      const signInFailure = verbatim ? session.signInFailure() : undefined, unreachable = session.unreachable();
      send({
        type: 'ended',
        id,
        reason,
        exitCode: child.exitCode,
        signal: child.signalCode,
        durationMs,
        stdoutBytes: counts.stdout.bytes,
        stderrBytes: counts.stderr.bytes,
        lines,
        redacted,
        // No line, no field, as on the receipt: the frame claims only what kubectl printed.
        ...(forwards.found.length > 0 && { forwards: [...forwards.found] }),
        ...refused,
        ...(signInFailure !== undefined && { signInFailure }),
        ...(unreachable !== undefined && { unreachable }),
      });
      const receipt: Receipt = {
        command: pipe === undefined ? quoteCommand(redactArgv(argv)) : pipelineText(pipe, true),
        argv: redactArgv(executed),
        ...pipeFacts(pipe, { ...(piped && { ran: piped.ran(), wrote: piped.wrote() }) }),
        binary: req.binary,
        provenance: provenanceOf(req.binary),
        ...(req.selection !== undefined && { selection: req.selection }),
        target: req.target,
        path: [...req.resolved.path],
        pathSource: req.resolved.source,
        env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>,
        ...(child.pid !== undefined && { pid: child.pid }),
        exitCode: child.exitCode,
        signal: child.signalCode,
        // The ceiling is this transport's deadline, so meeting it is a timeout in the one sense
        // the word has on a receipt: the app stopped the command rather than the command ending.
        timedOut: reason === 'deadline',
        // Nothing here has a maxBuffer to outgrow; the output was never collected.
        truncated: false,
        durationMs,
        stdout: streamedMarker(counts.stdout, verbatim),
        stderr: streamedMarker(counts.stderr, verbatim),
        redaction: {
          stdout: { redacted: redacted.stdout, withheld: 'streamed' },
          stderr: { redacted: redacted.stderr, withheld: 'streamed' },
        },
        display: {
          command,
          argv: executed,
          // No verbatim copy exists, because none was ever held. Saying so is the honest answer;
          // an empty box would read as "the command printed nothing".
          stdout: streamedMarker(counts.stdout, verbatim),
          stderr: streamedMarker(counts.stderr, verbatim),
        },
        calls: session.calls(),
        ...refused,
        stream: {
          reason,
          stdoutBytes: counts.stdout.bytes,
          stderrBytes: counts.stderr.bytes,
          lines,
          // No line, no field: absence is honest absence. A copy, as `categories()` is: a pipe
          // held open past the drain could still push, and the receipt is what it was at the end.
          ...(forwards.found.length > 0 && { forwards: [...forwards.found] }),
          ...(terminal !== undefined && { terminal: true as const }),
        },
      };
      if (ownSession) await session.stop();
      await onEnd?.(receipt);
      return receipt;
    })();
    ending.then(settleDone, failDone);
    return ending;
  }

  const shape = pipe === undefined ? outputShape(executed) : pipelineShape(pipe, outputShape(argv));
  child.once('close', () => { void end('completed'); });

  send({
    type: 'started',
    id,
    command,
    argv: redactArgv(executed),
    ...(child.pid !== undefined && { pid: child.pid }),
    ceilingMs,
    ...(terminal !== undefined && { terminal: true as const }),
    ...(shape !== undefined && { shape: { ...shape, ...(changes && { changes }) } }),
  });

  return {
    id,
    command,
    startedAt,
    ceilingMs,
    stop: async (reason) => { await end(reason); },
    done,
    pause,
    resume,
    forwards: forwards.found,
    ...(terminal !== undefined && {
      terminal: {
        write: (data: string) => {
          if (ending !== undefined) return;
          ceiling.refresh();
          terminal.write(data);
        },
        resize: (to: Size) => terminal.resize(to),
      },
    }),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/** The line kubectl prints when it has bound a local port. What `StreamRecord.forwards` is parsed from. */
const FORWARDING_LINE = /^Forwarding from ([^\s:]+):(\d+) -> (\d+)$/;

/**
 * The receipt's source of forwarded ports: a line-framed scan of the RAW stdout. Which pipe is
 * a measurement, not a guess: kubectl v1.36.1 prints the Forwarding lines there and nothing on
 * stderr (see the feed site).
 *
 * Deliberately not the redactors' output being parsed, and deliberately not their carry buffer.
 * The verbatim path drops what the redactor returns, and the receipt's facts are filled either
 * way -- a stored fact is not the user's screen's business -- so the parse cannot live behind
 * the redacted path's return value. And the redactor's framing exists to keep half a secret off
 * the page; this needs the same line discipline for a different reason: a `Forwarding from`
 * line split across two reads is still one line, so the incomplete tail is held until the rest
 * of it arrives.
 *
 * The carry is capped at the redactor's scan cap, a memory policy: a pipe that never ends a line
 * cannot grow this without bound, and an unterminated line that crosses the cap is discarded
 * unread. A `Forwarding from` line split across reads is only lost if it is still incomplete when
 * its partial crosses the cap, and kubectl's line is tens of bytes, so the policy never fires in
 * practice. Dropping it is silent because there is no page to mark.
 */
function createForwardScan() {
  const found: Forward[] = [];
  let carry = '';
  const line = (text: string): void => {
    const m = FORWARDING_LINE.exec(text);
    if (m !== null) found.push({ local: Number(m[2]), remote: m[3]! });
  };
  return {
    found,
    /** Answers the ones that are new. */
    push(chunk: string): Forward[] {
      const before = found.length;
      carry += chunk;
      for (;;) {
        const cut = carry.indexOf('\n');
        if (cut === -1) break;
        line(carry.slice(0, cut));
        carry = carry.slice(cut + 1);
      }
      if (Buffer.byteLength(carry, 'utf8') > MAX_STREAM_LINE_BYTES) carry = '';
      return found.slice(before);
    },
    /** The tail, as the redactors' flush does: the last line counts even if it never ended. */
    flush(): void {
      line(carry);
      carry = '';
    },
  };
}

/** Complete lines in a block of text. A trailing fragment is not one yet. */
function countLines(text: string): number {
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

/* ------------------------------------------------------------------ what is live right now */

export type StreamListing = { id: string; command: string; startedAt: string; ceilingMs: number };

/**
 * The streams one service has running.
 *
 * It exists for `stopAll`. Everything else a registry usually carries — looking one up to stop it,
 * saying what is live — is a convenience; the reason there is a registry at all is that a service
 * shutting down has to be able to find every child it started, and a stream whose page is still
 * attached has nobody else to end it.
 */
export type StreamRegistry = {
  add(stream: LiveStream): void;
  get(id: string): LiveStream | undefined;
  list(): StreamListing[];
  /** Stop every live stream and wait for all of them. */
  stopAll(reason: StreamEndReason): Promise<void>;
};

export function createStreamRegistry(): StreamRegistry {
  const live = new Map<string, LiveStream>();
  return {
    add(stream) {
      live.set(stream.id, stream);
      // Removed when it ends, however it ended, so `list()` is what is running and not what has
      // ever run. `catch` and not `finally`: a rejected `done` still means it is not live.
      stream.done.then(() => live.delete(stream.id), () => live.delete(stream.id));
    },
    get: (id) => live.get(id),
    list: () => [...live.values()].map(({ id, command, startedAt, ceilingMs }) =>
      ({ id, command, startedAt, ceilingMs })),
    async stopAll(reason) {
      /*
       * In parallel, over a snapshot. Stopping them one at a time also works — a Map iterator
       * tolerates the deletion `add`'s handler performs, which was measured by reverting this to a
       * serial loop and watching every test still pass — but each stop waits out a SIGTERM grace,
       * so a shutdown with three hung children would take three graces instead of one.
       */
      const all = [...live.values()];
      await Promise.all(all.map((s) => s.stop(reason)));
    },
  };
}
