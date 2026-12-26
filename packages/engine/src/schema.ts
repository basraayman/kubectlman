/**
 * What may go where in a manifest, taken from the cluster's own OpenAPI v3 documents.
 *
 * ## The cluster is the only source, and that is a decision
 *
 * Bundling upstream schemas for built-in types and asking the cluster only about CRDs was
 * considered and rejected in the design, and the reason is not redundancy: built-in schemas differ
 * by cluster version, so a bundled 1.36 schema offered against a 1.28 cluster proposes fields that
 * cluster does not have. There is therefore **no diff between a bundled schema and the cluster's**
 * anywhere in this module, because there is nothing to diff it against. A suggestion that comes
 * out of here is a fact about the cluster in front of you.
 *
 * It follows that with no reachable cluster there are no schemas, and the editor degrades to plain
 * YAML — which the design permits and which `SchemaStatus` says out loud. What it must never do is
 * offer a guess that looks like a fact.
 *
 * ## Pure, like capabilities.ts, and for the same reason
 *
 * Every function here is a pure function over text someone else fetched. The fetching lives in
 * `discovery.ts`, which runs `kubectl get --raw` through the ordinary pipeline (gate, proxy,
 * redaction) — the SAME path capability discovery uses, on the same documents, through the same
 * `openApiPathFor`. A second openapi fetcher would be a second answer to "what does this cluster
 * serve", and the quiet one would be wrong.
 *
 * ## Two things that will bite whoever edits this
 *
 * **1. The retained copy of a schema document is not the document.** Every read goes through
 * `redactText`, whose document reducers run on everything but a documentation verb, and `get --raw`
 * is not one. Measured on the real `/openapi/v3/api/v1` (1591579 bytes, 251 schemas): the retained
 * copy loses `data` from ConfigMap, `data` and `stringData` from Secret, the group and version
 * from three `x-kubernetes-group-version-kind` entries — so Secret cannot be found by apiVersion
 * at all — and replaces five descriptions with `[redacted]`. It still parses. It is a shorter,
 * confident, wrong answer. `discovery.ts` parses `display.stdout`; `schema.test.ts` and
 * `openapi.test.ts` fail if that is ever swapped.
 *
 * **2. An apiVersion in an editor is typed by a human.** The capability work only ever saw a
 * group-version the cluster had printed; this module takes one out of the document being edited
 * and turns it into a `--raw` path, and the gate allows the whole `/openapi/v3/` subtree. A group
 * of `foo/../..` would be allowed by the gate and resolved by the server somewhere else entirely.
 * `groupVersionOf` is the refusal, `openApiPathFor` is the one place a path is built, and the
 * index membership check in `discovery.ts` is the third fence.
 */

import { openApiPathFor } from './capabilities.js';

/**
 * A ceiling on how much of a server's answer is modelled, matching `capabilities.ts`. The server
 * is not trusted to be small: a million-schema document would still build a million objects inside
 * an HTTP handler.
 */
const MAX_ENTRIES = 50_000;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

/* ================================================================== the index */

/** One group-version's schema document: where to fetch it and what to cache it under. */
export type SchemaDocumentRef = {
  /** `apps`. EMPTY for the core group, which is how the API spells it. */
  group: string;
  version: string;
  /** The `--raw` path, built by `openApiPathFor` and never taken from the server. */
  path: string;
  /**
   * The server's own `hash=` parameter, or `''` when it gave none this app would put in a URL.
   *
   * This is the cache key, and using it means invalidation is Kubernetes' problem rather than
   * ours: the hash changes when the schema changes, including when a CRD is installed or upgraded
   * while the app is open. An empty hash is not a reason to skip the document — it is a reason to
   * fetch it with no cache key, which costs a request and cannot send one anywhere unexpected.
   */
  hash: string;
};

/**
 * A hash the server gave, as a cache key only. Restricted to what a hex digest is, because it is
 * compared, stored and logged; it is never put in a URL (see `openApiPathFor`, which builds the
 * path from the group and version alone), so this is hygiene rather than the defence.
 */
const HASH = /^[A-Za-z0-9]{1,256}$/;

/** `api/v1` or `apis/<group>/<version>` — the only index keys that carry a kind's schema. */
const INDEX_KEY = /^(?:api\/([^/]+)|apis\/([^/]+)\/([^/]+))$/;

/**
 * The group-versions under `/openapi/v3`, from `kubectl get --raw /openapi/v3`.
 *
 * Measured on docker-desktop: 47 entries, of which most are NOT group-versions — `api`, `apis`,
 * every bare group (`apis/apps`) and `.well-known/openid-configuration`. Those carry no
 * `components.schemas` for a kind and are dropped rather than fetched.
 *
 * `undefined` means the output was not an index this can read, reported as "could not be
 * determined" rather than guessed at.
 */
