/** Commands whose output comes over time, terminals included. */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { streamsOutput } from '../command.js';
import { asksForTerminal } from '../gate.js';
import { isRecord } from '../json.js';
import { isKubectl } from '../pipeline.js';
import { readSize } from '../pty.js';
import { asked, forWhom } from '../resolve.js';
import { RefusedError } from '../run.js';
import { startStream, type LiveStream, type StreamFrame } from '../stream.js';
import { MANIFEST_BODY, type Shared } from './shared.js';

export function streamRoutes({ app, opts, streams, runs, discovery, log }: Shared): void {
  const { hold, remember, requestOf, resolveRun } = runs;
  const { invalidateCapabilities } = discovery;

  /**
   * Run a command whose output arrives over time, and send it on as it does.
   *
   * Everything before the spawn is `POST /v1/run`'s: the same `resolveRun`, then `startStream`,
   * which calls the same `prepareExec`. The gate sees the same frozen argv and answers the same
   * way, so the statuses here mean exactly what they mean there -- 403 refused, 409 confirm with
   * the argv to approve, 400 not a command, 404 no such target, 503 nothing can run.
   *
   * **One new refusal: 400 `not-a-stream`.** This route splices `--request-timeout=0` in, so a
   * command that does not stream would be a kubectl with nothing bounding it but the ceiling. The
   * page asks `POST /v1/command` which shape it has rather than deciding for itself, and both
   * answers come from `streamsOutput`.
   *
   * ## The transport, and why it is this one
   *
   * A chunked `application/x-ndjson` response to an ordinary POST: one JSON object per line, read
   * in the page with `fetch` and `response.body.getReader()`.
   *
   * It is this rather than a WebSocket or an `EventSource` because of authentication, which both
   * of those make harder rather than easier. A browser sends no `Authorization` header on a
   * WebSocket handshake, so the bearer would have to move into the URL or into a first message,
   * and the `Origin` check that `onRequest` applies to every route would have to be written again
   * by hand for the upgrade. `EventSource` cannot set a header at all, so the token would travel
   * in the query string -- which is the one place this app deliberately never puts it, because a
   * query string reaches access logs and `req.url` while the launch fragment does not. A POST with
   * a header is already authenticated by the hook that authenticates everything else, and nothing
   * about it is new.
   */
  app.post('/v1/stream', MANIFEST_BODY, async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const resolved = await resolveRun(req.body, deps, reply);
    if ('refused' in resolved) return resolved.refused;
    const { argv, target, origin, manifest, changes, pipe } = resolved.value;

    /*
      Which channel the frames carry. The page sends the state of its own retained/verbatim
      toggle, so a followed log obeys the same switch a finished run does; before this, a follow
      was redacted whatever the toggle said, while the identical command without -f showed the
      child's own bytes, and nothing on screen explained the difference.

      Anything but the exact string is redacted, which covers absent, misspelled, and a client
      that has not been taught about this yet.
    */
    const { check } = resolved.value;
    const output = (isRecord(req.body) && req.body.output === 'verbatim') ? 'verbatim' : 'redacted';
    const size = isRecord(req.body) ? readSize(req.body.terminal) : null;

    const interactive = pipe === undefined && asksForTerminal(argv);
    if (!interactive && !(pipe === undefined ? [argv] : pipe.steps.filter(isKubectl).map((s) => s.argv)).some(streamsOutput)) {
      return reply.code(400).send({
        error: 'not-a-stream',
        reason: 'this command finishes, so it runs at POST /v1/run, which bounds it with a deadline.'
          + ' Only commands whose output arrives over time run here: logs --follow, get and events'
          + ' --watch, wait, rollout status, drain, attach and port-forward, and shells.',
      });
    }

    /*
     * Frames are buffered only until the response head is written, which cannot happen before
     * `startStream` has either started a child or thrown: a refusal must be able to answer 403 or
     * 409 with a JSON body, and a 200 head already on the wire would make that impossible.
     * `startStream` sends the `started` frame before it resolves, so there is always one waiting.
     */
    let pending: StreamFrame[] | null = [];
    let finished = false;
    const write = (frame: StreamFrame): void => {
      if (pending !== null) { pending.push(frame); return; }
      if (finished || reply.raw.write(`${JSON.stringify(frame)}\n`) || reply.raw.listenerCount('drain') > 0) return;
      // The page is behind, so kubectl waits, and not a queue in here that grows until memory runs out.
      live?.pause();
      reply.raw.once('drain', () => live?.resume());
    };

    /*
     * The socket closing is the ONLY signal there is that a page has gone: a closed tab, a
     * reloaded page, a browser that quit. It can come before there is anything to stop, because a
     * sign-in program takes its time. `finished` tells it apart from the close this route performs
     * itself when the stream has ended normally.
     */
    let live: LiveStream | undefined;
    const held = hold(resolved.value.runId, reply);
    if (held === undefined) return reply;
    let why: 'stopped' | 'disconnected' = 'stopped';
    reply.raw.on('close', () => {
      why = 'disconnected';
      held.stop.abort();
      if (!finished) void live?.stop(why);
    });
    const line = log.begin(forWhom(origin), resolved.value);
    try {
      live = await startStream({
        ...await requestOf(deps, resolved.value),
        signal: held.stop.signal,
        output,
        changes: isRecord(req.body) && req.body.changes === true,
        ...(size !== null && { terminal: size }),
      }, (frame) => {
        write(frame.type === 'ended' && check !== undefined ? { ...frame, ...check(frame) } : frame);
      }, async (receipt) => {
        /*
         * The last step of ending, awaited inside `stop()`: the run is remembered and the response
         * is closed before anything that stopped this stream believes it has finished. Remembering
         * BEFORE the close also means a client that has read the `ended` frame and seen the body
         * finish can read the run out of history; the other order left a window where it could not.
         */
        await remember(receipt, origin, check?.(receipt).tests);
        line.ended(receipt);
        finished = true;
        reply.raw.end();
      });
    } catch (e) {
      line.failed(e);
      if (e instanceof RefusedError) {
        return e.kind === 'confirmation-required'
          ? reply.code(409).send({ error: e.kind, reason: e.reason, argv: [...e.argv], approve: [...e.approve], ...asked(target, argv, pipe, manifest) })
          : reply.code(403).send({ error: e.kind, reason: e.reason });
      }
      throw e;
    } finally {
      held.over();
    }
    streams.add(live);
    if (held.stop.signal.aborted) void live.stop(why);
    /*
     * Dropped at the START of a stream rather than at its end, which is where `POST /v1/run` drops
     * it. A stream ends when the user says so, which may be an hour later, and a cached catalogue
     * held for that hour because the command that might have changed it had not finished yet would
     * be the wrong way round. Same coarse rule, same pure `classify` on the same frozen argv.
     */
    if (changes) invalidateCapabilities(target.id);

    reply.hijack();
    reply.raw.socket?.setNoDelay(true);
    reply.raw.writeHead(200, {
      'content-type': 'application/x-ndjson',
      // Nothing about a live stream may be stored by anything between here and the page.
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    const queued = pending;
    pending = null;
    for (const frame of queued) write(frame);

    // Nothing after this: the response is ended and the run remembered by the `onEnd` above, which
    // `done` resolving means has already happened.
    await live.done.catch(() => undefined);
    return reply;
  });

  /**
   * Stop one stream. A POST, and by id: this is a button, not something a prefetch may do, and
   * stopping "the current stream" would be ambiguous the moment a second page is open.
   *
   * Answers once the child is gone, not once the signal is sent, so a caller that stops a stream
   * and then counts processes gets the answer it expects.
   */
  app.post('/v1/streams/:id/stop', async (req, reply) => {
    const live = liveOf(req, reply);
    if (live === undefined) return reply;
    await live.stop('stopped');
    return reply.code(200).send({ stopped: live.id });
  });

  /** What somebody typed. Neither logged nor kept: the next thing typed may be a password. */
  app.post('/v1/streams/:id/input', async (req, reply) => {
    const terminal = terminalOf(req, reply);
    if (terminal === undefined) return reply;
    const data = isRecord(req.body) ? req.body.data : undefined;
    if (typeof data !== 'string') return reply.code(400).send({ error: 'bad-request', reason: 'data must be the text that was typed' });
    terminal.write(data);
    return reply.code(204).send();
  });

  app.post('/v1/streams/:id/size', async (req, reply) => {
    const terminal = terminalOf(req, reply);
    if (terminal === undefined) return reply;
    const size = readSize(req.body);
    if (size === null) return reply.code(400).send({ error: 'bad-request', reason: 'cols and rows must be whole numbers from 1 to 1000' });
    terminal.resize(size);
    return reply.code(204).send();
  });

  /**
   * Opens a port that a `port-forward` has on this computer in the browser. The address is made here, out of
   * a number that kubectl said it listens on. Whether that speaks TLS nobody says, but one that ends in 443 does.
   */
  app.post('/v1/streams/:id/open', async (req, reply) => {
    const live = liveOf(req, reply);
    if (live === undefined) return reply;
    const port = isRecord(req.body) ? req.body.port : undefined;
    const forward = live.forwards.find((f) => f.local === port);
    if (forward === undefined) return reply.code(400).send({ error: 'bad-request', reason: 'that is not a port this command forwards' });
    if (opts.openLink === undefined) return reply.code(503).send({ error: 'no-browser', reason: 'this service was started without a way to open a browser' });
    const tls = [String(forward.local), forward.remote].some((p) => p.endsWith('443'));
    await opts.openLink(`${tls ? 'https' : 'http'}://localhost:${String(forward.local)}/`);
    return reply.code(204).send();
  });

  /** The stream a request names, or undefined with the answer already sent. */
  function liveOf(req: FastifyRequest, reply: FastifyReply): LiveStream | undefined {
    const live = streams.get((req.params as { id: string }).id);
    if (live === undefined) void reply.code(404).send({ error: 'not-found', reason: 'no stream with that id is running' });
    return live;
  }

  /** Its terminal, or undefined with the answer already sent. */
  function terminalOf(req: FastifyRequest, reply: FastifyReply): LiveStream['terminal'] {
    const live = liveOf(req, reply);
    if (live !== undefined && live.terminal === undefined) void reply.code(409).send({ error: 'no-terminal', reason: 'this command does not read what is typed' });
    return live?.terminal;
  }

  /** What is running right now. The command and when it started; never any of its output. */
  app.get('/v1/streams', async (_req, reply) => reply.code(200).send({ streams: streams.list() }));
}
