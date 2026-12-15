import fs from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { bearerMatches, isAllowedHost } from './auth.js';
import type { Binary, ResolvedPath } from './binaries.js';
import { freeze, InterpolationError, interpolate, ParseError } from './command.js';
import type { Grants } from './gate.js';
import type { Target } from './kubeconfig.js';
import { RefusedError, runCommand, type Receipt } from './run.js';

/**
 * What `POST /v1/run` needs in order to run anything. Supplied by whoever starts the service, so
 * that the route resolves a target, a binary, a PATH and a kuberc from ONE place and never
 * re-resolves any of them once a command has been classified.
 */
export interface RunDeps {
  targets(): Promise<Target[]> | Target[];
  binaryFor(target: Target): Promise<Binary> | Binary;
  resolvedPath(): Promise<ResolvedPath> | ResolvedPath;
  kubercPath(): Promise<string> | string;
  /** The user's kubeconfig file(s). Read by the proxy's layer A, never by the command's child. */
  kubeconfigPaths(): Promise<readonly string[]> | readonly string[];
  grants?(): Promise<Grants> | Grants;
  /** The parent environment the child environment is built from. Defaults to `process.env`. */
  env?(): NodeJS.ProcessEnv;
  /** The ceiling for one run, and the default when a request asks for none. */
  timeoutMs: number;
  /** Seam for tests; defaults to `runCommand`. */
  run?: typeof runCommand;
}

export interface ServiceOptions {
  tokenPath: string;
  bindHost: '127.0.0.1';
  /** Port to listen on; 0 or omitted lets the OS choose. */
  port?: number;
  /** Omit to serve a service that cannot run commands: `POST /v1/run` then answers 503. */
  run?: RunDeps;
}

type Body = {
  /** The command text, with `{{variables}}` still in it. */
  text: string;
  vars: Record<string, string>;
  targetId?: string;
  approval?: string;
  timeoutMs?: number;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validate the request body by hand: it arrives from a client and nothing here may be assumed. */
function readBody(raw: unknown): { body: Body } | { error: string } {
  if (!isRecord(raw)) return { error: 'the body must be a JSON object' };
  const { text, vars, targetId, approval, timeoutMs } = raw;
  if (typeof text !== 'string' || text.trim() === '') return { error: 'text must be a non-empty command string' };
  if (vars !== undefined && !isRecord(vars)) return { error: 'vars must be an object' };
  const entries = Object.entries(vars ?? {});
  if (entries.some(([, v]) => typeof v !== 'string')) return { error: 'every variable value must be a string' };
  if (targetId !== undefined && typeof targetId !== 'string') return { error: 'targetId must be a string' };
  if (approval !== undefined && typeof approval !== 'string') return { error: 'approval must be a string' };
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    return { error: 'timeoutMs must be a positive number of milliseconds' };
  }
  return {
    body: {
      text,
      vars: Object.fromEntries(entries) as Record<string, string>,
      ...(targetId !== undefined && { targetId }),
      ...(approval !== undefined && { approval }),
      ...(timeoutMs !== undefined && { timeoutMs }),
    },
  };
}

