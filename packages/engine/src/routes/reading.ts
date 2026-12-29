/** Everything in a namespace that says something about how it works, or in all of them. For a map, and for what needs attention. */

import { findType, inventoryTypes, type ResourceType } from '../capabilities.js';
import { at, textAt } from '../json.js';
import { ASKED } from '../map/nodes.js';
import { disksOfWaiting } from '../map/placement.js';
import { severalOf } from '../map/words.js';
import { signInTrouble } from '../proxy.js';
import { AT_ONCE, inTurn, readObjects, readTypes, type LiveObject, type Place } from './objects.js';
import type { clusterFor, Shared } from './shared.js';

/**
 * What it takes. Each of these is one command and they run at the same time, because kubectl asks for one
 * type after the other. Secrets aren't in it: what uses one has its name, and reading one takes a yes.
 */
const READ: readonly (readonly string[])[] = [
  ['pods', 'deployments.apps', 'statefulsets.apps', 'daemonsets.apps', 'cronjobs.batch', 'jobs.batch'],
  ['services', 'ingresses.networking.k8s.io', 'networkpolicies.networking.k8s.io', 'persistentvolumeclaims', 'horizontalpodautoscalers.autoscaling',
    'poddisruptionbudgets.policy', 'httproutes.gateway.networking.k8s.io', 'gateways.gateway.networking.k8s.io'],
  ['configmaps'], ['events'], ['namespaces'],
];
/** Nobody asked for these. They only say more about the rest. */
const ASIDE = ['events', 'namespaces'];

type Cluster = NonNullable<Awaited<ReturnType<typeof clusterFor>>>;
export type What = {
  namespace: string;
  /** All namespaces instead of that one. */
  everywhere?: boolean;
  /** The nodes too, and how full they are when `load` asks for that. */
  nodes?: boolean; load?: boolean;
  /** Everything this runs is for an assistant. */
  assistant?: boolean;
};
export type Reading = {
  objects: LiveObject[];
  /** The kinds of which this really is everything. */
  read: string[];
  /** What the pods on the nodes ask for, as `kubectl` said it. */
  load?: string;
  /** When it was read, which namespaces there are, and what is the matter with the sign-in: this goes along with every answer. */
  about: { readAt: Date; namespaces: string[] } & Record<string, unknown>;
  /** The kinds that this user may not list. */
  refused: string[];
  maySeeNodes: boolean;
  /** Why there is less than there could be. With `nothing` that is the only thing to say. */
  notes: string[]; nothing: boolean;
};

export async function readPlace({ discovery, signIns }: Shared, { deps, target, binary }: Cluster, { namespace, everywhere = false, nodes = false, load: isLoad = false, assistant = false }: What): Promise<Reading> {
  signIns.wanted(target.id);
  const { catalogue, permissions, notes, signIn } = await discovery.snapshotFor(deps, target, binary, namespace, false, assistant);
  const mayList = new Set(inventoryTypes(catalogue, permissions).map(({ type }) => type));
  const refused: string[] = [];
  const nodeType = nodes ? findType(catalogue, 'nodes') : undefined, maySeeNodes = nodeType !== undefined && mayList.has(nodeType);
  const commands = READ.map((row) => row.flatMap((spelled): ResourceType[] => {
    const type = findType(catalogue, spelled);
    if (type === undefined) return [];
    if (mayList.has(type)) return [type];
    if (!ASIDE.includes(spelled)) refused.push(severalOf(type.kind));
    return [];
  })).filter((types) => types.length > 0);
  if (maySeeNodes) commands.push([nodeType]);

  const readAt = new Date();
  if (commands.length === 0) return { objects: [], read: [], about: { readAt, namespaces: [], ...signIn }, refused, maySeeNodes, notes, nothing: refused.length === 0 };
  const problems: string[] = [];
  const opened = await discovery.openReusableSession(deps, target, binary, true, assistant);
  try {
    const turn = inTurn(AT_ONCE), read: Place['read'] = everywhere ? (...args) => turn(() => discovery.discoveryRead(...args)) : discovery.discoveryRead;
    const apart = { deps, read, opened, scope: '', notes: problems };
    // When all of it at once is too much, it takes the names of the namespaces to go on.
    const spaces = commands.find(([type]) => type!.kind === 'Namespace'), before = everywhere && spaces ? await readTypes(apart, spaces) : undefined;
    const all = (before?.objects ?? []).map((o) => textAt(o, 'metadata', 'name'));
    const place = ([type]: readonly ResourceType[]): Place => (!type!.namespaced ? apart : everywhere ? { ...apart, everywhere: all } : { ...apart, scope: namespace });
    const [got, load] = await Promise.all([
      Promise.all(commands.map((types) => (types === spaces && before) || readTypes(place(types), types))),
      isLoad && maySeeNodes ? discovery.discoveryRead(deps, opened.base, opened.session, [...ASKED], `kubectl ${ASKED.join(' ').slice(0, 100)}…`, deps.timeoutMs) : undefined,
    ]);
    const objects = got.flatMap((g) => g.objects);
    const [disks, volume] = [isLoad && maySeeNodes ? disksOfWaiting(objects) : [], findType(catalogue, 'persistentvolumes')];
    if (disks.length > 0 && volume !== undefined) objects.push(...await readObjects({ ...apart, notes: [], mayBeGone: true }, disks.map((name) => ({ type: volume, name }))));
    if (load?.problem !== undefined) problems.push(/forbidden/i.test(load.problem) ? "You may not list the pods of other namespaces, so this map can't tell how full the nodes are." : load.problem);
    const nobody = signInTrouble(opened.session);
    const namespaces = [...new Set(objects.filter((o) => at(o, 'kind') === 'Namespace').map((o) => textAt(o, 'metadata', 'name')))].sort();
    // When a cluster says no it says it to every command, and once is enough.
    const once = [...new Map(problems.map((p) => [p.replace(/^`[^`]*` /, ''), p])).values()];
    return {
      objects, read: got.flatMap(({ whole }) => whole), ...(load?.stdout !== undefined && { load: load.stdout }),
      about: { readAt, namespaces, ...nobody?.says }, refused, maySeeNodes, notes: nobody !== undefined ? [nobody.why] : once, nothing: nobody !== undefined,
    };
  } finally {
    await opened.session.stop();
  }
}
