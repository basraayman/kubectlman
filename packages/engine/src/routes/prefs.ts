/** The preferences, and what their window shows beside them. */

import { connection } from '../connection.js';
import { isRecord } from '../json.js';
import { effectiveIngestLimit, parsePrefs } from '../prefs.js';
import { listRuns, MAX_KEEP, MAX_LIST } from '../store.js';
import type { Shared } from './shared.js';

export function prefsRoutes({ app, opts }: Shared): void {
  /** How to add this to an assistant, ready to paste. */
  app.get('/v1/assistant', async (_req, reply) => (opts.assistant === undefined
    ? reply.code(503).send({ error: 'assistant-not-configured' })
    : reply.code(200).send(connection(opts.assistant))));

  /**
   * The stored preferences, plus the derived `ingestLimitEffective` the page reads back. Holds no
   * credential; it is served to the page like the rest.
   */
  app.get('/v1/prefs', async (_req, reply) => {
    const prefs = opts.prefs;
    if (prefs === undefined) return reply.code(503).send({ error: 'prefs-not-configured' });
    const stored = await prefs.read();
    return reply.code(200).send({ ...stored, ingestLimitEffective: effectiveIngestLimit(stored) });
  });

  /**
   * Replace the preferences. A whole document, validated field by field by `parsePrefs` — so a
   * client that sends an unknown field, a theme this app does not offer, a `keep` outside the
   * store's range or a malformed per-target choice gets a document with those parts dropped
   * rather than a 400, and the answer is **what was actually stored**. A client that cares can
   * compare; one that does not cannot drift from the file.
   *
   * PUT rather than PATCH deliberately: a per-target choice can be REMOVED (back to `latest`),
   * and a merge semantics would make deletion unexpressible without a sentinel.
   *
   * The answer carries the derived `ingestLimitEffective` on the same terms as GET, because the
   * page stores this response into its prefs state. `parsePrefs` strips a derived key a client
   * sends, so it never lands in the file.
   */
  app.put('/v1/prefs', async (req, reply) => {
    const prefs = opts.prefs;
    if (prefs === undefined) return reply.code(503).send({ error: 'prefs-not-configured' });
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    }
    const stored = parsePrefs(req.body);
    await prefs.write(stored);
    return reply.code(200).send({ ...stored, ingestLimitEffective: effectiveIngestLimit(stored) });
  });

  /**
   * Where data lives and how much of it there is: the read-only half of the preferences window's
   * storage pane. Separate from `GET /v1/prefs` so that what is STORED and what is DERIVED are
   * not mixed into one document a `PUT` would then have to reject half of.
   */
  app.get('/v1/storage', async (_req, reply) => {
    const prefs = opts.prefs;
    if (prefs === undefined) return reply.code(503).send({ error: 'prefs-not-configured' });
    const { keep } = await prefs.read();
    return reply.code(200).send({
      ...prefs.locations(),
      // Where the user's own files are. Null rather than absent when the service was started
      // without a workspace, so the pane says "nowhere" instead of showing a stale path.
      collectionsDir: opts.workspace?.collectionsDir ?? null,
      environmentsDir: opts.workspace?.environmentsDir ?? null,
      keep,
      maxKeep: MAX_KEEP,
      runs: opts.historyDir === undefined ? null : (await listRuns(opts.historyDir, MAX_LIST)).length,
      historyConfigured: opts.historyDir !== undefined,
    });
  });
}
