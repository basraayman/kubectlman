/**
 * Enhance: rewrite a manifest, and say what changed and why, one transform at a time.
 *
 * ## AST only, which has a consequence the design told us to exploit
 *
 * Every transform here parses, operates on the tree, and re-emits. Nothing matches text, nothing
 * patches a line, and no change is inferred afterwards from a diff: each transform RECORDS what it
 * did as it does it, so the groups a reviewer accepts or rejects are what the transforms reported
 * rather than what a text diff guessed at.
 *
 * ## The measurement the separable-formatting affordance rests on
 *
 * AST-only means every answer is a re-emission, so if re-emitting reformatted the file then no
 * group could be "formatting only" and the design's affordance -- formatting separable, and off by
 * default for an ingested file -- could not exist at all.
 *
 * It exists because `yaml` reproduces these files exactly, once its two layout options match the
 * ones the file uses. **Measured on docker-desktop v1.36.1: `parseDocument(text).toString({indent:
 * 2, indentSeq: false, lineWidth: 0})` is byte-identical to `kubectl get -o yaml` for all seven
 * objects tried** (Deployment, Service, Pod, ConfigMap, DaemonSet, Node, ServiceAccount). With
 * `yaml`'s own defaults it differs on 93 of the Deployment's 148 lines, all of it sequence
 * indentation and line folding. So the options are DETECTED (`emissionOf`) rather than imposed,
 * and when no option set reproduces the file -- flow style, for instance -- `reformatted` says so
 * instead of the page pretending the formatting group was optional.
 *
 * ## Three things a transform here may not do
 *
 * **Invent a value.** The design's list of typical groups includes "required fields filled in" and
 * an `apiVersion` migrated off something deprecated. Neither is built, and not for lack of time:
 * a required field can only be filled with a value nobody has, and migrating an apiVersion without
 * converting the body is how `autoscaling/v1` becomes an `autoscaling/v2` object that silently
 * loses `targetCPUUtilizationPercentage`. Local validation already says "this cluster serves no
 * API group-version called X", which is the same information without the broken rewrite.
 *
 * **Quote the buffer.** A `Change` carries a PATH and a sentence this module assembles. The
 * document may be a Secret; a change log that named values would copy them into a page, a note and
 * an HTTP response that the document itself never reaches.
 *
 * **Touch a selector.** `labels` adds to the object's own `metadata.labels` and to nothing else. A
 * Deployment's `spec.selector` is immutable and has to keep matching `spec.template.metadata.labels`,
 * so a transform that "tidied" either would turn an appliable manifest into a rejected one.
 */

import {
  isMap, isScalar, isSeq, parseAllDocuments, type Document, type Node, type Pair, type YAMLMap,
} from 'yaml';
import { deref, nodeAt, type SchemaSet } from './schema.js';
import { MAX_MANIFEST_BYTES, type Resolve } from './manifest.js';

/** How many documents and changes are modelled. A generated file can be enormous; a page cannot. */
const MAX_DOCUMENTS = 200;
const MAX_CHANGES = 200;

/* ================================================================== what a caller gets */

export type TransformId = 'strip' | 'empty' | 'labels' | 'format';

/**
 * The order transforms run in, which is fixed and not the caller's to choose.
 *
 * `strip` first because the later two should not reason about fields that are leaving; `format`
 * last because it is the only one that decides layout, and a layout decided before a key was added
 * would have to be decided again.
 */
export const TRANSFORMS: readonly TransformId[] = Object.freeze(['strip', 'empty', 'labels', 'format']);

/** One thing a transform did. A path and a sentence; never a value out of the document. */
export type Change = {
  /** The dotted path, as the rest of the editor spells one. */
  path: string;
  /** What happened there, in this module's words. */
  what: string;
};

