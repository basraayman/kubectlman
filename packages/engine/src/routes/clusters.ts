/** What one cluster is and offers: its version, and what you can do on it. */

import { capabilitiesFor, findType } from '../capabilities.js';
import { capabilityKey, isFresh } from '../discovery.js';
import { isRecord } from '../json.js';
import { RefusedError, runCommand, type Receipt } from '../run.js';
import { checkSkew } from '../skew.js';
import type { Shared } from './shared.js';

/** How long `POST /v1/targets/:id/skew` gives `kubectl version`. */
const SKEW_TIMEOUT_MS = 15_000;

/**
 * The server's `gitVersion` out of `kubectl version -o json`, or `undefined` when there is none —
 * which is what an unreachable cluster produces, since kubectl still prints the CLIENT version and
 * exits non-zero. Validated as a string rather than trusted: this is parsed output.
 */
function serverGitVersion(stdout: string): string | undefined {
  try {
    const v = (JSON.parse(stdout) as { serverVersion?: { gitVersion?: unknown } }).serverVersion?.gitVersion;
    return typeof v === 'string' && v !== '' ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A namespace this app will put after `-n`.
 *
 * The gate would refuse a flag smuggled in here anyway — it scans every word of the argv, both
 * sides of the verb — but a 403 reading "a denied flag" is the wrong thing to show someone who
 * typed a bad namespace. This produces a 400 that says what is wrong instead, and it is a
 * validation, not the defence.
 */
export const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

export function clusterRoutes({ app, opts, signIns, token, discovery }: Shared): void {
  const { capabilityCache, discover, keepSnapshot, sessionRequest, subresourcesFor } = discovery;

  /**
   * Whether this target's kubectl is within kubectl's supported skew of its server.
   *
   * The server version is learned by **running `kubectl version -o json` through the ordinary run
   * pipeline** — the gate, the capture proxy, the managed kuberc and redaction all apply, and
   * `version` is already on the read allowlist. That is the design's own rule: kubectl is the only
   * interface to a cluster, and this route does not get an exception from it.
   *
   * It **warns and offers; it never installs**. `verdict.fix` names a minor; acting on it is a
   * separate, explicit POST to the install route.
   *
   *   200 a verdict, or `verdict: null` when the server version could not be read
   *   503 there is no kubectl to ask with, or runs are not configured
   *
   * It takes no body. A client must therefore send **no** `Content-Type: application/json`, or
   * send `{}`: Fastify refuses an empty body against that content type in its own parser, before
   * any handler runs, and the 400 it produces mentions neither this route nor the real problem.
   * The page's `api()` only sets the header when there is a body, so it is already correct.
   */
  app.post('/v1/targets/:id/skew', async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const id = (req.params as { id: string }).id;
    const target = (await deps.targets()).find((t) => t.id === id);
    if (target === undefined) return reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });

    const selection = await deps.binaryFor(target);
    if (selection.binary === undefined) {
      return reply.code(503).send({ error: 'no-kubectl', unmet: selection.unmet, reason: selection.reason });
    }
    const argv = ['version', '-o', 'json'];
    let receipt: Receipt;
    try {
      receipt = await (deps.run ?? runCommand)({
        ...await sessionRequest(deps, target, selection.binary),
        argv,
        selection,
        secret: token,
        grants: deps.grants === undefined ? { plugins: [] } : await deps.grants(),
        timeoutMs: Math.min(SKEW_TIMEOUT_MS, deps.timeoutMs),
        command: 'kubectl version -o json',
      });
    } catch (e) {
      if (e instanceof RefusedError) return reply.code(403).send({ error: e.kind, reason: e.reason });
      throw e;
    }
    /*
     * `display.stdout` and not `stdout`: the retained copy has been through the document
     * reducers, and what is parsed here must be the bytes kubectl wrote. This never leaves the
     * engine -- only the two version strings and a verdict built from them do -- and `version -o
     * json` carries no credential: it is the client's build info and the server's build info.
     */
    const server = serverGitVersion(receipt.display.stdout);
    const verdict = server === undefined ? undefined : checkSkew(selection.binary.version, server);
    return reply.code(200).send({
      targetId: id,
      client: selection.binary.version,
      binary: selection.binary.path,
      selection,
      verdict: verdict ?? null,
      ...(server === undefined && {
        reason: receipt.exitCode === 0
          ? 'kubectl answered, but its output carried no server version: the cluster may be unreachable'
          : `kubectl exited ${String(receipt.exitCode)} without reaching the server`,
      }),
      exitCode: receipt.exitCode,
      calls: receipt.calls.length,
    });
  });

  /**
   * What you can actually do on this cluster, in this namespace, as you.
   *
   * It **informs**; it decides nothing. Everything it returns is server output, redacted on the
   * way in like any other output and rendered as text by the page. A verb it reports as permitted
   * is still classified by the gate when the command is sent, and a destructive one still asks.
   *
   *   200 a snapshot. `permissions.kind` is `unrestricted` for an admin, `rules` for a scoped
   *       user, `unknown` when the answer could not be read — which is never a yes.
   *   400 the namespace is not a namespace
   *   404 no target with that id
   *   503 there is no kubectl to ask with, or runs are not configured
   *
   * Takes an optional body: `namespace` (defaults to the target's own), `type` (a resource type,
   * in any spelling kubectl accepts, to get its capabilities), and `refresh` to bypass the cache.
   */
  app.post('/v1/targets/:id/capabilities', async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const raw: unknown = req.body;
    if (raw !== undefined && raw !== null && !isRecord(raw)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    }
    const body = isRecord(raw) ? raw : {};
    const id = (req.params as { id: string }).id;
    const target = (await deps.targets()).find((t) => t.id === id);
    if (target === undefined) {
      return reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });
    }

    const namespace = body.namespace === undefined ? target.namespace : body.namespace;
    if (typeof namespace !== 'string' || !NAMESPACE.test(namespace)) {
      return reply.code(400).send({
        error: 'bad-namespace',
        reason: 'namespace must be a DNS label: lowercase letters, digits and dashes, 1-63 characters',
      });
    }
    if (body.type !== undefined && typeof body.type !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'type must be a string' });
    }

    const selection = await deps.binaryFor(target);
    if (selection.binary === undefined) {
      return reply.code(503).send({ error: 'no-kubectl', unmet: selection.unmet, reason: selection.reason });
    }

    const key = capabilityKey(id, namespace);
    const held = capabilityCache.get(key);
    // A cached answer is only this target's answer while the SAME kubectl would produce it: a
    // different binary can report a different catalogue, so a per-target version change is a
    // cache miss rather than a stale hit.
    const cached = isFresh(held, selection.binary) && body.refresh !== true;
    if (body.refresh === true) signIns.wanted(id);
    const snapshot = cached && held !== undefined ? held : await discover(deps, target, selection.binary, namespace);
    keepSnapshot(key, snapshot);

    const wanted = typeof body.type === 'string' ? body.type : undefined;
    const type = wanted === undefined ? undefined : findType(snapshot.catalogue, wanted);
    const grants = deps.grants === undefined ? { plugins: [] } : await deps.grants();
    // Notes from the subresource fetch belong to THIS answer, not to the cached snapshot: the
    // snapshot is per namespace and this is per group-version, and a cached snapshot must not
    // accumulate a note every time a different type is selected.
    const notes = [...snapshot.notes];
    const subresources = type === undefined
      ? undefined
      : await subresourcesFor(deps, target, selection.binary, type, notes);

    return reply.code(200).send({
      targetId: id,
      namespace,
      client: selection.binary.version,
      binary: selection.binary.path,
      types: snapshot.catalogue.types,
      groups: snapshot.catalogue.groups,
      advertisedGroups: snapshot.advertised,
      missingGroups: snapshot.missing,
      permissions: snapshot.permissions,
      notes,
      ...(snapshot.signInRefused && { signInRefused: true }),
      ...(snapshot.signInFailure !== undefined && { signInFailure: snapshot.signInFailure }),
      calls: snapshot.calls,
      fetchedAt: new Date(snapshot.fetchedAt).toISOString(),
      cached,
      ...(wanted !== undefined && {
        requested: wanted,
        // `null` rather than an omitted field: "this cluster does not serve that type" is an
        // answer, and an absent key would read as "not asked".
        type: type ?? null,
        subresources: type === undefined || subresources === undefined
          ? null
          : subresources.get(type.name) ?? [],
        capabilities: type === undefined
          ? []
          : capabilitiesFor(type, snapshot.permissions, grants, subresources),
      }),
    });
  });
}
