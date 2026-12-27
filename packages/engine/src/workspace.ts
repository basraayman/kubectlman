/**
 * The user's saved work on disk: collections and environments, as files they can read, diff and
 * commit.
 *
 * ## Why YAML, one file per collection
 *
 * A collection holds manifests, and a manifest is YAML. Put one inside JSON and every line break
 * becomes `\n` in a single enormous string: unreadable in an editor and undiffable in git, which
 * are the two things this feature is for. In YAML the manifest is a literal block scalar and stays
 * line-for-line what it was. One file per collection rather than one per request because the
 * collection is the unit a person shares, commits and reviews, so it should be the unit a diff is
 * about.
 *
 * ## What this module will not do
 *
 *   1. **No run output, ever.** Receipts live in `runs/` under the data directory with their own
 *      `.gitignore`; a collection is meant to be shared and a receipt carries cluster output.
 *      Nothing here imports `store.ts` and nothing here takes a `Receipt`. The link between them
 *      runs the other way: a stored run names the collection it came from (see `RunOrigin`).
 *   2. **No credentials, and no field this module did not ask for.** Every document is copied
 *      field by field out of what was parsed. A hand-edited file that grew a `users:` block, an
 *      `exec:` entry or a `token:` does not round-trip through a save: the fields are simply not
 *      read. Nothing here ever reads a kubeconfig. `importCollection` is where that matters most,
 *      because it is the one path that takes a document nobody here wrote, and it says when it
 *      had to rewrite the file to keep this true.
 *   3. **No path from a file.** A collection a user downloaded can name `../../.ssh/id_rsa`. The
 *      only strings that ever become a filename are ids, which `isWorkspaceId` admits, and a
 *      folder is a LABEL that is rendered rather than walked.
 *   4. **No truncation in place.** A replace is a temp file in the same directory and a rename, so
 *      a crash leaves the old file or the new one. A create is `O_EXCL`, which cannot overwrite
 *      anything and has no previous version to lose.
 *
 * ## Two writers
 *
 * Every write is compare-and-set on `rev`, the hash of the bytes the caller last read. A stale
 * `rev` is refused with `conflict` rather than overwriting, so an edit made in a text editor while
 * the page held an older copy is not lost. Writes to one file from inside this process are
 * serialised, so two saves cannot interleave. Against an editor outside the process the read and
 * the rename are not one atomic step; the window is the few milliseconds between them, and a
 * refusal needs only one of the two writers to have read first.
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { isVariableName, MAX_VALUE_LENGTH } from './command.js';
import { isRecord } from './json.js';
import { parseTests, type Test } from './tests.js';

/* ------------------------------------------------------------------ the model */

/** Where an item came from, as `POST /v1/targets/:id/ingest` recorded it. */
export type Source = {
  targetId: string;
  context: string;
  server: string;
  namespace: string;
  /** When the objects were PULLED, which is not when the file was saved. */
  at: string;
};

/** A command, with `{{variables}}` still in it. */
export type RequestItem = {
  type: 'request';
  id: string;
  name: string;
  /** A `/`-separated label, not a directory. Empty means the top of the collection. */
  folder: string;
  text: string;
  /** What has to be true of its result. Absent when there is nothing to check. */
  tests?: Test[];
};

/**
 * One manifest, in the shape ingest produced it.
 *
 * `text` is the UN-FORMATTED form. Formatting is a review property rather than a preference: a
 * real change that hides inside a reindent is one that gets waved through, so the text stored is
 * the text that was pulled and `reformatted` says whether that is still true.
 *
 * `groups` is deliberately absent. It is what `enhance` found could still be changed, derived from
 * this text and this cluster's schema, so storing it would store an answer that goes stale the
 * first time anybody edits the manifest. The editor recomputes it.
 */
export type ManifestItem = {
  type: 'manifest';
  /**
   * The ingest id: `apiVersion/kind/namespace/name`, carrying no `uid` and no `resourceVersion`,
   * so re-ingesting the same object is the same item rather than a second one.
   */
  id: string;
  name: string;
  folder: string;
  apiVersion: string;
  kind: string;
  /** Empty for a cluster-scoped object, which is how the rest of this engine spells "none". */
  namespace: string;
  /** Which transforms ran on the way in. */
  applied: string[];
  reformatted: boolean;
  notes: string[];
  text: string;
};

export type Item = RequestItem | ManifestItem;

export type Collection = {
  schema: 1;
  name: string;
  items: Item[];
  /**
   * Present on a collection that came out of a cluster. Not optional for ingest: a manifest with
   * no provenance is a file somebody will apply to the wrong cluster.
   */
  source?: Source;
};

export type Environment = {
  schema: 1;
  name: string;
  values: Record<string, string>;
};

/** A document on disk: what it is, and the revision a write has to name. */
export type StoredCollection = { id: string; rev: string; collection: Collection };
export type StoredEnvironment = { id: string; rev: string; environment: Environment };

/** Enough to draw the rail without reading every manifest into the answer. */
export type CollectionSummary = {
  id: string;
  rev: string;
  name: string;
  requests: number;
  manifests: number;
  folders: string[];
  source?: Source;
};

