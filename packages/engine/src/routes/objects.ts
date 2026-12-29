/** Reading objects out of a cluster whole, for the routes that need more than their names. */

import type { ResourceType } from '../capabilities.js';
import { qualified, type Discovery } from '../discovery.js';
import { isRecord } from '../json.js';
import type { RunDeps } from '../options.js';
import { NAMESPACE } from './clusters.js';

/**
 * With more objects than this to read from one place, their types are read whole. kubectl asks for
 * named objects one after the other: on GKE 160 of them took 30 seconds, and the list they are in 0.3.
 */
const READ_BY_NAME = 20;

/** A name Kubernetes accepts, which is what an argv built from one has to be checked against. */
const OBJECT_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/** A type the way a user or a page spells one: `configmaps`, `deployments.apps`, `cm`. */
export const TYPE_SPELLING = /^[A-Za-z][A-Za-z0-9.-]{0,252}$/;

/** `all`, in parts of at most `size`. */
const inParts = <T>(all: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));

/** An object as a caller names it. */
export type ObjectRef = { resource: string; name: string; namespace: string };

/**
 * The objects a caller asked about.
 *
 * Every field becomes part of an argv, so every field is checked against what Kubernetes itself
 * accepts before it goes anywhere — and the resource is then resolved through the cluster's own
 * catalogue, so the word in the argv is the catalogue's and not the caller's. A name that is not a
 * name is a 400 rather than a quietly dropped entry: a page that asked for five objects and got
 * four would have nothing to tell the user.
 *
 * SIZE is not checked here: the ingest route truncates to the preference and reports what it left
 * out. Malformed refs are still refused, for the reason above.
 */
export function readObjectRefs(objects: unknown, fallbackNamespace: string): { value: ObjectRef[] } | { error: string } {
  if (!Array.isArray(objects) || objects.length === 0) {
    return { error: 'objects must be a non-empty array of {resource, name, namespace}' };
  }
  const out: ObjectRef[] = [];
  for (const o of objects) {
    if (!isRecord(o)) return { error: 'every object must be a JSON object' };
    const { resource, name, namespace } = o;
    if (typeof resource !== 'string' || !TYPE_SPELLING.test(resource)) {
      return { error: 'every object needs a resource type name kubectl would accept' };
    }
    if (typeof name !== 'string' || !OBJECT_NAME.test(name)) {
      return { error: 'every object needs a name that is a DNS subdomain, as Kubernetes requires' };
    }
    if (namespace !== undefined && (typeof namespace !== 'string' || !NAMESPACE.test(namespace))) {
      return { error: 'a namespace must be a DNS label' };
    }
    out.push({ resource, name, namespace: namespace ?? fallbackNamespace });
  }
  return { value: out };
}

/** The same, once the cluster's catalogue has said what type it is. */
export type Ref = { type: ResourceType; name: string };

/** What an object is known by in its namespace, in a manifest and in what was asked for. */
export const known = (group: string, kind: unknown, name: unknown): string => `${group}/${String(kind)}/${String(name)}`;

export type LiveObject = Record<string, unknown> & { apiVersion: string; kind: string; metadata: Record<string, unknown> };

export const keyOf = ({ apiVersion, kind, metadata }: LiveObject): string =>
  known(apiVersion.includes('/') ? apiVersion.split('/')[0]! : '', kind, metadata.name);

/**
 * What `kubectl get … -o json` printed.
 *
 * A `List` is unwrapped and a single object is taken as itself, because kubectl prints one of each
 * depending on how many references it was given. `undefined` when the output was not objects this
 * can read, which is the only answer that means unknown.
 */
export function objectsIn(stdout: string): LiveObject[] | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(doc)) return undefined;
  const list = Array.isArray(doc.items) && typeof doc.kind === 'string' && doc.kind.endsWith('List') ? doc.items : [doc];
  return list.filter(isRecord).map((o) => ({
    ...o,
    apiVersion: typeof o.apiVersion === 'string' ? o.apiVersion : '',
    kind: typeof o.kind === 'string' ? o.kind : '',
    metadata: isRecord(o.metadata) ? o.metadata : {},
  }));
}

/** Where to read: a namespace, or '' for what is in none, over a session that somebody opened. */
export type Place = Readonly<{
  deps: RunDeps;
  read: Discovery['discoveryRead'];
  opened: Awaited<ReturnType<Discovery['openReusableSession']>>;
  scope: string;
  /** What could not be read, in words. */
  notes: string[];
  /** One that is gone by now is no news. */
  mayBeGone?: true;
  /** All namespaces at once, and which there are. */
  everywhere?: readonly string[];
}>;

