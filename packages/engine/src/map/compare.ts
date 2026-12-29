/**
 * The same namespace on two clusters next to each other: which settings differ, and what only one of them has.
 *
 * It goes by what something is and not by how it is written down. A container, a setting or a port is told
 * apart by its name or number, so another order is no difference, and neither is what a cluster fills in itself.
 *
 * A setting can have a password in it. That two of those differ is worth knowing, and what they are isn't said:
 * not of a name that says it is secret, not of what looks like one, and nothing of what is in a ConfigMap.
 */

import { everyNamespaceHas } from '../capabilities.js';
import { at, isRecord, isString, recordIn, recordsIn, textAt } from '../json.js';
import { LAST_APPLIED } from '../manifest.js';
import { redactWords } from '../trace.js';
import { isSecret } from './mentions.js';
import { ADDED, makesPods } from './world.js';

/** Left out on the side that doesn't have it. */
export type Setting = { name: string; left?: string; right?: string };
export type Thing = { kind: string; name: string; on: 'both' | 'left' | 'right'; settings: Setting[] };
export type Comparison = {
  /** What differs. */
  things: Thing[];
  same: { kind: string; name: string }[];
  /** Whether there was anything to go by: without it, nothing that differs says nothing. */
  isRead: boolean;
  /** The kinds that could be read on one side only, so nothing is said about those. */
  skipped: string[];
};
export type Side = { namespace: string; objects: readonly unknown[]; read: readonly string[] };

type Path = readonly string[];
const HIDDEN = 'not shown';
/** So much of a value is shown. A script can be a whole file. */
const LONG = 400;
/** These say how it is doing, or are never read. */
const NOT_THESE = ['Event', 'Namespace', 'Node', 'PersistentVolume', 'ReplicaSet', 'Secret'];
/** Given out by the cluster, so these are never the same on two of them. */
const GIVEN = ['clusterIPs', 'nodePort', 'healthCheckNodePort', 'volumeName', 'nodeName', 'ipFamilies', 'creationTimestamp'];
const NOTED = new RegExp(`^(${LAST_APPLIED.replaceAll('.', '\\.')}|deployment\\.kubernetes\\.io/|kubectl\\.kubernetes\\.io/restartedAt|(pv|volume|volume\\.beta)\\.kubernetes\\.io/|meta\\.helm\\.sh/release-namespace|autoscaling\\.alpha\\.|cloud\\.google\\.com/neg-status)`);
/** Somebody chose the names in these, so without one there is as good as an empty one. */
const FREE = ['labels', 'annotations', 'data', 'binaryData'];
const OPEN = [...FREE, 'metadata', 'spec', 'template', 'jobTemplate', 'resources', 'limits', 'requests'];
/** What tells the parts of a list apart. The first that all of them have, each with its own. */
const KEYS = ['mountPath', 'name', 'host', 'path', 'port', 'containerPort', 'key'];
/** Names that Kubernetes made up, for where a secret is and not for what it is. */
const HARMLESS = ['secretName', 'key', 'topologyKey', 'automountServiceAccountToken'];

const isPrivate = (name: string): boolean => !HARMLESS.includes(name) && (isSecret(name) || /auth|cookie/i.test(name));
const isScalar = (v: unknown): boolean => v !== undefined && v !== null && typeof v !== 'object';
const isNothing = (v: unknown): boolean => v === undefined || v === null || (Array.isArray(v) ? v.length === 0 : isRecord(v) && Object.keys(v).length === 0);
const keyOf = (part: string): string => part.slice(1, -1);

/* ---------------------------------------------------------------- what counts */

/** Without what a cluster gives out or writes down by itself. */
function written(v: unknown, parent = ''): unknown {
  if (Array.isArray(v)) return v.map((item) => written(item));
  if (!isRecord(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([key, value]) => (
    parent === 'annotations' ? !NOTED.test(key) : parent === 'labels' ? !ADDED.test(key) : FREE.includes(parent)
      // `serviceAccount` is the old name for `serviceAccountName`, and a cluster fills in both.
      || !(GIVEN.includes(key) || key === 'serviceAccount' || (key === 'clusterIP' && value !== 'None'))
  )).map(([key, value]) => [key, written(value, key)]));
}

