/**
 * What you can actually do on the cluster in front of you.
 *
 * Working backward: instead of offering kubectl's whole verb list and letting the user find out
 * which words the cluster will accept, this derives the offer from what the API server says it
 * serves and what it says this user may do. Nothing here is a list anyone maintains — a custom
 * resource appears with its verbs for free, because the server states them.
 *
 * ## Pure, like skew.ts, and for the same reason
 *
 * Every function here is a pure function over text someone else fetched. The fetching lives in
 * `discovery.ts`, which runs the commands through the ordinary pipeline (gate, proxy, redaction).
 * The split is deliberate: the answer a user acts on has to be testable without a cluster, and
 * the parsers take **untrusted server output**, so they have to be testable against hostile input
 * without a cluster being involved in producing it.
 *
 * ## This never decides what may run
 *
 * `Capability.effect` is the GATE'S OWN verdict, obtained by asking `classify()` about a
 * representative argv — not a second table that could drift from it. It is advisory and nothing
 * more: the gate classifies the real argv again when the command is actually sent, and that is
 * the decision. A capability marked `allow` that turns out to need confirmation still gets the
 * confirmation. Discovery informs the offer; it is never an authority on what runs.
 *
 * ## Three sources, and what each can and cannot answer
 *
 * | source | command | measured cost | answers |
 * |---|---|---|---|
 * | catalogue | `api-resources -o json` | 2 HTTP requests | every served type, its API verbs, its scope |
 * | advertised groups | `get --raw /apis` | 1 HTTP request | every group the server advertises, reachable or not |
 * | permissions | `auth can-i --list` | 1 HTTP request | what RBAC permits this user in one namespace |
 *
 * The second exists only to catch PARTIAL DISCOVERY. Measured on 16 December 2026 against
 * docker-desktop with a deliberately unreachable APIService: `api-resources` silently omitted the
 * group and exited 0 with an empty stderr, while `get --raw /apis` still listed it. kubectl prints
 * no warning at all under aggregated discovery, so the difference between the two lists is the
 * only signal there is that the catalogue is incomplete. See `missingGroups`.
 *
 * ## Subresources, and the fourth source
 *
 * `pods/log` is why `kubectl logs` works, and the three sources above cannot see it. Four ways of
 * getting it were measured, and three of them do not work here:
 *
 * - `api-resources -o json` drops subresources entirely (measured: 0 of 67 names carry a slash,
 *   and v1.36.1 has no flag to include them).
 * - `get --raw /apis` returns the legacy `APIGroupList`, which carries no resources at all,
 *   because `get --raw` does not send the aggregated `Accept` header.
 * - `get --raw /api/v1` would carry them, but the gate confirms rather than allows any `--raw`
 *   path outside its allowlist, and widening that allowlist is not a trade this feature gets
 *   to make.
 * - Reading the body out of the capture proxy's wire log works on a cold cache and returns
 *   NOTHING on a warm one: measured, kubectl revalidates discovery and the server answers
 *   `304 Not Modified` with an empty body, so the recorded call has no body to read. A feature
 *   built on it would work on the machine it was written on and silently return nothing later.
 *
 * The fourth works. `/openapi/v3/<group-version>` is inside the one prefix the gate already
 * allows, and the subresources of a type are exactly the segments following `/{name}/` in its
 * path list. `parseSubresources` derives them, and the derivation was checked against the
 * authoritative aggregated discovery document for the whole core group and for `apps/v1`:
 * **zero mismatches**, 14 types with subresources and every empty list empty.
 *
 * It costs one HTTP request per group-version (1.59 MB for core v1, 0.71 MB for apps/v1,
 * ~130 ms and ~73 ms end to end through this app) — so it is fetched PER GROUP-VERSION, ON
 * DEMAND, for the type the user actually selected, and never for the whole cluster at once.
 *
 * When that list is in hand, a subresource the cluster does not serve produces NO capability at
 * all, which is what keeps `kubectl scale pods` from being offered. When it is not in hand, the
 * capability carries `existence: 'unconfirmed'` and says so. It is never silently promoted: a
 * false positive sends someone into an error with no way to tell whether the tool or the cluster
 * is wrong, which is the anti-goal this feature is most at risk of.
 */

import { classify, type Grants } from './gate.js';

/**
 * A ceiling on how much of a server's answer is modelled. The server is not trusted to be small:
 * these are linear parses, but a million-entry catalogue would still build a million objects
 * inside an HTTP handler. Exceeding it is REPORTED (`truncated`), never silently absorbed.
 */
const MAX_ENTRIES = 10_000;

/* ================================================================== the catalogue */

/** One resource type, as the server's discovery document describes it. */
export type ResourceType = {
  /** The plural name kubectl takes: `pods`, `deployments`. */
  name: string;
  /** `pod`. Empty when the server did not state one. */
  singular: string;
  /** `apps`. EMPTY for the core group, which is how the API spells it, not a missing value. */
  group: string;
  version: string;
  /** `Pod`. */
  kind: string;
  namespaced: boolean;
  /** The API verbs the server declares for this type. Lowercase, as the server sends them. */
  verbs: string[];
  shortNames: string[];
  categories: string[];
};