export type Group = {
  id: TransformId;
  /** The heading a reviewer reads. */
  title: string;
  /** One sentence on what it does, and what it will not do. */
  detail: string;
  changes: Change[];
  /** How many it made, which is not `changes.length` when the list was capped. */
  count: number;
  truncated: boolean;
  /**
   * How many lines of the file this group alone moves, measured by emitting with and without it
   * while every earlier group is applied.
   *
   * A number rather than a change count because "180 of these 200 lines are whitespace" is the one
   * thing a reviewer most needs to know, and a change count cannot say it. The grouping itself
   * still comes from what the transforms reported: this measures the SIZE of a group whose intent
   * is already known, which is not the same as inferring intent from text.
   */
  lines: number;
  /** True when nothing it does changes what the cluster would store. */
  formattingOnly: boolean;
  /** Whether a page should show it ticked. Formatting is off for the reason the design gives. */
  defaultOn: boolean;
  /** Why it did nothing, when there is something worth saying. */
  reason?: string;
};

export type EnhanceAnswer = {
  groups: Group[];
  /** The whole file with `applied` applied. A caller diffs it against the text it sent. */
  text: string;
  /** Which groups are in `text`, in this module's order. */
  applied: TransformId[];
  /**
   * True when re-emitting with NO transform applied already changes the file.
   *
   * Then the formatting group is not separable, because AST-only rewriting cannot avoid a
   * re-emission, and a page must say so rather than offering a tick box that cannot do what it
   * says. Measured cause: flow style, or a layout no supported option set reproduces.
   */
  reformatted: boolean;
  notes: string[];
};

export type EnhanceOptions = {
  /** Which groups to put in `text`. Every group is still reported. */
  apply: readonly TransformId[];
  /**
   * The same resolver the rest of the editor uses. Without a schema two transforms narrow rather
   * than guess: `strip` touches only the root's metadata, and `empty` does nothing.
   */
  resolve?: Resolve;
};

/* ================================================================== layout */

/** The layout options one emission uses. `lineWidth: 0` is not optional: folding rewraps prose. */
export type Emission = { indent: number; indentSeq: boolean; lineWidth: 0 };

/** The layouts tried, in the order a tie is broken. kubectl's own is first. */
const LAYOUTS: readonly Emission[] = Object.freeze([
  { indent: 2, indentSeq: false, lineWidth: 0 },
  { indent: 2, indentSeq: true, lineWidth: 0 },
  { indent: 4, indentSeq: true, lineWidth: 0 },
  { indent: 4, indentSeq: false, lineWidth: 0 },
]);

/** What `format` settles on: kubectl's own layout, which is also what this project emits. */
const CANONICAL: Emission = LAYOUTS[0]!;

/**
 * The largest line-diff table this will build, beyond which it reports the larger side.
 *
 * Four million cells of a `Uint32Array` is 16 MB held for the length of one request, and a
 * manifest only reaches it when a transform rewrote most of a 2,000-line file — which `format` on
 * an unusually laid-out file does.
 */
const MAX_DIFF_CELLS = 4_000_000;

/**
 * The layout that reproduces this text, and whether one does.
 *
 * Detected rather than imposed, because imposing one would reindent somebody's file as the price
 * of removing a `uid` from it — and a diff whose real change is buried in a reindent is, in the
 * design's words, how a bad edit gets waved through.
 */
export function emissionOf(text: string): { options: Emission; exact: boolean } {
  const docs = parseAllDocuments(text).slice(0, MAX_DOCUMENTS);
  if (docs.some((d) => d.errors.length > 0)) return { options: CANONICAL, exact: false };
  for (const options of LAYOUTS) {
    if (join(docs, options) === text) return { options, exact: true };
  }
  return { options: CANONICAL, exact: false };
}

/**
 * The documents of a file, back as one string.
 *
 * Joined with NOTHING, because `Document.toString` writes its own `---` for every document after
 * the first — measured: joining with `'---\n'` produces a doubled separator. A document with no
 * contents is dropped: `parseAllDocuments('a\n---\n')` returns two, and the second is the absence
 * after the separator rather than a document.
 */