type Entry = { kind: string; name: string; object: Record<string, unknown> };
function entriesIn({ namespace, objects: all }: Side, kinds: ReadonlySet<string>): Map<string, Entry> {
  const objects = all.filter((o) => textAt(o, 'metadata', 'namespace') === namespace);
  const scaled = new Map(objects.filter((o) => at(o, 'kind') === 'HorizontalPodAutoscaler').map((o) => [`${textAt(o, 'spec', 'scaleTargetRef', 'kind')}/${textAt(o, 'spec', 'scaleTargetRef', 'name')}`, textAt(o, 'metadata', 'name')]));
  return new Map(objects.flatMap((o): [string, Entry][] => {
    const { kind, metadata, apiVersion: _, status: __, ...rest } = recordIn(o), { name, labels, annotations, ownerReferences } = recordIn(metadata);
    if (!isString(kind) || !isString(name) || !kinds.has(kind) || everyNamespaceHas(kind, name) || recordsIn(ownerReferences).length > 0) return [];
    const by = scaled.get(`${kind}/${name}`), spec = by === undefined ? rest.spec : { ...recordIn(rest.spec), replicas: `as many as ${by} needs` };
    return [[`${kind}/${name}`, { kind, name, object: written({ metadata: { labels, annotations }, ...rest, ...(spec !== undefined && { spec }) }) as Record<string, unknown> }]];
  }));
}

/* ---------------------------------------------------------------- in words */

function safe(value: unknown, path: Path): string {
  const [last = '', parent = ''] = [path.at(-1), path.at(-2)], text = String(value);
  // Of a header it's the name of the header that counts.
  const name = last === 'value' && parent.startsWith('[') ? keyOf(parent) : last;
  if (path[0] === 'data' || path[0] === 'binaryData' || isPrivate(name)) return HIDDEN;
  // An annotation can be a whole file for something else.
  if (parent === 'annotations' && (text.length > 200 || text.includes('\n'))) return HIDDEN;
  return redactWords(text);
}

/** `--password hunter2` is two words, and the first one says what the second one is. */
const line = (words: readonly unknown[], path: Path): string => words.map((word, i) => {
  const before = String(words[i - 1] ?? '');
  return /^-/.test(before) && !before.includes('=') && !/^-/.test(String(word)) && isPrivate(before) ? HIDDEN : safe(word, path);
}).join(' ');

function say(v: unknown, path: Path, isTop = true): string {
  const last = path.at(-1);
  if (isScalar(v)) return safe(v, path);
  if (Array.isArray(v)) return last === 'args' || last === 'command' ? line(v, path) : v.map((item) => say(item, [...path, ''], false)).join(', ');
  const o = recordIn(v);
  if (last === 'backend' && isRecord(o.service)) return `${textAt(o, 'service', 'name')}, port ${String(at(o, 'service', 'port', 'number') ?? at(o, 'service', 'port', 'name') ?? '')}`;
  if (isRecord(o.backend)) return say(o.backend, [...path, 'backend']);
  for (const [ref, kind] of [['secretKeyRef', 'Secret'], ['configMapKeyRef', 'ConfigMap']] as const) if (isRecord(at(o, 'valueFrom', ref))) return `${textAt(o, 'valueFrom', ref, 'key')} from the ${kind} ${textAt(o, 'valueFrom', ref, 'name')}`;
  // `{ name, value }` is how a setting and a header are written, and the name says what it is.
  if (isString(o.name) && isScalar(o.value)) return `${isTop ? '' : `${o.name}: `}${safe(o.value, [...path.slice(0, -1), o.name])}`;
  if (path.at(-2) === 'containers' || path.at(-2) === 'initContainers') return textAt(o, 'image');
  return Object.entries(o).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => `${key}: ${isNothing(value) ? '{}' : say(value, [...path, key], false)}`).join(isTop ? '; ' : ', ');
}

