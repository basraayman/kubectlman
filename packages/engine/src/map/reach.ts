/**
 * Who may talk to whom, as far as the NetworkPolicies say. Whether they are kept is up to the network of the
 * cluster, and nobody here can tell. Where something isn't known the answer is that it may, because whoever
 * reads "blocked" goes looking for a rule.
 */

import net from 'node:net';
import { isRecord, isString, recordIn, recordsIn } from '../json.js';
import { names } from './words.js';

export type Labels = Readonly<Record<string, string>>;
/** Without a protocol it's every one of them. `at` is `in 10.20.0.0/16`: which addresses it's open for, when that isn't all of them and nobody here knows the address. */
type Open = { protocol: string; from: number; to: number; at?: string };
export type Ports = 'all' | Open[];
/** One end of a connection: a pod, or all the pods that are made the same way. */
export type Side = {
  namespace: string;
  labels: Labels;
  /** Of pods somewhere else: whether nobody could read their labels, and those of a namespace that is only known by them. */
  isUnread?: boolean; spaceLabels?: Labels;
  ips?: readonly string[];
  /** The ports its containers say they have. Left out when nobody can tell. */
  ports?: readonly { name?: string; containerPort?: number; protocol?: string }[];
  hostNetwork?: boolean;
};
/** Somewhere outside the cluster, by its address. */
export type Far = { address: string };
/** What a call is about. The port is the one of a pod, and not everybody can tell which one that is. */
export type About = { protocol: string; port?: number | string | undefined };
/**
 * `by` are the policies that let it through. When none does, `out` and `into` are the ones in the way, of who it
 * comes from and who it goes to. `leaves` and `enters` are what each of the two lets through by itself.
 * `isAsked` is whether one lets it in because it asks for its namespace, and not because it lets everybody in.
 */
export type Reach = { ports: Ports; by: string[]; out: string[]; into: string[]; leaves: Ports; enters: Ports; isAsked: boolean };

/** Every namespace has this one, whatever else it has. */
export const NAME = 'kubernetes.io/metadata.name';

/**
 * Whether a selector picks what has these labels. An empty one picks everything, and one that isn't there nothing.
 * @param isKnown false for a label that nobody could read, and then what is asked of it doesn't count
 */
export function matches(selector: unknown, labels: Labels, isKnown: (key: string) => boolean = () => true): boolean {
  if (!isRecord(selector)) return false;
  return Object.entries(recordIn(selector.matchLabels)).every(([key, value]) => !isKnown(key) || labels[key] === value)
    && recordsIn(selector.matchExpressions).every(({ key, operator, values }) => {
      if (isString(key) && !isKnown(key)) return true;
      const has = isString(key) && Object.hasOwn(labels, key);
      const among = has && Array.isArray(values) && values.includes(labels[key]);
      return operator === 'In' ? among : operator === 'NotIn' ? !among : operator === 'Exists' ? has : operator === 'DoesNotExist' && !has;
    });
}

/** The namespaces a selector asks for by name, or nothing when it asks for something else. */
export function namesIn(selector: unknown): string[] | undefined {
  const { matchLabels, matchExpressions } = recordIn(selector);
  const [one, ...more] = [...Object.entries(recordIn(matchLabels)).map(([key, value]) => ({ key, operator: 'In', values: [value] })), ...recordsIn(matchExpressions)];
  return more.length === 0 && one?.key === NAME && one.operator === 'In' && Array.isArray(one.values) ? one.values.filter(isString) : undefined;
}

export const lets = (ports: Ports, protocol: string, port: number): boolean =>
  ports === 'all' || ports.some((p) => (p.protocol === protocol || p.protocol === '') && p.from <= port && port <= p.to);
/** What is open besides the port for names (DNS). Rules that shut all the rest leave that one open, so it says nothing about anything else. */
export const besidesNames = (ports: Ports): Ports => (ports === 'all' ? ports : ports.filter(({ from, to }) => from !== 53 || to !== 53));
/** Whether it gets through. When nobody knows the port, any that is open will do. */
export const isOpenFor = (ports: Ports, { protocol, port }: About): boolean =>
  (typeof port === 'number' ? lets(ports, protocol, port) : besidesNames(ports).length > 0);
