/** What is in a namespace and how it belongs together, for the page to draw. See `map/map.ts`. */

import { findType, inventoryTypes, type ResourceType } from '../capabilities.js';
import { at, isRecord, isString, textAt } from '../json.js';
import { mapOf } from '../map/map.js';
import { ASKED } from '../map/nodes.js';
import { disksOfWaiting } from '../map/placement.js';
import { names, severalOf } from '../map/words.js';
import { signInTrouble } from '../proxy.js';
import { NAMESPACE } from './clusters.js';
import { readObjects, readTypes } from './objects.js';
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
   * are read anyway. With `nodes` it is also about where everything runs, which takes a look at the whole cluster.
   * With the `origin` of an assistant, everything this runs is for that assistant.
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
    const { namespace = target.namespace, nodes: isWhere, origin } = isRecord(req.body) ? req.body : {}, assistant = at(origin, 'assistant') === true;
    if (!isString(namespace) || !NAMESPACE.test(namespace)) return reply.code(400).send({ error: 'bad-namespace', reason: 'that is not a name a namespace can have' });
    const { binary, unmet, reason } = await deps.binaryFor(target);
    if (binary === undefined) return reply.code(503).send({ error: 'no-kubectl', unmet, reason });

    signIns.wanted(id);
    const { catalogue, permissions, notes, signIn } = await snapshotFor(deps, target, binary, namespace, false, assistant);
    const mayList = new Set(inventoryTypes(catalogue, permissions).map(({ type }) => type));
    const refused: string[] = [];
    const nodeType = isWhere === true ? findType(catalogue, 'nodes') : undefined, maySeeNodes = nodeType !== undefined && mayList.has(nodeType);
    const commands = READ.map((row) => row.flatMap((spelled): ResourceType[] => {
      const type = findType(catalogue, spelled);
      if (type === undefined) return [];
      if (mayList.has(type)) return [type];
      if (!ASIDE.includes(spelled)) refused.push(severalOf(type.kind));
      return [];
    })).filter((types) => types.length > 0);
    if (maySeeNodes) commands.push([nodeType]);

    const readAt = new Date();
    if (commands.length === 0) return reply.code(200).send({ ...mapOf([], { namespace, live: true, now: readAt.getTime(), read: [] }), namespaces: [], unread: notes, readAt, ...signIn });
    const problems: string[] = [];
    const opened = await openReusableSession(deps, target, binary, true, assistant);
    try {
      const place = (types: readonly ResourceType[]) => ({ deps, read: discoveryRead, opened, scope: types[0]!.namespaced ? namespace : '', notes: problems });
      const [got, load] = await Promise.all([
        Promise.all(commands.map((types) => readTypes(place(types), types))),
        maySeeNodes ? discoveryRead(deps, opened.base, opened.session, [...ASKED], `kubectl ${ASKED.join(' ').slice(0, 100)}…`, deps.timeoutMs) : undefined,
      ]);
      const objects = got.flatMap((g) => g.objects);
      const [disks, volume] = [maySeeNodes ? disksOfWaiting(objects) : [], findType(catalogue, 'persistentvolumes')];
      if (disks.length > 0 && volume !== undefined) objects.push(...await readObjects({ ...place([volume]), notes: [], mayBeGone: true }, disks.map((name) => ({ type: volume, name }))));
      const map = mapOf(objects, {
        namespace, live: true, now: readAt.getTime(), read: got.flatMap(({ whole }) => whole), ...(isWhere === true && { placement: load?.stdout === undefined ? {} : { asked: load.stdout } }),
      });
      if (load?.problem !== undefined) problems.push(/forbidden/i.test(load.problem) ? "You may not list the pods of other namespaces, so this map can't tell how full the nodes are." : load.problem);
      const namespaces = [...new Set(objects.filter((o) => at(o, 'kind') === 'Namespace').map((o) => textAt(o, 'metadata', 'name')))].sort();
      // When a cluster says no it says it to every command, and once is enough.
      const once = [...new Map(problems.map((p) => [p.replace(/^`[^`]*` /, ''), p])).values()];
      const nobody = signInTrouble(opened.session);
      return await reply.code(200).send({
        ...map, namespaces, readAt, ...nobody?.says,
        unread: nobody !== undefined ? [nobody.why] : [
          ...(refused.length > 0 ? [`You may not list ${names(refused, refused.length)} here, so they aren't on this map.`] : []),
          ...(isWhere === true && !maySeeNodes ? ['You may not list the nodes, so this map only has their names.'] : []), ...once,
        ],
      });
    } finally {
      await opened.session.stop();
    }
  });
}