const PARTS: Record<string, string> = { initContainers: 'init container', containers: 'container', volumeMounts: 'mount', volumes: 'volume', ports: 'port', tolerations: 'toleration' };

/** What people call it: `memory limit`, `CURRENCY`, `label team`. And its own name in a manifest when there is nothing better. */
function nameOf(path: Path, isAlone: boolean): string {
  const rest = [...path];
  let where = '';
  while (rest.length > 1 && ['spec', 'template', 'jobTemplate'].includes(rest[0]!)) if (rest.shift() === 'template') where = ' of its pods';
  if (rest[0] === 'metadata' && rest.length > 2) return `${rest[1]!.slice(0, -1)} ${rest.slice(2).join('.')}${where}`;
  if (rest[0] === 'data' || rest[0] === 'binaryData') return rest.slice(1).join('.');
  let words = '';
  if (rest[0] === 'containers' || rest[0] === 'initContainers') {
    const [list, key] = [rest.shift()!, keyOf(rest.shift() ?? '')];
    if (rest.length === 0) return `${PARTS[list]!} ${key}`;
    if (list !== 'containers' || !isAlone) words = `${key}: `;
  }
  if (rest[0] === 'env' && rest.length > 1) return words + keyOf(rest[1]!);
  if (rest[0] === 'resources' && rest.length === 3) return words + (rest[2] === 'storage' ? 'storage' : `${rest[2]!} ${rest[1]!.slice(0, -1)}`);
  if (rest[0] === 'rules' && rest[3] === 'paths' && rest.length > 4) {
    const [, host, , , way, ...more] = rest;
    words += keyOf(host!) + keyOf(way!);
    if (more.length === 0 || more[0] === 'backend') return words;
    return `${words}: ${more.join('.')}`;
  }
  let own = '';
  while (rest.length > 0) {
    const part = rest.shift()!;
    if (rest[0]?.startsWith('[') === true) { words += `${PARTS[part] ?? part} ${keyOf(rest.shift()!)}`; if (rest.length > 0) words += ': '; } else own += (own === '' ? '' : '.') + part;
  }
  return words + own;
}

/** From where two long texts part ways, or their beginning when there is only one. */
function cut(text: string | undefined, other: string | undefined): string | undefined {
  if (text === undefined || text.length <= LONG) return text;
  let from = 0;
  if (other !== undefined && other !== text) while (text[from] === other[from]) from++;
  const start = Math.max(0, from - 40);
  return `${start > 0 ? '…' : ''}${text.slice(start, start + LONG)}${text.length > start + LONG ? '…' : ''}`;
}

/* ---------------------------------------------------------------- next to each other */

const RANK = ['image', 'replicas', 'schedule', 'memory limit', 'memory request', 'cpu limit', 'cpu request'];

