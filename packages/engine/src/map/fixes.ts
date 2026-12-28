/** What it takes for somebody to get somewhere when a NetworkPolicy is in the way: which lines, and where they go. */

import { stringify } from 'yaml';
import type { Party, Tried } from './access.js';
import { NAME, isOpenFor, portsIn, type Ports } from './reach.js';
import { labelsToPick, type World } from './world.js';

/** Lines of YAML for a `rule` that is there, or all of one that isn't, and then `name` is what to call it. */
export type Fix = { rule?: string; name?: string; where: string; yaml: string };

/** How a rule names somebody, when it can. Outside that is only the addresses it's about, for as far as those are known. */
function peersOf({ runner, id, name }: Party, needs: readonly Tried[]): Record<string, unknown>[] {
  if (runner !== undefined) { const matchLabels = labelsToPick(runner); return matchLabels ? [{ podSelector: { matchLabels } }] : []; }
  if (id !== 'Outside') return [{ namespaceSelector: { matchLabels: { [NAME]: name } } }];
  const known = needs.flatMap(({ address }) => (address === undefined ? [] : [`${address}/32`]));
  return [...new Set(known.length < needs.length ? ['0.0.0.0/0'] : known)].map((cidr) => ({ ipBlock: { cidr } }));
}

/**
 * One for each of the two that is in the way. It is one more in a list when there is a rule with a list for this
 * port, and else an entry for that rule. When only a rule for everything is in the way it is a new one: rules
 * add up, and what was made to keep everybody out should go on doing that.
 */
export function fixesFor({ rules, where: { namespace } }: World, from: Party, to: Party, needs: readonly Tried[]): Fix[] {
  const ways = [
    { way: 'Egress', key: 'egress', list: 'to', me: from, other: to, says: 'leaves' },
    { way: 'Ingress', key: 'ingress', list: 'from', me: to, other: from, says: 'enters' },
  ] as const;
  return ways.flatMap(({ way, key, list, me, other, says }): Fix[] => {
    const shut = needs.filter((one) => !isOpenFor(one.reach[says], one)), passes = (ports: Ports): boolean => shut.every((one) => isOpenFor(ports, one));
    const peers = peersOf(other, shut), matchLabels = me.runner && labelsToPick(me.runner);
    if (shut.length === 0 || peers.length === 0 || matchLabels === undefined) return [];
    // One that nobody knows the number of can be any port.
    const ports = new Map(shut.map(({ protocol, port }) => [`${protocol} ${String(port)}`, { ...(protocol !== 'TCP' && { protocol }), port }]));
    const on = shut.some(({ port }) => typeof port !== 'number') ? {} : { ports: [...ports.values()] };
    const write = (what: unknown): string => stringify(what).trimEnd(), entry = [{ [list]: peers, ...on }];
    const own = rules.filter((r) => !r.isForAll && r.types.includes(way) && r.runners.includes(me.runner!));
    const fits = own.find((r) => r[way].some((e) => passes(portsIn(e, to.side))));
    if (fits !== undefined) return [{ rule: fits.id, where: `${fits.name}, under ${key} › ${list}`, yaml: write(peers) }];
    if (own[0] !== undefined) return [{ rule: own[0].id, where: `${own[0].name}, under ${key}`, yaml: write(entry) }];
    const free = (name: string, n = 1): string => { const one = n === 1 ? name : `${name}-${String(n)}`; return rules.some((r) => r.name === one) ? free(name, n + 1) : one; };
    const name = free(`${me.name}-${list}-${other.name}`);
    const metadata = { name, ...(namespace !== '' && { namespace }) }, spec = { podSelector: { matchLabels }, policyTypes: [way], [key]: entry };
    return [{ name, where: 'a new NetworkPolicy', yaml: write({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata, spec }) }];
  });
}