function join(docs: readonly Document[], options: Emission): string {
  return docs.filter((d) => d.contents !== null).map((d) => d.toString(options)).join('');
}

/* ================================================================== the transforms */

/** What a transform is handed: one document, where it is, and somewhere to report. */
type Pass = {
  doc: Document;
  /** The schemas for THIS document's kind, or undefined when nothing could say. */
  set?: SchemaSet;
  schemaName?: string;
  record: (path: string, what: string) => void;
  /** Said once per transform, whatever the document count. */
  note: (why: string) => void;
};

/**
 * Fields the API server assigns and a manifest cannot carry back.
 *
 * `ownerReferences` is in the list and is the one worth explaining: it names an owner by uid, and
 * a uid from another cluster, or from a deleted object on this one, makes the reference dangle —
 * which is a request for the garbage collector to delete the object it was meant to protect.
 */
const SERVER_ASSIGNED: readonly string[] = Object.freeze([
  'uid', 'resourceVersion', 'generation', 'creationTimestamp', 'deletionTimestamp',
  'deletionGracePeriodSeconds', 'managedFields', 'selfLink', 'ownerReferences',
]);

/** A second copy of the whole object, data included, written by older kubectl applies. */
const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

/** Kubernetes' own ObjectMeta, which is what says a map is metadata rather than a map called one. */
const OBJECT_META = 'io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta';

function strip(p: Pass): void {
  const root = p.doc.contents;
  if (!isMap(root)) return;
  if (root.has('status')) {
    root.delete('status');
    p.record('status', 'the cluster reports this; a manifest does not set it');
  }
  const places = metadataPlaces(p);
  if (p.set === undefined) {
    p.note('with no schema only the document\'s own metadata is stripped, because nothing could'
      + ' say which deeper maps are object metadata and which are a user\'s own data');
  }
  for (const { path, map } of places) {
    for (const field of SERVER_ASSIGNED) {
      if (!map.has(field)) continue;
      map.delete(field);
      p.record(`${path}.${field}`, 'assigned by the API server, not by a manifest');
    }
    const annotations = map.get('annotations', true);
    if (isMap(annotations) && annotations.has(LAST_APPLIED)) {
      annotations.delete(LAST_APPLIED);
      p.record(`${path}.annotations.${LAST_APPLIED}`,
        'a second copy of the whole object, which an apply writes and nobody reads');
    }
  }
}

/**
 * Every map in this document that is an ObjectMeta, with its path.
 *
 * With a schema, "is an ObjectMeta" is a fact: the field's node refs `ObjectMeta`, wherever in a
 * Deployment, a CronJob's job template or somebody's custom resource that happens to be. Without
 * one it is the document root's `metadata` and nothing else — narrower than a hand-written table
 * of the places a pod template can appear, and right about custom resources, which such a table
 * could never be.
 */
function metadataPlaces(p: Pass): { path: string; map: YAMLMap }[] {
  const out: { path: string; map: YAMLMap }[] = [];
  const root = p.doc.contents;
  if (!isMap(root)) return out;
  const top = root.get('metadata', true);
  if (isMap(top)) out.push({ path: 'metadata', map: top });
  const { set, schemaName } = p;
  if (set === undefined || schemaName === undefined) return out;
  walkMaps(root, [], (map, path) => {
    if (path.length === 0) return;
    if (path.length === 1 && path[0] === 'metadata') return; // already taken, above
    if (path[path.length - 1] !== 'metadata') return;
    const node = nodeAt(set, schemaName, path);
    if (node === undefined) return;
    if (node.ref !== OBJECT_META && deref(set, node)?.ref !== OBJECT_META) return;
    out.push({ path: pathText(path), map });
  });
  return out;
}

