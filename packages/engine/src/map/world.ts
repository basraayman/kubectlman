/**
 * Who belongs to whom in a namespace, out of the objects themselves: which pods are of what, who a Service
 * finds, where a request goes that comes in, and what everything is made with. It asks nobody anything.
 *
 * An object can come out of a file that somebody is still writing, so nothing is taken to be there.
 */

import { everyNamespaceHas } from '../capabilities.js';
import { at, isString, recordIn, recordsIn, textAt } from '../json.js';
import { redactWords } from '../trace.js';
import { why, type KubeEvent, type KubeObject, type Why } from '../why.js';
import { createReach, matches, readPolicy, type Far, type Labels, type Policy, type Reach, type Side } from './reach.js';
import { asksNothing } from './words.js';

export type Where = {
  namespace: string;
  /** Whether this comes out of a cluster. Files have no pods, and what isn't in them can be somewhere else. */
  live: boolean;
  now: number;
  /** The kinds of which everything is here, so that one that isn't here isn't there. */
  read: readonly string[];
  /** Given when somebody wants to know where it runs, with what `kubectl` said to `ASKED` for as far as it did. */
  placement?: { asked?: string };
};
export type Obj = { kind: string; name: string; labels: Labels; spec: Record<string, unknown>; raw: Record<string, unknown> };
export type Pod = { name: string; state: 'ready' | 'starting' | 'stuck' | 'done'; node?: string; words?: string };
/** Whatever has pods: a Deployment, a CronJob, an object of a kind nobody has heard of, or a pod that nobody made. */
export type Runner = {
  id: string; kind: string; name: string;
  /** What is in its pods, and how the network sees them. */
  spec: Record<string, unknown>; side: Side;
  pods: Pod[]; wants?: number;
  /** A Job that did what it had to do. Its pods can be gone by then. */
  isDone: boolean;
  /** Why it isn't as it should be. */
  trouble?: Why;
  object?: Obj;
  isPickedBy: (selector: unknown) => boolean;
};
export type Port = { name: string; port: number; target: number | string; protocol: string; speaks: string; node?: number };
export type Service = {
  id: string; name: string; type: string; selector: Labels; ports: Port[]; headless: boolean; externalName: string; addresses: string[]; runners: Runner[]; object: Obj;
};
/** One path of what comes in. A Service somewhere else has a `namespace`. */
export type Route = { host: string; path: string; service: string; namespace?: string; port?: number | string };
/** An Ingress, or an HTTPRoute, which says the same in other words. */
export type Entry = {
  id: string; kind: string; name: string; hosts: string[]; routes: Route[]; certificates: { secret: string; hosts: string[] }[];
  /** Who lets it in: a class, or a Gateway. `speaks` is undefined when nobody here knows. */
  by: string; addresses: string[]; speaks?: string[];
};
export type Use = {
  kind: 'ConfigMap' | 'Secret' | 'PersistentVolumeClaim' | 'ServiceAccount'; name: string; by: 'env' | 'file' | 'disk' | 'account' | 'image'; as: string;
  /** It may be missing, and a change to it only gets there with a restart. */
  optional: boolean; isCopy: boolean;
  /** One for each pod: these names, and `name` is what they have in common. */
  each?: string[];
};
export type Rule = Policy & { id: string; isForAll: boolean; runners: Runner[] };
export type World = {
  where: Where; runners: Runner[]; services: Service[]; entries: Entry[]; rules: Rule[];
  of: (kind: string) => Obj[];
  /** The kinds there is something of. */
  kinds: readonly string[];
  reach: (from?: Side, to?: Side | Far) => Reach;
  usesOf: (runner: Runner) => Use[];
  whyOf: (object: Obj) => Why | undefined;
  /** In a sentence, what this comes from and can put it back. Of a cluster only: a file is where it comes from. */
  madeBy: (id: string) => string | undefined;
  /** Whether all pods are here, so that what finds none really has none. */
  knowsPods: boolean;
  /** The addresses of the nodes they are on. */
  nodes: ReadonlySet<string>;
  count: number;
};

