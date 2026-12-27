/** What it takes for somebody to get somewhere when a NetworkPolicy is in the way: which lines, and where they go. */

import { stringify } from 'yaml';
import { isOpenFor, type Need, type Party } from './access.js';
import { NAME, portsIn, type Ports, type Reach } from './reach.js';
import { labelsToPick, type World } from './world.js';

/** Lines of YAML for a `rule` that is there, or all of one that isn't, and then `name` is what to call it. */
export type Fix = { rule?: string; name?: string; where: string; yaml: string };

/** How a rule names somebody, when it can. */
function peerOf({ runner, id, name }: Party): Record<string, unknown> | undefined {
  if (runner !== undefined) { const matchLabels = labelsToPick(runner); return matchLabels && { podSelector: { matchLabels } }; }
  return id === 'Outside' ? { ipBlock: { cidr: '0.0.0.0/0' } } : { namespaceSelector: { matchLabels: { [NAME]: name } } };
}

/**
 * One for each of the two that is in the way. It is one more in a list when there is a rule with a list for this
 * port, and else an entry for that rule. When only a rule for everything is in the way it is a new one: rules
 * add up, and what was made to keep everybody out should go on doing that.
 */
export function fixesFor({ rules, where: { namespace } }: World, from: Party, to: Party, { leaves, enters }: Reach, need: Need): Fix[] {
  // Which port that is on a pod somewhere else is up to a Service that isn't here.
  const about: Pick<Need, 'protocol' | 'port'> = to.id.startsWith('Space/') ? { protocol: need.protocol } : need;
  const passes = (ports: Ports): boolean => isOpenFor(ports, about);
  const on = about.port === undefined ? {} : { ports: [{ ...(about.protocol !== 'TCP' && { protocol: about.protocol }), port: about.port }] };
  const ways = [
    { way: 'Egress', key: 'egress', list: 'to', me: from, other: to, isOpen: passes(leaves) },
    { way: 'Ingress', key: 'ingress', list: 'from', me: to, other: from, isOpen: passes(enters) },
  ] as const;
  return ways.flatMap(({ way, key, list, me, other, isOpen }): Fix[] => {
    const peer = peerOf(other), matchLabels = me.runner && labelsToPick(me.runner);
    if (isOpen || peer === undefined || matchLabels === undefined) return [];
    const write = (what: unknown): string => stringify(what).trimEnd(), entry = [{ [list]: [peer], ...on }];
    const own = rules.filter((r) => !r.isForAll && r.types.includes(way) && r.runners.includes(me.runner!));
    const fits = own.find((r) => r[way].some((e) => passes(portsIn(e, to.side))));
    if (fits !== undefined) return [{ rule: fits.id, where: `${fits.name}, under ${key} › ${list}`, yaml: write([peer]) }];
    if (own[0] !== undefined) return [{ rule: own[0].id, where: `${own[0].name}, under ${key}`, yaml: write(entry) }];
    const free = (name: string, n = 1): string => { const one = n === 1 ? name : `${name}-${String(n)}`; return rules.some((r) => r.name === one) ? free(name, n + 1) : one; };
    const name = free(`${me.name}-${list}-${other.name}`);
    const metadata = { name, ...(namespace !== '' && { namespace }) }, spec = { podSelector: { matchLabels }, policyTypes: [way], [key]: entry };
    return [{ name, where: 'a new NetworkPolicy', yaml: write({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata, spec }) }];
  });
}