export type Catalogue = {
  types: ResourceType[];
  /** Every group a type was found in, core included as `''`. Sorted. */
  groups: string[];
  /** Entries beyond `MAX_ENTRIES` were dropped. Said out loud rather than absorbed. */
  truncated: boolean;
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A field that must be a string to be used, with a default rather than a throw. */
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

/** A field that must be an array of strings. Non-strings are DROPPED, not coerced. */
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/**
 * The served types, from `kubectl api-resources -o json`.
 *
 * `undefined` means the output was not an `APIResourceList` this can read — reported to the user
 * as "could not be determined" rather than guessed at, on the same rule `checkSkew` follows: a
 * confidently wrong capability list is worse than none.
 *
 * Validated field by field because this is server output. A resource with no usable `name` is
 * dropped rather than kept with an empty one: an empty name would render as a command with a
 * missing word.
 */
export function parseCatalogue(stdout: string): Catalogue | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isObj(doc) || !Array.isArray(doc.resources)) return undefined;
  const truncated = doc.resources.length > MAX_ENTRIES;
  const types: ResourceType[] = [];
  for (const raw of doc.resources.slice(0, MAX_ENTRIES)) {
    if (!isObj(raw)) continue;
    const name = str(raw.name);
    if (name === '') continue;
    types.push({
      name,
      singular: str(raw.singularName),
      group: str(raw.group),
      version: str(raw.version),
      kind: str(raw.kind),
      // Absent means cluster-scoped in every discovery document the API server writes, so the
      // default is false. Anything that is not the boolean `true` is not a namespaced type.
      namespaced: raw.namespaced === true,
      verbs: strings(raw.verbs).map((v) => v.toLowerCase()),
      shortNames: strings(raw.shortNames),
      categories: strings(raw.categories),
    });
  }
  return { types, groups: [...new Set(types.map((t) => t.group))].sort(), truncated };
}

/**
 * Every API group the server advertises, from `kubectl get --raw /apis`.
 *
 * This is the LEGACY `APIGroupList`, and that is the point: `get --raw` does not send the
 * aggregated `Accept` header, so the server answers with group names and nothing else. Group
 * names are all this needs, and unlike the catalogue they are listed whether or not the group's
 * own discovery can be reached.
 */
export function parseAdvertisedGroups(stdout: string): string[] | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isObj(doc) || !Array.isArray(doc.groups)) return undefined;
  const names = doc.groups
    .slice(0, MAX_ENTRIES)
    .filter(isObj)
    .map((g) => str(g.name))
    .filter((n) => n !== '');
  return [...new Set(names)].sort();
}

/**
 * Groups the server advertises that no type was catalogued from — the partial-discovery signal.
 *
 * Measured, not assumed: with an APIService whose backing Service does not exist, `api-resources`
 * returned 67 resources across 20 named groups, exited 0 and wrote NOTHING to stderr, while
 * `get --raw /apis` listed 21. Under aggregated discovery the unreachable group's version comes
 * back marked `freshness: Stale` with no resources, and kubectl drops it without a word. The
 * difference between these two lists is the only evidence available to this app that the
 * catalogue it is about to present is incomplete.
 *
 * The core group is never in `/apis` (it lives at `/api`), so it cannot appear here.
 */
export function missingGroups(catalogue: Catalogue, advertised: readonly string[]): string[] {
  const have = new Set(catalogue.groups);
  return advertised.filter((g) => !have.has(g)).sort();
}

/* ================================================================== subresources */

/**
 * A group and version spelled the way the API spells them, so neither can carry a path segment.
 *
 * Both come out of a server's own discovery document, and both become segments of a `--raw` path.
 * The gate allows the whole `/openapi/v3/` subtree, so a group of `foo/../..` would be allowed by
 * the gate and resolved by the server somewhere else entirely. Refusing here is the check that
 * stops it, and it is a check on this app's own construction, not a second opinion about the gate.
 */
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const API_VERSION = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/**
 * The `--raw` path of the OpenAPI v3 document for one group-version, or `undefined` when the
 * group or version is not something this app will put in a URL.
 *
 * The core group lives at `/openapi/v3/api/<version>` and every other group at
 * `/openapi/v3/apis/<group>/<version>`, mirroring `/api` and `/apis`.
 */
export function openApiPathFor(group: string, version: string): string | undefined {
  if (!API_VERSION.test(version)) return undefined;
  if (group === '') return `/openapi/v3/api/${version}`;
  if (!DNS_SUBDOMAIN.test(group)) return undefined;
  return `/openapi/v3/apis/${group}/${version}`;
}

/**
 * The subresource of a path, and the resource it hangs off.
 *
 * `/api/v1/namespaces/{namespace}/pods/{name}/log` -> pods, log. The object-name placeholder is
 * the marker: the segment after `/{name}/` is a subresource and the segment before it is the
 * resource. A namespaced collection path ends `/{namespace}/pods`, which has no `/{name}/` in it
 * and so matches nothing; the deprecated `/api/v1/watch/...` paths likewise.
 *
 * `/{path}` is a trailing wildcard on the proxy subresources (`nodes/{name}/proxy/{path}`) and is
 * dropped, so `proxy` is counted once and not twice.
 */