/** The kinds that make pods. A ReplicaSet and a Job can be made by something else in turn, and then it is about that. */
const MAKERS = ['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'ReplicationController', 'Job', 'CronJob'];
export const makesPods = (kind: unknown): boolean => kind === 'Pod' || MAKERS.includes(String(kind));
const NOT_IN_A_NAMESPACE = ['Node', 'Namespace', 'PersistentVolume'];
/** Kubernetes gives pods these labels, so they are in no file, and a selector that asks for one can still be right. */
export const ADDED = /^(pod-template-hash|controller-revision-hash|pod-template-generation|job-name|controller-uid|statefulset\.kubernetes\.io\/pod-name|apps\.kubernetes\.io\/pod-index|batch\.kubernetes\.io\/.*)$/;

const labelsIn = (v: unknown): Labels => Object.fromEntries(Object.entries(recordIn(v)).filter((e): e is [string, string] => isString(e[1])));
const wholeNumber = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) ? v : undefined);
/** Ports are written as a number, as a number between quotes, and by their name. */
const portIn = (v: unknown): number | string | undefined => (isString(v) && /^\d+$/.test(v) ? Number(v) : isString(v) && v !== '' ? v : wholeNumber(v));
const unique = <T>(list: readonly T[]): T[] => [...new Set(list)];
const templateOf = ({ kind, raw }: Obj): unknown => (kind === 'Pod' ? raw : kind === 'CronJob' ? at(raw, 'spec', 'jobTemplate', 'spec', 'template') : at(raw, 'spec', 'template'));
const containersIn = (spec: unknown): Record<string, unknown>[] => [...recordsIn(at(spec, 'initContainers')), ...recordsIn(at(spec, 'containers'))];
const addressesIn = (status: unknown): string[] => recordsIn(at(status, 'loadBalancer', 'ingress')).map((a) => textAt(a, 'ip') || textAt(a, 'hostname')).filter(Boolean);

/** Who made this, for as far as it says. Its labels know the Deployment, so nobody has to read ReplicaSets for that. */
function makerOf({ raw, labels }: Obj): string | undefined {
  const owners = recordsIn(at(raw, 'metadata', 'ownerReferences'));
  const { kind, name } = owners.find((o) => o.controller === true) ?? owners[0] ?? {};
  // A pod that a node runs out of a file of its own belongs to nothing else.
  if (!isString(kind) || !isString(name) || kind === 'Node') return undefined;
  for (const [label, maker] of [['pod-template-hash', 'Deployment'], ['rollouts-pod-template-hash', 'Rollout']] as const) {
    const end = `-${labels[label] ?? ''}`;
    if (kind === 'ReplicaSet' && end !== '-' && name.endsWith(end)) return `${maker}/${name.slice(0, -end.length)}`;
  }
  return `${kind}/${name}`;
}