/** A file in the folder that is not in the list, and what is wrong with it. */
export type Unreadable = { file: string; kind: WorkspaceErrorKind; reason: string };

/** Enough to fill the environment picker. Variable NAMES; never the values. */
export type EnvironmentSummary = { id: string; rev: string; name: string; variables: string[] };

/* ------------------------------------------------------------------ limits */

export const COLLECTION_FILE_SUFFIX = '.yaml';

/**
 * How large one collection file may be. An ingest becomes one, and custom resource definitions are
 * big: everything on a new GKE cluster is 405 objects and 4.4 MB. Reading or writing that takes 30 ms.
 * The HTTP routes that carry one set their own body limit above this, because JSON escaping of a
 * manifest's newlines nearly doubles it on the wire.
 */
export const MAX_COLLECTION_BYTES = 16 * 1024 * 1024;
export const MAX_ENVIRONMENT_BYTES = 64 * 1024;
/** Also the most one ingest brings: see `MAX_INGEST_CEILING`. */
export const MAX_ITEMS = 2000;
/**
 * How many collections one listing reads: the ceiling on a page, not on the directory.
 *
 * A listing has to PARSE each file to say its name and what is in it, so the cost of a listing is
 * the bytes of every file it reads and the rail asks for one after every save. That is why the
 * page is taken HERE and not in whatever draws the result: paging a sidebar out of a listing that
 * has already read a thousand files saves nothing. A caller asking for more than this gets this
 * many and is told the limit that was applied, along with how many files the directory holds.
 */
export const MAX_COLLECTIONS = 200;
/** One page, when a caller names no size. Fills a sidebar twice over and parses 50 files. */
export const DEFAULT_PAGE = 50;
export const MAX_VARIABLES = 200;
const MAX_NAME_LENGTH = 120;
const MAX_FOLDER_LENGTH = 200;
const MAX_FOLDER_DEPTH = 4;

/* ------------------------------------------------------------------ errors */

/** `invalid` is one of this app's own that has something wrong with it, and `foreign` never was one. */
export type WorkspaceErrorKind = 'bad-id' | 'not-found' | 'invalid' | 'foreign' | 'too-large' | 'conflict' | 'no-folder';

/**
 * Carries a `kind` so a route maps it to a status without reading its message. The message is for
 * a person and may name a file; the kind is the contract. An assistant gets the message as well, so
 * the `folder` that is gone is not in there: its path usually has the name of a user in it.
 */
export class WorkspaceError extends Error {
  constructor(readonly kind: WorkspaceErrorKind, message: string, readonly folder?: string) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

/* ------------------------------------------------------------------ names */

/**
 * The Win32 device names, which are devices whatever extension follows them: `nul.yaml` is the
 * null device and not a file, so a collection written to it is accepted and then gone.
 *
 * Refused on every platform rather than only on Windows. A collection directory is the one here
 * meant to be committed and sent to somebody, so an id that is a file on this machine and a
 * device on theirs is not an id at all. `createDoc` can never produce one, because every id it
 * makes carries a `-nonce` suffix; the import path can, because the id comes from a filename
 * somebody else chose.
 */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * Whether this string may become a filename in the workspace directory.
 *
 * Written as five explicit refusals rather than one regex because `$` in a JavaScript regex also
 * matches before a trailing newline, so `/^[A-Za-z0-9._-]+$/` accepts `prod\n` — and the trailing
 * byte would then be part of a real filename. The first rule below admits a character set with no
 * separator, no drive letter, no NUL and no newline in it at all; the third keeps a leading dot
 * out, so no id can name a hidden file; the fourth keeps `..` out of a name that passed the rest;
 * the fifth keeps a Win32 device out.
 */
export function isWorkspaceId(id: string): boolean {
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) return false;
  if (/[^A-Za-z0-9._-]/.test(id)) return false;
  if (!/^[A-Za-z0-9]/.test(id)) return false;
  if (DEVICE_NAME.test(id)) return false;
  return !id.includes('..');
}

/**
 * Whether this string may be an item's id.
 *
 * Looser than `isWorkspaceId` because an ingest id is `apiVersion/kind/namespace/name` and has to
 * stay exactly that to keep a re-ingest from producing a second copy. It never becomes a path: it
 * is a key in a file and a filter on run history. Control characters and `..` are refused anyway,
 * so that nothing downstream has to think about either.
 */
export function isItemId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 256
    && !/[\u0000-\u001f\u007f\\]/.test(id) && !id.includes('..')
    && !id.startsWith('.') && !id.startsWith('/');
}

/** A filename stem from a display name. Always a legal id, whatever the name was. */
export function slugFor(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
    .replace(/-+$/, '');
  return slug === '' ? 'collection' : slug;
}

/** A fresh item id: no time in it, nothing a user typed, and never a path. */
export function newItemId(): string {
  return `item-${randomBytes(6).toString('hex')}`;
}

const isText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v);

/**
 * Whether a folder label is one this app will render. It is never walked, joined or resolved, but
 * `..` and a leading separator are refused all the same: the cheapest moment to stop a value
 * looking like a path is before anything downstream has to remember that it is not one.
 */