/** Every map under a node, with the path the schema takes. Depth-bounded like every walk here. */
function walkMaps(
  node: Node | null,
  path: (string | number)[],
  visit: (map: YAMLMap, path: (string | number)[]) => void,
): void {
  if (path.length > 64) return;
  if (isMap(node)) {
    visit(node, path);
    for (const pair of node.items as Pair<unknown, unknown>[]) {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') continue;
      walkMaps(pair.value as Node | null, [...path, pair.key.value], visit);
    }
    return;
  }
  if (!isSeq(node)) return;
  node.items.forEach((item, i) => { walkMaps(item as Node | null, [...path, i], visit); });
}

/**
 * Values that say nothing: `null`, `{}`, `[]`.
 *
 * `resources: {}`, `strategy: {}` and `creationTimestamp: null` are most of what makes a dumped
 * manifest unreadable, and removing them changes nothing an apply would store — UNLESS the schema
 * requires the field, or it is a map that says something by being there: see `saysSomething`.
 * So this transform needs the schema and does nothing without it, rather than deciding for itself
 * which empties matter.
 */
function empty(p: Pass): void {
  const { set, schemaName } = p;
  if (set === undefined || schemaName === undefined) {
    p.note('empty values are only removed where the cluster\'s schema says the field is not'
      + ' required, so with no schema none are');
    return;
  }
  const root = p.doc.contents;
  if (!isMap(root)) return;
  // Deepest first: removing `limits: {}` can make `resources: {}` empty in the same pass, and a
  // shallow-first walk would have judged `resources` before that was true.
  const found: { path: (string | number)[]; map: YAMLMap }[] = [];
  walkMaps(root, [], (map, path) => { found.push({ path, map }); });
  for (const { path, map } of found.reverse()) {
    for (const pair of [...(map.items as Pair<unknown, unknown>[])]) {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') continue;
      const name = pair.key.value;
      if (!isEmptyValue(pair.value)) continue;
      if (requiredAt(set, schemaName, path, name) || (isMap(pair.value) && saysSomething(set, schemaName, path, name))) continue;
      map.delete(name);
      p.record(pathText([...path, name]), 'empty, and the schema does not require it');
    }
  }
}

/** What a Pod or a Deployment without them gets as well. */
const SAME_WITHOUT: ReadonlySet<string> = new Set(['resources', 'securityContext', 'strategy', 'updateStrategy', 'status', 'metadata']);

/**
 * Whether a `{}` there says something by being there. `namespaceSelector: {}` is every namespace and
 * without it there is one, and `emptyDir: {}` is which kind of volume it is. So only the ones that are
 * known to say nothing go: these, and a map with no labels, limits or the like in it.
 */
function saysSomething(set: SchemaSet, schemaName: string, path: readonly (string | number)[], name: string): boolean {
  if (SAME_WITHOUT.has(name)) return false;
  const node = nodeAt(set, schemaName, [...path, name]);
  const here = node === undefined ? undefined : deref(set, node);
  return here === undefined || here.properties.size > 0 || here.additionalProperties === undefined;
}

const isEmptyValue = (v: unknown): boolean => {
  if (v === null || v === undefined) return true;
  if (isScalar(v)) return v.value === null;
  if (isMap(v)) return v.items.length === 0;
  if (isSeq(v)) return v.items.length === 0;
  return false;
};

/** Whether the schema requires `name` under `path`. Unknown counts as required: it fails closed. */
function requiredAt(
  set: SchemaSet, schemaName: string, path: readonly (string | number)[], name: string,
): boolean {
  const node = nodeAt(set, schemaName, path);
  if (node === undefined) return true;
  const here = deref(set, node);
  if (here === undefined) return true;
  // A key of a free-form map is the user's, not the schema's, and removing it is not this
  // transform's business: `data: {}` on a ConfigMap stays.
  if (!here.properties.has(name)) return true;
  return here.required.includes(name);
}

/** The one recommended label whose value is already in the document. */
const RECOMMENDED = 'app.kubernetes.io/name';
/** Kubernetes label-value syntax: 63 characters, alphanumeric at both ends. */
const LABEL_VALUE = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;

