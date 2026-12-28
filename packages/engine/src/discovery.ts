/**
 * What each cluster serves and what you may do there: read through kubectl, and kept for a while.
 */

import type { Binary } from './binaries.js';
import {
  missingGroups, openApiPathFor, parseAdvertisedGroups, parseCatalogue, parseObjectNames, parsePermissions,
  parseSubresources, type Catalogue, type InventoryType, type Permissions, type ResourceType,
} from './capabilities.js';
import type { Target } from './kubeconfig.js';
import type { Log } from './log.js';
import type { RunDeps } from './options.js';
import { signInTrouble, type ProxySession, type SignInTrouble } from './proxy.js';
import { openSession, RefusedError, type SessionRequest } from './run.js';
import { groupVersionOf, parseOpenApiIndex, parseSchemaSet, type SchemaDocumentRef, type SchemaSet } from './schema.js';
import type { SignIns } from './signin.js';

/** How long each of capability discovery's three reads gets. */
const DISCOVERY_TIMEOUT_MS = 20_000;

/**
 * How long a capability answer is reused before the cluster is asked again.
 *
 * Ten minutes because that is kubectl's own discovery cache TTL, so this app does not invent a
 * second freshness policy for the same data. A TTL alone cannot be right — a CRD installed or a
 * RoleBinding changed while the app is open invalidates the answer immediately and silently — so
 * it is one of three mechanisms, not the mechanism: see `invalidateCapabilities`.
 *
 * NOT kubectl's cache on disk. That one is keyed by server URL, and every run of this app points
 * kubectl at a fresh loopback port with a fresh session secret, so it never hits for us. Measured.
 */
const CAPABILITIES_TTL_MS = 10 * 60_000;

/** What one discovery pass learned, as it is cached and as it is served. */
type CapabilitySnapshot = {
  catalogue: Catalogue;
  advertised: string[];
  missing: string[];
  permissions: Permissions;
  /** Why nobody was let in, when that was so. Then none of this is an answer. */
  signIn: SignInTrouble['says'];
  /** Everything this pass could not establish, in this app's own words. */
  notes: string[];
  /** HTTP requests the capture proxy recorded across the pass. */
  calls: number;
  /** Which kubectl produced it: a different binary can report a different catalogue. */
  binary: string;
  fetchedAt: number;
};

/**
 * One group-version's subresources, cached separately from the snapshot above.
 *
 * Separately because it is fetched on a different schedule and for a different reason: the
 * catalogue is cluster-wide and cheap, while this is 1.59 MB for the core group and is only worth
 * fetching for a group-version the user has actually selected a type from. Keyed per target and
 * group-version, so selecting a second pod type costs nothing and a first custom resource costs
 * one request.
 */
type SubresourceEntry = { subresources: Map<string, string[]>; binary: string; fetchedAt: number };

/** The index of schema documents. Inside the one `--raw` prefix the gate already allows. */
const OPENAPI_INDEX = '/openapi/v3';

/**
 * How many group-version schema documents one request will fetch.
 *
 * Each is megabyte-class (1554 KiB for `api/v1`), and a multi-document file naming forty distinct
 * apiVersions is a request this app will not turn into forty megabytes of fetching. Four is past
 * anything a hand-written manifest set needs.
 */
const MAX_SCHEMA_FETCHES = 4;

/**
 * How long a list of object names is good for.
 *
 * Shorter than `CAPABILITIES_TTL_MS`, and for a reason that is not caution: a cluster's catalogue
 * changes when somebody installs a CRD, and the objects in a namespace change when anything
 * happens at all. The invalidation that matters is still the one `invalidateCapabilities` does —
 * any command the gate did not call a read drops this with everything else — and this TTL is only
 * for changes made from somewhere that is not this app.
 */
const LIVE_VALUES_TTL_MS = 30_000;

export const capabilityKey = (targetId: string, namespace: string): string => `${targetId}\u0000${namespace}`;