const SUBRESOURCE_PATH = /\/([a-z0-9-]+)\/\{name\}\/([a-z0-9-]+)(?:\/\{path\})?$/;

/**
 * The item path of a type: `.../pods/{name}`. Recorded so the map names every type the document
 * described, not only those that turned out to have a subresource.
 *
 * It is NOT what makes an empty answer trustworthy. A subresource path must contain `/{name}/`,
 * so a type with any subresource at all is in the map by that route alone: once the document has
 * parsed, a type absent from the map provably has none. That is what lets `kubectl scale` be
 * ruled OUT on a ConfigMap rather than merely left unknown on it, and an unknown that is really a
 * no is how a false positive gets in.
 *
 * Verified across every group-version on docker-desktop: 68 types, 0 mismatches against the
 * authoritative aggregated discovery document. The 7 types with no entry at all were the
 * create-only ones (`bindings`, the review types), whose true subresource list is empty.
 */
const ITEM_PATH = /\/([a-z0-9-]+)\/\{name\}$/;

/**
 * Every type's subresources in one group-version, from `kubectl get --raw /openapi/v3/<gv>`.
 *
 * `undefined` when the document could not be read, which is the only answer that means "unknown".
 * A parsed document is complete for its group-version: see `ITEM_PATH`.
 */
export function parseSubresources(stdout: string): Map<string, string[]> | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isObj(doc) || !isObj(doc.paths)) return undefined;
  const paths = Object.keys(doc.paths);
  // A truncated map would be read as "this type has no such subresource", which is a definite
  // answer taken from an incomplete reading. `undefined` says unknown, and unknown is what it is.
  if (paths.length > MAX_ENTRIES) return undefined;
  const found = new Map<string, Set<string>>();
  const add = (resource: string): Set<string> => {
    const set = found.get(resource) ?? new Set<string>();
    found.set(resource, set);
    return set;
  };
  for (const p of paths) {
    const item = ITEM_PATH.exec(p);
    if (item !== null) { add(item[1]!); continue; }
    const sub = SUBRESOURCE_PATH.exec(p);
    if (sub !== null) add(sub[1]!).add(sub[2]!);
  }
  return new Map([...found].map(([k, v]) => [k, [...v].sort()]));
}

/* ================================================================== permissions */

/**
 * One row of `kubectl auth can-i --list`, as RBAC means it.
 *
 * `resource`, `group` and `verbs` may each be `*`. `subresource` is empty for the type itself.
 */
export type Rule = {
  /** `pods`, or `*`. */
  resource: string;
  /** `apps`, `''` for the core group, or `*`. */
  group: string;
  /** `log` in `pods/log`; empty for the type itself. */
  subresource: string;
  /** `resourceNames`. Empty means the rule covers every object of the type. */
  names: string[];
  verbs: string[];
};

/**
 * What RBAC said, in the one of three shapes that applies.
 *
 * `unrestricted` is its own shape and not a `rules` list containing a wildcard, because the two
 * need opposite presentation. An admin's answer is `*.* [] [] [*]`: true, and useless as a list.
 * Rendering it as "here are 400 things you can do" is the anti-goal that makes this feature look
 * broken for exactly the population most likely to open it first. Named as unrestricted, the
 * permission dimension simply stops narrowing and the catalogue does the work.
 *
 * `unknown` is what a parse failure, a failed command or an incomplete list produces. It is NOT
 * `permitted`: an unreadable answer must never read as a yes. It is no `denied` either.
 */
export type Permissions =
  | { kind: 'unrestricted'; reason: string; unparsed: number }
  | { kind: 'rules'; rules: Rule[]; reason: string; unparsed: number }
  | { kind: 'unknown'; reason: string; unparsed: number };

/**
 * One table row: an optional resource, then exactly three bracketed columns.
 *
 * Bracket-matched rather than split on whitespace, because the verb column holds a
 * SPACE-SEPARATED list inside its brackets (`[get list watch patch]`) and the resource column is
 * empty for a non-resource rule, so column position cannot be recovered from word position. The
 * resource group is `[^[\s]*` rather than `\S*` so it cannot swallow the first bracket of a row
 * whose resource is empty.
 */
const ROW = /^([^[\s]*)\s*\[([^\]]*)\]\s*\[([^\]]*)\]\s*\[([^\]]*)\]\s*$/;

/** The header kubectl prints. Matched loosely: its padding is a tabwriter's business, not ours. */
const HEADER = /^Resources\s+Non-Resource URLs\s+Resource Names\s+Verbs\s*$/;

/**
 * What kubectl adds on stderr when more than RBAC decides, such as Google's own roles on GKE. The list
 * then leaves out what only the other one grants, and that can be everything.
 */
const INCOMPLETE = /^warning: the list may be incomplete/im;

/** Inside a bracketed column: space-separated, and `[]` means empty rather than one empty word. */
const items = (inside: string): string[] => inside.trim() === '' ? [] : inside.trim().split(/\s+/);

/**
 * Split `deployments.apps/scale` into its three parts.
 *
 * The slash comes AFTER the group in kubectl's spelling (verified against a real scoped
 * ServiceAccount: `deployments.apps/scale`, `pods/log`), so the subresource is taken off the end
 * first. A plural resource name is lowercase alphanumeric with no dot and a group is dotted, so
 * the FIRST dot is the boundary; `*.*` splits to `*` and `*` by the same rule.
 */
