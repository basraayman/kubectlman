/** Collections and environments, each a file. */

import type { FastifyReply } from 'fastify';
import type { CollectionsFolder } from '../collectionsfolder.js';
import { isRecord } from '../json.js';
import { mapOfFiles } from '../map/files.js';
import { searchCollections } from '../search.js';
import {
  COLLECTION_FILE_SUFFIX, createCollection, createEnvironment, DEFAULT_PAGE, deleteCollection, deleteEnvironment,
  importCollection, isFolderLabel, isItemId, isWorkspaceId, listCollections, listEnvironments, MAX_COLLECTION_BYTES,
  moveItem, parseCollection, parseEnvironment, readCollection, readCollectionBytes, readEnvironment, WorkspaceError,
  writeCollection, writeEnvironment, type ItemMove, type Page, type WorkspaceErrorKind,
} from '../workspace.js';
import type { Shared } from './shared.js';

/**
 * One place that turns a `WorkspaceError` into a status, so eleven routes cannot disagree about
 * what a conflict is. The `kind` is read; the message is passed through for a person and is
 * never parsed.
 *
 * `invalid` is 422 rather than 400 on purpose: it always means **a collection document cannot be
 * read**, never that the request was malformed, since a request body is validated before the
 * store is called. For most of these routes that document is a file somebody hand-edited; for
 * `POST /v1/collections/import` it is the file in the body. A 400 would tell the page the
 * request was wrong when the thing that is wrong is the document, and the page would then show
 * the wrong sentence.
 */
const STATUS: Readonly<Record<WorkspaceErrorKind, { code: number; error: string }>> = {
  'bad-id': { code: 400, error: 'bad-request' },
  'not-found': { code: 404, error: 'not-found' },
  invalid: { code: 422, error: 'unreadable-file' },
  foreign: { code: 422, error: 'unreadable-file' },
  'too-large': { code: 413, error: 'too-large' },
  conflict: { code: 409, error: 'stale-revision' },
  // Not a 410, which says that it is gone for good. A disk can be plugged in again.
  'no-folder': { code: 503, error: 'no-folder' },
};

/** How a disk says no. That is rare in the app's own folder, but not in one that people share. */
const NO_WRITING = 'kubectlman is not allowed to change anything in this folder';
const DISK: Readonly<Record<string, string>> = {
  EACCES: NO_WRITING, EPERM: NO_WRITING, EROFS: NO_WRITING, ENOSPC: 'the disk is full',
};

/**
 * How much JSON one collection may arrive as.
 *
 * Three times the file cap because a manifest's newlines each become two characters as JSON, and
 * a collection that fits on disk has to fit through the wire or it could be read and never saved
 * again. Fastify's default is one megabyte and applies before any handler runs, so without this
 * the answer to saving a full collection would be a 413 with no reason in it.
 */
const COLLECTION_BODY_LIMIT = 3 * MAX_COLLECTION_BYTES;

const idOf = (req: { params: unknown }): string => (req.params as { id: string }).id;

/**
 * The window a listing route was asked for.
 *
 * A query string is text, so `limit=abc` is not a number and must not become `NaN` and then a
 * page of nothing. Anything unreadable falls back to the default and the answer echoes what was
 * actually used, which is also what `workspace.ts` does with a value out of range: a sidebar
 * cannot page correctly against numbers it only thinks it sent.
 */
const pageOf = (req: { query: unknown }): Page => {
  const q = isRecord(req.query) ? req.query : {};
  const num = (v: unknown, fallback: number): number => {
    const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
    return Number.isFinite(n) ? n : fallback;
  };
  return {
    offset: num(q.offset, 0),
    limit: num(q.limit, DEFAULT_PAGE),
    // An id that is not one this app would open simply is not in the directory, so it finds
    // nothing and the offset stands. It never becomes a path: `listCollections` compares it
    // against names `readdir` returned and does nothing else with it.
    ...(typeof q.around === 'string' && isWorkspaceId(q.around) && { around: q.around }),
  };
};

