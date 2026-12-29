/**
 * A manifest in an editor: where the cursor is, what may go there, and what is already wrong.
 *
 * Three callers, one mapping. Completion asks what may go at a position, validation asks what is
 * wrong at every position, and hover asks what a position means. All three are the same question
 * asked differently, so the position-to-schema mapping lives ONCE — in `schema.ts`'s `nodeAt` —
 * and this module turns a cursor offset or a parsed node into the path that mapping takes.
 *
 * ## Pure, and that is what makes local validation local
 *
 * Nothing here fetches, reads a file, runs a command or needs a cluster. The schemas arrive
 * through a `Resolve` function the caller supplies, and a resolver that can answer nothing is a
 * supported state rather than a failure: the parse errors still come out, and **no field
 * diagnostics are invented**. "No schema" must degrade to plain YAML editing, not to a page full
 * of "unknown field".
 *
 * ## Diagnostics never quote a value
 *
 * A manifest holds whatever its author put in it, including a `stringData` block. A diagnostic is
 * a sentence this app assembles and a page renders, and a message like `"hunter2" is not an
 * integer` would copy a secret out of the buffer into text that travels further than the buffer
 * does. So every message names the PATH and the expected TYPE and never the contents. Enum values
 * are the one exception and they are not an exception at all: those come from the schema.
 *
 * ## `parseDocument`, not `parse`
 *
 * The design requires the document parser rather than `parse(…, {logLevel: 'silent'})`, which
 * returns partial data on error — including, for a half-written Secret, its data. The document
 * parser hands back the errors as errors, with offsets, which is also the only way to mark them.
 *
 * ## Position comes from the TEXT, not from the tree
 *
 * `locate` walks lines and indentation rather than the AST, and that is deliberate. The most
 * valuable moment for completion is `spec:` followed by two spaces and a cursor, where the tree
 * has no node at all: `{spec: null}` is what parses, and a tree walk has nothing to stand on.
 * Validation uses the tree, because validation is about nodes that exist.
 */

import {
  isMap, isScalar, isSeq, parseAllDocuments, type Document, type Node, type YAMLError,
  type YAMLWarning,
} from 'yaml';
import { isRecord, isString } from './json.js';
import {
  acceptsAnyKey, deref, fieldsOf, kindsIn, nodeAt, type SchemaNode, type SchemaSet,
} from './schema.js';

/** How much of a file is modelled. A generated manifest can be enormous; a page cannot be. */
const MAX_DOCUMENTS = 200;
const MAX_DIAGNOSTICS = 200;
const MAX_COMPLETIONS = 200;
/**
 * A manifest larger than this is not analysed, enhanced or sent.
 *
 * An API server takes 3 MB in one request, and a file can hold more than one object. A definition of
 * 600 KB, which real clusters have, is checked in 25 ms and enhanced in 440.
 */
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

/** What to say about a text that is over the limit, and undefined about one that isn't. */
export const tooLarge = (text: string, done: string): string | undefined => (text.length <= MAX_MANIFEST_BYTES ? undefined
  : `a manifest is ${done} up to ${String(MAX_MANIFEST_BYTES / 1024 / 1024)} MB; this one is ${(text.length / 1024 / 1024).toFixed(1)} MB`);

/** A second copy of the whole object, data included, which a plain `kubectl apply` keeps on it. */
export const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

/** What Kubernetes allows for the annotations of one object together, names included. */
const MAX_ANNOTATION_BYTES = 256 * 1024;

/**
 * Whether a plain `kubectl apply` of this fails for its size: with the copy above, an object can have
 * more annotations than Kubernetes allows. `--server-side` keeps no copy. The sum is kubectl's own, to
 * the byte, and a test holds it against what a real cluster said.
 */
export function tooBigToApply(text: string): boolean {
  // Go writes a character as six at most, so a small text has no large object in it.
  if (text.length * 6 < MAX_ANNOTATION_BYTES) return false;
  const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');
  const tooBig = (object: unknown): boolean => {
    if (typeof object !== 'object' || object === null || Array.isArray(object)) return false;
    const { items, metadata } = object as { items?: unknown; metadata?: { annotations?: Record<string, unknown> | null } | null };
    if (Array.isArray(items)) return items.some(tooBig);
    const { [LAST_APPLIED]: _copy, ...annotations } = metadata?.annotations ?? {};
    const kept = JSON.stringify({ ...object, metadata: { ...metadata, annotations } }).replace(/[<>&\u2028\u2029]/g, '\\u0000');
    const own = Object.entries(annotations).reduce((sum, [name, value]) => sum + bytes(name) + bytes(String(value)), 0);
    // With the newline that Go puts behind it.
    return bytes(LAST_APPLIED) + bytes(kept) + 1 + own > MAX_ANNOTATION_BYTES;
  };
  return parseAllDocuments(text).slice(0, MAX_DOCUMENTS).some((doc) => doc.errors.length === 0 && tooBig(doc.toJS()));
}

/* ================================================================== the schema a caller supplies */

/**
 * What a caller could find out about one document's kind.
 *
 * The four states are kept apart because a user acts on each differently, and because three of
 * them must never render as the fourth. `no-schema` is "this cluster was asked and that
 * group-version is not something it serves"; `no-cluster` is "nothing was asked"; `unknown-kind`
 * still carries the SET, because a cursor in the `kind:` field needs the kinds the cluster serves
 * precisely when the kind is not yet one of them.
 */
export type SchemaAnswer =
  | { status: 'cluster'; set: SchemaSet; schemaName: string }
  | { status: 'unknown-kind'; set: SchemaSet; reason: string }
  | { status: 'no-schema'; reason: string }
  | { status: 'no-cluster'; reason: string };

export type SchemaStatus = SchemaAnswer['status'] | 'no-kind';

/** Given a document's `apiVersion` and `kind`, what the caller knows. Never called with a path. */
export type Resolve = (apiVersion: string, kind: string) => SchemaAnswer;

/**
 * Cluster facts a caller already holds, for the value tier of completion.
 *
 * Deliberately NOT a read this module performs. A completion that lists cluster objects is a read
 * on a keystroke, and the design says it needs debouncing, caching and a visible difference
 * between "these are the namespaces" and "we have not asked". Passing them in keeps that decision
 * where the asking happens: an absent field means nobody asked, and an empty array means the
 * cluster has none — which are different answers and must not render identically.
 *
 * **Every field here is optional and absent means "nobody asked".** That is the whole contract,
 * and it is why a user can tell an empty suggestion list from a failed one.
 */