export function splitResource(field: string): { resource: string; group: string; subresource: string } {
  const slash = field.indexOf('/');
  const head = slash === -1 ? field : field.slice(0, slash);
  const subresource = slash === -1 ? '' : field.slice(slash + 1);
  const dot = head.indexOf('.');
  return dot === -1
    ? { resource: head, group: '', subresource }
    : { resource: head.slice(0, dot), group: head.slice(dot + 1), subresource };
}

/** A rule that grants every verb on every resource in every group, unconditionally. */
const grantsEverything = (r: Rule): boolean =>
  r.resource === '*' && (r.group === '*' || r.group === '') && r.subresource === ''
  && r.names.length === 0 && r.verbs.includes('*');

/**
 * Parse `kubectl auth can-i --list`.
 *
 * Non-resource URL rows are counted and dropped: a capability is about a resource type, and the
 * non-resource rows are the same two dozen health and discovery endpoints on every cluster.
 *
 * A row that does not match is counted in `unparsed` rather than ignored. That number is reported,
 * because "I read 9 of 31 rows" and "I read all 31 rows" must not look the same to the user.
 */
export function parsePermissions(stdout: string, stderr = ''): Permissions {
  const lines = stdout.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim() !== '');
  const rules: Rule[] = [];
  let unparsed = 0;
  let nonResource = 0;
  let incomplete = INCOMPLETE.test(stderr);
  for (const line of lines) {
    if (HEADER.test(line)) continue;
    const m = ROW.exec(line.trimStart());
    if (m === null) { unparsed += 1; continue; }
    const field = m[1]!;
    if (field === '') { nonResource += 1; continue; }
    if (rules.length >= MAX_ENTRIES) { incomplete = true; break; }
    const names = items(m[3]!);
    const verbs = items(m[4]!).map((v) => v.toLowerCase());
    // kubectl prints one row per resource, but a comma-joined field costs nothing to accept and
    // would otherwise become one rule naming a resource that does not exist.
    for (const one of field.split(',').map((s) => s.trim()).filter((s) => s !== '')) {
      rules.push({ ...splitResource(one), names, verbs });
    }
  }
  if (rules.length === 0 && nonResource === 0 && unparsed > 0) {
    return { kind: 'unknown', reason: 'the permission list could not be read', unparsed };
  }
  if (rules.some(grantsEverything)) {
    return {
      kind: 'unrestricted',
      reason: 'RBAC grants every verb on every resource here, so it narrows nothing',
      unparsed,
    };
  }
  if (incomplete) return { kind: 'unknown', reason: 'kubectl could not list all of what you may do here', unparsed };
  return { kind: 'rules', rules, reason: `${String(rules.length)} RBAC rules apply to you here`, unparsed };
}

/* ================================================================== matching */

/**
 * Verbs an RBAC rule carrying `resourceNames` does NOT grant.
 *
 * This is RBAC's own rule, not a precaution. A `resourceNames` rule is matched against the name
 * in the request, and a collection request carries none, so `list`, `watch` and `deletecollection`
 * never match one; `create` cannot be restricted by name because the name is not known at
 * authorization time. Treating a `resourceNames` rule as granting `list` would offer
 * `kubectl get secrets` to someone who may read exactly one Secret — a false positive, straight
 * into a 403.
 */
const COLLECTION_VERBS: ReadonlySet<string> = new Set(['list', 'watch', 'deletecollection', 'create']);

const matchesField = (pattern: string, value: string): boolean => pattern === '*' || pattern === value;

/** Whether one rule grants `verb` on `group/resource[/subresource]`. */
function ruleGrants(rule: Rule, group: string, resource: string, subresource: string, verb: string): boolean {
  if (!matchesField(rule.resource, resource)) return false;
  if (!matchesField(rule.group, group)) return false;
  // A rule on every resource is about what is under them as well, such as `pods/log`.
  if (rule.subresource !== subresource && !(rule.resource === '*' && rule.subresource === '')) return false;
  if (!rule.verbs.includes('*') && !rule.verbs.includes(verb)) return false;
  if (rule.names.length > 0 && COLLECTION_VERBS.has(verb)) return false;
  return true;
}

/** Object names a grant is confined to, or an empty array for "any". */
function grantedNames(rules: readonly Rule[], group: string, resource: string, subresource: string, verb: string): string[] {
  const hits = rules.filter((r) => ruleGrants(r, group, resource, subresource, verb));
  // One unrestricted hit is enough: RBAC is additive, so a rule with no resourceNames beside a
  // rule with them means the verb is granted on everything.
  if (hits.length === 0 || hits.some((r) => r.names.length === 0)) return [];
  return [...new Set(hits.flatMap((r) => r.names))].sort();
}

/* ================================================================== kubectl verbs */

/** One API verb, on the type itself or on one of its subresources. */
export type Requirement = { apiVerb: string; subresource: string };

/** One way of satisfying a kubectl verb: every requirement in it must hold. */
export type Alternative = {
  requires: Requirement[];
  /** What this alternative lets you do, in the user's words. Shown beside the capability. */
  note: string;
};