export function workspaceRoutes({ app, opts }: Shared): void {
  /** Run `fn`, answering a `WorkspaceError` with its status. Anything else is still a 500. */
  async function workspaceReply<T>(
    reply: FastifyReply,
    fn: (where: NonNullable<Shared['opts']['workspace']>) => Promise<T>,
    success = 200,
  ): Promise<unknown> {
    const where = opts.workspace;
    if (where === undefined) return reply.code(503).send({ error: 'workspace-not-configured' });
    try {
      return reply.code(success).send(await fn(where));
    } catch (e) {
      if (!(e instanceof WorkspaceError)) {
        const reason = DISK[String((e as NodeJS.ErrnoException).code)];
        if (reason === undefined) throw e;
        return reply.code(500).send({ error: 'disk', reason });
      }
      const { code, error } = STATUS[e.kind];
      return reply.code(code).send({ error, reason: e.message, ...(e.folder !== undefined && { folder: e.folder }) });
    }
  }

  /** The same for the collections, which can be in a folder that somebody chose. */
  const collectionsReply = <T>(reply: FastifyReply, fn: (dir: string) => Promise<T>, success?: number): Promise<unknown> =>
    workspaceReply(reply, async ({ collections }) => fn((await collections.find()).dir), success);

  /**
   * One page of what is saved, with a count per kind. Not the items: those can be megabytes.
   *
   * `total` travels with every page and costs one `readdir`, because a collection missing from a
   * sidebar reads exactly like one that was deleted. `offset` and `limit` are echoed as applied,
   * not as asked for.
   */
  app.get('/v1/collections', async (req, reply) =>
    workspaceReply(reply, async ({ collections }) => {
      const { dir, chosen } = await collections.find();
      const { entries, ...rest } = await listCollections(dir, pageOf(req));
      return { collections: entries, ...rest, ...(chosen && { folder: dir }) };
    }));

  /** What came of choosing a folder: why not, or where the collections are now. */
  const answerFolder = async (reply: FastifyReply, folder: CollectionsFolder, got: { refused: string } | { cancelled: true } | undefined): Promise<FastifyReply> => {
    if (got !== undefined && 'refused' in got) return reply.code(400).send({ error: 'bad-folder', reason: got.refused });
    return reply.code(200).send(got ?? await folder.status());
  };

  /** Keep them in another folder from now on, or in the app's own again with `null`. No file is moved. */
  app.post('/v1/collections-folder', async (req, reply) => {
    const folder = opts.workspace?.collections;
    if (folder === undefined) return reply.code(503).send({ error: 'workspace-not-configured' });
    const wanted = isRecord(req.body) ? req.body.folder : undefined;
    if (wanted !== null && typeof wanted !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'folder must be a path, or null for the one of the app itself' });
    }
    return answerFolder(reply, folder, await folder.use(wanted ?? undefined));
  });

  /** Opens the system's own dialog, so it answers when somebody has chosen, or has not. */
  app.post('/v1/collections-folder/choose', async (_req, reply) => {
    const folder = opts.workspace?.collections;
    if (folder?.choose === undefined) return reply.code(503).send({ error: 'no-dialog', reason: 'only the desktop app can open a dialog' });
    return answerFolder(reply, folder, await folder.choose());
  });

  /** Put what is in the app's own folder in the chosen one as well. Nothing there is overwritten. */
  app.post('/v1/collections-folder/copy', async (_req, reply) =>
    workspaceReply(reply, async ({ collections }) => ({ copied: await collections.copy() })));

  /** What has all the words of `?q=` in it, over every collection and not only the ones on a page. */
  app.get('/v1/search', async (req, reply) =>
    collectionsReply(reply, (dir) => searchCollections(dir, (req.query as { q?: unknown }).q)));

  /**
   * Create one. Either `{ name }` for an empty collection, or `{ collection }` for a whole one —
   * which is what the page sends after an ingest, so what the cluster produced lands on disk in
   * one step instead of being created and then immediately replaced.
   *
   * The id is this service's, derived from the name and never taken from the caller: it becomes a
   * filename. A create cannot overwrite an existing collection (see `createCollection`).
   */
  app.post('/v1/collections', { bodyLimit: COLLECTION_BODY_LIMIT }, async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw)) return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    const parsed = parseCollection(
      raw.collection ?? { schema: 1, name: raw.name, items: [] },
    );
    if ('error' in parsed) return reply.code(400).send({ error: 'bad-collection', reason: parsed.error });
    return collectionsReply(reply, (dir) => createCollection(dir, parsed.value), 201);
  });

  app.get('/v1/collections/:id', async (req, reply) =>
    collectionsReply(reply, (dir) => readCollection(dir, idOf(req))));

  /** What its manifests are together: the same as `POST /v1/targets/:id/map`, and the `namespaces` to choose from. */
  app.get('/v1/collections/:id/map', async (req, reply) =>
    collectionsReply(reply, async (dir) => mapOfFiles((await readCollection(dir, idOf(req))).collection.items, isRecord(req.query) ? req.query.namespace : undefined)));

  /**
   * Replace one. The body carries the `rev` the caller last read, and a stale one is refused with
   * 409 rather than overwriting — so an edit made in a text editor while the page held an older
   * copy is not lost. The caller reloads and applies its change again.
   */
  app.put('/v1/collections/:id', { bodyLimit: COLLECTION_BODY_LIMIT }, async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw) || typeof raw.rev !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must hold rev and collection' });
    }
    const parsed = parseCollection(raw.collection);
    if ('error' in parsed) return reply.code(400).send({ error: 'bad-collection', reason: parsed.error });
    return collectionsReply(reply, (dir) => writeCollection(dir, idOf(req), parsed.value, raw.rev as string));
  });

  app.delete('/v1/collections/:id', async (req, reply) =>
    collectionsReply(reply, async (dir) => {
      const gone = await deleteCollection(dir, idOf(req));
      if (!gone) throw new WorkspaceError('not-found', 'no collection with that id');
      return { deleted: idOf(req) };
    }));

  /**
   * One collection as the file it already is, for sending to somebody.
   *
   * The BYTES on disk, not a re-serialisation: see `readCollectionBytes`. The filename in
   * `content-disposition` is the id and never the display name, because an id has been through
   * `isWorkspaceId` and holds no quote, no separator and no newline — a header built from a name
   * somebody typed is a header somebody else chose.
   *
   * It carries whatever a collection carries, which for an ingested one is cluster data the user
   * may not have read. It carries no receipt and no run: nothing of that kind is ever written
   * into one of these files.
   */
  app.get('/v1/collections/:id/file', async (req, reply) =>
    collectionsReply(reply, async (dir) => {
      const { id, bytes } = await readCollectionBytes(dir, idOf(req));
      return reply
        .header('content-type', 'application/yaml; charset=utf-8')
        .header('content-disposition', `attachment; filename="${id}${COLLECTION_FILE_SUFFIX}"`)
        .send(bytes);
    }));

  /**
   * Take a collection file from outside and store it.
   *
   * `text` is the file; `id` is optional and is the stem of the filename it arrived as, so a file
   * exported from this app keeps the id it had when that id is free — which makes a re-import of
   * something you already have a refusal by id rather than a second copy you cannot tell from the
   * first. A 409 is that refusal, and the way forward is the same request without an `id`.
   *
   * The body limit is the collection one for the reason every route taking a whole collection
   * raises it: Fastify's default megabyte applies before this handler runs and would answer a
   * legal collection with a 413 carrying no reason at all.
   */
  app.post('/v1/collections/import', { bodyLimit: COLLECTION_BODY_LIMIT }, async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw) || typeof raw.text !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must hold text, the collection file' });
    }
    // Its own error code, not `bad-request`: the page offers the stem of the filename it was
    // handed, and a stem an operating system appended " (1)" to is nothing a user can act on. The
    // page reads this code and imports again without an id, which is the only reason it can tell
    // this refusal from a malformed body without holding a second opinion about what an id may be.
    if (raw.id !== undefined && (typeof raw.id !== 'string' || !isWorkspaceId(raw.id))) {
      return reply.code(400).send({ error: 'bad-id', reason: 'id must be the stem of a filename this app would open' });
    }
    const text = raw.text;
    const id = raw.id;
    return collectionsReply(reply, (dir) => importCollection(dir, text, ...(typeof id === 'string' ? [{ id }] : [])), 201);
  });

  /**
   * Move one item inside a collection: to another folder, to another place in the order, or both.
   *
   * **A move is not a save and does not refuse a stale revision.** `PUT` is handed a whole
   * document and cannot tell which part of it the caller meant, so a stale `rev` there means the
   * other writer's edit would be thrown away. A move names an item and an anchoring item, so it
   * can be applied to the file as it stands without losing anything — and it is, with `reapplied`
   * saying the file had changed so the page can re-read and tell the user. Two windows on one
   * engine is the normal case and a drop that silently lost is the outcome to design against.
   */
  app.post('/v1/collections/:id/move', async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw) || typeof raw.rev !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must hold rev and itemId' });
    }
    if (!isItemId(raw.itemId)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'itemId must be the id of an item in this collection' });
    }
    if (raw.before !== undefined && !isItemId(raw.before)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'before must be the id of an item in this collection' });
    }
    // The same predicate the parser holds a saved folder to. A move that wrote a label a save
    // would then refuse would leave a file this app cannot read, and the refusal belongs here
    // where it is the REQUEST that is wrong, rather than arriving as 422 for an unreadable file.
    if (raw.folder !== undefined && !isFolderLabel(raw.folder)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'folder must be a label of up to four parts, not a path' });
    }
    const move: ItemMove = {
      itemId: raw.itemId,
      ...(typeof raw.folder === 'string' && { folder: raw.folder }),
      ...(typeof raw.before === 'string' && { before: raw.before }),
    };
    const rev = raw.rev;
    return collectionsReply(reply, (dir) => moveItem(dir, idOf(req), rev, move));
  });

  /** The environments, by name and variable NAMES. Never the values: see `listEnvironments`. */
  app.get('/v1/environments', async (req, reply) =>
    workspaceReply(reply, async (where) => {
      const { entries, ...window } = await listEnvironments(where.environmentsDir, pageOf(req));
      return { environments: entries, ...window };
    }));

  app.post('/v1/environments', async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw)) return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    const parsed = parseEnvironment(raw.environment ?? { schema: 1, name: raw.name, values: {} });
    if ('error' in parsed) return reply.code(400).send({ error: 'bad-environment', reason: parsed.error });
    return workspaceReply(reply, (where) => createEnvironment(where.environmentsDir, parsed.value), 201);
  });

  /** One environment, values included. Local UI only, behind the bearer, like a receipt's env. */
  app.get('/v1/environments/:id', async (req, reply) =>
    workspaceReply(reply, (where) => readEnvironment(where.environmentsDir, idOf(req))));

  app.put('/v1/environments/:id', async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw) || typeof raw.rev !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must hold rev and environment' });
    }
    const parsed = parseEnvironment(raw.environment);
    if ('error' in parsed) return reply.code(400).send({ error: 'bad-environment', reason: parsed.error });
    return workspaceReply(reply, (where) =>
      writeEnvironment(where.environmentsDir, idOf(req), parsed.value, raw.rev as string));
  });

  app.delete('/v1/environments/:id', async (req, reply) =>
    workspaceReply(reply, async (where) => {
      const gone = await deleteEnvironment(where.environmentsDir, idOf(req));
      if (!gone) throw new WorkspaceError('not-found', 'no environment with that id');
      return { deleted: idOf(req) };
    }));
}