export function parseOpenApiIndex(stdout: string): Map<string, SchemaDocumentRef> | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isObj(doc) || !isObj(doc.paths)) return undefined;
  const out = new Map<string, SchemaDocumentRef>();
  for (const [key, value] of Object.entries(doc.paths).slice(0, MAX_ENTRIES)) {
    const m = INDEX_KEY.exec(key);
    if (m === null) continue;
    const group = m[2] ?? '';
    const version = m[1] ?? m[3] ?? '';
    // The one place a path is built, and it is built from the group and the version. The server's
    // `serverRelativeURL` is read ONLY for its hash: it is a string from a server, it becomes a
    // `--raw` path, and `/openapi/v3/` is an unbounded prefix the gate allows.
    const path = openApiPathFor(group, version);
    if (path === undefined) continue;
    out.set(key, { group, version, path, hash: hashOf(value) });
  }
  return out;
}

/** The `hash=` parameter of an index entry's URL, when it is one this app will use as a key. */
function hashOf(entry: unknown): string {
  if (!isObj(entry)) return '';
  const url = str(entry.serverRelativeURL);
  const q = url.indexOf('?');
  if (q === -1) return '';
  for (const pair of url.slice(q + 1).split('&')) {
    const eq = pair.indexOf('=');
    if (eq === -1 || pair.slice(0, eq) !== 'hash') continue;
    const value = pair.slice(eq + 1);
    return HASH.test(value) ? value : '';
  }
  return '';
}

/** An `apiVersion` split the way the API spells it, with the index key it corresponds to. */
export type GroupVersion = { group: string; version: string; key: string };

/**
 * `apps/v1` -> the group, the version and the `/openapi/v3` index key, or `undefined` when the
 * apiVersion is not something this app will turn into a path.
 *
 * **The input is a line somebody typed in an editor.** It is checked by `openApiPathFor`, which is
 * the same check the capability work put between a server's discovery output and a `--raw` path,
 * and the result is a KEY rather than a path so that a caller cannot accidentally use an
 * unvalidated string as one. Anything with an extra segment, an empty segment, an escape, an
 * encoding or an uppercase letter is refused: the API server spells group-versions in lowercase
 * and so does every document it writes.
 */
export function groupVersionOf(apiVersion: string): GroupVersion | undefined {
  const slash = apiVersion.indexOf('/');
  // A LEADING slash is refused here rather than left to `openApiPathFor`, which would see an empty
  // group and read `/v1` as the core group's `v1`. The API writes the core group as a bare version
  // and never with a slash, so `/v1` is one spelling too many for the same thing -- and the
  // spelling that happens to begin with a path separator.
  if (slash === 0) return undefined;
  const group = slash === -1 ? '' : apiVersion.slice(0, slash);
  const version = slash === -1 ? apiVersion : apiVersion.slice(slash + 1);
  if (openApiPathFor(group, version) === undefined) return undefined;
  return { group, version, key: group === '' ? `api/${version}` : `apis/${group}/${version}` };
}

/** `groupVersionOf` plus the path, for a caller that has no index to look the entry up in. */
export function indexEntryFor(apiVersion: string): (GroupVersion & { path: string }) | undefined {
  const gv = groupVersionOf(apiVersion);
  if (gv === undefined) return undefined;
  const path = openApiPathFor(gv.group, gv.version);
  return path === undefined ? undefined : { ...gv, path };
}

/* ================================================================== one group-version's schemas */

/**
 * One node of a schema, normalised into the few things an editor asks of it.
 *
 * `ref` is deliberately NOT followed at parse time. The schemas are mutually recursive — a
 * CustomResourceDefinition's `JSONSchemaProps` contains itself — so following every reference
 * eagerly does not terminate. `nodeAt` follows one reference at a time, which is exactly as many
 * as a cursor position needs.
 */
export type SchemaNode = {
  /** `object`, `array`, `string`, `integer`, `number`, `boolean`, or `''` when the node is a ref. */
  type: string;
  /** The server's own prose. Rendered as text, never as markup: this is server output. */
  description: string;
  /** Declared keys of an object, in the order the document listed them. */
  properties: ReadonlyMap<string, SchemaNode>;
  /** Keys the server requires. */
  required: readonly string[];
  /** The item schema of an array. */
  items?: SchemaNode;
  /**
   * The value schema of a free-form map (`metadata.labels`, `ConfigMap.data`). Its presence is
   * what makes an undeclared key legitimate rather than an unknown field.
   */
  additionalProperties?: SchemaNode;
  /** The values the server will accept, when it says. */
  enum: readonly string[];
  /**
   * The types a `oneOf` node accepts, when it carries no `type` of its own.
   *
   * Not a flourish: `IntOrString` and `Quantity` are written exactly this way — `oneOf:
   * [{type: integer}, {type: string}]` with no `type` — and they are two of the most common leaf
   * types in a manifest (`targetPort`, every `resources.limits` value). Reading them as "no type
   * stated" would be harmless; reading them as a string would flag `targetPort: 8080` as wrong.
   */
  oneOf: readonly string[];
  /** A schema name this node stands for: `io.k8s.api.core.v1.PodSpec`. */
  ref?: string;
  format: string;
  /**
   * `x-kubernetes-preserve-unknown-fields`. A CRD may say that a subtree is not validated at all,
   * and an editor that flagged unknown fields inside one would be wrong about every one of them.
   */
  preserveUnknown: boolean;
};