export type LiveValues = {
  /** Group-versions the cluster's own `/openapi/v3` index listed. */
  apiVersions?: readonly string[];
  /** Namespaces, from the read the page already makes. */
  namespaces?: readonly string[];
  /**
   * The Kinds this cluster serves, from capability discovery.
   *
   * What `referenceAt` derives against: `storageClassName` only means a StorageClass on a cluster
   * that serves StorageClasses, and on one that does not, offering them would be inventing a type.
   */
  kinds?: readonly string[];
  /**
   * Object names the caller looked up, keyed by Kind.
   *
   * A key mapped to an empty array is "this cluster has none"; a key that is not there at all is
   * "nobody asked". A Map rather than a record so that a Kind can never collide with a prototype
   * property, and because the caller builds it from a cluster read rather than from a request body.
   */
  objects?: ReadonlyMap<string, readonly string[]>;
};

/**
 * A cluster object a value position refers to, and how that was worked out.
 *
 * **Derived, never tabulated.** The design's live tier was first built for `metadata.namespace`
 * alone, with a general tier called off as "a cluster read per keystroke". The read is the cost
 * worth avoiding, not the tier: the cost is solved by caching and by resolving when Monaco asks
 * rather than when a key is pressed, and WHICH kind a field refers to is a fact the schema and the
 * document already carry. A hand-written list of field names would be wrong about every custom
 * resource, which is the same reason subresources came from the schema rather than from a table.
 */
export type LiveReference = {
  /** The Kind, as the cluster spells it. */
  kind: string;
  /**
   * Which of the four derivations answered:
   *
   * - `sibling-kind`  the document itself says: `roleRef: {kind: ClusterRole, name: …}`
   * - `field-name`    the field name carries it: `storageClassName`, `serviceAccountName`
   * - `schema-type`   the enclosing schema type name carries it: `ConfigMapKeySelector.name`
   * - `key-name`      the key IS a kind: `namespace`
   *
   * In that order, and the order matters: `storageClassName` sits inside a
   * `PersistentVolumeClaimSpec`, so reading the type name before the field name would offer
   * PersistentVolumeClaims where a StorageClass goes.
   */
  via: 'sibling-kind' | 'field-name' | 'schema-type' | 'key-name';
};

/* ================================================================== documents */

/** One `---`-separated document of a file. */
export type ManifestDocument = {
  /** Offsets into the WHOLE text, so a caller can mark a position without re-deriving anything. */
  start: number;
  end: number;
  /** `v1`, `apps/v1`, or `''` when the document does not say. Never guessed. */
  apiVersion: string;
  kind: string;
  /** `metadata.name`, or `''`. */
  name: string;
  /** `metadata.namespace`, or `''`. The namespace a reference in this document resolves in. */
  namespace: string;
  errors: Diagnostic[];
};

export type Diagnostic = {
  severity: 'error' | 'warning';
  /** Offsets into the whole text. */
  start: number;
  end: number;
  /** The dotted path, for a list view. A path, never a value. */
  path: string;
  /** One sentence, assembled here. Safe to render as text; it quotes no value from the buffer. */
  message: string;
};

const clampRange = (text: string, from: number, to: number): [number, number] => {
  const start = Math.max(0, Math.min(from, text.length));
  const end = Math.max(start, Math.min(to, text.length));
  return [start, end === start ? Math.min(start + 1, text.length) : end];
};

/** Without this the parser quotes the lines of the file in its message, which the editor shows already. */
const IN_WORDS = { prettyErrors: false } as const;

/** A `yaml` error or warning as a diagnostic, in the parser's own words. */
function fromYaml(text: string, e: YAMLError | YAMLWarning, severity: 'error' | 'warning'): Diagnostic {
  const [start, end] = clampRange(text, e.pos[0] ?? 0, e.pos[1] ?? 0);
  return { severity, start, end, path: '', message: e.message };
}

/** A top-level scalar field of a document: `apiVersion` and `kind`, and nothing else. */
function topScalar(doc: Document.Parsed, key: string): string {
  const contents = doc.contents;
  if (!isMap(contents)) return '';
  for (const pair of contents.items) {
    if (!isScalar(pair.key) || pair.key.value !== key) continue;
    // A nested `kind:` is a field of something else and reading it would pick the wrong schema;
    // a sequence-valued one is not a kind at all.
    return isScalar(pair.value) && typeof pair.value.value === 'string' ? pair.value.value : '';
  }
  return '';
}

/**
 * The documents in a file, with their offsets and what each says it is.
 *
 * Deliberately not failing on a parse error: a document being typed is usually mid-error, and the
 * errors are the answer rather than a reason to withhold one.
 */
export function documentsIn(text: string): ManifestDocument[] {
  const docs = parseAllDocuments(text, IN_WORDS).slice(0, MAX_DOCUMENTS);
  return docs.map((doc) => ({
    start: doc.range?.[0] ?? 0,
    end: doc.range?.[2] ?? text.length,
    apiVersion: topScalar(doc, 'apiVersion'),
    kind: topScalar(doc, 'kind'),
    name: metaScalar(doc, 'name'),
    namespace: metaScalar(doc, 'namespace'),
    errors: [
      ...doc.errors.map((e) => fromYaml(text, e, 'error')),
      ...doc.warnings.map((e) => fromYaml(text, e, 'warning')),
    ],
  }));
}

/**
 * What kubectl would send for this text, with what is in a List one by one: `kubectl get … -o yaml`
 * writes one of those for several objects. All of them, because it is what somebody says yes to.
 */
export function objectsToSend(text: string): { kind: string; name: string; namespace: string }[] {
  const word = (v: unknown): string => (typeof v === 'string' ? v : '');
  const flat = (v: unknown): { kind: string; name: string; namespace: string }[] => {
    const { kind, metadata, items } = (v ?? {}) as { kind?: unknown; metadata?: { name?: unknown; namespace?: unknown }; items?: unknown };
    if (word(kind).endsWith('List') && Array.isArray(items)) return items.flatMap(flat);
    return word(kind) === '' ? [] : [{ kind: word(kind), name: word(metadata?.name), namespace: word(metadata?.namespace) }];
  };
  return parseAllDocuments(text).flatMap((doc) => {
    try {
      return flat(doc.toJS());
    } catch {
      // Aliases that would grow without end. kubectl refuses them too.
      return [];
    }
  });
}

/** The objects in this text, with what is in a List one by one. What isn't YAML is thrown, in the parser's words. */
export function objectsWritten(text: string): Record<string, unknown>[] {
  const flat = (v: unknown): Record<string, unknown>[] => (!isRecord(v) ? []
    : isString(v.kind) && v.kind.endsWith('List') && Array.isArray(v.items) ? v.items.flatMap(flat) : [v]);
  return parseAllDocuments(text, IN_WORDS).flatMap((doc) => {
    if (doc.errors[0] !== undefined) throw doc.errors[0];
    return flat(doc.toJS());
  });
}