export function createService(opts: ServiceOptions): FastifyInstance {
  const token = fs.readFileSync(opts.tokenPath, 'utf8').trim();
  const app = Fastify();

  app.addHook('onRequest', async (req, reply) => {
    if (!bearerMatches(req.headers.authorization, token)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    // Read from the listening server so that listening on port 0 works.
    const addr = app.server.address();
    const port = addr !== null && typeof addr === 'object' ? addr.port : -1;
    if (!isAllowedHost(req.headers.host, port)) {
      return reply.code(403).send({ error: 'forbidden host' });
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== 'null') {
      return reply.code(403).send({ error: 'forbidden origin' });
    }
  });

  app.get('/healthz', async () => ({ ok: true }));

  /**
   * Run a command. The order here is the whole point: interpolate, then freeze, then classify —
   * so a `{{variable}}` that resolves to `delete` is refused as an interpolation, before
   * anything can be approved, and never reaches a confirmation dialog as a read.
   *
   *   403 the command is refused: the gate rejected it, a variable landed in a verb or flag
   *       name, or the binary no longer matches the digest it was installed with
   *   409 a human must confirm. The reply carries the frozen argv, because the approval is an
   *       HMAC over exactly those words — computed by the holder of the launch token, which is
   *       whoever can read the token file. The token is never echoed back.
   *   400 the body is not a kubectl command, or names no target when several exist
   *   404 the named target is not one the kubeconfig offers
   *   503 the service was started without the ability to run anything
   */
  app.post('/v1/run', async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });

    const parsed = readBody(req.body);
    if ('error' in parsed) return reply.code(400).send({ error: 'bad-request', reason: parsed.error });
    const { text, vars, targetId, approval } = parsed.body;

    let resolvedText: string;
    try {
      resolvedText = interpolate(text, vars);
    } catch (e) {
      // InterpolationError is a refusal (a variable in a verb or flag-name position); a
      // ParseError is text that is not a command line at all, which is a malformed request.
      if (e instanceof InterpolationError) return reply.code(403).send({ error: 'interpolation', reason: e.message });
      if (e instanceof ParseError) return reply.code(400).send({ error: 'bad-command', reason: e.message });
      throw e;
    }

    let argv: string[];
    try {
      argv = freeze(resolvedText);
    } catch (e) {
      if (e instanceof ParseError) return reply.code(400).send({ error: 'bad-command', reason: e.message });
      throw e;
    }

    const targets = await deps.targets();
    const target = targetId === undefined
      ? (targets.length === 1 ? targets[0] : undefined)
      : targets.find((t) => t.id === targetId);
    if (target === undefined) {
      return targetId === undefined
        ? reply.code(400).send({ error: 'target-required', reason: `name one of the ${targets.length} targets to run against` })
        : reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });
    }

    // The service's own bound wins: a caller cannot ask for a longer one.
    const timeoutMs = Math.min(parsed.body.timeoutMs ?? deps.timeoutMs, deps.timeoutMs);
    const run = deps.run ?? runCommand;
    let receipt: Receipt;
    try {
      receipt = await run({
        argv,
        target,
        binary: await deps.binaryFor(target),
        resolved: await deps.resolvedPath(),
        kubercPath: await deps.kubercPath(),
        kubeconfigPaths: await deps.kubeconfigPaths(),
        // The approval is an HMAC keyed by the launch token, which is also the bearer: the
        // holder of the token file computes it, so no endpoint hands one out.
        secret: token,
        ...(approval !== undefined && { approval }),
        grants: deps.grants === undefined ? { plugins: [] } : await deps.grants(),
        timeoutMs,
        command: resolvedText,
        ...(deps.env !== undefined && { env: deps.env() }),
      });
    } catch (e) {
      if (e instanceof RefusedError) {
        return e.kind === 'confirmation-required'
          ? reply.code(409).send({ error: e.kind, reason: e.reason, argv: [...e.argv] })
          : reply.code(403).send({ error: e.kind, reason: e.reason });
      }
      throw e;
    }
    return reply.code(200).send(receipt);
  });

  return app;
}

export async function start(opts: ServiceOptions): Promise<{
  /** The address the socket actually bound, as reported by the OS. */
  address: string;
  port: number;
  url: string;
  close(): Promise<void>;
}> {
  const app = createService(opts);
  await app.listen({ host: opts.bindHost, port: opts.port ?? 0 });
  const addr = app.server.address();
  if (addr === null || typeof addr !== 'object') throw new Error('service is not listening on a TCP port');
  return {
    address: addr.address,
    port: addr.port,
    url: `http://${opts.bindHost}:${addr.port}`,
    close: () => app.close(),
  };
}