/** Which addresses it gets through for, or '' when that is all of them. */
export function addressesFor(ports: Ports, about: About): string {
  const open = ports === 'all' ? [] : ports.filter((p) => isOpenFor([p], about));
  return open.some((p) => p.at === undefined) ? '' : [...new Set(open.map((p) => p.at!))].join(', or ');
}

/** What goes out of the one and into the other. */
const inBoth = (a: Ports, b: Ports): Ports => (a === 'all' ? b : b === 'all' ? a : a.flatMap((x) => b.flatMap((y) => {
  const [from, to] = [Math.max(x.from, y.from), Math.min(x.to, y.to)], at = [x.at, y.at].filter(Boolean).join(', and the one it comes from ');
  return (x.protocol === y.protocol || x.protocol === '' || y.protocol === '') && from <= to ? [{ protocol: x.protocol || y.protocol, from, to, ...(at !== '' && { at }) }] : [];
})));

/** Whether a block is every address there is. */
export const isEverywhere = (cidr: unknown): boolean => /^(0\.0\.0\.0|::)\/0$/.test(String(cidr));
/** Which addresses these are for: `in 10.20.0.0/16 and outside 10.20.5.0/24`. It's '' when that is any, or when one goes by what something is. */
function addressesIn(peers: readonly Record<string, unknown>[]): string {
  const each = peers.map(({ ipBlock }) => {
    const { cidr, except } = recordIn(ipBlock), but = Array.isArray(except) ? except.filter(isString) : [];
    return [isRecord(ipBlock) && !isEverywhere(cidr) && `in ${String(cidr)}`, but.length > 0 && `outside ${names(but)}`].filter(Boolean).join(' and ');
  });
  return each.includes('') ? '' : [...new Set(each)].join(', or ');
}

function listOf(ranges: unknown): net.BlockList {
  const list = new net.BlockList();
  for (const range of Array.isArray(ranges) ? ranges : []) {
    const [address = '', prefix] = String(range).split('/');
    list.addSubnet(address, Number(prefix), net.isIPv6(address) ? 'ipv6' : 'ipv4');
  }
  return list;
}

/** Whether one of these addresses is in the block. Somebody outside, and a pod that has none yet, can have any. */
function isIn({ cidr, except }: Record<string, unknown>, ips: readonly string[] = []): boolean {
  if (ips.length === 0) return true;
  try {
    const [block, holes] = [listOf([cidr]), listOf(except)];
    return ips.some((ip) => {
      const family = net.isIPv6(ip) ? 'ipv6' : 'ipv4';
      return block.check(ip, family) && !holes.check(ip, family);
    });
  } catch {
    return true;
  }
}

/** The ports a rule names, on the pod it goes to: a port can go by the name it has there. */
export function portsIn(rule: Record<string, unknown>, to: Side | undefined): Ports {
  const named = recordsIn(rule.ports);
  if (named.length === 0) return 'all';
  const found: Open[] = [];
  for (const { port, endPort, protocol = 'TCP' } of named) {
    const number = Number(port ?? 1);
    if (!isString(protocol)) continue;
    if (Number.isInteger(number)) found.push({ protocol, from: number, to: port === undefined || port === null ? 65535 : Number(endPort ?? number) });
    else if (to?.ports === undefined) return 'all';
    else for (const p of to.ports) if (p.name === port && (p.protocol ?? 'TCP') === protocol) found.push({ protocol, from: p.containerPort ?? 0, to: p.containerPort ?? 0 });
  }
  return found;
}

export type Policy = { name: string; namespace: unknown; selector: Record<string, unknown>; types: readonly unknown[]; Ingress: Record<string, unknown>[]; Egress: Record<string, unknown>[] };

/** What a NetworkPolicy says, or nothing for one that no cluster would take. */
export function readPolicy(policy: unknown): Policy[] {
  const { metadata, spec } = recordIn(policy);
  const { name, namespace } = recordIn(metadata);
  const { podSelector, policyTypes, ingress, egress } = recordIn(spec);
  const selector = podSelector ?? {};
  if (!isString(name) || !isRecord(spec) || !isRecord(selector)) return [];
  // One that doesn't say is about what comes in, and about what goes out too when it has something on that.
  const types = Array.isArray(policyTypes) ? policyTypes : ['Ingress', ...(egress ? ['Egress'] : [])];
  return [{ name, namespace, selector, types, Ingress: recordsIn(ingress), Egress: recordsIn(egress) }];
}