/**
 * What one kubectl verb needs from the API, as a set of ALTERNATIVES — any one of which suffices.
 *
 * Alternatives are not a flourish. `kubectl get pods` needs `list`; `kubectl get pod web-1` needs
 * `get`. `list` without `get` is an ordinary RBAC shape and so is `get` without `list`. One
 * requirement set would be wrong for one of those users in the direction that matters: either
 * offering a command that 403s, or hiding one that works. The alternative that held is reported,
 * so the user is told which form of the verb is theirs.
 *
 * **This table is the only hand-written thing in this module, and every row is a claim that can
 * be wrong in the false-positive direction.** It therefore holds only verbs whose requirement is
 * a property of the SELECTED type. These are deliberately absent, each for the same reason:
 *
 * - `expose`, `autoscale` — create a DIFFERENT resource (a Service, a HorizontalPodAutoscaler).
 * - `drain`, `cordon`, `taint` — act on nodes and evict pods the node happens to hold.
 * - `events` — `kubectl events` lists Event objects, so what it needs is `list` on `events` in
 *   this namespace, not anything at all on the type you selected. Offering it from a type's
 *   capabilities would be asserting a permission nothing had checked. It belonged here in an
 *   earlier draft and was caught by running it against a scoped ServiceAccount, where it was
 *   reported available on `nodes` and unavailable on `secrets` — both answers derived from the
 *   wrong resource.
 * - `rollout` — kubectl dispatches it on a closed set of kinds it knows about (Deployment,
 *   DaemonSet, StatefulSet) and errors on anything else. Nothing the cluster serves says which
 *   those are, and there is no subresource that distinguishes them: DaemonSet has no `scale` and
 *   ReplicaSet has one without supporting rollout. It too was in an earlier draft, and was caught
 *   by a live run offering `kubectl rollout` on a Pod.
 * - `top` — needs `pods.metrics.k8s.io` or `nodes.metrics.k8s.io`, which are TYPES and so appear
 *   in the catalogue on their own account.
 *
 * The bar does offer those, out of `commands.ts`, and says nothing about whether you may.
 */
export type KubectlVerb = {
  verb: string;
  alternatives: Alternative[];
  /** What the app sends first in its place, which is what the gate is asked about. */
  startsAs?: string;
};

const on = (apiVerb: string, subresource = ''): Requirement => ({ apiVerb, subresource });
const alt = (requires: Requirement[], note: string): Alternative => ({ requires, note });

export const KUBECTL_VERBS: readonly KubectlVerb[] = Object.freeze([
  {
    verb: 'get',
    alternatives: [
      alt([on('list')], 'lists them all, or shows the one you name'),
      alt([on('get')], 'reads one object you name; listing them needs list, which you do not have'),
    ],
  },
  { verb: 'describe', alternatives: [alt([on('get')], 'reads the object, and its events if you may list those')] },
  { verb: 'explain', alternatives: [alt([], 'reads the schema from the server, not the object')] },
  { verb: 'diff', alternatives: [alt([on('get')], 'reads the live object to compare against a file')] },
  { verb: 'wait', alternatives: [alt([on('get'), on('watch')], 'watches the object until the condition holds')] },
  { verb: 'patch', alternatives: [alt([on('patch')], 'writes the fields you give it')] },
  {
    verb: 'edit', startsAs: 'get',
    alternatives: [alt([on('get'), on('update')], 'opens the live object in the editor, and puts it back when you save')],
  },
  {
    verb: 'apply',
    alternatives: [
      alt([on('patch')], 'patches an existing object into the shape of your file'),
      alt([on('create')], 'creates the object from your file; changing an existing one needs patch'),
    ],
  },
  { verb: 'create', alternatives: [alt([on('create')], 'creates a new object of this type')] },
  { verb: 'replace', alternatives: [alt([on('update')], 'replaces the whole object')] },
  {
    verb: 'delete',
    alternatives: [
      alt([on('delete')], 'deletes one object you name'),
      alt([on('deletecollection')], 'deletes a selected collection; deleting one by name needs delete'),
    ],
  },
  { verb: 'label', alternatives: [alt([on('get'), on('patch')], 'reads the object, then patches its labels')] },
  { verb: 'annotate', alternatives: [alt([on('get'), on('patch')], 'reads the object, then patches its annotations')] },
  { verb: 'set', alternatives: [alt([on('get'), on('patch')], 'reads the object, then patches the field you name')] },
  // Subresource-driven: the verbs this design is named for.
  { verb: 'logs', alternatives: [alt([on('get', 'log')], 'reads the log subresource')] },
  { verb: 'exec', alternatives: [alt([on('create', 'exec')], 'opens a connection through the exec subresource')] },
  { verb: 'attach', alternatives: [alt([on('create', 'attach')], 'attaches through the attach subresource')] },
  {
    verb: 'port-forward',
    alternatives: [alt([on('create', 'portforward')], 'forwards a port through the portforward subresource')],
  },
  { verb: 'cp', alternatives: [alt([on('create', 'exec')], 'copies by running tar through the exec subresource')] },
  {
    verb: 'scale',
    alternatives: [alt([on('get', 'scale'), on('update', 'scale')], 'reads and writes the scale subresource')],
  },
]);