/**
 * `app.kubernetes.io/name`, and nothing else.
 *
 * The design says "recommended labels (`app.kubernetes.io/name` and friends)". The friends are
 * `part-of`, `component`, `version`, `instance` and `managed-by`, and every one of them would have
 * to be invented: nothing in a manifest says what it is part of, and `managed-by: kubectlman`
 * would be a claim that this app manages an object it does not.
 */
function labels(p: Pass): void {
  const root = p.doc.contents;
  if (!isMap(root)) return;
  const metadata = root.get('metadata', true);
  if (!isMap(metadata)) return;
  const name = metadata.get('name', true);
  const value = isScalar(name) && typeof name.value === 'string' ? name.value : '';
  if (value === '') return;
  if (!LABEL_VALUE.test(value)) {
    p.note(`this object's name is not a valid label value, so ${RECOMMENDED} was not derived from it`);
    return;
  }
  let map = metadata.get('labels', true);
  if (!isMap(map)) {
    if (map !== undefined && map !== null) return; // labels is there and is not a map; leave it
    metadata.set('labels', p.doc.createNode({}));
    map = metadata.get('labels', true);
    if (!isMap(map)) return;
  }
  if (map.has(RECOMMENDED)) return;
  map.set(RECOMMENDED, value);
  p.record(`metadata.labels.${RECOMMENDED}`, 'the recommended name label, taken from metadata.name');
}

/** The order a reader of a manifest expects, for the two maps that have a conventional one. */
const TOP_ORDER: readonly string[] = Object.freeze(['apiVersion', 'kind', 'metadata', 'spec']);
const META_ORDER: readonly string[] = Object.freeze(['name', 'namespace', 'labels', 'annotations']);

/**
 * Key order, and the layout itself.
 *
 * Formatting only, in the strict sense: YAML mappings are unordered, so nothing here changes what
 * the cluster would store. That is exactly why it is separable and why it is off by default for an
 * ingested file.
 */
function format(p: Pass): void {
  const root = p.doc.contents;
  if (!isMap(root)) return;
  if (reorder(root, TOP_ORDER)) p.record('', `keys ordered ${TOP_ORDER.join(', ')}, then as they were`);
  const metadata = root.get('metadata', true);
  if (isMap(metadata) && reorder(metadata, META_ORDER)) {
    p.record('metadata', `keys ordered ${META_ORDER.join(', ')}, then as they were`);
  }
}

/** Move the named keys to the front, in the order named. True when anything moved. */
function reorder(map: YAMLMap, order: readonly string[]): boolean {
  const items = map.items as Pair<unknown, unknown>[];
  const keyOf = (pair: Pair<unknown, unknown>): string =>
    isScalar(pair.key) && typeof pair.key.value === 'string' ? pair.key.value : '';
  const rank = (pair: Pair<unknown, unknown>): number => {
    const at = order.indexOf(keyOf(pair));
    return at === -1 ? order.length : at;
  };
  const sorted = items
    .map((pair, i) => ({ pair, i }))
    // A stable sort by rank, with the original index as the tie-break, so keys the order does not
    // name keep the sequence their author put them in.
    .sort((a, b) => rank(a.pair) - rank(b.pair) || a.i - b.i)
    .map((x) => x.pair);
  if (sorted.every((pair, i) => pair === items[i])) return false;
  map.items = sorted as YAMLMap['items'];
  return true;
}

const RUN: Readonly<Record<TransformId, (p: Pass) => void>> = Object.freeze({
  strip, empty, labels, format,
});