/**
 * How many parsed schema sets are held at once. `api/v1` is 251 schemas from a 1.5 MB document,
 * and a session that wandered across a CRD-heavy cluster would otherwise accumulate every
 * group-version it had ever looked at. Oldest out first.
 */
const MAX_SCHEMA_SETS = 24;

/** How many of those lists are held at once, oldest out first. */
const MAX_LIVE_LISTS = 64;

/**
 * Whether a cached answer is still this target's answer.
 *
 * Two conditions, and the second is the one that is easy to forget: a different kubectl can
 * report a different catalogue, so a per-target version change is a cache miss and not a stale
 * hit. In one place because four caches here ask the same question.
 */
export const isFresh = (
  held: { binary: string; fetchedAt: number } | undefined,
  binary: Binary,
  ttl: number = CAPABILITIES_TTL_MS,
): boolean => held !== undefined && held.binary === binary.path && Date.now() - held.fetchedAt < ttl;

/** `deployments.apps`, or `configmaps` for the core group: the spelling kubectl takes. */
export const qualified = (type: ResourceType): string =>
  type.group === '' ? type.name : `${type.name}.${type.group}`;

export function createDiscovery(token: string, signIns: SignIns, log: Log) {
  /**
   * What one pass learned, per (target, namespace). In memory and in this closure: it is derived
   * from the cluster, it holds nothing a restart would need, and writing it to disk would create
   * a second place a stale catalogue could come from.
   */
  const capabilityCache = new Map<string, CapabilitySnapshot>();

  /** Keyed by target and group-version, because a group-version's schema is namespace-independent. */
  const subresourceCache = new Map<string, SubresourceEntry>();

  /**
   * The `/openapi/v3` index for one target: which group-versions it serves, and the hash each
   * document carries. Its own TTL, because the index is what REVEALS a new hash — a schema set
   * keyed by hash can never go stale, but the index that names the hash can.
   */
  const schemaIndexCache = new Map<string, { index: Map<string, SchemaDocumentRef>; binary: string; fetchedAt: number }>();

  /**
   * One group-version's parsed schemas, keyed by target, group-version AND the server's own hash.
   *
   * No TTL and none needed: the hash changes when the schema changes, including when a CRD is
   * installed or upgraded while the app is open, so a changed schema is a different key rather
   * than a stale entry. Invalidation is Kubernetes' problem, which is the point of using its key.
   */
  const schemaSetCache = new Map<string, SchemaSet>();

  /**
   * Object names per (target, namespace, type), for the live tier of completion.
   *
   * This is the answer to the cost the live tier was called off for. A completion that lists
   * cluster objects was going to be "a cluster read per keystroke"; it is one read per
   * (target, namespace, type) per 30 seconds, and the reads happen when Monaco asks for
   * completions rather than when a key goes down. Keyed with the same `targetId\u0000…` prefix as
   * every other cache here, so `invalidateCapabilities` drops it along with the rest.
   */
  const liveValueCache = new Map<string, { names: string[]; binary: string; fetchedAt: number }>();

  /** How often each target was changed from here. */
  const changes = new Map<string, number>();

  /**
   * How to keep what is asked from now on. An answer that was still underway when something changed
   * may be from before that, so it is used and not kept.
   */
  const keeperFor = (targetId: string) => {
    const then = changes.get(targetId);
    return <V>(cache: Map<string, V>, key: string, value: V): void => {
      if (changes.get(targetId) === then) cache.set(key, value);
    };
  };

  /**
   * Drop every cached answer for one target.
   *
   * The third of the three freshness mechanisms, and the only one that can react to the cluster
   * CHANGING rather than to time passing. A TTL cannot see a CRD being installed or a RoleBinding
   * being bound; this service can, because every command that does either goes through it.
   *
   * Coarse on purpose: any command the gate did not classify as a plain read invalidates the whole
   * target. Working out which writes could alter a catalogue would be a second model of what
   * commands do, and the only cost of being coarse is one extra discovery pass — measured at four
   * HTTP requests. Invalidation can only ever DROP an answer, so nothing here can widen anything.
   */
  const invalidateCapabilities = (targetId: string): void => {
    changes.set(targetId, (changes.get(targetId) ?? 0) + 1);
    // The schema caches go with them. A CRD applied while the app is open changes a schema
    // document exactly as surely as it changes the catalogue, and the index is what names the
    // hash the schema set is keyed by -- so dropping the index is what lets a new hash be seen.
    for (const cache of [capabilityCache, subresourceCache, schemaIndexCache, schemaSetCache, liveValueCache]) {
      for (const key of cache.keys()) {
        if (key.startsWith(`${targetId}\u0000`)) cache.delete(key);
      }
    }
  };

  /**
   * The capability snapshot for a target and namespace, from the cache when it is still good.
   *
   * What a pass learned is kept only if it learned something. A cluster that could not be reached, or
   * a sign-in that is not allowed yet, is a moment rather than an answer: held for the cache's ten
   * minutes it would read as "this cluster serves nothing" long after it was fixed.
   */
  async function snapshotFor(
    deps: RunDeps, target: Target, binary: Binary, namespace: string, refresh: boolean, assistant = false,
  ): Promise<CapabilitySnapshot> {
    const key = capabilityKey(target.id, namespace);
    const held = capabilityCache.get(key);
    // A cached answer is only this target's answer while the SAME kubectl would produce it: a
    // different binary can report a different catalogue, so a per-target version change is a
    // cache miss rather than a stale hit.
    if (!refresh && isFresh(held, binary) && held !== undefined) return held;
    const keep = keeperFor(target.id);
    const snapshot = await discover(deps, target, binary, namespace, assistant);
    if (snapshot.catalogue.types.length > 0) keep(capabilityCache, key, snapshot);
    return snapshot;
  }

  /** What a cluster serves, which is the same whatever namespace somebody was in when it said so. */
  async function catalogueFor(deps: RunDeps, target: Target, binary: Binary): Promise<Catalogue> {
    for (const [key, held] of capabilityCache) {
      if (key.startsWith(`${target.id}\u0000`) && isFresh(held, binary)) return held.catalogue;
    }
    return (await snapshotFor(deps, target, binary, target.namespace, false)).catalogue;
  }

  /**
   * What a connection to a cluster takes, whatever goes over it. Most of what doesn't come from a person starts
   * here. When it is for an assistant that is who asked, and the Log and the question about a sign-in say so.
   */
  async function sessionRequest(deps: RunDeps, target: Target, binary: Binary, forApp: boolean | 'quiet' = true, assistant = false): Promise<SessionRequest> {
    const program = await deps.signInProgram?.(target);
    return {
      target,
      binary,
      resolved: await deps.resolvedPath(),
      kubercPath: await deps.kubercPath(target),
      kubeconfigPaths: await deps.kubeconfigPaths(target),
      ...(deps.env !== undefined && { env: deps.env() }),
      ...(program !== undefined && { signIn: { program, by: signIns, forApp: assistant ? false : forApp } }),
      ...(assistant && { assistant }),
    };
  }

  /**
   * Run one read for a discovery pass, through the ordinary pipeline and on a session the caller
   * owns. Returns the child's own bytes, which is what has to be parsed: the retained copy has
   * been through the document reducers.
   *
   * A refusal or a non-zero exit is not thrown — it is returned as `undefined` with the stderr, so
   * one unreadable source degrades that one dimension instead of failing the whole pass. That is
   * the partial-discovery rule applied to ourselves. Asked for several things, kubectl prints the
   * ones it did get before it fails about another: that is `partial`.
   */
  async function discoveryRead(
    deps: RunDeps, base: SessionRequest, session: ProxySession, argv: string[], command: string,
    limitMs = DISCOVERY_TIMEOUT_MS,
  ): Promise<{ stdout?: string; stderr?: string; problem?: string; partial?: string; tooMuch?: true }> {
    try {
      const receipt = await log.run(deps, base.assistant ? 'assistant' : 'app', {
        ...base,
        argv,
        session,
        secret: token,
        grants: deps.grants === undefined ? { plugins: [] } : await deps.grants(),
        timeoutMs: Math.min(limitMs, deps.timeoutMs),
        command,
      });
      // An answer that was cut off can come from a kubectl that was done, with exit code 0.
      if (receipt.exitCode !== 0 || receipt.truncated) {
        // The REDACTED stderr, never `display.stderr`: this string is put in a note the page
        // renders, so it is on the same terms as any other stored output.
        const why = receipt.stderr.trim().split('\n')[0] ?? '';
        const how = receipt.timedOut ? `took longer than ${String(Math.min(limitMs, deps.timeoutMs) / 1000)} seconds`
          : receipt.truncated ? 'answered more than this app reads at once' : `exited ${String(receipt.exitCode)}`;
        return {
          problem: `\`${command}\` ${how}${why === '' ? '' : `: ${why}`}`,
          partial: receipt.display.stdout,
          ...(receipt.truncated && { tooMuch: true }),
        };
      }
      return { stdout: receipt.display.stdout, stderr: receipt.stderr };
    } catch (e) {
      if (e instanceof RefusedError) return { problem: `\`${command}\` was refused: ${e.reason}` };
      throw e;
    }
  }

  /**
   * Ask the cluster what it serves and what it permits.
   *
   * Three reads on ONE proxy session, in the order they are needed. Measured against
   * docker-desktop on 16 December 2026: four HTTP requests in all — two for `api-resources`
   * (aggregated discovery, so a cluster with hundreds of CRDs costs the same two), one for
   * `get --raw /apis`, one for `auth can-i --list` — and roughly 110 ms wall clock for the whole
   * pass, of which the proxy session is most of it. **None of that transfers to a remote cluster**,
   * where each round trip carries TLS and the session may carry a credential-helper invocation.
   * That cost is unmeasured and is not estimated here.
   */
  async function discover(
    deps: RunDeps, target: Target, binary: Binary, namespace: string, assistant: boolean,
  ): Promise<CapabilitySnapshot> {
    const base = await sessionRequest(deps, target, binary, true, assistant);
    const notes: string[] = [];
    const session = await openSession(base);
    let calls = 0;
    try {
      const types = await discoveryRead(deps, base, session, ['api-resources', '-o', 'json'], 'kubectl api-resources -o json');
      const groups = await discoveryRead(deps, base, session, ['get', '--raw', '/apis'], 'kubectl get --raw /apis');
      const can = await discoveryRead(
        deps, base, session, ['auth', 'can-i', '--list', '-n', namespace],
        `kubectl auth can-i --list -n ${namespace}`,
      );
      calls = session.calls().length;
      const trouble = signInTrouble(session);

      for (const p of [types.problem, groups.problem, can.problem]) if (p !== undefined) notes.push(p);

      const catalogue = types.stdout === undefined ? undefined : parseCatalogue(types.stdout);
      if (catalogue === undefined && types.problem === undefined) {
        notes.push('`kubectl api-resources -o json` answered, but not with a resource list this app could read');
      }
      const advertised = groups.stdout === undefined ? undefined : parseAdvertisedGroups(groups.stdout);
      const permissions: Permissions = can.stdout === undefined
        ? { kind: 'unknown', reason: can.problem ?? 'the permission list was not read', unparsed: 0 }
        : parsePermissions(can.stdout, can.stderr);

      const resolved: Catalogue = catalogue ?? { types: [], groups: [], truncated: false };
      if (catalogue === undefined) {
        notes.push('No resource type was discovered, so nothing below is a capability of this cluster');
      }
      if (resolved.truncated) {
        notes.push('The server returned more resource types than this app models; the list is incomplete');
      }
      if (permissions.unparsed > 0) {
        notes.push(`${String(permissions.unparsed)} rows of the permission list could not be read`);
      }
      const missing = catalogue === undefined || advertised === undefined
        ? []
        : missingGroups(catalogue, advertised);
      if (missing.length > 0) {
        // The measured partial-discovery signal. kubectl prints no warning of its own under
        // aggregated discovery; without this comparison the list would be silently incomplete,
        // which is the anti-goal.
        notes.push(
          `The server advertises ${String(missing.length)} API group(s) that returned no resources,`
          + ' so discovery for them is unavailable and anything they serve is missing here:'
          + ` ${missing.join(', ')}`,
        );
      }
      return {
        catalogue: resolved,
        advertised: advertised ?? [],
        missing,
        permissions,
        // One reason for all of it, instead of what each question ran into because of it.
        notes: trouble === undefined ? notes : [trouble.why],
        signIn: trouble?.says ?? {},
        calls,
        binary: binary.path,
        fetchedAt: Date.now(),
      };
    } finally {
      // This function started it, so this function stops it. `runCommand` leaves a session it was
      // handed alone, so without this a `kubectl proxy` would outlive every discovery pass.
      await session.stop();
    }
  }

  /**
   * The subresources of one type's group-version, from the cluster's own OpenAPI document.
   *
   * This is what turns `kubectl logs` from "RBAC does not forbid it" into "this cluster serves
   * `pods/log`", and what stops `kubectl scale pods` being offered at all. Fetched only for the
   * group-version of the type the user selected: it is a megabyte-class document, and fetching
   * every group-version eagerly is the shape of the anti-goal about being slow enough to skip.
   *
   * `undefined` means it was not read, which the capability model reports as `unconfirmed` rather
   * than resolving either way.
   */
  async function subresourcesFor(
    deps: RunDeps, target: Target, binary: Binary, type: ResourceType, notes: string[],
  ): Promise<Map<string, string[]> | undefined> {
    const raw = openApiPathFor(type.group, type.version);
    if (raw === undefined) {
      // The group or version is not something this app will put in a URL. It came from a server,
      // so this is a refusal, not an error: see `openApiPathFor`.
      notes.push(`The group or version of ${type.name} is not a shape this app will request a schema for`);
      return undefined;
    }
    const key = `${target.id}\u0000${raw}`;
    const held = subresourceCache.get(key);
    if (held !== undefined && held.binary === binary.path && Date.now() - held.fetchedAt < CAPABILITIES_TTL_MS) {
      return held.subresources;
    }
    const keep = keeperFor(target.id);
    const got = await rawDocument(deps, target, binary, raw, notes);
    if (got === undefined) return undefined;
    const parsed = parseSubresources(got);
    if (parsed === undefined) {
      notes.push(`\`kubectl get --raw ${raw}\` answered, but not with a schema this app could read`);
      return undefined;
    }
    keep(subresourceCache, key, { subresources: parsed, binary: binary.path, fetchedAt: Date.now() });
    return parsed;
  }

  /**
   * One `--raw` document from the cluster, as the CHILD WROTE IT.
   *
   * The one fetch path for `/openapi/v3` and everything under it, shared by capability discovery's
   * subresource lookup and by the manifest editor's schema pipeline. They read the SAME documents
   * for different purposes, and a second fetcher would be a second answer to "what does this
   * cluster serve", with the quiet one wrong. The path always comes from `openApiPathFor`.
   *
   * `undefined` with a note on anything that did not work, so one unreadable document degrades one
   * dimension rather than failing the caller.
   */
  async function rawDocument(
    deps: RunDeps, target: Target, binary: Binary, raw: string, notes: string[],
    reuse?: { base: SessionRequest; session: ProxySession },
  ): Promise<string | undefined> {
    const base = reuse?.base ?? await sessionRequest(deps, target, binary);
    const session = reuse?.session ?? await openSession(base);
    try {
      const got = await discoveryRead(deps, base, session, ['get', '--raw', raw], `kubectl get --raw ${raw}`);
      if (got.problem !== undefined) { notes.push(got.problem); return undefined; }
      return got.stdout;
    } finally {
      // The caller stops what the caller started. A session handed in is left alone, which is
      // what lets one schema pass pay for one `kubectl proxy` instead of one per document.
      if (reuse === undefined) await session.stop();
    }
  }

  /** A proxy session for a sequence of reads, with the request they share. */
  async function openReusableSession(
    deps: RunDeps, target: Target, binary: Binary, forApp: true | 'quiet' = true, assistant = false,
  ): Promise<{ base: SessionRequest; session: ProxySession }> {
    const base = await sessionRequest(deps, target, binary, forApp, assistant);
    return { base, session: await openSession(base) };
  }

  /**
   * The schemas for the kinds one manifest names, fetched one group-version at a time.
   *
   * Lazily and never eagerly: `/openapi/v3` has 47 documents on a stock docker-desktop and
   * `api/v1` alone is 1554 KiB, so fetching them all would cost tens of megabytes per cluster for
   * a manifest that names one kind. What is fetched is what the document in front of the user
   * actually says it is.
   */
  async function schemasFor(
    deps: RunDeps, target: Target, binary: Binary, apiVersions: readonly string[], notes: string[],
    refresh: boolean,
  ): Promise<Map<string, SchemaSet>> {
    const out = new Map<string, SchemaSet>();
    if (apiVersions.length === 0) return out;
    /**
     * ONE proxy session for the whole pass, opened LAZILY and only if something is actually
     * fetched. `kubectl proxy` costs a process startup and, on a context with a credential
     * plugin, one helper invocation; a session per document would pay that for the index and
     * again for every group-version. A warm pass fetches nothing and opens none at all, which is
     * why this is a `??=` and not a line at the top.
     */
    let shared: { base: SessionRequest; session: ProxySession } | undefined;
    const fetchRaw = async (raw: string): Promise<string | undefined> => {
      shared ??= await openReusableSession(deps, target, binary);
      return rawDocument(deps, target, binary, raw, notes, shared);
    };
    try {
      await collectSchemas(target, binary, apiVersions, notes, refresh, fetchRaw, out);
      return out;
    } finally {
      // Opened here, stopped here. Without this a `kubectl proxy` outlives every schema pass.
      await shared?.session.stop();
    }
  }

  /** The body of `schemasFor`, with the fetching behind one function so the session is shared. */
  async function collectSchemas(
    target: Target, binary: Binary, apiVersions: readonly string[], notes: string[],
    refresh: boolean, fetchRaw: (raw: string) => Promise<string | undefined>,
    out: Map<string, SchemaSet>,
  ): Promise<void> {
    const indexKey = `${target.id}\u0000index`;
    const held = schemaIndexCache.get(indexKey);
    const fresh = held !== undefined
      && held.binary === binary.path
      && Date.now() - held.fetchedAt < CAPABILITIES_TTL_MS;
    let index = fresh && !refresh ? held?.index : undefined;
    if (index === undefined) {
      const keep = keeperFor(target.id);
      const body = await fetchRaw(OPENAPI_INDEX);
      index = body === undefined ? undefined : parseOpenApiIndex(body);
      if (index === undefined) {
        if (body !== undefined) {
          notes.push(`\`kubectl get --raw ${OPENAPI_INDEX}\` answered, but not with a schema index this app could read`);
        }
        return;
      }
      keep(schemaIndexCache, indexKey, { index, binary: binary.path, fetchedAt: Date.now() });
    }

    for (const apiVersion of apiVersions.slice(0, MAX_SCHEMA_FETCHES)) {
      const gv = groupVersionOf(apiVersion);
      if (gv === undefined) {
        // It came out of a document somebody is typing, so this is a refusal and not an error.
        notes.push(`\`${apiVersion}\` is not a shape this app will request a schema for`);
        continue;
      }
      // THE THIRD FENCE, after `groupVersionOf` and `openApiPathFor`: only a group-version this
      // cluster's own index listed is fetched at all. A typed apiVersion that is not in it is a
      // kind this cluster does not serve, which is an answer rather than a request to make.
      const entry = index.get(gv.key);
      if (entry === undefined) {
        notes.push(`This cluster serves no API group-version called ${apiVersion}`);
        continue;
      }
      const cacheKey = `${target.id}\u0000${gv.key}\u0000${entry.hash}`;
      const cached = refresh ? undefined : schemaSetCache.get(cacheKey);
      if (cached !== undefined) { out.set(apiVersion, cached); continue; }
      // NOT with the server's `hash=` on the URL. The hash is this app's cache key; putting it in
      // the request would invite a layer between here and the API server to answer `304 Not
      // Modified` with an empty body, which is measurably what happens to a warm discovery cache
      // and which would arrive here as "the cluster has no schemas".
      const body = await fetchRaw(entry.path);
      if (body === undefined) continue;
      const set = parseSchemaSet(body);
      if (set === undefined) {
        notes.push(`\`kubectl get --raw ${entry.path}\` answered, but not with a schema document this app could read`);
        continue;
      }
      if (schemaSetCache.size >= MAX_SCHEMA_SETS) {
        const oldest = schemaSetCache.keys().next();
        if (oldest.done !== true) schemaSetCache.delete(oldest.value);
      }
      schemaSetCache.set(cacheKey, set);
      out.set(apiVersion, set);
    }
  }

  /**
   * The names of one type's objects, from the cluster, cached.
   *
   * `-o name` and not `-o json`: a list of names is kilobytes where the objects are megabytes, and
   * a completion list needs names. The argv is built here word by word and the type comes from
   * the cluster's own catalogue, never from the caller's text.
   *
   * `undefined` means it was not read, which the completion tier reports as "not read" rather than
   * as "there are none" — the distinction `LiveValues` exists for.
   */
  async function liveNamesFor(
    deps: RunDeps, target: Target, binary: Binary, entry: InventoryType, namespace: string,
    notes: string[],
  ): Promise<string[] | undefined> {
    const type = entry.type;
    if (!entry.ingestable) { notes.push(entry.reason); return undefined; }
    const scope = type.namespaced ? namespace : '';
    const key = `${target.id}\u0000live\u0000${scope}\u0000${qualified(type)}`;
    const held = liveValueCache.get(key);
    if (isFresh(held, binary, LIVE_VALUES_TTL_MS) && held !== undefined) return held.names;
    const argv = ['get', qualified(type), ...(type.namespaced ? ['-n', namespace] : []), '-o', 'name'];
    const keep = keeperFor(target.id);
    const session = await openReusableSession(deps, target, binary);
    let got: { stdout?: string; problem?: string };
    try {
      got = await discoveryRead(deps, session.base, session.session, argv, `kubectl ${argv.join(' ')}`);
    } finally {
      await session.session.stop();
    }
    if (got.problem !== undefined) { notes.push(got.problem); return undefined; }
    if (got.stdout === undefined) return undefined;
    // The child's own bytes. A list of names has nothing in it the reducers would touch, but
    // reading the retained copy here would be the same mistake as reading it for a schema, and
    // the rule is the rule rather than a judgement made per stream.
    const names = parseObjectNames(got.stdout).map((o) => o.name).sort();
    if (liveValueCache.size >= MAX_LIVE_LISTS) {
      const oldest = liveValueCache.keys().next();
      if (oldest.done !== true) liveValueCache.delete(oldest.value);
    }
    keep(liveValueCache, key, { names, binary: binary.path, fetchedAt: Date.now() });
    return names;
  }

  return {
    capabilityCache,
    catalogueFor,
    discoveryRead,
    invalidateCapabilities,
    liveNamesFor,
    openReusableSession,
    schemaIndexCache,
    schemasFor,
    sessionRequest,
    snapshotFor,
    subresourcesFor,
  };
}

export type Discovery = ReturnType<typeof createDiscovery>;
