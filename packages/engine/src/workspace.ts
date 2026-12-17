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
 *      read. Nothing here ever reads a kubeconfig.
 *   3. **No path from a file.** A collection a user downloaded can name `../../.ssh/id_rsa`. The
 *      only string that ever becomes a filename is the id, which `isWorkspaceId` admits, and a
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

/** Enough to fill the environment picker. Variable NAMES; never the values. */
export type EnvironmentSummary = { id: string; rev: string; name: string; variables: string[] };

/* ------------------------------------------------------------------ limits */

export const COLLECTION_FILE_SUFFIX = '.yaml';

/**
 * How large one collection file may be.
 *
 * One ingest pulls up to 50 objects and a Pod is 13 KiB of YAML on docker-desktop, so a collection
 * filled twice over from a cluster is a few hundred kilobytes. A megabyte is past that and still a
 * file a person can open. The HTTP routes that carry one set their own body limit above this,
 * because JSON escaping of a manifest's newlines nearly doubles it on the wire.
 */
export const MAX_COLLECTION_BYTES = 1024 * 1024;
export const MAX_ENVIRONMENT_BYTES = 64 * 1024;
export const MAX_ITEMS = 500;
/**
 * How many collections one listing reads.
 *
 * A listing has to PARSE each file to say its name and what is in it, so it costs the whole
 * directory in bytes, and the rail asks for one after every save. Two hundred at a megabyte each is
 * the ceiling on that, and it is said out loud rather than being a silent truncation: past it the
 * route reports how many were left out, because a collection that vanished from a sidebar is
 * indistinguishable from one that was deleted.
 */
export const MAX_COLLECTIONS = 200;
export const MAX_VARIABLES = 200;
/** One variable value. Long enough for a selector or an image reference, short of a document. */
export const MAX_VALUE_LENGTH = 4096;
const MAX_NAME_LENGTH = 120;
const MAX_FOLDER_LENGTH = 200;
const MAX_FOLDER_DEPTH = 4;

/* ------------------------------------------------------------------ errors */

export type WorkspaceErrorKind = 'bad-id' | 'not-found' | 'invalid' | 'too-large' | 'conflict';

/**
 * Carries a `kind` so a route maps it to a status without reading its message. The message is for
 * a person and may name a file; the kind is the contract.
 */
export class WorkspaceError extends Error {
  constructor(readonly kind: WorkspaceErrorKind, message: string) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

/* ------------------------------------------------------------------ names */

/**
 * Whether this string may become a filename in the workspace directory.
 *
 * Written as four explicit refusals rather than one regex because `$` in a JavaScript regex also
 * matches before a trailing newline, so `/^[A-Za-z0-9._-]+$/` accepts `prod\n` — and the trailing
 * byte would then be part of a real filename. The first rule below admits a character set with no
 * separator, no drive letter, no NUL and no newline in it at all; the third keeps a leading dot
 * out, so no id can name a hidden file; the fourth keeps `..` out of a name that passed the rest.
 */
export function isWorkspaceId(id: string): boolean {
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) return false;
  if (/[^A-Za-z0-9._-]/.test(id)) return false;
  if (!/^[A-Za-z0-9]/.test(id)) return false;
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

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v);

/**
 * Whether a folder label is one this app will render. It is never walked, joined or resolved, but
 * `..` and a leading separator are refused all the same: the cheapest moment to stop a value
 * looking like a path is before anything downstream has to remember that it is not one.
 */
function isFolderPath(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  if (v === '') return true;
  if (v.length > MAX_FOLDER_LENGTH || v.includes('\\')) return false;
  const parts = v.split('/');
  if (parts.length > MAX_FOLDER_DEPTH) return false;
  return parts.every((p) => p !== '' && p !== '.' && p !== '..' && isText(p, 64) && !p.includes('/'));
}

/* ------------------------------------------------------------------ parsing */

type Parsed<T> = { value: T } | { error: string };