/** The version of the object that each document was read at, or '' for one that does not say. */
export const versionsIn = (text: string): string[] =>
  parseAllDocuments(text).slice(0, MAX_DOCUMENTS).map((doc) => metaScalar(doc, 'resourceVersion'));

/**
 * `metadata.namespace` or `metadata.name`: what a reference this document makes resolves against,
 * and what the document is called.
 *
 * Read the same way `topScalar` reads a top-level key and for the same reason: a `namespace:` key
 * anywhere else belongs to something else, and the one under a pod template's metadata is not the
 * object's own.
 */
function metaScalar(doc: Document.Parsed, key: 'name' | 'namespace' | 'resourceVersion'): string {
  const contents = doc.contents;
  if (!isMap(contents)) return '';
  for (const pair of contents.items) {
    if (!isScalar(pair.key) || pair.key.value !== 'metadata' || !isMap(pair.value)) continue;
    for (const inner of pair.value.items) {
      if (!isScalar(inner.key) || inner.key.value !== key) continue;
      return isScalar(inner.value) && typeof inner.value.value === 'string' ? inner.value.value : '';
    }
  }
  return '';
}

/* ================================================================== position */

/** One line of the file, read for its shape rather than its contents. */
type Line = {
  start: number;
  end: number;
  indent: number;
  /** A `- ` sequence marker, and where the item's own content starts. */
  dash: boolean;
  contentIndent: number;
  /** The key this line declares, when it declares one. */
  key?: string;
  /** The line opens a block scalar (`|`, `>`), so everything more-indented below is text. */
  opensBlock: boolean;
  blank: boolean;
};

/** A key as YAML writes one unquoted. Quoted keys exist; they are not completed against. */
const KEY_LINE = /^(\s*)(-\s+)?([A-Za-z0-9_][A-Za-z0-9_.\-/]*)\s*:(\s|$)/;
const DASH_ONLY = /^(\s*)-\s*$/;
const BLOCK_OPENER = /:\s*[|>][-+]?\d*\s*$/;

function scanLines(text: string): Line[] {
  const out: Line[] = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl;
    const raw = text.slice(start, end);
    const indent = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    const key = KEY_LINE.exec(raw);
    const dashOnly = DASH_ONLY.exec(raw);
    const dash = key?.[2] !== undefined || dashOnly !== null;
    out.push({
      start,
      end,
      indent,
      dash,
      contentIndent: dash ? indent + (key?.[2]?.length ?? 2) : indent,
      ...(key !== null && { key: key[3]! }),
      opensBlock: BLOCK_OPENER.test(raw),
      blank: trimmed === '' || trimmed.startsWith('#'),
    });
    if (nl === -1) return out;
    start = nl + 1;
  }
}

/** Where a cursor is, in the document's own terms. */
export type Location = {
  /** Which `---`-separated document the offset falls in. */
  docIndex: number;
  /** The path from the document root. For a value position it ends with the key being valued. */
  path: (string | number)[];
  /**
   * `key` offers what may go under the enclosing node; `value` offers what the key may hold.
   * `none` is a comment, a block scalar's text, or anything else this does not model — and
   * offering nothing is the honest answer there, not a reason to guess.
   */
  where: 'key' | 'value' | 'none';
  /** The partial word already typed. The caller filters by it; `completeAt` already has. */
  word: string;
  /** Where `word` starts, so an editor replaces exactly it. */
  wordStart: number;
  /** Keys the enclosing node already holds, which are not offered again. */
  siblings: string[];
};

const NONE = (docIndex: number, offset: number): Location =>
  ({ docIndex, path: [], where: 'none', word: '', wordStart: offset, siblings: [] });

/** A `---` document separator at column 0, which is the only place YAML allows one. */
const isSeparator = (text: string, line: Line): boolean => {
  const raw = text.slice(line.start, line.end);
  return line.indent === 0 && (raw === '---' || raw.startsWith('--- '));
};

/**
 * Where the cursor is. Pure, text-only, and tolerant of a document that does not parse — which is
 * the state a document being typed is in most of the time.
 */
export function locate(text: string, offset: number): Location {
  const at = Math.max(0, Math.min(offset, text.length));
  const lines = scanLines(text);
  let cursor = lines.findIndex((l) => at >= l.start && at <= l.end);
  if (cursor === -1) cursor = lines.length - 1;
  const here = lines[cursor];
  if (here === undefined) return NONE(0, at);

  // Which document, and where it starts. Counted rather than parsed: a separator is a line.
  let docIndex = 0;
  let docStart = 0;
  for (let i = 0; i < cursor; i += 1) {
    if (isSeparator(text, lines[i]!)) { docIndex += 1; docStart = i + 1; }
  }
  if (isSeparator(text, here)) return NONE(docIndex, at);

  const prefix = text.slice(here.start, at);
  // A comment swallows the rest of the line. `#` inside a value is a comment too unless quoted,
  // and treating the ambiguous case as "nothing to offer" errs toward silence.
  if (prefix.includes('#')) return NONE(docIndex, at);
  if (insideBlockScalar(lines, cursor, docStart, here)) return NONE(docIndex, at);

  const key = /^(\s*)(-\s+)?([A-Za-z0-9_][A-Za-z0-9_.\-/]*)\s*:[ \t]?(.*)$/.exec(prefix);
  if (key !== null) {
    // A value position: the path ends with the key whose value is being typed.
    const value = key[4]!;
    const word = value.trimStart();
    const indent = key[1]!.length + (key[2]?.length ?? 0);
    const path = pathTo(text, lines, cursor, docStart, indent);
    // A dash on the cursor's OWN line declares a sequence item that `pathTo` cannot see, because
    // `pathTo` starts above the cursor. `- na|` under `containers:` is inside item 0.
    if (key[2] !== undefined) path.push(sequenceIndex(lines, cursor, docStart));
    return {
      docIndex,
      path: [...path, key[3]!],
      where: 'value',
      word,
      wordStart: at - word.length,
      siblings: [],
    };
  }

  const partial = /^(\s*)(-\s+)?([A-Za-z0-9_][A-Za-z0-9_.\-/]*)?$/.exec(prefix);
  if (partial === null) return NONE(docIndex, at);
  const word = partial[3] ?? '';
  const indent = partial[1]!.length + (partial[2]?.length ?? 0);
  const path = pathTo(text, lines, cursor, docStart, indent);
  if (partial[2] !== undefined) path.push(sequenceIndex(lines, cursor, docStart));
  return {
    docIndex,
    path,
    where: 'key',
    word,
    wordStart: at - word.length,
    siblings: siblingKeys(lines, cursor, docStart, indent),
  };
}

