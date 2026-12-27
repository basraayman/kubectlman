/** What is in a namespace and how it belongs together, for the page to draw. See `map/map.ts`. */

import { findType, inventoryTypes, type ResourceType } from '../capabilities.js';
import { at, isRecord, isString, textAt } from '../json.js';
import { mapOf } from '../map/map.js';
import { names, severalOf } from '../map/words.js';
import { signInTrouble } from '../proxy.js';
import { NAMESPACE } from './clusters.js';
import { readTypes } from './objects.js';
import type { Shared } from './shared.js';

/**
 * What a map is made from. Each of these is one command and they run at the same time, because kubectl asks
 * for one type after the other. Secrets aren't in it: what uses one has its name, and reading one takes a yes.
 */
const READ: readonly (readonly string[])[] = [
  ['pods', 'deployments.apps', 'statefulsets.apps', 'daemonsets.apps', 'cronjobs.batch', 'jobs.batch'],
  ['services', 'ingresses.networking.k8s.io', 'networkpolicies.networking.k8s.io', 'persistentvolumeclaims', 'horizontalpodautoscalers.autoscaling',
    'poddisruptionbudgets.policy', 'httproutes.gateway.networking.k8s.io', 'gateways.gateway.networking.k8s.io'],
  ['configmaps'], ['events'], ['namespaces'],
];
/** These aren't on a map. They only say more about what is. */
const ASIDE = ['events', 'namespaces'];

export function mapRoutes({ app, opts, discovery, signIns }: Shared): void {
  const { discoveryRead, openReusableSession, snapshotFor } = discovery;

  /**
   * Everything in a namespace that says something about how it works, as things and lines, and in `unread`
   * what isn't in there, with why. A cluster that doesn't answer is a map with nothing but the reason, and when
   * that is the sign-in it says so the way `/capabilities` does. And which `namespaces` there are, because those
   * are read anyway.
   *
   *   400 that is not a namespace
   *   404 no target with that id
   *   503 runs are not configured, or there is no kubectl to ask with
   */
  app.post('/v1/targets/:id/map', async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const { id } = req.params as { id: string };
    const target = (await deps.targets()).find((t) => t.id === id);
    if (target === undefined) return reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });
    const { namespace = target.namespace } = isRecord(req.body) ? req.body : {};
    if (!isString(namespace) || !NAMESPACE.test(namespace)) return reply.code(400).send({ error: 'bad-namespace', reason: 'that is not a name a namespace can have' });
    const { binary, unmet, reason } = await deps.binaryFor(target);
    if (binary === undefined) return reply.code(503).send({ error: 'no-kubectl', unmet, reason });

    signIns.wanted(id);
    const { catalogue, permissions, notes, signIn } = await snapshotFor(deps, target, binary, namespace, false);
    const mayList = new Set(inventoryTypes(catalogue, permissions).map(({ type }) => type));
    const refused: string[] = [];
    const commands = READ.map((row) => row.flatMap((spelled): ResourceType[] => {
      const type = findType(catalogue, spelled);
      if (type === undefined) return [];
      if (mayList.has(type)) return [type];
      if (!ASIDE.includes(spelled)) refused.push(severalOf(type.kind));
      return [];
    })).filter((types) => types.length > 0);

    const readAt = new Date();
    if (commands.length === 0) return reply.code(200).send({ ...mapOf([], { namespace, live: true, now: readAt.getTime(), read: [] }), namespaces: [], unread: notes, readAt, ...signIn });
    const problems: string[] = [];
    const opened = await openReusableSession(deps, target, binary);
    try {
      const place = (types: readonly ResourceType[]) => ({ deps, read: discoveryRead, opened, scope: types[0]!.namespaced ? namespace : '', notes: problems });
      const got = await Promise.all(commands.map((types) => readTypes(place(types), types)));
      const objects = got.flatMap((g) => g.objects);
      const map = mapOf(objects, { namespace, live: true, now: readAt.getTime(), read: got.flatMap(({ whole }) => whole) });
      const namespaces = [...new Set(objects.filter((o) => at(o, 'kind') === 'Namespace').map((o) => textAt(o, 'metadata', 'name')))].sort();
      // When a cluster says no it says it to every command, and once is enough.
      const once = [...new Map(problems.map((p) => [p.replace(/^`[^`]*` /, ''), p])).values()];
      const nobody = signInTrouble(opened.session);
      return await reply.code(200).send({
        ...map, namespaces, readAt, ...nobody?.says,
        unread: nobody !== undefined ? [nobody.why] : [...(refused.length > 0 ? [`You may not list ${names(refused, refused.length)} here, so they aren't on this map.`] : []), ...once],
      });
    } finally {
      await opened.session.stop();
    }
  });
}