/* ================================================================== the join */

/** How sure we are the thing the verb needs is actually served here. */
export type Existence =
  /**
   * The server says so: its discovery document declares the API verb on the type, and where a
   * subresource is needed, its OpenAPI document lists that subresource.
   */
  | 'served'
  /**
   * A subresource whose group-version's OpenAPI document was not read, so whether this cluster
   * serves it is not established. Never promoted silently; see the module header.
   */
  | 'unconfirmed';

export type Permission =
  /** An RBAC rule matched. */
  | 'permitted'
  /** RBAC grants everything here, so it did not narrow anything. */
  | 'unrestricted'
  /** Rules were read and none matched. */
  | 'denied'
  /** The rules could not be read. Never to be shown as a yes. */
  | 'unknown';

export type Capability = {
  /** The kubectl verb, as a user types it. */
  verb: string;
  /** The type it applies to, as kubectl takes it. */
  type: string;
  group: string;
  /** Which alternative held, when one did. */
  requires: Requirement[];
  permission: Permission;
  existence: Existence;
  /**
   * The GATE'S verdict on a representative argv, for display order and emphasis only.
   *
   * `confirm` is why a delete does not get rendered like a read. It is advisory: the gate
   * classifies the real argv again when the command is sent, and that is the decision. This can
   * only ever be a preview — it cannot widen anything, because nothing consults it to run.
   */
  effect: 'allow' | 'confirm' | 'reject';
  /** The gate's own reason, when it had one. Never rewritten here. */
  effectReason?: string;
  /** Object names the grant is confined to by `resourceNames`. Empty means any. */
  names: string[];
  /** One sentence, safe to render as text. Assembled from this app's words, never the server's. */
  reason: string;
};

/**
 * Whether a set of requirements holds, and under what confidence.
 *
 * The two dimensions are kept apart on purpose. "RBAC permits it" and "the server serves it" fail
 * for different reasons and a user can act on each differently: a denial is someone else's
 * decision to change, an unconfirmed subresource is this app's limitation. Collapsing them into
 * one boolean would make both unreadable.
 */
function assess(
  reqs: readonly Requirement[],
  type: ResourceType,
  perms: Permissions,
  subresources: ReadonlyMap<string, string[]> | undefined,
): { permission: Permission; existence: Existence; names: string[] } | undefined {
  let existence: Existence = 'served';
  for (const r of reqs) {
    if (r.subresource === '') {
      // The server states this one. If it does not declare the verb, there is nothing to discuss.
      if (!type.verbs.includes(r.apiVerb)) return undefined;
    } else if (subresources === undefined) {
      existence = 'unconfirmed';
    } else if (!(subresources.get(type.name) ?? []).includes(r.subresource)) {
      // The document was read and does not list it, so the cluster does not serve it. No
      // capability at all, exactly as for a verb the server never declared: `kubectl scale pods`
      // is not a thing to show refused, it is a thing that does not exist.
      return undefined;
    }
  }
  if (perms.kind === 'unknown') return { permission: 'unknown', existence, names: [] };
  if (perms.kind === 'unrestricted') return { permission: 'unrestricted', existence, names: [] };

  const names: string[] = [];
  for (const r of reqs) {
    const hits = perms.rules.filter((rule) => ruleGrants(rule, type.group, type.name, r.subresource, r.apiVerb));
    if (hits.length === 0) return { permission: 'denied', existence, names: [] };
    names.push(...grantedNames(perms.rules, type.group, type.name, r.subresource, r.apiVerb));
    // RBAC naming the subresource IS the server telling us it is a thing worth naming. It is not
    // proof the server serves it -- an administrator can write a Role for a subresource that does
    // not exist -- so this does not promote `existence`. It does mean the one case this feature
    // most needed to get right, a scoped user with `pods/log`, is answered by RBAC alone.
  }
  return { permission: 'permitted', existence, names: [...new Set(names)].sort() };
}

/** The words a user reads, assembled from this module's own vocabulary. */
function explain(
  verb: string, note: string, permission: Permission, existence: Existence, names: string[],
): string {
  // What it does, and after it only what is known to stand in the way.
  const but = permission === 'denied' ? '. Your access to this cluster does not allow it'
    : names.length > 0 ? `, and you may only on ${names.join(', ')}` : '';
  const caveat = existence === 'unconfirmed'
    ? '. Whether this cluster supports it for this type is unconfirmed: its schema was not read'
    : '';
  return `${verb}: ${note}${but}${caveat}`;
}

/**
 * Every capability of one resource type.
 *
 * A verb the server does not declare on the type produces NO entry at all, rather than a denied
 * one: `kubectl scale configmaps` is not a thing a user should see refused, it is a thing that
 * does not exist. A verb RBAC refuses produces a `denied` entry, because that one is worth
 * showing — it is the difference between "this cluster has no such thing" and "you may not".
 *
 * `grants` is the plugin-grant set the gate needs to classify; it is passed through untouched and
 * nothing here can change it.
 */