/**
 * Whether the cursor sits in the text of a block scalar, where nothing is YAML.
 *
 * `data: { config: | }` holds an nginx config, a shell script or another YAML file, and offering
 * Kubernetes keys inside one is worse than offering nothing.
 */
function insideBlockScalar(lines: readonly Line[], cursor: number, docStart: number, here: Line): boolean {
  for (let i = cursor - 1; i >= docStart; i -= 1) {
    const line = lines[i]!;
    if (line.blank) continue;
    if (line.indent >= here.indent) continue;
    return line.opensBlock;
  }
  return false;
}

/**
 * The path to the node that encloses a position at `indent`.
 *
 * Walks up, taking any entry shallower than what it is still looking for. Both YAML sequence
 * styles have to work, and they differ in exactly the way that breaks a naive walk:
 *
 *     containers:          containers:
 *     - name: a              - name: a
 *
 * In the left one the dash is at the SAME indent as the key that owns it. So two thresholds are
 * carried rather than one: after taking a sequence item at indent I the walk must still accept a
 * KEY at I (its owner, compact style) but must not accept another DASH at I (an earlier item of
 * the same sequence, which taking would add a second index for the same level).
 */
function pathTo(
  text: string, lines: readonly Line[], cursor: number, docStart: number, indent: number,
): (string | number)[] {
  const path: (string | number)[] = [];
  let wantKey = indent;
  let wantDash = indent;
  for (let i = cursor - 1; i >= docStart; i -= 1) {
    const line = lines[i]!;
    if (line.blank || isSeparator(text, line)) continue;
    // A key on the dash line sits at the item's content indent, so it is considered first: in
    // `- name: a` with a cursor beneath it, `name` is a sibling and the item is the parent.
    if (line.dash && line.key !== undefined && line.contentIndent < wantKey) {
      path.unshift(line.key);
      wantKey = line.contentIndent;
      wantDash = line.contentIndent;
    }
    if (line.dash && line.indent < wantDash) {
      path.unshift(sequenceIndex(lines, i, docStart));
      wantKey = line.indent + 1;
      wantDash = line.indent;
      continue;
    }
    if (!line.dash && line.key !== undefined && line.indent < wantKey) {
      path.unshift(line.key);
      wantKey = line.indent;
      wantDash = line.indent;
    }
  }
  return path;
}

/**
 * How many sequence items at this indent came before this one, inside the same sequence.
 *
 * Stops at the key that owns the sequence, which in the compact style sits at the dash's OWN
 * indent. Without that stop, two sequences under two sibling keys at the same indent — `volumes:`
 * above `containers:`, the commonest Pod there is — were counted as one, and the first container
 * was reported as the second.
 */
function sequenceIndex(lines: readonly Line[], line: number, docStart: number): number {
  const indent = lines[line]!.indent;
  let index = 0;
  for (let i = line - 1; i >= docStart; i -= 1) {
    const l = lines[i]!;
    if (l.blank) continue;
    if (l.indent < indent) break; // a parent
    if (l.indent === indent && !l.dash && l.key !== undefined) break; // the owning key
    if (l.indent === indent && l.dash) index += 1;
  }
  return index;
}

/** Keys the enclosing node already holds. YAML keys are unique, so these are not offered again. */
function siblingKeys(lines: readonly Line[], cursor: number, docStart: number, indent: number): string[] {
  const out = new Set<string>();
  for (let i = cursor - 1; i >= docStart; i -= 1) {
    const l = lines[i]!;
    if (l.blank) continue;
    if (l.indent > indent) continue; // a child of an earlier sibling
    if (l.indent === indent && l.key !== undefined && !l.dash) { out.add(l.key); continue; }
    // `- name: a` with the cursor beneath it: `name` is the item's first key, and a sibling.
    if (l.dash && l.contentIndent === indent && l.key !== undefined) out.add(l.key);
    break;
  }
  for (let i = cursor + 1; i < lines.length; i += 1) {
    const l = lines[i]!;
    if (l.blank) continue;
    if (l.indent > indent) continue;
    if (l.indent < indent) break;
    if (l.key !== undefined && !l.dash) out.add(l.key);
    else break;
  }
  return [...out];
}

/* ================================================================== completion */

export type Completion = {
  label: string;
  kind: 'key' | 'value';
  /** A short type, shown beside the label. */
  detail: string;
  /** The server's own prose. Rendered as text. */
  documentation: string;
  /** What to put in the document. A key brings its colon; an object key brings nothing after it. */
  insert: string;
  required: boolean;
  /**
   * Where the suggestion came from. `cluster` is a fact about this cluster; `live` is a fact
   * about what is in it right now. `every` is what each Kubernetes object has, on any cluster.
   * Nothing here is ever sourced from a guess, and if something ever is, it must not be able to
   * arrive looking like these.
   */
  source: 'cluster' | 'live' | 'every';
};

export type CompletionAnswer = {
  items: Completion[];
  /** Why the list is what it is, including why it is empty. */
  status: SchemaStatus;
  reason: string;
  /** The span the caller should replace. */
  wordStart: number;
  word: string;
  /** No field starts with the word, so these are all that can go there. */
  instead?: true;
};

/** What every object has, and what is known of one that does not say what it is yet. */
const EVERY_OBJECT: readonly Completion[] = [
  { label: 'apiVersion', detail: 'string · required', insert: 'apiVersion: ', required: true },
  { label: 'kind', detail: 'string · required', insert: 'kind: ', required: true },
  { label: 'metadata', detail: 'object', insert: 'metadata:', required: false },
].map((c) => ({ ...c, kind: 'key', documentation: '', source: 'every' }));

/** A name as an article: for a sentence this app assembles, never for a value. */
const article = (t: string): string => (/^[aeiou]/.test(t) ? `an ${t}` : `a ${t}`);