function differences(a: Entry, b: Entry): Setting[] {
  const rows: (Setting & { rank: number })[] = [];
  const namesIn = ({ object }: Entry): string => recordsIn(at(podSpecOf(object), 'containers')).map((c) => String(c.name)).sort().join();
  const isAlone = namesIn(a) === namesIn(b) && !namesIn(a).includes(',');

  function row(path: Path, left: unknown, right: unknown): void {
    const [l, r] = [left, right].map((v) => (isNothing(v) ? undefined : say(v, path))), name = nameOf(path, isAlone);
    const at0 = RANK.indexOf(name.split(': ').at(-1)!), [one, two] = [cut(l, r), cut(r, l)];
    if (one === undefined && two === undefined) return;
    rows.push({ name, ...(one !== undefined && { left: one }), ...(two !== undefined && { right: two }), rank: at0 !== -1 ? at0 : path.includes('env') ? RANK.length : RANK.length + 1 });
  }

  function walk(left: unknown, right: unknown, path: Path): void {
    if (isScalar(left) && isScalar(right)) { if (left !== right) row(path, left, right); return; }
    if ([left, right].every((v) => v === undefined || v === null || Array.isArray(v)) && (Array.isArray(left) || Array.isArray(right))) { lists((left ?? []) as unknown[], (right ?? []) as unknown[], path); return; }
    const isOpen = OPEN.includes(path.at(-1) ?? '') || path.length === 0;
    if ((isRecord(left) || (isOpen && isNothing(left))) && (isRecord(right) || (isOpen && isNothing(right))) && !['backend', 'valueFrom'].includes(path.at(-1) ?? '')) {
      const [l, r] = [recordIn(left), recordIn(right)];
      for (const key of [...new Set([...Object.keys(l), ...Object.keys(r)])].sort()) walk(l[key], r[key], [...path, key]);
      return;
    }
    if (JSON.stringify(sorted(left)) !== JSON.stringify(sorted(right))) row(path, left, right);
  }

  function lists(left: readonly unknown[], right: readonly unknown[], path: Path): void {
    const both = [left, right], key = KEYS.find((k) => both.every((list) => list.every((item) => isScalar(at(item, k))) && new Set(list.map((item) => at(item, k))).size === list.length));
    if (key === undefined || left.length + right.length === 0) { if (JSON.stringify(sorted(left)) !== JSON.stringify(sorted(right))) row(path, left, right); return; }
    const [l, r] = both.map((list) => new Map(list.map((item) => { const { [key]: id, ...rest } = recordIn(item); return [String(id), { rest, item }]; }))) as [Map<string, { rest: unknown; item: unknown }>, Map<string, { rest: unknown; item: unknown }>];
    for (const id of new Set([...l.keys(), ...r.keys()])) {
      const [one, two] = [l.get(id), r.get(id)], here = [...path, `[${id}]`];
      // A setting is its value, wherever that comes from.
      if (path.at(-1) === 'env') { if (JSON.stringify(sorted(one?.rest)) !== JSON.stringify(sorted(two?.rest))) row(here, one?.item, two?.item); }
      else if (one && two) walk(one.rest, two.rest, here);
      else row(here, one && (isNothing(one.rest) ? id : one.rest), two && (isNothing(two.rest) ? id : two.rest));
    }
  }

  walk(a.object, b.object, []);
  return rows.sort((x, y) => x.rank - y.rank || x.name.localeCompare(y.name)).map(({ rank: _, ...setting }) => setting);
}

const podSpecOf = (object: unknown): unknown => at(object, 'spec', 'jobTemplate', 'spec', 'template', 'spec') ?? at(object, 'spec', 'template', 'spec') ?? at(object, 'spec');
/** The same whichever way round its fields are. */
const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : isRecord(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => [key, sorted(value)])) : v);

export function compareIn(left: Side, right: Side): Comparison {
  const kinds = (side: Side): string[] => side.read.filter((kind) => !NOT_THESE.includes(kind));
  const both = new Set(kinds(left).filter((kind) => right.read.includes(kind)));
  const [l, r] = [entriesIn(left, both), entriesIn(right, both)];
  if (both.size === 0) return { things: [], same: [], isRead: false, skipped: [] };
  const things: Thing[] = [], same: { kind: string; name: string }[] = [];
  // What runs comes first, because that's what people look for.
  const all = [...new Map([...l, ...r]).entries()].sort(([, a], [, b]) => Number(makesPods(b.kind)) - Number(makesPods(a.kind)) || a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
  for (const [id, { kind, name }] of all) {
    const [one, two] = [l.get(id), r.get(id)], settings = one && two ? differences(one, two) : [];
    if (one && two && settings.length === 0) same.push({ kind, name });
    else things.push({ kind, name, on: one && two ? 'both' : one ? 'left' : 'right', settings });
  }
  return { things, same, isRead: true, skipped: [...new Set([...kinds(left), ...kinds(right)])].filter((kind) => !both.has(kind)).sort() };
}