export type SchemaSet = {
  /** Schema name -> node. */
  schemas: ReadonlyMap<string, SchemaNode>;
  /** `<apiVersion>\u0000<kind>` -> schema name, from `x-kubernetes-group-version-kind`. */
  byKind: ReadonlyMap<string, string>;
};

const REF_PREFIX = '#/components/schemas/';
const EMPTY_PROPS: ReadonlyMap<string, SchemaNode> = new Map();
const NO_STRINGS: readonly string[] = Object.freeze([]);

/** The `$ref` a node carries, directly or through the single-element `allOf` the API server writes. */
function refOf(raw: Record<string, unknown>): string | undefined {
  const direct = str(raw.$ref);
  if (direct.startsWith(REF_PREFIX)) return direct.slice(REF_PREFIX.length);
  // `{description, default, allOf: [{$ref}]}` is how every object-valued field in a Kubernetes
  // OpenAPI document is written. The wrapper carries the description that belongs to the FIELD,
  // which is why it is kept rather than collapsed into the referenced type.
  if (!Array.isArray(raw.allOf)) return undefined;
  for (const one of raw.allOf) {
    if (!isObj(one)) continue;
    const r = str(one.$ref);
    if (r.startsWith(REF_PREFIX)) return r.slice(REF_PREFIX.length);
  }
  return undefined;
}

/**
 * One schema node, validated field by field because this is server output. Depth-bounded: the
 * document is finite, but a hostile one could be deep enough to overflow the stack, and that
 * would be a 500 inside an HTTP handler rather than an answer.
 */
function node(raw: unknown, depth: number): SchemaNode {
  if (!isObj(raw) || depth > 64) {
    return {
      type: '', description: '', properties: EMPTY_PROPS, required: NO_STRINGS, enum: NO_STRINGS,
      oneOf: NO_STRINGS, format: '', preserveUnknown: false,
    };
  }
  const properties = new Map<string, SchemaNode>();
  if (isObj(raw.properties)) {
    for (const [name, child] of Object.entries(raw.properties).slice(0, MAX_ENTRIES)) {
      properties.set(name, node(child, depth + 1));
    }
  }
  const ref = refOf(raw);
  const additional = isObj(raw.additionalProperties) ? node(raw.additionalProperties, depth + 1) : undefined;
  return {
    type: str(raw.type),
    description: str(raw.description),
    properties,
    required: Array.isArray(raw.required) ? raw.required.filter((x): x is string => typeof x === 'string') : NO_STRINGS,
    ...(isObj(raw.items) && { items: node(raw.items, depth + 1) }),
    ...(additional !== undefined && { additionalProperties: additional }),
    // Enum values reach a completion list, so non-strings are DROPPED rather than coerced: a
    // number rendered as a suggestion would be inserted as text and would then be a string.
    enum: Array.isArray(raw.enum) ? raw.enum.filter((x): x is string => typeof x === 'string') : NO_STRINGS,
    oneOf: Array.isArray(raw.oneOf)
      ? [...new Set(raw.oneOf.filter(isObj).map((o) => str(o.type)).filter((t) => t !== ''))]
      : NO_STRINGS,
    ...(ref !== undefined && { ref }),
    format: str(raw.format),
    preserveUnknown: raw['x-kubernetes-preserve-unknown-fields'] === true,
  };
}

/**
 * The schemas of one group-version, from `kubectl get --raw /openapi/v3/<group-version>`.
 *
 * `undefined` when the document could not be read, which is the only answer that means "unknown".
 * Parsed from the CHILD'S OWN BYTES: see the module header on what the retained copy loses.
 */