/** What may go at a position. Filtered by the partial word already typed. */
export function completeAt(
  text: string, offset: number, resolve: Resolve, live: LiveValues = {},
): CompletionAnswer {
  const where = locate(text, offset);
  const empty = (status: SchemaStatus, reason: string): CompletionAnswer =>
    ({ items: [], status, reason, wordStart: where.wordStart, word: where.word });
  // No reason: a comment is not a place where something is missing.
  if (where.where === 'none') return empty('no-kind', '');
  if (text.length > MAX_MANIFEST_BYTES) return empty('no-kind', 'this document is too large to analyse');

  const docs = documentsIn(text);
  const doc = docs[where.docIndex];
  const apiVersion = doc?.apiVersion ?? '';
  const kind = doc?.kind ?? '';

  // The two fields that decide everything else. They are answerable before a schema is, and they
  // are what an empty buffer most needs, so they are handled first.
  const head = headCompletion(where, apiVersion, resolve, live);
  if (head !== undefined) return { ...head, wordStart: where.wordStart, word: where.word };

  if (apiVersion === '' || kind === '') {
    const unsaid = empty('no-kind', 'this document does not say what kind it is yet');
    if (where.where !== 'key' || where.path.length > 0) return unsaid;
    return { ...unsaid, ...keysFor(EVERY_OBJECT.filter((c) => !where.siblings.includes(c.label)), where.word) };
  }
  const answer = resolve(apiVersion, kind);
  if (answer.status !== 'cluster') return empty(answer.status, answer.reason);

  const node = nodeAt(answer.set, answer.schemaName, where.path);
  if (node === undefined) {
    return empty('cluster', `the ${apiVersion} schema for ${kind} describes nothing at ${pathText(where.path)}`);
  }

  if (where.where === 'key') {
    return {
      ...keysFor(keyCompletions(answer.set, node, where.siblings), where.word),
      status: 'cluster',
      reason: `from this cluster's ${apiVersion} schema for ${kind}`,
      wordStart: where.wordStart,
      word: where.word,
    };
  }
  const values = valueCompletions(answer.set, node, live, referenceAt(text, offset, resolve, live));
  return {
    items: filter(values.items, where.word),
    status: 'cluster',
    reason: values.reason ?? `from this cluster's ${apiVersion} schema for ${kind}`,
    wordStart: where.wordStart,
    word: where.word,
  };
}

/**
 * `apiVersion:` and `kind:`, which the schema cannot answer because they are what SELECTS the
 * schema. The group-versions come from the cluster's own `/openapi/v3` index and the kinds from
 * the group-version document, so both are still cluster facts.
 */
function headCompletion(
  where: Location, apiVersion: string, resolve: Resolve, live: LiveValues,
): Omit<CompletionAnswer, 'wordStart' | 'word'> | undefined {
  if (where.where !== 'value' || where.path.length !== 1) return undefined;
  const field = where.path[0];
  if (field === 'apiVersion') {
    const offered = live.apiVersions;
    if (offered === undefined) {
      return { items: [], status: 'no-cluster', reason: 'the group-versions this cluster serves were not read' };
    }
    return {
      items: filter(offered.map((v) => ({
        label: v, kind: 'value' as const, detail: 'group-version', documentation: '',
        insert: v, required: false, source: 'live' as const,
      })), where.word),
      status: 'cluster',
      reason: 'group-versions this cluster serves, from its own /openapi/v3 index',
    };
  }
  if (field !== 'kind') return undefined;
  if (apiVersion === '') {
    return { items: [], status: 'no-kind', reason: 'set apiVersion first: the kinds depend on it' };
  }
  const answer = resolve(apiVersion, '');
  if (answer.status !== 'cluster' && answer.status !== 'unknown-kind') {
    return { items: [], status: answer.status, reason: answer.reason };
  }
  return {
    items: filter(kindsIn(answer.set, apiVersion).map((k) => ({
      label: k, kind: 'value' as const, detail: apiVersion, documentation: '',
      insert: k, required: false, source: 'cluster' as const,
    })), where.word),
    status: 'cluster',
    reason: `kinds this cluster serves in ${apiVersion}`,
  };
}

function keyCompletions(set: SchemaSet, node: SchemaNode, siblings: readonly string[]): Completion[] {
  const have = new Set(siblings);
  return fieldsOf(set, node)
    .filter((f) => !have.has(f.name))
    .map((f) => ({
      label: f.name,
      kind: 'key' as const,
      detail: f.required ? `${f.type || 'object'} · required` : (f.type || 'object'),
      documentation: f.description,
      // An object or array key is more useful with just its colon -- the next line is where its
      // contents go. A scalar one is more useful with the space the value follows.
      insert: f.type === 'object' || f.type === 'array' || f.type === '' ? `${f.name}:` : `${f.name}: `,
      required: f.required,
      source: 'cluster' as const,
    }));
}

function valueCompletions(
  set: SchemaSet, node: SchemaNode, live: LiveValues, reference: LiveReference | undefined,
): { items: Completion[]; reason?: string } {
  const target = deref(set, node);
  const values = node.enum.length > 0 ? node.enum : (target?.enum ?? []);
  if (values.length > 0) {
    // An enum is what the server will ACCEPT, which beats what happens to exist right now.
    return {
      items: values.map((v) => ({
        label: v, kind: 'value' as const, detail: 'one of the values the server accepts',
        documentation: '', insert: v, required: false, source: 'cluster' as const,
      })),
    };
  }
  if (reference === undefined) return { items: [] };
  const live_ = (names: readonly string[], detail: string): Completion[] => names.map((n) => ({
    label: n, kind: 'value' as const, detail, documentation: '', insert: n,
    required: false, source: 'live' as const,
  }));
  // Namespaces come from the page, which has already read them for its own selector: asking the
  // cluster again for a list it is holding would be a read nobody needed.
  if (reference.kind === 'Namespace' && live.namespaces !== undefined) {
    return {
      items: live_(live.namespaces, 'a namespace on this cluster'),
      reason: 'namespaces on this cluster',
    };
  }
  const names = live.objects?.get(reference.kind);
  if (names === undefined) {
    return { items: [], reason: `the ${reference.kind}s on this cluster were not read` };
  }
  return {
    items: live_(names, `a ${reference.kind} on this cluster`),
    reason: names.length === 0
      ? `there is no ${reference.kind} to offer here`
      : `${reference.kind}s on this cluster`,
  };
}

/* ================================================================== the live reference */

/** A kind name as Kubernetes writes one: UpperCamelCase, which is what makes a prefix findable. */
const KIND_NAME = /^[A-Z][A-Za-z0-9]*$/;

/**
 * Which cluster objects the value at `offset` refers to, or `undefined` when nothing says.
 *
 * `undefined` is the common and correct answer: `imagePullSecrets[].name` is a
 * `LocalObjectReference`, which names no kind anywhere, and only means Secret by convention.
 * Guessing from convention is what a hand-written table would do.
 *
 * Nothing is derived until `live.kinds` says what this cluster serves, so a kind this cluster has
 * never heard of cannot be offered however well its name reads.
 */
