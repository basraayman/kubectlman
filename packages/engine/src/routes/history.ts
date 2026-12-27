/** The runs that are kept. */

import { wordsIn } from '../search.js';
import { clearRuns, DEFAULT_LIST, listRuns, readRun, type RunFilter } from '../store.js';
import { isItemId, isWorkspaceId } from '../workspace.js';
import { shaped } from './run.js';
import type { Shared } from './shared.js';

export function historyRoutes({ app, opts }: Shared): void {
  /**
   * Recent runs, newest first. Summaries only: no env, no PATH, no output.
   *
   * `?collection=` and `?request=` narrow it to the runs one saved request produced, which is how
   * a collection shows its own history without a receipt ever being written into one. An id that
   * is not an id is a 400 rather than an empty list: "no runs" and "you asked wrongly" are
   * different answers and a page can act on each.
   *
   * `?q=` leaves the runs that have all of its words, and the answer says which words those were.
   */
  app.get('/v1/runs', async (req, reply) => {
    if (opts.historyDir === undefined) return reply.code(503).send({ error: 'history-not-configured' });
    const query = req.query as { limit?: string; collection?: string; request?: string; q?: unknown };
    const raw = Number(query.limit);
    const limit = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_LIST;
    const where: RunFilter = {};
    if (query.collection !== undefined) {
      if (!isWorkspaceId(query.collection)) {
        return reply.code(400).send({ error: 'bad-request', reason: 'collection must be the id of a stored collection' });
      }
      where.collectionId = query.collection;
    }
    if (query.request !== undefined) {
      if (!isItemId(query.request)) {
        return reply.code(400).send({ error: 'bad-request', reason: 'request must be the id of an item in a collection' });
      }
      where.requestId = query.request;
    }
    if (query.q !== undefined) where.words = wordsIn(query.q);
    return reply.code(200).send({ runs: await listRuns(opts.historyDir, limit, where), ...(where.words && { words: where.words }) });
  });

  /**
   * Delete every stored run. Explicit, and a POST: this is the "clear history" control in the
   * preferences window, and it is not something a prefetch or a stray GET may do.
   */
  app.post('/v1/runs/clear', async (_req, reply) => {
    if (opts.historyDir === undefined) return reply.code(503).send({ error: 'history-not-configured' });
    return reply.code(200).send({ cleared: await clearRuns(opts.historyDir) });
  });

  /** One stored run. It carries the receipt's env and PATH (home paths): local UI only. */
  app.get('/v1/runs/:id', async (req, reply) => {
    if (opts.historyDir === undefined) return reply.code(503).send({ error: 'history-not-configured' });
    try {
      return reply.code(200).send(shaped(await readRun(opts.historyDir, (req.params as { id: string }).id)));
    } catch {
      return reply.code(404).send({ error: 'unknown-run' });
    }
  });
}