/** What leaves its name on everything it makes, and when that is made again. Flux can use Helm, so it comes first. */
const MADE_BY = [
  ['helm.toolkit.fluxcd.io/name', 'Flux HelmRelease', 'Flux'], ['kustomize.toolkit.fluxcd.io/name', 'Flux Kustomization', 'Flux'],
  ['argocd.argoproj.io/tracking-id', 'Argo CD application', 'the next sync'], ['meta.helm.sh/release-name', 'Helm release', 'the next upgrade'],
] as const;
function madeBy({ raw, labels }: Obj): string | undefined {
  const { annotations, ownerReferences } = recordIn(raw.metadata), marks = { ...labels, ...labelsIn(annotations) };
  const says = (what: string, name: string, who: string): string => `It comes from the ${what} ${name}, and ${who} can undo a change by hand.`;
  for (const [key, what, who] of MADE_BY) if (marks[key]) return says(what, marks[key].split(':')[0]!, who);
  // What Kubernetes makes of something else, such as the claims of a StatefulSet, it doesn't put back. Its own kinds have a group without a dot.
  const owner = recordsIn(ownerReferences).find((o) => /^[^/]*\..*\//.test(String(o.apiVersion)) && isString(o.kind) && isString(o.name));
  return owner && says(String(owner.kind), String(owner.name), 'that');
}

/** The labels to pick its pods by, or nothing when they have none that stay the same. */
export function labelsToPick({ object, side }: Runner): Labels | undefined {
  const lasting = (labels: unknown): [string, string][] => Object.entries(labelsIn(labels)).filter(([key]) => !ADDED.test(key));
  const [asked, own] = [lasting(at(object?.spec, 'selector', 'matchLabels')), lasting(side.labels)];
  return asked.length + own.length === 0 ? undefined : Object.fromEntries(asked.length > 0 ? asked : own);
}

function readable(value: unknown, { namespace, live }: Where): Obj[] {
  const { kind, metadata, spec } = recordIn(value);
  const { name, namespace: own, labels } = recordIn(metadata);
  if (!isString(kind) || !isString(name) || everyNamespaceHas(kind, name)) return [];
  const isHere = own ? own === namespace : !live || NOT_IN_A_NAMESPACE.includes(kind);
  return isHere ? [{ kind, name, labels: labelsIn(labels), spec: recordIn(spec), raw: value as Record<string, unknown> }] : [];
}

/** What the pods of this are made with. The value of a setting is no business of this, only where it comes from. */
function usesIn({ kind, name, spec, object }: Runner): Use[] {
  const uses: Use[] = [];
  const add = (use: Pick<Use, 'kind' | 'by'> & { name: unknown; as: string; optional?: unknown; isCopy?: boolean; each?: string[] }): void => {
    if (isString(use.name) && use.name !== '') uses.push({ ...use, name: use.name, optional: use.optional === true, isCopy: use.isCopy === true });
  };
  const containers = containersIn(spec);
  for (const container of containers) {
    for (const { name: as, valueFrom } of recordsIn(container.env)) {
      for (const [kind, ref] of [['Secret', 'secretKeyRef'], ['ConfigMap', 'configMapKeyRef']] as const) {
        const { name, optional } = recordIn(at(valueFrom, ref));
        add({ kind, by: 'env', name, as: String(as), optional });
      }
    }
    for (const from of recordsIn(container.envFrom)) {
      for (const [kind, ref] of [['Secret', 'secretRef'], ['ConfigMap', 'configMapRef']] as const) {
        const { name, optional } = recordIn(from[ref]);
        add({ kind, by: 'env', name, as: '', optional });
      }
    }
  }
  const mounts = containers.flatMap((c) => recordsIn(c.volumeMounts));
  const mountOf = (volume: unknown): { as: string; isCopy: boolean } => {
    const mount = mounts.find((m) => m.name === volume);
    return { as: textAt(mount, 'mountPath'), isCopy: textAt(mount, 'subPath') !== '' };
  };
  for (const volume of recordsIn(at(spec, 'volumes'))) {
    const mount = mountOf(volume.name);
    for (const { configMap, secret } of [volume, ...recordsIn(at(volume, 'projected', 'sources'))]) {
      add({ kind: 'ConfigMap', by: 'file', name: at(configMap, 'name'), optional: at(configMap, 'optional'), ...mount });
      add({ kind: 'Secret', by: 'file', name: at(secret, 'secretName') ?? at(secret, 'name'), optional: at(secret, 'optional'), ...mount });
    }
    add({ kind: 'PersistentVolumeClaim', by: 'disk', name: at(volume, 'persistentVolumeClaim', 'claimName'), as: mount.as });
  }
  for (const template of recordsIn(at(object?.spec, 'volumeClaimTemplates'))) {
    const disk = textAt(template, 'metadata', 'name');
    const all = Array.from({ length: Math.min(wholeNumber(object?.spec.replicas) ?? 1, 1000) }, (_, i) => `${disk}-${name}-${String(i)}`);
    if (kind === 'StatefulSet' && disk !== '') add({ kind: 'PersistentVolumeClaim', by: 'disk', name: `${disk}-${name}`, as: mountOf(disk).as, each: all });
  }
  for (const { name: secret } of recordsIn(at(spec, 'imagePullSecrets'))) add({ kind: 'Secret', by: 'image', name: secret, as: '' });
  const account = textAt(spec, 'serviceAccountName') || textAt(spec, 'serviceAccount');
  if (!everyNamespaceHas('ServiceAccount', account)) add({ kind: 'ServiceAccount', by: 'account', name: account, as: '' });
  // A pod in a cluster has this as well, and everybody has it.
  return uses.filter((use) => !everyNamespaceHas(use.kind, use.name));
}

function entriesIn(ingresses: readonly Obj[], routes: readonly Obj[], gateways: readonly Obj[]): Entry[] {
  const fromIngress = ({ kind, name, spec, raw }: Obj): Entry => {
    const goesTo = (backend: unknown): Pick<Route, 'service' | 'port'> => {
      const port = portIn(at(backend, 'service', 'port', 'number') ?? at(backend, 'service', 'port', 'name'));
      return { service: textAt(backend, 'service', 'name'), ...(port !== undefined && { port }) };
    };
    const rules = recordsIn(spec.rules).map((rule) => ({ host: textAt(rule, 'host'), paths: recordsIn(at(rule, 'http', 'paths')) }));
    const all = [...rules.flatMap(({ host, paths }) => paths.map((p) => ({ host, path: textAt(p, 'path') || '/', ...goesTo(p.backend) }))), { host: '', path: '/', ...goesTo(spec.defaultBackend) }];
    const certificates = recordsIn(spec.tls).map((tls) => ({ secret: textAt(tls, 'secretName'), hosts: Array.isArray(tls.hosts) ? tls.hosts.filter(isString) : [] }));
    const isSafe = (host: string): boolean => certificates.some((c) => c.hosts.length === 0 || c.hosts.includes(host));
    const hosts = unique(all.filter((r) => r.service !== '').map((r) => r.host));
    return {
      id: `${kind}/${name}`, kind, name, hosts: hosts.filter(Boolean), routes: all.filter((r) => r.service !== ''), certificates: certificates.filter((c) => c.secret !== ''),
      by: textAt(spec, 'ingressClassName') || textAt(raw, 'metadata', 'annotations', 'kubernetes.io/ingress.class'),
      addresses: addressesIn(raw.status), speaks: unique(hosts.map((host) => (isSafe(host) ? 'HTTPS 443' : 'HTTP 80'))).sort(),
    };
  };
  const fromRoute = ({ kind, name, spec }: Obj): Entry => {
    const hosts = Array.isArray(spec.hostnames) ? spec.hostnames.filter(isString) : [];
    const [parent] = recordsIn(spec.parentRefs);
    const gateway = gateways.find((g) => g.name === parent?.name && !parent.namespace);
    const listeners = recordsIn(gateway?.spec.listeners).filter((l) => parent?.sectionName === undefined || l.name === parent.sectionName);
    return {
      id: `${kind}/${name}`, kind, name, hosts, certificates: [], by: textAt(parent, 'name') + (textAt(parent, 'namespace') === '' ? '' : ` in ${textAt(parent, 'namespace')}`),
      addresses: recordsIn(at(gateway?.raw, 'status', 'addresses')).map((a) => textAt(a, 'value')).filter(Boolean),
      ...(listeners.length > 0 && { speaks: unique(listeners.map((l) => `${String(l.protocol)} ${String(l.port)}`)) }),
      routes: recordsIn(spec.rules).flatMap((rule) => {
        const paths = recordsIn(rule.matches).map((m) => textAt(m, 'path', 'value') || '/');
        const backends = recordsIn(rule.backendRefs).filter((b) => (b.kind ?? 'Service') === 'Service' && isString(b.name));
        return unique(paths.length > 0 ? paths : ['/']).flatMap((path) => backends.map((b) => {
          const [port, namespace] = [portIn(b.port), textAt(b, 'namespace')];
          return { host: hosts[0] ?? '', path, service: String(b.name), ...(port !== undefined && { port }), ...(namespace !== '' && { namespace }) };
        }));
      }),
    };
  };
  return [...ingresses.map(fromIngress), ...routes.map(fromRoute)];
}

export function createWorld(objects: readonly unknown[], where: Where): World {
  const { namespace, live, now, read } = where;
  // Without its pods there is little to say about how something is doing. Files have none to begin with.
  const knowsPods = !live || read.includes('Pod');
  const all = objects.flatMap((o) => readable(o, where));
  const of = (kind: string): Obj[] => all.filter((o) => o.kind === kind);
  const events = of('Event').map(({ raw }) => raw as KubeEvent);
  const byId = new Map(all.map((o) => [`${o.kind}/${o.name}`, o]));

  const whyOf = (object: Obj, pods: readonly Obj[] = []): Why | undefined => {
    const got = why(object.raw as KubeObject, { events, pods: pods.map((p) => p.raw as KubeObject) }, now);
    return got && { ...got, words: redactWords(got.words) };
  };
  const isDone = ({ raw }: Obj): boolean => recordsIn(at(raw, 'status', 'conditions')).some((c) => c.type === 'Complete' && c.status === 'True');

  function podOf(pod: Obj): Pod | undefined {
    const { name, spec, raw } = pod;
    const node = textAt(spec, 'nodeName');
    const about = { name, ...(node !== '' && { node }) };
    if (at(raw, 'status', 'phase') === 'Succeeded') return { ...about, state: 'done' };
    const { state, words } = whyOf(pod) ?? {};
    // One that failed stays in the list, and its ReplicaSet has made another one by then.
    const isReplaced = state === 'failed' && recordsIn(at(raw, 'metadata', 'ownerReferences')).some((o) => o.kind === 'ReplicaSet');
    if (state === 'stopping' || isReplaced) return undefined;
    const isReady = state === 'ready' || (state === undefined && recordsIn(at(raw, 'status', 'conditions')).some((c) => c.type === 'Ready' && c.status === 'True'));
    return isReady ? { ...about, state: 'ready' } : { ...about, state: state === 'stuck' || state === 'failed' ? 'stuck' : 'starting', ...(words !== undefined && { words }) };
  }

  // Of a CronJob only the last run says something about now.
  const madeAt = ({ raw }: Obj): string => textAt(raw, 'metadata', 'creationTimestamp');
  const cronJobOf = (job: Obj): string | undefined => { const maker = makerOf(job); return maker?.startsWith('CronJob/') && byId.has(maker) ? maker : undefined; };
  const lastRun = new Map<string, Obj>();
  for (const job of of('Job').sort((a, b) => madeAt(a).localeCompare(madeAt(b)))) { const id = cronJobOf(job); if (id !== undefined) lastRun.set(id, job); }

  const groups = new Map<string, Obj[]>();
  for (const pod of live ? of('Pod') : []) {
    const id = makerOf(pod) ?? `Pod/${pod.name}`;
    const job = id.startsWith('Job/') ? byId.get(id) : undefined;
    const cron = job && cronJobOf(job);
    if (cron !== undefined && lastRun.get(cron) !== job) continue;
    groups.set(cron ?? id, [...groups.get(cron ?? id) ?? [], pod]);
  }

  function runnerOf(id: string, object: Obj | undefined, found: readonly Obj[]): Runner {
    const [kind = '', name = ''] = id.split('/');
    const kept = found.flatMap((pod) => { const state = podOf(pod); return state === undefined ? [] : [{ pod, state }]; });
    const [first] = kept;
    const template = object === undefined ? found[0]?.raw : templateOf(object);
    const spec = recordIn(at(template, 'spec'));
    const written = labelsIn(at(template, 'metadata', 'labels'));
    const wants = !knowsPods ? undefined : kind === 'DaemonSet' ? wholeNumber(at(object?.raw, 'status', 'desiredNumberScheduled')) : ['Job', 'CronJob', 'Pod'].includes(kind) || object === undefined ? undefined : wholeNumber(object.spec.replicas) ?? 1;
    const running = kind === 'CronJob' ? lastRun.get(id) : object;
    // The words for something that makes pods are good for a kind that nobody has heard of too.
    const explained = running !== undefined && ['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'Pod'].includes(running.kind) ? running
      : { ...(running ?? found[0]), raw: { ...running?.raw, kind: 'ReplicaSet' } } as Obj;
    const isAsked = live && (knowsPods || kept.length > 0) && wants !== 0 && !(kind === 'CronJob' && running === undefined) && !(running !== undefined && isDone(running)) && kept.every(({ state }) => state.state !== 'done');
    const trouble = isAsked ? whyOf(kind === 'Pod' ? found[0]! : explained, kept.map(({ pod }) => pod)) : undefined;
    return {
      id, kind, name, spec, pods: kept.map(({ state }) => state), ...(wants !== undefined && { wants }), ...(object !== undefined && { object }), isDone: object !== undefined && isDone(object),
      ...(trouble !== undefined && trouble.state !== 'ready' && trouble.state !== 'stopping' && { trouble }),
      side: {
        namespace, labels: first?.pod.labels ?? written, hostNetwork: spec.hostNetwork === true,
        ips: kept.flatMap(({ pod }) => recordsIn(at(pod.raw, 'status', 'podIPs')).map((p) => textAt(p, 'ip'))).filter(Boolean),
        ports: containersIn(spec).flatMap((c) => recordsIn(c.ports)).map((p) => ({ name: textAt(p, 'name'), containerPort: wholeNumber(p.containerPort) ?? 0, protocol: textAt(p, 'protocol') || 'TCP' })),
      },
      isPickedBy: (selector) => (first === undefined ? matches(selector, written, (key) => !ADDED.test(key)) : kept.some(({ pod }) => matches(selector, pod.labels))),
    };
  }

  const isMadeHere = (o: Obj): boolean => (o.kind === 'Pod' ? live || byId.has(makerOf(o) ?? '') : o.kind === 'ReplicaSet' ? makerOf(o) !== undefined : o.kind === 'Job' && cronJobOf(o) !== undefined);
  const makers = all.filter((o) => makesPods(o.kind) && !isMadeHere(o)).map((o) => `${o.kind}/${o.name}`);
  const runners = unique([...makers, ...groups.keys()]).map((id) => runnerOf(id, id.startsWith('Pod/') ? groups.get(id)?.[0] ?? byId.get(id) : byId.get(id), groups.get(id) ?? []));

  const services = of('Service').map((object): Service => {
    const { name, spec, raw } = object;
    const selector = labelsIn(spec.selector);
    const behind = Object.keys(selector).length === 0 ? [] : runners.filter((r) => r.isPickedBy({ matchLabels: selector }));
    const headless = spec.clusterIP === 'None';
    const ports = recordsIn(spec.ports).flatMap((p): Port[] => {
      const port = wholeNumber(p.port);
      if (port === undefined) return [];
      const protocol = textAt(p, 'protocol') || 'TCP';
      // Without an address of its own there is nothing that makes another port of it. And 0 says the same as nothing.
      const named = (headless ? undefined : portIn(p.targetPort)) || port;
      const target = isString(named) ? behind.flatMap((r) => r.side.ports ?? []).find((c) => c.name === named && c.protocol === protocol)?.containerPort ?? named : named;
      const node = wholeNumber(p.nodePort);
      return [{ name: textAt(p, 'name'), port, target, protocol, speaks: textAt(p, 'appProtocol'), ...(node !== undefined && { node }) }];
    });
    const type = textAt(spec, 'type') || 'ClusterIP';
    return { id: `Service/${name}`, name, type, selector, ports, headless, externalName: type === 'ExternalName' ? textAt(spec, 'externalName') : '', addresses: addressesIn(raw.status), runners: behind, object };
  });

  const policies = of('NetworkPolicy').map(({ raw }) => ({ ...raw, metadata: { ...recordIn(raw.metadata), namespace } }));
  const spaces = new Map(of('Namespace').map(({ name, labels }) => [name, labels]));
  return {
    where, of, runners, services, whyOf, knowsPods, kinds: unique(all.map(({ kind }) => kind)),
    madeBy: (id) => (live && byId.has(id) ? madeBy(byId.get(id)!) : undefined),
    nodes: new Set(of('Pod').flatMap(({ raw }) => [textAt(raw.status, 'hostIP'), ...recordsIn(at(raw, 'status', 'hostIPs')).map((p) => textAt(p, 'ip'))]).filter(Boolean)),
    entries: entriesIn(of('Ingress'), of('HTTPRoute'), of('Gateway')),
    rules: policies.flatMap(readPolicy).map((policy) => ({ ...policy, id: `NetworkPolicy/${policy.name}`, isForAll: asksNothing(policy.selector), runners: runners.filter((r) => r.isPickedBy(policy.selector)) })),
    reach: createReach(policies, spaces),
    usesOf: usesIn,
    count: all.filter(({ kind }) => kind !== 'Event' && !NOT_IN_A_NAMESPACE.includes(kind)).length,
  };
}