export function referenceAt(
  text: string, offset: number, resolve: Resolve, live: LiveValues,
): LiveReference | undefined {
  const kinds = new Set(live.kinds ?? []);
  // A caller that handed over namespaces has said this cluster serves Namespaces, which is the one
  // kind the page can answer for without the catalogue — and the tier this one grew out of.
  if (live.namespaces !== undefined) kinds.add('Namespace');
  if (kinds.size === 0) return undefined;
  const site = nameSite(text, offset, resolve);
  if (site === undefined) return undefined;
  const { where, key, set, schemaName, ownKind } = site;

  const parent = where.path.slice(0, -1);
  if (key === 'name') {
    const stated = siblingKind(text, where.docIndex, parent);
    if (stated !== undefined && kinds.has(stated)) return { kind: stated, via: 'sibling-kind' };
  }
  // The field name, before the type name: see `LiveReference.via`.
  if (key.length > 4 && key.endsWith('Name')) {
    const from = capitalise(key.slice(0, -4));
    if (kinds.has(from)) return { kind: from, via: 'field-name' };
  }
  if (key === 'name' || key.endsWith('Name')) {
    const from = kindInTypeName(set, schemaName, parent, kinds, ownKind);
    if (from !== undefined) return { kind: from, via: 'schema-type' };
  }
  const asKind = capitalise(key);
  if (kinds.has(asKind)) return { kind: asKind, via: 'key-name' };
  return undefined;
}

/**
 * Whether this position could name a cluster object at all — **answerable with no cluster facts**.
 *
 * This is the screen that keeps the live tier from making a caller ask the cluster what it serves
 * just to find out that the cursor is on a boolean. `referenceAt` needs the catalogue and cannot
 * run before it; this needs only the schema, which is already fetched, and it is the same code
 * path, so the two cannot drift apart about what a name position is.
 */
export function namesAnObject(text: string, offset: number, resolve: Resolve): boolean {
  return nameSite(text, offset, resolve) !== undefined;
}

/** The part of a reference derivation that needs no cluster facts: a value position holding a name. */
function nameSite(
  text: string, offset: number, resolve: Resolve,
): { where: Location; key: string; set: SchemaSet; schemaName: string; ownKind: string } | undefined {
  if (text.length > MAX_MANIFEST_BYTES) return undefined;
  const where = locate(text, offset);
  if (where.where !== 'value') return undefined;
  const key = where.path[where.path.length - 1];
  if (typeof key !== 'string') return undefined;

  const doc = documentsIn(text)[where.docIndex];
  if (doc === undefined || doc.apiVersion === '' || doc.kind === '') return undefined;
  const answer = resolve(doc.apiVersion, doc.kind);
  if (answer.status !== 'cluster') return undefined;

  // An object name is a string. `stdin: ` and `targetPort: ` are a boolean and an int-or-string,
  // and a list of ServiceAccounts under either would be nonsense wherever it came from.
  const here = nodeAt(answer.set, answer.schemaName, where.path);
  if (here === undefined || !admitsName(answer.set, here)) return undefined;
  return { where, key, set: answer.set, schemaName: answer.schemaName, ownKind: doc.kind };
}

/** Whether a node could hold an object name: a string, or something the server left untyped. */
function admitsName(set: SchemaSet, node: SchemaNode): boolean {
  const target = deref(set, node);
  const declared = node.type !== '' ? node.type : (target?.type ?? '');
  if (declared !== '') return declared === 'string';
  const one = node.oneOf.length > 0 ? node.oneOf : (target?.oneOf ?? []);
  // `oneOf: [integer, string]` is `IntOrString`, which is a port or a port NAME, not an object's.
  return one.length === 0;
}

/**
 * The `kind:` the document itself states beside this position.
 *
 * This is the only derivation that reads a value out of the buffer, and it is checked against the
 * kinds the cluster serves before it is used for anything — so what comes back is a cluster fact
 * that the document selected, not a string the document supplied.
 */
function siblingKind(text: string, docIndex: number, parent: readonly (string | number)[]): string | undefined {
  const docs = parseAllDocuments(text).slice(0, MAX_DOCUMENTS);
  const doc = docs[docIndex];
  if (doc === undefined) return undefined;
  const at: unknown = parent.length === 0 ? doc.contents : doc.getIn(parent as (string | number)[], true);
  if (!isMap(at)) return undefined;
  const value: unknown = at.get('kind', true);
  if (!isScalar(value) || typeof value.value !== 'string') return undefined;
  return KIND_NAME.test(value.value) ? value.value : undefined;
}

/**
 * The Kind named by the schema type at `parent`: `ConfigMapKeySelector` -> `ConfigMap`.
 *
 * The LONGEST prefix that is a kind this cluster serves, so `PersistentVolumeClaimVolumeSource`
 * resolves to `PersistentVolumeClaim` rather than stopping at something shorter. `Subject`,
 * `LocalObjectReference` and `ObjectReference` have no such prefix and answer nothing, which is
 * right: none of them says what it refers to.
 *
 * **A type whose kind prefix is the document's OWN kind is not a reference to anything**, and that
 * one line is what keeps this from being wrong on half the API. `PersistentVolumeClaimSpec` and
 * `ServiceSpec` carry the kind's name by the `<Kind>Spec` convention, not because a field in them
 * refers to one — so inside a PersistentVolumeClaim, `spec.volumeName` would have been answered
 * with a list of PersistentVolumeClaims, and inside a Service, `spec.externalName` with a list of
 * Services. Both answer nothing now, which is what they should: a PersistentVolume is not a kind
 * this can derive from the field, and an external name is a DNS name rather than an object at all.
 */
function kindInTypeName(
  set: SchemaSet, schemaName: string, parent: readonly (string | number)[],
  kinds: ReadonlySet<string>, ownKind: string,
): string | undefined {
  const node = parent.length === 0 ? set.schemas.get(schemaName) : nodeAt(set, schemaName, parent);
  if (node === undefined) return undefined;
  const ref = node.ref ?? deref(set, node)?.ref;
  if (ref === undefined) return undefined;
  const type = ref.slice(ref.lastIndexOf('.') + 1);
  for (let end = type.length; end > 0; end -= 1) {
    const candidate = type.slice(0, end);
    if (!kinds.has(candidate)) continue;
    return candidate === ownKind ? undefined : candidate;
  }
  return undefined;
}

const capitalise = (s: string): string => (s === '' ? '' : s[0]!.toUpperCase() + s.slice(1));

function filter(items: Completion[], word: string): Completion[] {
  const w = word.toLowerCase();
  const hit = w === '' ? items : items.filter((i) => i.label.toLowerCase().startsWith(w));
  return hit.slice(0, MAX_COMPLETIONS);
}

/** The fields that start with the word. With none, all of them: a word that fits nowhere is a question. */
function keysFor(all: Completion[], word: string): Pick<CompletionAnswer, 'items' | 'instead'> {
  const items = filter(all, word);
  return items.length > 0 || all.length === 0 ? { items } : { items: filter(all, ''), instead: true };
}

/* ================================================================== hover */

/** What a position means, for the third caller of the one position-to-schema mapping. */
export type Hover = {
  /** The dotted path, as a diagnostic spells one. */
  path: string;
  /** The server's own prose. TEXT: a caller that renders markup has to escape it first. */
  documentation: string;
  /** `string`, `object`, `integer or string`… or `''` when nothing could say. */
  type: string;
  required: boolean;
  /** The values the server will accept, when it says. From the schema, so safe to show. */
  enum: readonly string[];
  /** The span this is about, so an editor can underline exactly the word. */
  start: number;
  end: number;
  status: SchemaStatus;
  /** Why there is nothing to say, when there is nothing. */
  reason: string;
};