export function capabilitiesFor(
  type: ResourceType,
  perms: Permissions,
  grants: Grants = { plugins: [] },
  /**
   * The subresources of this type's group-version, when they were read. `undefined` means they
   * were not, and every subresource-driven verb then says `unconfirmed` rather than guessing.
   */
  subresources?: ReadonlyMap<string, string[]>,
  verbs: readonly KubectlVerb[] = KUBECTL_VERBS,
): Capability[] {
  const out: Capability[] = [];
  for (const kv of verbs) {
    let best: {
      permission: Permission; existence: Existence; names: string[];
      reqs: Requirement[]; note: string;
    } | undefined;
    for (const alternative of kv.alternatives) {
      const got = assess(alternative.requires, type, perms, subresources);
      if (got === undefined) continue;
      const candidate = { ...got, reqs: alternative.requires, note: alternative.note };
      // Prefer the alternative that actually holds; among those that do not, keep the first, so a
      // verb the server declares always appears, with the honest reason it cannot be used.
      if (best === undefined || (best.permission === 'denied' && candidate.permission !== 'denied')) {
        best = candidate;
      }
    }
    if (best === undefined) continue;
    // The gate's own verdict on a REPRESENTATIVE argv. Never executed, and never consulted to
    // decide what may run: the real argv is classified again at run time.
    const decision = classify([kv.startsAs ?? kv.verb, type.name], grants);
    out.push({
      verb: kv.verb,
      type: type.name,
      group: type.group,
      requires: best.reqs,
      permission: best.permission,
      existence: best.existence,
      effect: decision.decision,
      ...(decision.decision !== 'allow' && { effectReason: decision.reason }),
      names: best.names,
      reason: explain(kv.verb, best.note, best.permission, best.existence, best.names),
    });
  }
  return out;
}

/**
 * Find one type by the name, short name, singular or Kind a user typed. Case-insensitive.
 *
 * `deployments.apps` is looked for in that group before the group is dropped, because dropping it
 * first makes the qualification pointless where it matters most: `events` exists in the core group
 * and in `events.k8s.io`, and `events.events.k8s.io` means the second one. Falling straight to the
 * bare name would have answered with whichever came first in the catalogue.
 */
export function findType(catalogue: Catalogue, wanted: string): ResourceType | undefined {
  const want = wanted.trim().toLowerCase();
  if (want === '') return undefined;
  const dot = want.indexOf('.');
  const bare = dot === -1 ? want : want.slice(0, dot);
  const group = dot === -1 ? undefined : want.slice(dot + 1);
  const among = (types: readonly ResourceType[]): ResourceType | undefined => types.find((t) => t.name === bare || t.singular === bare)
    ?? types.find((t) => t.shortNames.some((s) => s.toLowerCase() === bare))
    ?? types.find((t) => t.kind.toLowerCase() === bare);
  return catalogue.types.find((t) => t.name === want)
    ?? (group === undefined ? undefined : among(catalogue.types.filter((t) => t.group.toLowerCase() === group)))
    ?? among(catalogue.types);
}

/**
 * The type that serves a Kind, as a manifest spells one.
 *
 * Exact, because Kinds are UpperCamelCase everywhere the API writes one and `kind:` in a manifest
 * is one of those places. A case-insensitive match here would turn `kind: configmap` — which the
 * API server rejects — into a lookup that quietly succeeded.
 *
 * The core group wins a tie: `Event` is served in the core group and in `events.k8s.io`, and
 * kubectl's own default for `kubectl get events` is the core one.
 */
export function typeForKind(catalogue: Catalogue, kind: string): ResourceType | undefined {
  const hits = catalogue.types.filter((t) => t.kind === kind);
  return hits.find((t) => t.group === '') ?? hits[0];
}

/* ================================================================== the inventory */

/** One browsable type: what it is, whether this user may list it, and whether ingest may read it. */
export type InventoryType = {
  type: ResourceType;
  permission: Permission;
  /** Whether an ingest read of this type would get through the gate without an approval. */
  ingestable: boolean;
  /** Why it is not ingestable, or how sure the permission is. This app's own words. */
  reason: string;
  /** Whether the cluster fills it by itself. See `madeByCluster`. */
  made: boolean;
};

/** Where Browse starts: what people write themselves and look for most. The rest follows as the cluster lists it. */
const FIRST: readonly string[] = [
  'deployments', 'statefulsets', 'daemonsets', 'cronjobs', 'jobs', 'pods', 'services', 'ingresses', 'configmaps', 'secrets',
  'persistentvolumeclaims', 'serviceaccounts',
];
const BUILT_IN_GROUPS: ReadonlySet<string> = new Set(['', 'apps', 'batch', 'networking.k8s.io']);
const placeOf = (t: ResourceType): number => {
  const at = BUILT_IN_GROUPS.has(t.group) ? FIRST.indexOf(t.name) : -1;
  return at === -1 ? FIRST.length : at;
};