export function isFolderLabel(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  if (v === '') return true;
  if (v.length > MAX_FOLDER_LENGTH || v.includes('\\')) return false;
  const parts = v.split('/');
  if (parts.length > MAX_FOLDER_DEPTH) return false;
  return parts.every((p) => p !== '' && p !== '.' && p !== '..' && isText(p, 64) && !p.includes('/'));
}

/* ------------------------------------------------------------------ parsing */

type Parsed<T> = { value: T } | { error: string };

function parseItem(raw: unknown, index: number): Parsed<Item> {
  const at = `item ${String(index + 1)}`;
  if (!isRecord(raw)) return { error: `${at} is not a mapping` };
  const type = raw.type ?? 'request';
  if (type !== 'request' && type !== 'manifest') {
    return { error: `${at} has type ${JSON.stringify(raw.type)}; it must be request or manifest` };
  }
  if (raw.id !== undefined && !isItemId(raw.id)) return { error: `${at} has an id this app will not store` };
  if (!isText(raw.name, MAX_NAME_LENGTH)) return { error: `${at} needs a name` };
  if (!isFolderLabel(raw.folder ?? '')) return { error: `${at} has a folder that is not a label` };
  if (typeof raw.text !== 'string' || raw.text.trim() === '') return { error: `${at} has no text` };
  const common = {
    id: isItemId(raw.id) ? raw.id : newItemId(),
    name: raw.name,
    folder: (raw.folder ?? '') as string,
    text: raw.text,
  };
  if (type === 'request') {
    const tests = parseTests(raw.tests);
    if ('error' in tests) return { error: `${at}: ${tests.error}` };
    return { value: { type: 'request', ...common, ...(tests.value.length > 0 && { tests: tests.value }) } };
  }
  if (typeof raw.apiVersion !== 'string' || raw.apiVersion === '') return { error: `${at} needs an apiVersion` };
  if (typeof raw.kind !== 'string' || raw.kind === '') return { error: `${at} needs a kind` };
  const namespace = raw.namespace ?? '';
  if (typeof namespace !== 'string') return { error: `${at} has a namespace that is not a string` };
  const strings = (v: unknown, field: string): Parsed<string[]> => {
    if (v === undefined) return { value: [] };
    if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) {
      return { error: `${at}: ${field} must be a list of strings` };
    }
    return { value: v.slice(0, 50) as string[] };
  };
  const applied = strings(raw.applied, 'applied');
  if ('error' in applied) return applied;
  const notes = strings(raw.notes, 'notes');
  if ('error' in notes) return notes;
  return {
    value: {
      type: 'manifest',
      ...common,
      apiVersion: raw.apiVersion,
      kind: raw.kind,
      namespace,
      applied: applied.value,
      reformatted: raw.reformatted === true,
      notes: notes.value,
    },
  };
}

function parseSource(raw: unknown): Parsed<Source | undefined> {
  if (raw === undefined) return { value: undefined };
  if (!isRecord(raw)) return { error: 'source is not a mapping' };
  const fields = ['targetId', 'context', 'server', 'namespace', 'at'] as const;
  const out: Record<string, string> = {};
  for (const f of fields) {
    const v = raw[f];
    // `namespace` is empty for a cluster-scoped ingest, so emptiness is allowed and absence is not.
    if (typeof v !== 'string' || v.length > 512) return { error: `source.${f} must be a string` };
    out[f] = v;
  }
  return { value: out as unknown as Source };
}

/**
 * Validate a whole collection, field by field.
 *
 * An unknown schema is REFUSED rather than read as "no collection yet", which is the opposite of
 * how `prefs.ts` treats its file and deliberately so: preferences are a convenience and a
 * collection is the user's work, so the failure to avoid is not an unopenable workbench but a save
 * that drops half of what a newer version wrote.
 */
export function parseCollection(raw: unknown): Parsed<Collection> {
  if (!isRecord(raw)) return { error: 'a collection file must hold a mapping' };
  if (raw.schema !== 1 && raw.schema !== 2) {
    return { error: `this file says schema ${JSON.stringify(raw.schema)}; this version reads schemas 1 and 2` };
  }
  if (!isText(raw.name, MAX_NAME_LENGTH)) return { error: 'a collection needs a name' };
  const items = raw.items ?? [];
  if (!Array.isArray(items)) return { error: 'items must be a list' };
  if (items.length > MAX_ITEMS) {
    return { error: `a collection holds up to ${String(MAX_ITEMS)} items; this one has ${String(items.length)}` };
  }
  const out: Item[] = [];
  const seen = new Set<string>();
  for (const [i, raw_] of items.entries()) {
    const item = parseItem(raw_, i);
    if ('error' in item) return item;
    // A duplicate id would make "the runs of this request" ambiguous, and re-ingest relies on the
    // id being one object. The later one is renamed rather than the file being refused.
    if (seen.has(item.value.id)) item.value.id = newItemId();
    seen.add(item.value.id);
    out.push(item.value);
  }
  const source = parseSource(raw.source);
  if ('error' in source) return source;
  return {
    value: {
      schema: 1,
      name: raw.name,
      items: out,
      ...(source.value !== undefined && { source: source.value }),
    },
  };
}