/** How many programs this has running at a time. Each asks a cluster that somebody else uses as well. */
export const AT_ONCE = 4;

/** Does the rest when one of these is done, in the order they came in. */
export function inTurn(places: number) {
  const waiting: (() => void)[] = [];
  let free = places;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free === 0) await new Promise<void>((go) => { waiting.push(go); });
    else free -= 1;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next === undefined) free += 1; else next();
    }
  };
}

/**
 * These objects of one place. `-o json` and not `-o yaml` because a List has to be split into its
 * items, and JSON parses one way. `display.stdout` is the bytes kubectl wrote: the retained copy has
 * been through the reducers, and a ConfigMap with a certificate comes out of those with `[redacted]`
 * in it, still parsing. Ingesting that would write a manifest that only looks complete.
 */
export async function readObjects(place: Place, refs: readonly Ref[]): Promise<LiveObject[]> {
  const { deps, read, opened, scope, notes, mayBeGone } = place;
  const types = [...new Set(refs.map((r) => qualified(r.type)))];
  const whole = refs.length > READ_BY_NAME;
  const argv = [
    'get', ...(whole ? [types.join(',')] : refs.map((r) => `${qualified(r.type)}/${r.name}`)),
    ...(scope === '' ? [] : ['-n', scope]), ...(mayBeGone === true && !whole ? ['--ignore-not-found'] : []), '-o', 'json',
  ];
  const line = `kubectl ${argv.join(' ')}`;
  const got = await read(deps, opened.base, opened.session, argv, line.length > 120 ? `${line.slice(0, 119)}…` : line, deps.timeoutMs);
  if (got.tooMuch === true && refs.length > 1) {
    const parts = whole && types.length > 1
      ? inParts(types, Math.ceil(types.length / 2)).map((some) => refs.filter((r) => some.includes(qualified(r.type))))
      : inParts(refs, whole ? READ_BY_NAME : Math.ceil(refs.length / 2));
    const all: LiveObject[] = [];
    for (const part of parts) all.push(...await readObjects(place, part));
    return all;
  }
  if (got.problem !== undefined) notes.push(got.problem);
  const out = got.stdout ?? got.partial ?? '';
  const objects = objectsIn(out);
  if (objects === undefined && got.problem === undefined && !(mayBeGone && out.trim() === '')) {
    notes.push(`\`${line}\` answered, but not with objects this app could read`);
  }
  const wanted = new Set(refs.map((r) => known(r.type.group, r.type.kind, r.name)));
  return (objects ?? []).filter((o) => wanted.has(keyOf(o)));
}

/**
 * Everything of these types in one place, and in `whole` the kinds that this really is everything of. With
 * more than the app reads at once it takes them in parts, and of the events only the warnings. One type that is too
 * much in all namespaces together is read in one after the other.
 */
export async function readTypes(place: Place, types: readonly ResourceType[], only: readonly string[] = []): Promise<{ objects: LiveObject[]; whole: string[] }> {
  const { everywhere, ...one } = place, { deps, read, opened, scope, notes } = one;
  const argv = ['get', types.map(qualified).join(','), ...(everywhere ? ['-A'] : scope === '' ? [] : ['-n', scope]), ...only, '-o', 'json'];
  const got = await read(deps, opened.base, opened.session, argv, `kubectl ${argv.join(' ')}`, deps.timeoutMs);
  if (got.tooMuch === true && types.length > 1) {
    const parts = await Promise.all(inParts(types, Math.ceil(types.length / 2)).map((part) => readTypes(place, part)));
    return { objects: parts.flatMap((p) => p.objects), whole: parts.flatMap((p) => p.whole) };
  }
  if (got.tooMuch === true && types[0]!.name === 'events' && only.length === 0) return readTypes(place, types, ['--field-selector=type=Warning']);
  if (got.tooMuch === true && everywhere && everywhere.length > 0) {
    const parts = await Promise.all(everywhere.map((name) => readTypes({ ...one, scope: name }, types, only)));
    return { objects: parts.flatMap((p) => p.objects), whole: parts.every((p) => p.whole.length > 0) ? types.map((t) => t.kind) : [] };
  }
  if (got.problem !== undefined) notes.push(got.problem);
  const kinds = types.map((t) => t.kind);
  return { objects: (objectsIn(got.stdout ?? got.partial ?? '') ?? []).filter((o) => kinds.includes(o.kind)), whole: got.problem === undefined ? kinds : [] };
}