/** Types whose objects follow from other objects, or that the cluster keeps for itself: `name.group`. */
const MADE_TYPES: ReadonlySet<string> = new Set([
  'pods.', 'replicasets.apps', 'controllerrevisions.apps', 'endpoints.', 'endpointslices.discovery.k8s.io', 'events.', 'events.events.k8s.io',
  'leases.coordination.k8s.io', 'nodes.', 'componentstatuses.', 'csinodes.storage.k8s.io', 'csistoragecapacities.storage.k8s.io',
  'volumeattachments.storage.k8s.io', 'ipaddresses.networking.k8s.io', 'servicecidrs.networking.k8s.io', 'persistentvolumes.',
  'certificatesigningrequests.certificates.k8s.io',
]);
/** And the ones that every namespace gets, of kinds that people write too. */
const MADE_OBJECTS: ReadonlySet<string> = new Set(['ConfigMap/kube-root-ca.crt', 'ServiceAccount/default', 'Service/kubernetes']);
export const everyNamespaceHas = (kind: string, name: string): boolean => MADE_OBJECTS.has(`${kind}/${name}`);

/** Whether the cluster makes this by itself, so that a copy of it in a collection is of no use. */
export function madeByCluster(type: ResourceType, name?: string): boolean {
  const spelled = `${type.name}.${type.group}`;
  return MADE_TYPES.has(spelled) || type.group === 'metrics.k8s.io' || (type.group === '' && everyNamespaceHas(type.kind, name ?? ''));
}

/**
 * Types this cluster serves that this user may list, for browsing what is actually running.
 *
 * Three filters, each from something already known and none of them a second opinion about
 * anything:
 *
 * 1. **The server must declare `list`.** `bindings` and the review types are create-only; there is
 *    no collection to browse and offering one would produce a kubectl error about a resource type.
 *    `assess` is what applies this — it answers `undefined` for a verb the server never declared —
 *    rather than a second `verbs.includes('list')` here, which was written first and which no test
 *    could distinguish from this one, because there is nothing to distinguish.
 * 2. **RBAC must permit `list`.** `unknown` is NOT excluded — an unreadable permission list is not
 *    a no any more than it is a yes, so the type is offered with the reason attached. A
 *    `resourceNames` rule does not grant `list` at all, which `capabilitiesFor` already settled.
 * 3. **The gate must be willing to read it.** `kubectl get` on Secrets needs a confirmation and an
 *    ingest read carries no approval, so Secrets are listed and marked unreadable WITH that
 *    reason. Hiding them would read as "this cluster has none", which is a different and false
 *    statement. This filter reports the gate's ruling; it does not make one.
 */
export function inventoryTypes(catalogue: Catalogue, perms: Permissions): InventoryType[] {
  const out: InventoryType[] = [];
  for (const type of catalogue.types) {
    const got = assess([{ apiVerb: 'list', subresource: '' }], type, perms, undefined);
    if (got === undefined || got.permission === 'denied') continue;
    // Spelled as the gate spells it, and checked the way the gate checks: `secret`, `secrets`, or
    // anything under `secret.`/`secrets.`. Kept in step by a test that classifies the real argv.
    const secretish = /^secrets?(\.|$)/.test(type.name);
    out.push({
      type,
      permission: got.permission,
      ingestable: !secretish,
      reason: secretish
        ? 'kubectl get on Secrets returns credentials, so the gate asks for a confirmation that an'
          + ' ingest read does not carry: fetch it from the command bar, where you can confirm it'
        : got.permission === 'unknown'
          ? `whether you may list this could not be determined: ${perms.reason}`
          : got.permission === 'unrestricted'
            ? 'RBAC does not restrict listing here'
            : 'RBAC permits listing here',
      made: madeByCluster(type),
    });
  }
  return out.sort((a, b) => placeOf(a.type) - placeOf(b.type));
}

/** An object reference as `kubectl get -o name` prints one. */
export type ObjectName = {
  /** The singular resource kubectl printed: `configmap`, `deployment`. */
  resource: string;
  /** `apps` from `deployment.apps/x`; EMPTY for the core group, as everywhere else here. */
  group: string;
  name: string;
};

/** A name Kubernetes will accept: a DNS subdomain, which is what `metadata.name` is checked as. */
const OBJECT_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
/** The resource part kubectl prints, which is lowercase and may carry a group after a dot. */
const RESOURCE_NAME = /^([a-z][a-z0-9-]*)(?:\.([a-z0-9][-a-z0-9.]*))?$/;

/**
 * What `kubectl get <types> -o name` printed, one object per line.
 *
 * `-o name` and not `-o json`: a list of names is kilobytes where the objects are megabytes, and
 * browsing is a list. The objects themselves are fetched when somebody picks one.
 *
 * A line that is not a reference is DROPPED rather than guessed at. kubectl prints "No resources
 * found in default namespace." on stdout for an empty list, and a name this app would put in a
 * `kubectl get` argument has to be a name Kubernetes would have accepted in the first place.
 */
export function parseObjectNames(stdout: string): ObjectName[] {
  const out: ObjectName[] = [];
  for (const line of stdout.split('\n').slice(0, MAX_ENTRIES)) {
    const text = line.trim();
    if (text === '') continue;
    const slash = text.indexOf('/');
    if (slash <= 0 || slash === text.length - 1) continue;
    const resource = RESOURCE_NAME.exec(text.slice(0, slash));
    const name = text.slice(slash + 1);
    if (resource === null || !OBJECT_NAME.test(name)) continue;
    out.push({ resource: resource[1]!, group: resource[2] ?? '', name });
  }
  return out;
}