export function parseSchemaSet(stdout: string): SchemaSet | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isObj(doc) || !isObj(doc.components) || !isObj(doc.components.schemas)) return undefined;
  const entries = Object.entries(doc.components.schemas);
  // A truncated set would be read as "this cluster has no such kind", which is a definite answer
  // taken from an incomplete reading. `undefined` says unknown, and unknown is what it is.
  if (entries.length > MAX_ENTRIES) return undefined;
  const schemas = new Map<string, SchemaNode>();
  const byKind = new Map<string, string>();
  for (const [name, raw] of entries) {
    schemas.set(name, node(raw, 0));
    if (!isObj(raw)) continue;
    const gvks = raw['x-kubernetes-group-version-kind'];
    if (!Array.isArray(gvks)) continue;
    for (const gvk of gvks) {
      if (!isObj(gvk)) continue;
      const group = str(gvk.group);
      const version = str(gvk.version);
      const kind = str(gvk.kind);
      if (version === '' || kind === '') continue;
      const apiVersion = group === '' ? version : `${group}/${version}`;
      // First writer wins: a group-version document names each kind once, and a second claim on
      // the same apiVersion/kind is not something to pick a winner from silently.
      if (!byKind.has(kindKey(apiVersion, kind))) byKind.set(kindKey(apiVersion, kind), name);
    }
  }
  return { schemas, byKind };
}

const kindKey = (apiVersion: string, kind: string): string => `${apiVersion}\u0000${kind}`;

/** The schema name for what a manifest's `apiVersion` and `kind` say it is. */
export function schemaForKind(set: SchemaSet, apiVersion: string, kind: string): string | undefined {
  return set.byKind.get(kindKey(apiVersion, kind));
}

/**
 * The kinds this group-version serves, sorted.
 *
 * What a cursor in the `kind:` field needs, and it needs it precisely when the kind is not yet one
 * the cluster serves — which is why the set is carried even by an `unknown-kind` answer.
 */
export function kindsIn(set: SchemaSet, apiVersion: string): string[] {
  const prefix = `${apiVersion}\u0000`;
  return [...set.byKind.keys()]
    .filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(prefix.length))
    .sort();
}

/* ================================================================== navigation */

/** Follow a node's `$ref` once, if it has one. The returned node is the referenced type's. */
export function deref(set: SchemaSet, n: SchemaNode): SchemaNode | undefined {
  if (n.ref === undefined) return n;
  return set.schemas.get(n.ref);
}

/**
 * The schema node at a path inside a kind — **the one position-to-schema mapping**.
 *
 * Completion, validation and hover all need it and it exists here once. A number means an array
 * index, which selects the item schema whatever the index is; a string selects a declared property
 * or, failing that, the value type of a free-form map.
 *
 * `undefined` means the schema does not describe that path, which is what makes "unknown field" an
 * answer rather than a guess. A subtree the server marked `x-kubernetes-preserve-unknown-fields`
 * answers with that node instead, because inside one nothing is unknown.
 */
export function nodeAt(
  set: SchemaSet,
  schemaName: string,
  path: readonly (string | number)[],
): SchemaNode | undefined {
  let current = set.schemas.get(schemaName);
  for (const segment of path) {
    if (current === undefined) return undefined;
    if (current.preserveUnknown) return current;
    const here = deref(set, current);
    if (here === undefined) return undefined;
    if (typeof segment === 'number') {
      current = here.items;
      continue;
    }
    current = here.properties.get(segment) ?? here.additionalProperties;
  }
  return current === undefined ? undefined : (deref(set, current) === undefined ? undefined : current);
}

/** One key a node offers, as a completion list and a validator both need it. */
export type SchemaField = {
  name: string;
  required: boolean;
  /** `string`, `object`, `array`… or `''` when the node is a reference whose type is its own. */
  type: string;
  /** The server's own prose for THIS field, which is the wrapper's and not the referenced type's. */
  description: string;
  enum: readonly string[];
};

/**
 * The keys that may go under a node.
 *
 * Empty for a scalar, and empty for a free-form map — the second deliberately: a map has no
 * declared keys, so suggesting one would be inventing it. `nodeAt` still answers with the value
 * type, which is what a map's contents are validated against.
 */
export function fieldsOf(set: SchemaSet, n: SchemaNode): SchemaField[] {
  const here = deref(set, n);
  if (here === undefined) return [];
  const required = new Set(here.required);
  const out: SchemaField[] = [];
  for (const [name, child] of here.properties) {
    const target = child.ref === undefined ? child : set.schemas.get(child.ref);
    out.push({
      name,
      required: required.has(name),
      type: child.type !== '' ? child.type : (target?.type ?? ''),
      // The wrapper's description is the field's; the referenced type's describes the TYPE, which
      // is a different sentence. `spec` is "Specification of the desired behavior of the pod",
      // not "PodSpec is a description of a pod".
      description: child.description !== '' ? child.description : (target?.description ?? ''),
      enum: child.enum.length > 0 ? child.enum : (target?.enum ?? NO_STRINGS),
    });
  }
  return out;
}

/** Whether a node accepts keys nobody declared: a free-form map, or an unvalidated CRD subtree. */
export function acceptsAnyKey(set: SchemaSet, n: SchemaNode): boolean {
  const here = deref(set, n);
  return here !== undefined && (here.preserveUnknown || here.additionalProperties !== undefined);
}