const DESCRIBED: Readonly<Record<TransformId, { title: string; detail: string }>> = Object.freeze({
  strip: {
    title: 'What the cluster added',
    detail: 'Removes the fields the API server assigns — status, uid, resourceVersion, generation,'
      + ' creationTimestamp, managedFields, ownerReferences — and the last-applied-configuration'
      + ' annotation. These are why a saved object cannot be applied again.',
  },
  empty: {
    title: 'Empty values',
    detail: 'Removes values that say nothing (null, {}, []) where this cluster\'s schema does not'
      + ' require the field. Keys of a free-form map, such as a ConfigMap\'s data, are left alone.',
  },
  labels: {
    title: 'Recommended labels',
    detail: `Adds ${RECOMMENDED} to the object's own metadata, taken from its name. Never to`
      + ' spec.selector or a pod template, which must keep matching each other.',
  },
  format: {
    title: 'Formatting only',
    detail: 'Key order and layout. Changes nothing the cluster would store, which is why it is'
      + ' separate and why it starts off: a real change buried in a reindent is one nobody reviews.',
  },
});

/* ================================================================== the pass */

const pathText = (path: readonly (string | number)[]): string =>
  path.reduce<string>((acc, s) => (typeof s === 'number' ? `${acc}[${String(s)}]` : acc === '' ? s : `${acc}.${s}`), '');

type Collected = { text: string; changes: Map<TransformId, Change[]>; counts: Map<TransformId, number>; notes: string[] };

/** One run of a chosen set of transforms over the whole file. Pure; the caller runs it many times. */
function run(text: string, ids: readonly TransformId[], resolve: Resolve | undefined, layout: Emission): Collected {
  const docs = parseAllDocuments(text);
  const changes = new Map<TransformId, Change[]>();
  const counts = new Map<TransformId, number>();
  const notes: string[] = [];
  const emission = ids.includes('format') ? CANONICAL : layout;
  if (docs.length > MAX_DOCUMENTS) notes.push(`there are ${String(docs.length)} documents in it, and only the first ${String(MAX_DOCUMENTS)} are changed`);
  for (const doc of docs.slice(0, MAX_DOCUMENTS)) {
    if (doc.errors.length > 0 || doc.contents === null) continue;
    const answer = resolve === undefined ? undefined : resolve(topScalar(doc, 'apiVersion'), topScalar(doc, 'kind'));
    const known = answer !== undefined && answer.status === 'cluster' ? answer : undefined;
    for (const id of TRANSFORMS) {
      if (!ids.includes(id)) continue;
      const list = changes.get(id) ?? [];
      changes.set(id, list);
      RUN[id]({
        doc,
        ...(known !== undefined && { set: known.set, schemaName: known.schemaName }),
        record: (path, what) => {
          counts.set(id, (counts.get(id) ?? 0) + 1);
          if (list.length < MAX_CHANGES) list.push({ path, what });
        },
        note: (why) => { if (!notes.includes(why)) notes.push(why); },
      });
    }
  }
  return { text: join(docs, emission), changes, counts, notes };
}

/** `apiVersion` or `kind` at a document's top level, as `manifest.ts` reads them. */
function topScalar(doc: Document, key: string): string {
  const contents = doc.contents;
  if (!isMap(contents)) return '';
  const value = contents.get(key, true);
  return isScalar(value) && typeof value.value === 'string' ? value.value : '';
}

/** Lines of `a` and `b` that differ, compared by index. The size of a change, not its content. */
function differingLines(a: string, b: string): number {
  let x = a.split('\n');
  let y = b.split('\n');
  /*
    The common prefix and suffix first. Comparing line i to line i is NOT this measure and was the
    first attempt at it: inserting one line shifts every line after it, so a group that added one
    label reported 117 lines of a 123-line Deployment. Trimming leaves, for these transforms, a
    handful of lines to actually compare.
  */
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head += 1;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head
    && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail += 1;
  x = x.slice(head, x.length - tail);
  y = y.slice(head, y.length - tail);
  if (x.length === 0 || y.length === 0) return x.length + y.length;
  // A reindent of a large file is the one case the trim does not shrink, and the quadratic table
  // would be the wrong thing to build for it. The larger of the two overstates rather than under.
  if (x.length * y.length > MAX_DIFF_CELLS) return Math.max(x.length, y.length);
  // Longest common subsequence, one row at a time: this is what makes an insertion cost one line
  // and a reorder cost the lines it moved, rather than everything below it.
  let previous = new Uint32Array(y.length + 1);
  let current = new Uint32Array(y.length + 1);
  for (let i = 1; i <= x.length; i += 1) {
    for (let j = 1; j <= y.length; j += 1) {
      current[j] = x[i - 1] === y[j - 1]
        ? previous[j - 1]! + 1
        : Math.max(previous[j]!, current[j - 1]!);
    }
    [previous, current] = [current, previous];
  }
  const common = previous[y.length]!;
  return (x.length - common) + (y.length - common);
}