export function parseEnvironment(raw: unknown): Parsed<Environment> {
  if (!isRecord(raw)) return { error: 'an environment file must hold a mapping' };
  if (raw.schema !== 1) {
    return { error: `this file says schema ${JSON.stringify(raw.schema)}; this version reads schema 1` };
  }
  if (!isText(raw.name, MAX_NAME_LENGTH)) return { error: 'an environment needs a name' };
  const values = raw.values ?? {};
  if (!isRecord(values)) return { error: 'values must be a mapping of variable names to strings' };
  const entries = Object.entries(values);
  if (entries.length > MAX_VARIABLES) {
    return { error: `an environment holds up to ${String(MAX_VARIABLES)} variables` };
  }
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of entries) {
    if (!isVariableName(name)) {
      return { error: `${JSON.stringify(name)} is not a name a {{variable}} could use` };
    }
    if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) {
      return { error: `the value of ${name} must be a string of at most ${String(MAX_VALUE_LENGTH)} characters` };
    }
    out[name] = value;
  }
  return { value: { schema: 1, name: raw.name, values: { ...out } } };
}

/* ------------------------------------------------------------------ rendering */

const COLLECTION_HEADER = '# A kubectlman collection. One file, meant to be read and committed.\n';
const ENVIRONMENT_HEADER = '# A kubectlman environment: variable values for {{...}} in a request.\n'
  + '# Plain text, and not a secret store. See README.md.\n';

/**
 * The YAML a collection is written as.
 *
 * `lineWidth: 0` turns folding off, for the reason `enhance` does the same: rewrapping a
 * ConfigMap's embedded config at 80 columns produces a different file. `text` is written last in
 * each item so the block scalar sits at the end of what it belongs to, which is what makes the
 * diff of an edited manifest readable.
 *
 * Saving REWRITES the file. A comment somebody added by hand does not survive that, which is the
 * price of not keeping a YAML AST around for the lifetime of an edit; README.md says so.
 */
export function renderCollection(c: Collection): string {
  const doc = {
    // 2 is 1 with tests in it. A version that does not know them would drop them on its next save,
    // and refuses a 2 instead.
    schema: c.items.some((item) => item.type === 'request' && item.tests?.length) ? 2 : 1,
    name: c.name,
    ...(c.source !== undefined && { source: c.source }),
    items: c.items.map((item) => ({
      type: item.type,
      id: item.id,
      name: item.name,
      ...(item.folder !== '' && { folder: item.folder }),
      ...(item.type === 'manifest' && {
        apiVersion: item.apiVersion,
        kind: item.kind,
        ...(item.namespace !== '' && { namespace: item.namespace }),
        ...(item.applied.length > 0 && { applied: item.applied }),
        ...(item.reformatted && { reformatted: true }),
        ...(item.notes.length > 0 && { notes: item.notes }),
      }),
      ...(item.type === 'request' && item.tests?.length && { tests: item.tests }),
      text: item.text,
    })),
  };
  return COLLECTION_HEADER + stringifyYaml(doc, { indent: 2, indentSeq: false, lineWidth: 0 });
}

export function renderEnvironment(e: Environment): string {
  return ENVIRONMENT_HEADER
    + stringifyYaml({ schema: 1, name: e.name, values: e.values }, { indent: 2, lineWidth: 0 });
}

/* ------------------------------------------------------------------ the files */

/** The revision of some bytes: what a write has to name to prove it read the current file. */
const revOf = (bytes: string): string => createHash('sha256').update(bytes).digest('hex').slice(0, 16);

/**
 * Writes to one file, one at a time.
 *
 * Keyed by the file's path, so two collections save in parallel and two saves of ONE collection do
 * not interleave their read-compare-write. Entries are dropped as they settle, so the map holds
 * only what is in flight.
 */
const inFlight = new Map<string, Promise<unknown>>();

function serialise<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const previous = inFlight.get(file) ?? Promise.resolve();
  // `then(fn, fn)`: a write that failed must not stop the next one from being attempted.
  const mine = previous.then(fn, fn);
  // What goes in the map never rejects, so a refused write cannot become an unhandled rejection
  // in whoever queues behind it. The key is dropped once nothing is waiting on it.
  const settled = mine.then(() => undefined, () => undefined);
  inFlight.set(file, settled);
  void settled.then(() => {
    if (inFlight.get(file) === settled) inFlight.delete(file);
  });
  return mine;
}

/**
 * Make the directory if there is none, for this user only, and say who may read a new file in it.
 *
 * One for collections can be a folder of somebody's own. Then it keeps its permissions, and whoever
 * can read the folder can read a new file in it, as with any other program that saves one there. What
 * is in an environment is nobody else's business, whatever the folder says.
 *
 * No `.gitignore` here, unlike `runs/`. That difference is the design: run history carries
 * cluster output and is gitignored so it cannot be committed by accident, and a collection is
 * made to be committed. Nothing in this directory is written for any other reason.
 */
async function ensureDir(dir: string, { shared }: { shared: boolean }): Promise<number> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (shared) return (await fs.stat(dir)).mode & 0o666;
  await fs.chmod(dir, 0o700).catch(() => undefined);
  return 0o600;
}

function fileFor(dir: string, id: string, suffix: string): string {
  if (!isWorkspaceId(id)) {
    throw new WorkspaceError('bad-id', `${JSON.stringify(id)} is not an id this app will open`);
  }
  return path.join(dir, id + suffix);
}