/** A word as a YAML key or an unquoted scalar is spelled. The same shape `locate` matches. */
const WORD_CHAR = /[A-Za-z0-9_.\-/]/;

/**
 * What the position at `offset` means, or `undefined` when it means nothing this can describe.
 *
 * Hover was "a provider registration away" and that was true: `nodeAt` is the mapping and this
 * only has to find the word and ask it. The one thing it must do that completion does not is read
 * the word FORWARDS as well as back — a cursor hovering the middle of `restartPolicy` would
 * otherwise ask the schema about `rest`, and get a confident nothing.
 */
export function hoverAt(text: string, offset: number, resolve: Resolve): Hover | undefined {
  if (text.length > MAX_MANIFEST_BYTES) return undefined;
  const at = Math.max(0, Math.min(offset, text.length));
  let end = at;
  while (end < text.length && WORD_CHAR.test(text[end] ?? '')) end += 1;
  const where = locate(text, end);
  if (where.where === 'none') return undefined;
  // `locate` has read the word backwards from `end`, so the two together are the whole word.
  const start = where.wordStart;
  if (end <= start) return undefined;

  // A value position's path already ends with the key being valued; a key position's does not.
  const path = where.where === 'key' ? [...where.path, where.word] : [...where.path];
  const head = (status: SchemaStatus, reason: string): Hover =>
    ({ path: pathText(path), documentation: '', type: '', required: false, enum: NO_VALUES, start, end, status, reason });

  const docs = documentsIn(text);
  const doc = docs[where.docIndex];
  const apiVersion = doc?.apiVersion ?? '';
  const kind = doc?.kind ?? '';
  if (apiVersion === '' || kind === '') {
    return head('no-kind', 'this document does not say what kind it is yet');
  }
  const answer = resolve(apiVersion, kind);
  if (answer.status !== 'cluster') return head(answer.status, answer.reason);

  const node = nodeAt(answer.set, answer.schemaName, path);
  if (node === undefined) {
    return head('cluster', `the ${apiVersion} schema for ${kind} describes nothing at ${pathText(path)}`);
  }
  const target = deref(answer.set, node);
  const parent = path.length === 0 ? undefined : nodeAt(answer.set, answer.schemaName, path.slice(0, -1));
  const owner = parent === undefined ? undefined : deref(answer.set, parent);
  const last = path[path.length - 1];
  return {
    path: pathText(path),
    // The WRAPPER's prose is the field's; the referenced type's describes the type, which is a
    // different sentence. `fieldsOf` settled which one a reader wants and this agrees with it.
    documentation: node.description !== '' ? node.description : (target?.description ?? ''),
    type: typeName(node, target),
    required: typeof last === 'string' && owner !== undefined && owner.required.includes(last),
    enum: node.enum.length > 0 ? node.enum : (target?.enum ?? NO_VALUES),
    start,
    end,
    status: 'cluster',
    reason: `from this cluster's ${apiVersion} schema for ${kind}`,
  };
}

const NO_VALUES: readonly string[] = Object.freeze([]);

/* ================================================================== validation */

export type DocumentReport = {
  start: number;
  end: number;
  apiVersion: string;
  kind: string;
  /** `metadata.name` and `metadata.namespace`, or `''`: what a saved copy of it is called. */
  name: string;
  namespace: string;
  status: SchemaStatus;
  /** Why the status is what it is, in this app's words. */
  reason: string;
};

export type ValidationAnswer = {
  documents: DocumentReport[];
  diagnostics: Diagnostic[];
  /** More was wrong than is reported. Said out loud rather than absorbed. */
  truncated: boolean;
};

const pathText = (path: readonly (string | number)[]): string =>
  path.reduce<string>((acc, s) => (typeof s === 'number' ? `${acc}[${String(s)}]` : acc === '' ? s : `${acc}.${s}`), '');

/** What a YAML node is, in the words a message uses. */
function actualType(node: unknown): string {
  if (isMap(node)) return 'object';
  if (isSeq(node)) return 'array';
  if (!isScalar(node)) return '';
  const v = node.value;
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number') return 'number';
  if (typeof v === 'bigint') return 'number';
  if (typeof v === 'string') return 'string';
  return '';
}

/** Whether a node's declared type admits what is actually there. */
function typeAdmits(expected: SchemaNode, target: SchemaNode | undefined, actual: string): boolean {
  const declared = expected.type !== '' ? [expected.type] : (target?.type !== undefined && target.type !== '' ? [target.type] : []);
  const allowed = declared.length > 0
    ? declared
    : (expected.oneOf.length > 0 ? expected.oneOf : (target?.oneOf ?? []));
  if (allowed.length === 0) return true; // the server stated no type; neither does this
  if (allowed.includes(actual)) return true;
  // `integer` is a number with nothing after the point, and YAML has one number type.
  if (actual === 'number' && allowed.includes('integer')) return true;
  if (actual === 'integer' && allowed.includes('number')) return true;
  return false;
}

/**
 * A node's range, clamped, with trailing whitespace dropped.
 *
 * A YAML node's value range runs to the start of whatever comes next, so a block's last line
 * carries its own newline and a map's range carries the blank lines after it. A marker built from
 * that underlines a line with nothing wrong on it, which is why the end is walked back here
 * rather than at each of the seven call sites.
 */
function rangeOf(text: string, node: unknown): [number, number] {
  const range = (node as { range?: [number, number, number] } | undefined)?.range;
  if (range === undefined) return [0, 0];
  const [start, end] = clampRange(text, range[0], range[1]);
  let last = end;
  while (last > start && /\s/.test(text[last - 1] ?? '')) last -= 1;
  return [start, last];
}

/**
 * Check one manifest against the schemas a caller resolved.
 *
 * With no schema the parse errors still come out and nothing else does — which is what makes this
 * work with no cluster, and what keeps it from reporting four hundred unknown fields the moment a
 * cluster goes away.
 */