/**
 * Enhance a manifest: every group reported, the asked-for ones applied.
 *
 * The groups are built from one cumulative pass — transform 1, then 1+2, then 1+2+3 — so each
 * group's own changes are what that transform reported with every earlier one already applied, and
 * its `lines` is the incremental cost of adding it. That is the order a reviewer reads the list in,
 * and saying so is cheaper than pretending the groups are independent, which they are not: `format`
 * lays out the key `labels` added.
 */
export function enhance(text: string, opts: EnhanceOptions): EnhanceAnswer {
  const notes: string[] = [];
  const nothing = (why: string): EnhanceAnswer => {
    notes.push(why);
    return {
      groups: TRANSFORMS.map((id) => ({
        id, ...DESCRIBED[id], changes: [], count: 0, truncated: false, lines: 0,
        formattingOnly: id === 'format', defaultOn: id !== 'format', reason: why,
      })),
      text,
      applied: [],
      reformatted: false,
      notes,
    };
  };
  if (text.length > MAX_MANIFEST_BYTES) {
    return nothing(`a manifest is enhanced up to ${String(MAX_MANIFEST_BYTES)} bytes; this one is ${String(text.length)}`);
  }
  const parsed = parseAllDocuments(text).slice(0, MAX_DOCUMENTS);
  if (parsed.length === 0 || parsed.some((d) => d.errors.length > 0)) {
    return nothing('this file could not be parsed, so nothing was rewritten: fix the errors in'
      + ' Problems first, and nothing here has touched the file');
  }

  const { options, exact } = emissionOf(text);
  const identity = run(text, [], opts.resolve, options).text;
  const reformatted = !exact || identity !== text;
  if (reformatted) {
    notes.push('this file\'s layout is not one this app reproduces exactly, so every change to it'
      + ' re-emits the whole file: the formatting group cannot be separated out here');
  }

  const groups: Group[] = [];
  let previous = identity;
  for (let i = 0; i < TRANSFORMS.length; i += 1) {
    const id = TRANSFORMS[i]!;
    const cumulative = run(text, TRANSFORMS.slice(0, i + 1), opts.resolve, options);
    const list = cumulative.changes.get(id) ?? [];
    const count = cumulative.counts.get(id) ?? 0;
    // Only this transform's own notes become its reason, and only when it did nothing worth
    // showing: a reason beside a list of changes reads as a failure when it is an explanation.
    const mine = run(text, [id], opts.resolve, options).notes;
    groups.push({
      id,
      ...DESCRIBED[id],
      changes: list,
      count,
      truncated: count > list.length,
      lines: differingLines(previous, cumulative.text),
      formattingOnly: id === 'format',
      defaultOn: id !== 'format',
      ...(count === 0 && mine.length > 0 && { reason: mine.join('; ') }),
    });
    previous = cumulative.text;
  }

  const applied = TRANSFORMS.filter((id) => opts.apply.includes(id));
  const final = run(text, applied, opts.resolve, options);
  for (const n of final.notes) if (!notes.includes(n)) notes.push(n);
  return { groups, text: applied.length === 0 ? text : final.text, applied: [...applied], reformatted, notes };
}