/** Read one document's bytes, refusing a file too large to hold in memory rather than reading it. */
async function readBytes(file: string, max: number): Promise<string> {
  const stat = await fs.stat(file).catch((e: NodeJS.ErrnoException) => {
    throw e.code === 'ENOENT' ? new WorkspaceError('not-found', 'no such file') : e;
  });
  // A repository can have a link in it to anything on this machine, and some of that never ends.
  if (!stat.isFile()) throw new WorkspaceError('foreign', 'this is not a file');
  if (stat.size > max) {
    throw new WorkspaceError('too-large', `this file is ${String(stat.size)} bytes; the limit is ${String(max)}`);
  }
  return fs.readFile(file, 'utf8');
}

/**
 * Replace a file: temp beside it, then rename. Never truncates the file that is already there. Whoever
 * could read a shared one still can.
 */
async function replace(file: string, data: string, { shared }: { shared: boolean }): Promise<void> {
  const tmp = `${file}.${randomBytes(3).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, data, { mode: 0o600 });
    if (shared) await fs.chmod(tmp, (await fs.stat(file)).mode & 0o777);
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

type Codec<T> = {
  what: string;
  suffix: string;
  max: number;
  /** Whether others can read it when they can read the folder it is in. */
  shared: boolean;
  parse: (raw: unknown) => Parsed<T>;
  render: (value: T) => string;
};

const COLLECTION: Codec<Collection> = {
  what: 'a collection',
  suffix: COLLECTION_FILE_SUFFIX,
  max: MAX_COLLECTION_BYTES,
  shared: true,
  parse: parseCollection,
  render: renderCollection,
};

const ENVIRONMENT: Codec<Environment> = {
  what: 'an environment',
  suffix: COLLECTION_FILE_SUFFIX,
  max: MAX_ENVIRONMENT_BYTES,
  shared: false,
  parse: parseEnvironment,
  render: renderEnvironment,
};

/** What the text of a file says, or what is wrong with it. */
function parseDoc<T>(bytes: string, codec: Codec<T>): T {
  let doc: unknown;
  let ours: boolean;
  let broken: string | undefined;
  try {
    doc = parseYaml(bytes);
    ours = isRecord(doc) && doc.schema !== undefined;
  } catch {
    // Never the parser's own message: a YAML error carries a code frame of the source, which for
    // a file a user hand-edited is their own content quoted back at them in an error log.
    broken = /^<{7} /m.test(bytes) ? 'git left a merge conflict in it, between <<<<<<< and >>>>>>>' : 'this file is not YAML this app can read';
    // A manifest can have a `schema` too, but further in.
    ours = /^schema\s*:/m.test(bytes);
  }
  if (!ours) throw new WorkspaceError('foreign', `there is no "schema: 1" in it, so this is not ${codec.what}`);
  if (broken !== undefined) throw new WorkspaceError('invalid', broken);
  const parsed = codec.parse(doc);
  if ('error' in parsed) throw new WorkspaceError('invalid', parsed.error);
  return parsed.value;
}

async function readFileAs<T>(file: string, codec: Codec<T>): Promise<{ rev: string; bytes: string; value: T }> {
  const bytes = await readBytes(file, codec.max);
  return { rev: revOf(bytes), bytes, value: parseDoc(bytes, codec) };
}

const readDoc = <T>(dir: string, id: string, codec: Codec<T>): Promise<{ rev: string; bytes: string; value: T }> =>
  readFileAs(fileFor(dir, id, codec.suffix), codec);

async function writeDoc<T>(dir: string, id: string, value: T, rev: string, codec: Codec<T>): Promise<{ id: string; rev: string }> {
  const file = fileFor(dir, id, codec.suffix);
  return serialise(file, async () => {
    const current = await readBytes(file, codec.max);
    if (revOf(current) !== rev) {
      throw new WorkspaceError(
        'conflict',
        'this file changed since it was read; reload it and apply the edit again',
      );
    }
    const data = codec.render(value);
    if (Buffer.byteLength(data) > codec.max) {
      throw new WorkspaceError('too-large', `this would be ${String(Buffer.byteLength(data))} bytes; the limit is ${String(codec.max)}`);
    }
    await replace(file, data, codec);
    return { id, rev: revOf(data) };
  });
}

/**
 * What makes one generated id different from the next.
 *
 * A parameter so that the collision branch below can be REACHED from a test: with the real one,
 * two creates never pick the same name and a create that overwrote an existing collection would
 * pass every test ever written for it. Nothing in the product passes this.
 */
export type Nonce = () => string;
const defaultNonce: Nonce = () => randomBytes(3).toString('hex');

/**
 * Create a new document under an id of this module's own making.
 *
 * `wx` is the whole of it: the kernel creates the file or fails, so nothing can overwrite a
 * collection that is already there, and there is no previous version for a crash to lose. The
 * retry loop is for a slug that collided, which on four random bytes is rare and not impossible.
 */
async function createDoc<T>(
  dir: string, stem: string, value: T, codec: Codec<T>, nonce: Nonce = defaultNonce,
): Promise<{ id: string; rev: string }> {
  const mode = await ensureDir(dir, codec);
  const data = codec.render(value);
  if (Buffer.byteLength(data) > codec.max) {
    throw new WorkspaceError('too-large', `this would be ${String(Buffer.byteLength(data))} bytes; the limit is ${String(codec.max)}`);
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const id = `${stem}-${nonce()}`;
    if (!isWorkspaceId(id)) continue;
    try {
      await fs.writeFile(path.join(dir, id + codec.suffix), data, { flag: 'wx', mode });
      return { id, rev: revOf(data) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new WorkspaceError('conflict', 'could not find a free filename for this collection');
}

/**
 * Create a file under an id the caller named, which only an import and a copy do.
 *
 * `fileFor` holds the id to `isWorkspaceId`, so it cannot name a file outside the directory, a
 * hidden one or a Win32 device; `wx` means it cannot overwrite one that is there. The refusal
 * NAMES the id, because the way forward for a person who re-imported a file they already have is
 * to import it again without one, and they have to be able to see which collection is in the way.
 */
async function createDocAt<T>(dir: string, id: string, data: string, codec: Codec<T>): Promise<{ id: string; rev: string }> {
  const file = fileFor(dir, id, codec.suffix);
  if (Buffer.byteLength(data) > codec.max) {
    throw new WorkspaceError('too-large', `this would be ${String(Buffer.byteLength(data))} bytes; the limit is ${String(codec.max)}`);
  }
  const mode = await ensureDir(dir, codec);
  try {
    await fs.writeFile(file, data, { flag: 'wx', mode });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new WorkspaceError('conflict', `a collection is already stored as ${id}`);
    }
    throw e;
  }
  return { id, rev: revOf(data) };
}

async function deleteDoc(dir: string, id: string, suffix: string): Promise<boolean> {
  const file = fileFor(dir, id, suffix);
  try {
    await fs.unlink(file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * The name of every file of this kind in the directory, in a stable order. Not one that starts with a
 * dot: a Mac leaves a `._name.yaml` beside each file on a disk that isn't its own.
 */
async function namesIn(dir: string, suffix: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return names
    .filter((f) => f.endsWith(suffix) && !f.startsWith('.'))
    .map((f) => f.slice(0, -suffix.length))
    .sort();
}

/** Every id the directory holds. A name this app would not open is not one. */
const idsIn = async (dir: string, suffix: string): Promise<string[]> => (await namesIn(dir, suffix)).filter(isWorkspaceId);

/**
 * One page of a listing: the entries read, the window they came from, and how many files the
 * directory holds in all.
 *
 * `total` comes from the one `readdir` and costs nothing, so a caller always knows whether there
 * is more without anything having parsed it. `limit` is echoed because it is clamped: a caller
 * asking for ten thousand gets `MAX_COLLECTIONS` and has to be able to tell.
 */
export type Listing<T> = { entries: T[]; total: number; offset: number; limit: number };

/**
 * Which slice of a directory to read. Out-of-range values are clamped, never refused.
 *
 * `around` asks for the page that HOLDS a given id, and overrides `offset` when the id is there.
 * Without it, creating or importing a collection while any page but the first is on screen would
 * put the new one somewhere the user cannot see, and a sidebar that answers a create by showing
 * nothing is worse than no paging at all. It costs nothing: the ids come from the one `readdir`
 * the listing already does, so finding the index parses no files.
 */
export type Page = { offset?: number; limit?: number; around?: string };

const windowOf = (
  page: Page | undefined, ids: readonly string[],
): { offset: number; limit: number } => {
  const limit = Math.min(MAX_COLLECTIONS, Math.max(1, Math.floor(page?.limit ?? DEFAULT_PAGE)));
  const found = page?.around === undefined ? -1 : ids.indexOf(page.around);
  const asked = found === -1 ? Math.floor(page?.offset ?? 0) : Math.floor(found / limit) * limit;
  return { offset: Math.min(Math.max(0, asked), Math.max(0, ids.length)), limit };
};

/* ------------------------------------------------------------------ collections */

/**
 * One page of the collections on disk.
 *
 * The order is the filename order `readdir` gives, because that is the only order available
 * before anything has been parsed, and parsing is what a page exists to bound. An id is
 * `slugFor(name)` plus a nonce, so this is the name a collection was CREATED with, alphabetically;
 * renaming one does not move it in the list. Sorting by the current name would mean reading every file to place twenty of them,
 * which is the cost this replaced.
 *
 * A file that cannot be read has its place on the page too, with the reason. In a folder that people
 * share with git, a collection with a merge conflict in it is a normal day, and one that is just not
 * there looks like one that somebody deleted.
 */
export async function listCollections(dir: string, page?: Page): Promise<Listing<CollectionSummary> & { unreadable: Unreadable[] }> {
  const out: CollectionSummary[] = [];
  const unreadable: Unreadable[] = [];
  const names = await namesIn(dir, COLLECTION.suffix);
  const { offset, limit } = windowOf(page, names);
  for (const id of names.slice(offset, offset + limit)) {
    const file = id + COLLECTION.suffix;
    try {
      const { rev, value } = await readFileAs(path.join(dir, file), COLLECTION);
      if (!isWorkspaceId(id)) throw new WorkspaceError('bad-id', 'rename it: with letters, digits, - and _ only, and no more than 64 of them');
      const folders: string[] = [];
      for (const item of value.items) {
        if (item.folder !== '' && !folders.includes(item.folder)) folders.push(item.folder);
      }
      out.push({
        id,
        rev,
        name: value.name,
        requests: value.items.filter((i) => i.type === 'request').length,
        manifests: value.items.filter((i) => i.type === 'manifest').length,
        folders: folders.sort(),
        ...(value.source !== undefined && { source: value.source }),
      });
    } catch (e) {
      const known = e instanceof WorkspaceError;
      unreadable.push({ file, kind: known ? e.kind : 'invalid', reason: known ? e.message : 'this file could not be read' });
    }
  }
  return { entries: out, unreadable, total: names.length, offset, limit };
}

export async function readCollection(dir: string, id: string): Promise<StoredCollection> {
  const { rev, value } = await readDoc(dir, id, COLLECTION);
  return { id, rev, collection: value };
}

/** All of them, one after the other. A file that cannot be read is not one, as in the listing. */
export async function* everyCollection(dir: string): AsyncGenerator<StoredCollection> {
  for (const id of await idsIn(dir, COLLECTION.suffix)) {
    const read = await readCollection(dir, id).catch(() => undefined);
    if (read !== undefined) yield read;
  }
}

export const writeCollection = (dir: string, id: string, c: Collection, rev: string): Promise<{ id: string; rev: string }> =>
  writeDoc(dir, id, c, rev, COLLECTION);

export const createCollection = (dir: string, c: Collection, nonce?: Nonce): Promise<{ id: string; rev: string }> =>
  createDoc(dir, slugFor(c.name), c, COLLECTION, nonce);

export const deleteCollection = (dir: string, id: string): Promise<boolean> => deleteDoc(dir, id, COLLECTION.suffix);

/* ------------------------------------------------------------------ out of the app and back */

/**
 * The bytes of one collection file, for handing to somebody else.
 *
 * The BYTES, not a re-serialisation of what the parser read. A collection is a file that a person
 * commits and diffs, which is the reason the format is YAML at all, so what leaves the app is the
 * file as it stands: a comment somebody added by hand is in it, and what a colleague receives is
 * byte for byte what `git show` would print.
 *
 * It is parsed all the same, and a file this app cannot read is refused rather than exported. A
 * broken collection handed to a colleague is a broken collection they then have to debug.
 *
 * It carries no receipt, no run and no credential, because nothing of that kind is ever written
 * into one of these files — see the note at the top of this module. What it CAN carry is whatever
 * an ingest pulled out of a cluster, which is cluster data the user may not have read.
 */
export async function readCollectionBytes(dir: string, id: string): Promise<{ id: string; rev: string; bytes: string }> {
  const { rev, bytes } = await readDoc(dir, id, COLLECTION);
  return { id, rev, bytes };
}

/** The collections in one folder that another one does not have. What cannot be read is not one. */
export async function onlyIn(from: string, to: string): Promise<string[]> {
  const there = new Set(await idsIn(to, COLLECTION.suffix));
  const ids: string[] = [];
  for await (const { id } of everyCollection(from)) if (!there.has(id)) ids.push(id);
  return ids;
}

/** Put one of those in the other folder too, as the file it is. */
export async function copyCollection(from: string, to: string, id: string): Promise<void> {
  await createDocAt(to, id, (await readDoc(from, id, COLLECTION)).bytes, COLLECTION);
}

/** What an import landed, and whether the file had to be rewritten to land it. */
export type Imported = { id: string; rev: string; name: string; requests: number; manifests: number; rewritten: boolean };

/**
 * Take a collection file from outside and make it one of this app's.
 *
 * The mirror image of `readCollectionBytes`, deliberately: an export hands over the file, an
 * import writes what this module's own renderer produces from what the parser read. That is rule
 * 2 of this module applied to the one path that takes a document nobody here wrote — a file that
 * grew a `users:` block, an `exec:` entry or a field a newer version added does not get written
 * into the collection directory, because the fields are simply not read.
 *
 * Which means an import can LOSE something, and `rewritten` is how it says so: true when the
 * rendered document is not the bytes that arrived, which covers a comment, a key order and any
 * field this version does not model. The page shows it. Silently normalising somebody's file and
 * saying nothing is the behaviour this exists to avoid.
 *
 * `id` is optional and is the one place an id comes from outside this module. It is held to
 * `isWorkspaceId` by `fileFor` and created with `wx`, so it can neither name a file elsewhere nor
 * overwrite a collection that is already there: re-importing a file you already have is refused
 * by id, and importing it again without one lands it as a second collection.
 */
export async function importCollection(
  dir: string, bytes: string, opts: { id?: string } = {}, nonce?: Nonce,
): Promise<Imported> {
  if (bytes.length > MAX_COLLECTION_BYTES) {
    throw new WorkspaceError(
      'too-large',
      `this file is ${String(bytes.length)} bytes; a collection holds ${String(MAX_COLLECTION_BYTES)}`,
    );
  }
  const value = parseDoc(bytes, COLLECTION);
  const written = opts.id === undefined
    ? await createDoc(dir, slugFor(value.name), value, COLLECTION, nonce)
    : await createDocAt(dir, opts.id, COLLECTION.render(value), COLLECTION);
  return {
    ...written,
    name: value.name,
    requests: value.items.filter((i) => i.type === 'request').length,
    manifests: value.items.filter((i) => i.type === 'manifest').length,
    rewritten: COLLECTION.render(value) !== bytes,
  };
}

/* ------------------------------------------------------------------ moving an item */

/**
 * A drop: which item, which folder it lands in, and which item it lands before.
 *
 * `before` is an item ID and not an index, which is what makes a drop safe against a second
 * writer: an index means nothing in a document somebody else has inserted into, while "before
 * r-7" still means the same thing. With no `before`, or with one that is no longer there, the
 * item goes to the end of its folder.
 */
export type ItemMove = { itemId: string; folder?: string; before?: string };

/** Apply a move to a list of items. Pure, so the ordering rule is one function and one test. */
function applyMove(items: Item[], move: ItemMove): Item[] {
  const at = items.findIndex((i) => i.id === move.itemId);
  if (at === -1) throw new WorkspaceError('not-found', 'no item with that id is in this collection');
  if (move.folder !== undefined && !isFolderLabel(move.folder)) {
    throw new WorkspaceError('invalid', 'a folder is a label of up to four parts, not a path');
  }
  const rest = [...items];
  const [moved] = rest.splice(at, 1);
  const item = { ...moved!, ...(move.folder !== undefined && { folder: move.folder }) };
  const anchor = move.before === undefined ? -1 : rest.findIndex((i) => i.id === move.before);
  if (anchor !== -1) {
    rest.splice(anchor, 0, item);
    return rest;
  }
  // No anchor: after the last item already in this folder, so the file stays grouped by folder
  // and the diff of a move is the one item that moved rather than a reshuffle. A folder with no
  // other member goes at the END, not at the front, which is where `last + 1` would put it.
  let last = -1;
  rest.forEach((i, k) => { if (i.folder === item.folder) last = k; });
  rest.splice(last === -1 ? rest.length : last + 1, 0, item);
  return rest;
}

/**
 * Move one item, compare-and-set style but never refusing.
 *
 * `writeCollection` MUST refuse a stale revision: it is handed a whole document and cannot tell
 * which part of it the caller meant, so applying it would throw away whatever the other writer
 * wrote. A move is different in kind. It is described — this item, before that one — so it can be
 * applied to the document as it stands at the moment of the write without losing anything, and
 * that is what it does. The caller's `rev` is read to report whether the file had changed under
 * it (`reapplied`), not to decide whether the move happens.
 *
 * Two windows on one engine is the normal case here, and a drop that silently lost because the
 * other window saved first is the outcome worth designing against. The read and the rename are
 * inside `serialise` with nothing between them but the splice, so for two writers in this process
 * there is no window at all; against an editor outside it the window is the same few milliseconds
 * every other write here has.
 */
export async function moveItem(
  dir: string, id: string, rev: string, move: ItemMove,
): Promise<{ id: string; rev: string; reapplied: boolean }> {
  const file = fileFor(dir, id, COLLECTION.suffix);
  return serialise(file, async () => {
    const { rev: current, value } = await readFileAs(file, COLLECTION);
    const next = { ...value, items: applyMove(value.items, move) };
    const data = COLLECTION.render(next);
    if (Buffer.byteLength(data) > COLLECTION.max) {
      throw new WorkspaceError('too-large', `this would be ${String(Buffer.byteLength(data))} bytes; the limit is ${String(COLLECTION.max)}`);
    }
    await replace(file, data, COLLECTION);
    return { id, rev: revOf(data), reapplied: current !== rev };
  });
}

/* ------------------------------------------------------------------ environments */

export async function listEnvironments(dir: string, page?: Page): Promise<Listing<EnvironmentSummary>> {
  const out: EnvironmentSummary[] = [];
  const ids = await idsIn(dir, ENVIRONMENT.suffix);
  const { offset, limit } = windowOf(page, ids);
  for (const id of ids.slice(offset, offset + limit)) {
    try {
      const { rev, value } = await readDoc(dir, id, ENVIRONMENT);
      // Names, not values: a listing is drawn in a sidebar, and a value is where somebody pastes
      // a token however often they are told not to.
      out.push({ id, rev, name: value.name, variables: Object.keys(value.values).sort() });
    } catch {
      // As above: skipped here, explained by a read of that one id.
    }
  }
  return { entries: out, total: ids.length, offset, limit };
}

export async function readEnvironment(dir: string, id: string): Promise<StoredEnvironment> {
  const { rev, value } = await readDoc(dir, id, ENVIRONMENT);
  return { id, rev, environment: value };
}

export const writeEnvironment = (dir: string, id: string, e: Environment, rev: string): Promise<{ id: string; rev: string }> =>
  writeDoc(dir, id, e, rev, ENVIRONMENT);

export const createEnvironment = (dir: string, e: Environment, nonce?: Nonce): Promise<{ id: string; rev: string }> =>
  createDoc(dir, slugFor(e.name), e, ENVIRONMENT, nonce);

export const deleteEnvironment = (dir: string, id: string): Promise<boolean> => deleteDoc(dir, id, ENVIRONMENT.suffix);
