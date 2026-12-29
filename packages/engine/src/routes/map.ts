/** What is in a namespace and how it belongs together, for the page to draw, what in it needs attention, and what is different somewhere else. See `map/`. */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { at, isRecord, isString } from '../json.js';
import { attentionIn } from '../map/attention.js';
import { compareIn } from '../map/compare.js';
import { mapOf } from '../map/map.js';
import { names, severalOf } from '../map/words.js';
import { NAMESPACE } from './clusters.js';
import { readPlace } from './reading.js';
import { clusterFor, type Shared } from './shared.js';

const FORBIDDEN = 'You may not read everything in all namespaces, so some of it is missing here. Pick one namespace to see what you may read there.';

export function mapRoutes(shared: Shared): void {
  const { app } = shared;

  /** The cluster and the namespace somebody asks about, or undefined with the answer already sent. */
  async function asked(req: FastifyRequest, reply: FastifyReply, id = (req.params as { id: string }).id, from = req.body) {
    const cluster = await clusterFor(shared, id, reply);
    if (cluster === undefined) return undefined;
    const body = isRecord(from) ? from : {}, { namespace = cluster.target.namespace } = body;
    if (!isString(namespace) || !NAMESPACE.test(namespace)) return void reply.code(400).send({ error: 'bad-namespace', reason: 'that is not a name a namespace can have' });
    return { cluster, body, namespace, assistant: at(body.origin, 'assistant') === true };
  }

  /**
   * Everything in a namespace that says something about how it works, as things and lines, and in `unread`
   * what isn't in there, with why. A cluster that doesn't answer is a map with nothing but the reason, and when
   * that is the sign-in it says so the way `/capabilities` does. And which `namespaces` there are, because those
   * are read anyway. With `nodes` it is also about where everything runs, which takes a look at the whole cluster.
   * With the `origin` of an assistant, everything this runs is for that assistant.
   *
   *   400 that is not a namespace
   *   404 no target with that id
   *   503 runs are not configured, or there is no kubectl to ask with
   */
  app.post('/v1/targets/:id/map', async (req, reply) => {
    const wanted = await asked(req, reply);
    if (wanted === undefined) return reply;
    const { cluster, namespace, assistant } = wanted, nodes = wanted.body.nodes === true;
    const { objects, read, load, about, refused, maySeeNodes, notes, nothing } = await readPlace(shared, cluster, { namespace, nodes, load: nodes, assistant });
    const map = mapOf(objects, { namespace, live: true, now: about.readAt.getTime(), read, ...(nodes && read.length > 0 && { placement: load === undefined ? {} : { asked: load } }) });
    return reply.code(200).send({
      ...map, ...about,
      unread: nothing ? notes : [
        ...(refused.length > 0 ? [`You may not list ${names(refused, refused.length)} here, so they aren't on this map.`] : []),
        ...(nodes && !maySeeNodes ? ['You may not list the nodes, so this map only has their names.'] : []), ...notes,
      ],
    });
  });

  /**
   * What somebody should look at in a namespace, or with `everywhere` in all of the cluster: `now` is what is stuck
   * or on its way, and `risks` what could go wrong. The rest of the answer is like that of a map. With anything in
   * `unread`, nothing found is not the same as nothing wrong.
   */
  app.post('/v1/targets/:id/attention', async (req, reply) => {
    const wanted = await asked(req, reply);
    if (wanted === undefined) return reply;
    const { cluster, namespace, assistant } = wanted, everywhere = wanted.body.everywhere === true;
    const { objects, read, about, refused, notes, nothing } = await readPlace(shared, cluster, { namespace, everywhere, nodes: everywhere, assistant });
    const [no, rest] = [everywhere && notes.some((n) => /forbidden/i.test(n)), notes.filter((n) => !everywhere || !/forbidden/i.test(n))];
    return reply.code(200).send({
      ...attentionIn(objects, { namespace: everywhere ? undefined : namespace, now: about.readAt.getTime(), read }), ...(!everywhere && { namespace }), ...about,
      unread: nothing ? notes : [...(refused.length > 0 ? [`You may not list ${names(refused, refused.length)} here, so nothing is said about those.`] : []), ...(no ? [FORBIDDEN] : []), ...rest],
    });
  });

  /**
   * Two namespaces next to each other, `left` and `right`, each `{ targetId, namespace }`: the `things` that differ
   * with the settings that do, and what is the `same`. Each side has its own `unread`, and says for itself what
   * is the matter with the sign-in. When one of them can't be read there is nothing to compare, so that says nothing.
   */
  app.post('/v1/compare', async (req, reply) => {
    const sides = [];
    for (const which of ['left', 'right']) {
      const from = at(req.body, which), id = at(from, 'targetId');
      const wanted = await asked(req, reply, isString(id) ? id : '', from);
      if (wanted === undefined) return reply;
      sides.push(wanted);
    }
    const [left, right] = await Promise.all(sides.map(async ({ cluster, namespace }) => {
      const { objects, read, about, refused, notes, nothing } = await readPlace(shared, cluster, { namespace });
      const isGone = about.namespaces.length > 0 && !about.namespaces.includes(namespace);
      const unread = nothing ? notes : isGone ? [`There is no namespace ${namespace} there.`] : [...(refused.length > 0 ? [`You may not list ${names(refused, refused.length)} there, so those aren't compared.`] : []), ...notes];
      return { namespace, objects, read: isGone ? [] : read, refused, said: { targetId: cluster.target.id, namespace, ...about, unread } };
    }));
    const { skipped, ...found } = compareIn(left!, right!);
    return reply.code(200).send({ ...found, skipped: skipped.map(severalOf).filter((kinds) => !left!.refused.includes(kinds) && !right!.refused.includes(kinds)), left: left!.said, right: right!.said });
  });
}