export function validate(text: string, resolve: Resolve, live: LiveValues = {}): ValidationAnswer {
  void live;
  const no = tooLarge(text, 'checked');
  if (no !== undefined) {
    return {
      documents: [],
      diagnostics: [{
        severity: 'warning', start: 0, end: Math.min(1, text.length), path: '',
        message: no,
      }],
      truncated: true,
    };
  }
  const parsed = parseAllDocuments(text, IN_WORDS).slice(0, MAX_DOCUMENTS);
  const documents: DocumentReport[] = [];
  const diagnostics: Diagnostic[] = [];
  let truncated = false;

  const add = (d: Diagnostic): void => {
    if (diagnostics.length >= MAX_DIAGNOSTICS) { truncated = true; return; }
    diagnostics.push(d);
  };

  for (const doc of parsed) {
    const start = doc.range?.[0] ?? 0;
    const end = doc.range?.[2] ?? text.length;
    for (const e of doc.errors) add(fromYaml(text, e, 'error'));
    for (const w of doc.warnings) add(fromYaml(text, w, 'warning'));

    const apiVersion = topScalar(doc, 'apiVersion');
    const kind = topScalar(doc, 'kind');
    const about = { start, end, apiVersion, kind, name: metaScalar(doc, 'name'), namespace: metaScalar(doc, 'namespace') };
    if (apiVersion === '' || kind === '') {
      // Nothing in it, such as after a last `---`: there is no document to say anything about.
      const { contents } = doc;
      if (contents === null || (isScalar(contents) && contents.value === null) || (isMap(contents) && contents.items.length === 0)) continue;
      // Not an error: a half-written document has no kind yet, and refusing to look at it is
      // different from saying it is wrong.
      const missing = apiVersion === '' && kind === '' ? 'apiVersion and kind'
        : apiVersion === '' ? 'apiVersion' : 'kind';
      add({
        severity: 'warning', ...span(text, start, end), path: '',
        message: `this document sets no ${missing}, so nothing can say what its fields should be`,
      });
      documents.push({ ...about, status: 'no-kind', reason: `no ${missing}` });
      continue;
    }

    const answer = resolve(apiVersion, kind);
    if (answer.status !== 'cluster') {
      documents.push({ ...about, status: answer.status, reason: answer.reason });
      continue;
    }
    documents.push({
      ...about, status: 'cluster',
      reason: `checked against this cluster's ${apiVersion} schema for ${kind}`,
    });
    const root = answer.set.schemas.get(answer.schemaName);
    if (root === undefined) continue;
    check(
      { text, set: answer.set, label: `${apiVersion} schema for ${kind}`, add },
      doc.contents, [], root, 0,
    );
  }
  return { documents, diagnostics, truncated };
}

const span = (text: string, from: number, to: number): { start: number; end: number } => {
  const [start, end] = clampRange(text, from, to);
  return { start, end };
};

/** What stays the same for the whole walk, so the recursive call carries only what changes. */
interface Walk {
  text: string;
  set: SchemaSet;
  /** How a message names the schema: `the v1 schema for Pod describes no field ...`. */
  label: string;
  add: (d: Diagnostic) => void;
}

/**
 * Walk one node against one schema node.
 *
 * `expected` is the FIELD's node, which may be a wrapper around a `$ref`; `target` is what it
 * refers to. Both matter: the wrapper carries the enum and the description, the target carries
 * the properties and the required list.
 *
 * `at` is where a diagnostic about the node ITSELF should point, which is not always the node: a
 * field that is MISSING has no position of its own, and the key that names the block it is
 * missing from is both shorter and more use than the block. It is undefined for a document's root
 * and for an item in a sequence, neither of which has a key, and then the node's own span is it.
 */
function check(
  w: Walk,
  node: Node | null,
  path: (string | number)[],
  expected: SchemaNode,
  depth: number,
  at?: [number, number],
): void {
  const { text, set, label, add } = w;
  if (node === null || depth > 64) return;
  if (expected.preserveUnknown) return;
  const target = deref(set, expected);
  if (target === undefined) return;
  if (target.preserveUnknown) return;

  const actual = actualType(node);
  if (actual === '') return; // an alias or a node shape this does not model

  if (isScalar(node)) {
    if (node.value === null) return; // YAML's way of spelling absent
    if (!typeAdmits(expected, target, actual)) {
      add({
        severity: 'error', ...span(text, ...rangeOf(text, node)), path: pathText(path),
        message: `${pathText(path)} is ${article(typeName(expected, target))} in the ${label}, and this is ${article(actual)}`,
      });
      return;
    }
    const values = expected.enum.length > 0 ? expected.enum : target.enum;
    if (values.length > 0 && typeof node.value === 'string' && !values.includes(node.value)) {
      // The allowed values come from the SCHEMA, so naming them quotes nothing from the buffer.
      add({
        severity: 'error', ...span(text, ...rangeOf(text, node)), path: pathText(path),
        message: `${pathText(path)} must be one of ${values.join(', ')}`,
      });
    }
    return;
  }

  if (isSeq(node)) {
    if (!typeAdmits(expected, target, 'array')) {
      add({
        severity: 'error', ...span(text, ...rangeOf(text, node)), path: pathText(path),
        message: `${pathText(path)} is ${article(typeName(expected, target))} in the ${label}, and this is an array`,
      });
      return;
    }
    const items = target.items;
    if (items === undefined) return;
    node.items.forEach((item, i) => {
      check(w, item as Node | null, [...path, i], items, depth + 1);
    });
    return;
  }

  if (!isMap(node)) return;
  if (!typeAdmits(expected, target, 'object')) {
    add({
      severity: 'error', ...span(text, ...rangeOf(text, node)), path: pathText(path),
      message: `${pathText(path)} is ${article(typeName(expected, target))} in the ${label}, and this is an object`,
    });
    return;
  }

  const present = new Set<string>();
  for (const pair of node.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string') continue;
    present.add(pair.key.value);
  }
  for (const want of target.required) {
    if (present.has(want)) continue;
    add({
      severity: 'error', ...span(text, ...(at ?? rangeOf(text, node))), path: pathText(path),
      message: `${pathText(path) === '' ? 'this document' : pathText(path)} requires ${want}, which is not set`,
    });
  }
  const anyKey = acceptsAnyKey(set, target);
  for (const pair of node.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string') continue;
    const name = pair.key.value;
    const child = target.properties.get(name) ?? target.additionalProperties;
    if (child === undefined) {
      if (anyKey) continue;
      const where = [...path, name];
      add({
        severity: 'error', ...span(text, ...rangeOf(text, pair.key)), path: pathText(where),
        message: `the ${label} describes no field ${pathText(where)}`,
      });
      continue;
    }
    check(w, pair.value as Node | null, [...path, name], child, depth + 1,
      rangeOf(text, pair.key));
  }
}

/** The type a message names. The wrapper's, or the type it refers to. */
function typeName(expected: SchemaNode, target: SchemaNode | undefined): string {
  if (expected.type !== '') return expected.type;
  if (target?.type !== undefined && target.type !== '') return target.type;
  const one = expected.oneOf.length > 0 ? expected.oneOf : (target?.oneOf ?? []);
  return one.length > 0 ? one.join(' or ') : 'untyped';
}