/**
 * Reads the policies once, and then says for any two what may go from one to the other. A side that is left
 * out is somewhere outside the cluster, and nobody knows where.
 * @param spaces the labels of the namespaces, for as far as they could be read
 */
export function createReach(policies: readonly unknown[], spaces: ReadonlyMap<string, Labels>): (from?: Side, to?: Side | Far) => Reach {
  const all = policies.flatMap(readPolicy);

  const ipsOf = (one: Side | Far | undefined): readonly string[] => (one === undefined ? [] : 'address' in one ? [one.address] : one.ips ?? []);
  const isPeer = (peer: Record<string, unknown>, other: Side | Far | undefined, namespace: unknown): boolean => {
    if (isRecord(peer.ipBlock)) return isIn(peer.ipBlock, ipsOf(other));
    if (other === undefined || 'address' in other || (!isRecord(peer.namespaceSelector) && !isRecord(peer.podSelector))) return false;
    // It has the address of its node, and what a selector makes of that is different for every network.
    if (other.hostNetwork) return true;
    const read = other.spaceLabels ?? spaces.get(other.namespace);
    return (isRecord(peer.namespaceSelector)
      ? matches(peer.namespaceSelector, { ...read, [NAME]: other.namespace }, (key) => read !== undefined || key === NAME)
      : other.namespace === namespace) && (!isRecord(peer.podSelector) || other.isUnread === true || matches(peer.podSelector, other.labels));
  };

  /** The policies about one side. A big namespace has thousands of pairs, and always the same sides. */
  const known = new WeakMap<Side, Record<'Ingress' | 'Egress', Policy[]>>();
  const aboutOf = (me: Side): Record<'Ingress' | 'Egress', Policy[]> => {
    const got = known.get(me) ?? (() => {
      const mine = me.hostNetwork ? [] : all.filter((p) => p.namespace === me.namespace && matches(p.selector, me.labels));
      return { Ingress: mine.filter((p) => p.types.includes('Ingress')), Egress: mine.filter((p) => p.types.includes('Egress')) };
    })();
    known.set(me, got);
    return got;
  };

  /** What one of the two has to say about it. */
  const say = (me: Side | undefined, other: Side | Far | undefined, way: 'Ingress' | 'Egress', to: Side | undefined): { ports: Ports; by: string[]; about: string[]; isAsked: boolean } => {
    const about = me === undefined ? [] : aboutOf(me)[way];
    if (about.length === 0) return { ports: 'all', by: [], about: [], isAsked: false };
    const by = new Set<string>();
    const some: Open[] = [];
    let ports: Ports = [], isAsked = false;
    for (const policy of about) {
      for (const rule of policy[way]) {
        const peers = recordsIn(way === 'Ingress' ? rule.from : rule.to), fits = peers.filter((peer) => isPeer(peer, other, policy.namespace));
        if (peers.length > 0 && fits.length === 0) continue;
        const more = portsIn(rule, to), at = ipsOf(other).length > 0 ? '' : addressesIn(fits);
        if (more.length > 0) { by.add(policy.name); isAsked ||= fits.some((peer) => isRecord(peer.namespaceSelector)); }
        if (at !== '') some.push(...(more === 'all' ? [{ protocol: '', from: 1, to: 65535 }] : more).map((p) => ({ ...p, at })));
        else ports = ports === 'all' || more === 'all' ? 'all' : [...ports, ...more];
      }
    }
    // What is open for every address is open for those too.
    if (ports !== 'all') ports = [...ports, ...some.filter((p) => !(ports as Open[]).some((q) => q.protocol === p.protocol && q.from <= p.from && p.to <= q.to))];
    return { ports, by: [...by], about: about.map(({ name }) => name), isAsked };
  };

  return (from, to) => {
    const pod = to !== undefined && 'address' in to ? undefined : to, [out, into] = [say(from, to, 'Egress', pod), say(pod, from, 'Ingress', pod)];
    const ports = inBoth(out.ports, into.ports), each = { leaves: out.ports, enters: into.ports, isAsked: into.isAsked };
    if (ports.length > 0) return { ports, by: [...new Set([...out.by, ...into.by])], out: [], into: [], ...each };
    // When both let something through, and never the same, it is up to both of them.
    const both = out.ports.length > 0 && into.ports.length > 0;
    return { ports, by: [], out: both || out.ports.length === 0 ? out.about : [], into: both || into.ports.length === 0 ? into.about : [], ...each };
  };
}