/**
 * A variable name a template could actually name. The same shape `command.ts` scans for, so a
 * value that can never be substituted is refused at the point it is saved rather than silently
 * doing nothing later.
 *
 * `__proto__` is refused on top of that: interpolation reads values with `Object.hasOwn`, so it
 * is not exploitable, and a key that behaves differently from every other key is still not one to
 * write into a file.
 */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function parseItem(raw: unknown, index: number): Parsed<Item> {
  const at = `item ${String(index + 1)}`;
  if (!isRecord(raw)) return { error: `${at} is not a mapping` };
  const type = raw.type ?? 'request';
  if (type !== 'request' && type !== 'manifest') {
    return { error: `${at} has type ${JSON.stringify(raw.type)}; it must be request or manifest` };
  }
  if (raw.id !== undefined && !isItemId(raw.id)) return { error: `${at} has an id this app will not store` };
  if (!isText(raw.name, MAX_NAME_LENGTH)) return { error: `${at} needs a name` };
  if (!isFolderPath(raw.folder ?? '')) return { error: `${at} has a folder that is not a label` };
  if (typeof raw.text !== 'string' || raw.text.trim() === '') return { error: `${at} has no text` };
  const common = {
    id: isItemId(raw.id) ? raw.id : newItemId(),
    name: raw.name,
    folder: (raw.folder ?? '') as string,
    text: raw.text,
  };
  if (type === 'request') return { value: { type: 'request', ...common } };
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
  if (raw.schema !== 1) {
    return { error: `this file says schema ${JSON.stringify(raw.schema)}; this version reads schema 1` };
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
    if (name === '__proto__' || !VARIABLE_NAME.test(name) || name.length > 64) {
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
    schema: 1,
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

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700).catch(() => undefined);
  /*
   * No `.gitignore` here, unlike `runs/`. That difference is the design: run history carries
   * cluster output and is gitignored so it cannot be committed by accident, and a collection is
   * made to be committed. Nothing in this directory is written for any other reason.
   */
}

function fileFor(dir: string, id: string, suffix: string): string {
  if (!isWorkspaceId(id)) {
    throw new WorkspaceError('bad-id', `${JSON.stringify(id)} is not an id this app will open`);
  }
  return path.join(dir, id + suffix);
}

/** Read one document's bytes, refusing a file too large to hold in memory rather than reading it. */
async function readBytes(file: string, max: number): Promise<string> {
  let size: number;
  try {
    size = (await fs.stat(file)).size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new WorkspaceError('not-found', 'no such file');
    throw e;
  }
  if (size > max) {
    throw new WorkspaceError('too-large', `this file is ${String(size)} bytes; the limit is ${String(max)}`);
  }
  return fs.readFile(file, 'utf8');
}

/** Replace a file: temp beside it, then rename. Never truncates the file that is already there. */
async function replace(file: string, data: string): Promise<void> {
  const tmp = `${file}.${randomBytes(3).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, data, { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

type Codec<T> = {
  suffix: string;
  max: number;
  parse: (raw: unknown) => Parsed<T>;
  render: (value: T) => string;
};

const COLLECTION: Codec<Collection> = {
  suffix: COLLECTION_FILE_SUFFIX,
  max: MAX_COLLECTION_BYTES,
  parse: parseCollection,
  render: renderCollection,
};

const ENVIRONMENT: Codec<Environment> = {
  suffix: COLLECTION_FILE_SUFFIX,
  max: MAX_ENVIRONMENT_BYTES,
  parse: parseEnvironment,
  render: renderEnvironment,
};

async function readDoc<T>(dir: string, id: string, codec: Codec<T>): Promise<{ id: string; rev: string; value: T }> {
  const bytes = await readBytes(fileFor(dir, id, codec.suffix), codec.max);
  let doc: unknown;
  try {
    doc = parseYaml(bytes);
  } catch {
    // Never the parser's own message: a YAML error carries a code frame of the source, which for
    // a file a user hand-edited is their own content quoted back at them in an error log.
    throw new WorkspaceError('invalid', 'this file is not YAML this app can read');
  }
  const parsed = codec.parse(doc);
  if ('error' in parsed) throw new WorkspaceError('invalid', parsed.error);
  return { id, rev: revOf(bytes), value: parsed.value };
}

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
    if (data.length > codec.max) {
      throw new WorkspaceError('too-large', `this would be ${String(data.length)} bytes; the limit is ${String(codec.max)}`);
    }
    await replace(file, data);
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
  await ensureDir(dir);
  const data = codec.render(value);
  if (data.length > codec.max) {
    throw new WorkspaceError('too-large', `this would be ${String(data.length)} bytes; the limit is ${String(codec.max)}`);
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const id = `${stem}-${nonce()}`;
    if (!isWorkspaceId(id)) continue;
    try {
      await fs.writeFile(path.join(dir, id + codec.suffix), data, { flag: 'wx', mode: 0o600 });
      return { id, rev: revOf(data) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new WorkspaceError('conflict', 'could not find a free filename for this collection');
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

/** Every id the directory holds, in a stable order. A name this app would not open is not one. */
async function idsIn(dir: string, suffix: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return names
    .filter((f) => f.endsWith(suffix))
    .map((f) => f.slice(0, -suffix.length))
    .filter(isWorkspaceId)
    .sort();
}

/** A listing and how many files it did not read. See `MAX_COLLECTIONS`. */
export type Listing<T> = { entries: T[]; omitted: number };

/* ------------------------------------------------------------------ collections */

export async function listCollections(dir: string): Promise<Listing<CollectionSummary>> {
  const out: CollectionSummary[] = [];
  const ids = await idsIn(dir, COLLECTION.suffix);
  for (const id of ids.slice(0, MAX_COLLECTIONS)) {
    try {
      const { rev, value } = await readDoc(dir, id, COLLECTION);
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
    } catch {
      // A torn, oversized or hand-broken file is left out of the list rather than blanking it.
      // `GET /v1/collections/:id` on that id still answers with the reason.
    }
  }
  out.sort((a, b) => (a.name === b.name ? (a.id < b.id ? -1 : 1) : a.name < b.name ? -1 : 1));
  return { entries: out, omitted: Math.max(0, ids.length - MAX_COLLECTIONS) };
}

export async function readCollection(dir: string, id: string): Promise<StoredCollection> {
  const { rev, value } = await readDoc(dir, id, COLLECTION);
  return { id, rev, collection: value };
}

export const writeCollection = (dir: string, id: string, c: Collection, rev: string): Promise<{ id: string; rev: string }> =>
  writeDoc(dir, id, c, rev, COLLECTION);

export const createCollection = (dir: string, c: Collection, nonce?: Nonce): Promise<{ id: string; rev: string }> =>
  createDoc(dir, slugFor(c.name), c, COLLECTION, nonce);

export const deleteCollection = (dir: string, id: string): Promise<boolean> => deleteDoc(dir, id, COLLECTION.suffix);

/* ------------------------------------------------------------------ environments */

export async function listEnvironments(dir: string): Promise<Listing<EnvironmentSummary>> {
  const out: EnvironmentSummary[] = [];
  const ids = await idsIn(dir, ENVIRONMENT.suffix);
  for (const id of ids.slice(0, MAX_COLLECTIONS)) {
    try {
      const { rev, value } = await readDoc(dir, id, ENVIRONMENT);
      // Names, not values: a listing is drawn in a sidebar, and a value is where somebody pastes
      // a token however often they are told not to.
      out.push({ id, rev, name: value.name, variables: Object.keys(value.values).sort() });
    } catch {
      // As above: skipped here, explained by a read of that one id.
    }
  }
  out.sort((a, b) => (a.name === b.name ? (a.id < b.id ? -1 : 1) : a.name < b.name ? -1 : 1));
  return { entries: out, omitted: Math.max(0, ids.length - MAX_COLLECTIONS) };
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
