/** What a NetworkPolicy says, in words. What it comes down to is in `reach.ts`. */

import { isRecord, isString, recordsIn } from '../json.js';
import { addressesFor, besidesNames, isEverywhere, namesIn, type About, type Ports, type Reach } from './reach.js';
import { asks, asksNothing, names } from './words.js';
import type { Rule, World } from './world.js';

const plural = (word: string, n: number): string => (n === 1 ? word : `${word}s`);
/** One can have any name, like `default`, so it's always called what it is. */
export const sayTheSpaces = (list: readonly string[]): string => `the ${plural('namespace', list.length)} ${names(list)}`;

function space(selector: unknown): string {
  if (asksNothing(selector)) return 'every namespace';
  const named = namesIn(selector);
  return named === undefined ? `namespaces with ${asks(selector)}` : sayTheSpaces(named);
}

/**
 * Who a list of peers is about.
 * @param us what to call everything in this namespace
 * @param all what to call every address there is
 */
function peersIn(peers: unknown, world: World, us: string, all: string): string[] {
  return [...new Set(recordsIn(peers).flatMap(({ ipBlock, namespaceSelector, podSelector }) => {
    if (isRecord(ipBlock)) {
      const but = Array.isArray(ipBlock.except) ? ipBlock.except.filter(isString) : [];
      return [`${isEverywhere(ipBlock.cidr) ? all : String(ipBlock.cidr)}${but.length > 0 ? ` except ${names(but)}` : ''}`];
    }
    const isSome = isRecord(podSelector) && !asksNothing(podSelector);
    if (isRecord(namespaceSelector)) return [`${isSome ? `pods with ${asks(podSelector)} in ` : ''}${space(namespaceSelector)}`];
    if (!isSome) return isRecord(podSelector) ? [us] : [];
    const found = world.runners.filter((r) => r.isPickedBy(podSelector)).map(({ name }) => name);
    return found.length > 0 ? found : [`pods with ${asks(podSelector)}`];
  }))];
}

export const anyPort = (protocol: string): string => (protocol === '' ? 'any port' : `any ${protocol} port`);
/** `on TCP ports 80 and 443`, `on any port`, or `on TCP port 443, or on TCP port 5432 if the address is in 10.20.0.0/16`. */
export function sayPorts(ports: Ports): string {
  if (ports === 'all') return 'on any port';
  return [...new Set(ports.map((p) => p.at))].map((at) => `on ${portWords(ports.filter((p) => p.at === at)
    .map((p) => ({ protocol: p.protocol, port: p.from === 1 && p.to === 65535 ? '' : span(p.from, p.to) })))}${at === undefined ? '' : ` if the address is ${at}`}`).join(', or ');
}
const portWords = (list: readonly { protocol: string; port: string }[]): string => names([...new Set(list.map((p) => p.protocol))].map((protocol) => {
  const ports = list.filter((p) => p.protocol === protocol).map((p) => p.port);
  return ports.includes('') ? anyPort(protocol) : `${protocol} ${ports.length === 1 && !ports[0]!.includes(' ') ? 'port' : 'ports'} ${names(ports)}`;
}));
const span = (from: unknown, to: unknown): string => (to === undefined || to === from ? String(from) : `${String(from)} to ${String(to)}`);
const onPorts = (rule: Record<string, unknown>): string => {
  const words = portWords(recordsIn(rule.ports).map(({ protocol = 'TCP', port, endPort }) => ({ protocol: String(protocol), port: port === undefined ? '' : span(port, endPort) })));
  return words === '' ? '' : ` on ${words}`;
};

export function sayRule(rule: Rule, world: World): string {
  const who = rule.isForAll ? 'everything here' : names(rule.runners.map(({ name }) => name));
  if (who === '') return `The rule ${rule.name} is for pods with ${asks(rule.selector)}, and there are none here.`;
  /** One rule reads as a sentence, and with more of them each has its own ports. */
  const some = (rules: readonly Record<string, unknown>[], peers: (rule: Record<string, unknown>) => string, first: (peers: string) => string, to: string): string => {
    const [one, ...more] = rules;
    const ports = onPorts(one!);
    return first(peers(one!)) + (more.length === 0 && ports !== '' ? `,${ports}` : ports) + more.map((r) => `, and ${to}${peers(r)}${onPorts(r)}`).join('');
  };
  const said: string[] = [];
  if (rule.types.includes('Ingress')) {
    const isOpen = rule.Ingress.some((r) => recordsIn(r.from).length === 0);
    const peers = (r: Record<string, unknown>): string => names(peersIn(r.from, world, 'everything here', 'everybody')) || 'everybody';
    said.push(rule.Ingress.length === 0 ? `lets nobody in to ${rule.isForAll ? 'anything here' : who}, unless another rule does`
      : `${isOpen ? '' : 'only '}lets ${some(rule.Ingress, peers, (p) => `${p} in to ${who}`, '')}`);
  }
  if (rule.types.includes('Egress')) {
    const it = rule.isForAll && said.length > 0 ? 'them' : who;
    const isOpen = rule.Egress.some((r) => recordsIn(r.to).length === 0);
    const peers = (r: Record<string, unknown>): string => names(peersIn(r.to, world, rule.isForAll ? 'each other' : 'everything here', 'anywhere')) || 'anywhere';
    said.push(rule.Egress.length === 0 ? `lets ${it} out to nowhere, unless another rule does` : `${isOpen ? '' : 'only '}lets ${some(rule.Egress, peers, (p) => `${it} out to ${p}`, 'to ')}`);
  }
  return `The rule ${rule.name} ${said.join('. And it ')}.`;
}

const theRules = (rules: readonly Rule[]): string => `the ${plural('rule', rules.length)} ${names(rules.map(({ name }) => name))}`;
/** The ones about these pods say more than the ones about everything. */
function telling(world: World, list: readonly string[]): Rule[] {
  const rules = world.rules.filter(({ name }) => list.includes(name));
  const own = rules.filter(({ isForAll }) => !isForAll);
  return own.length > 0 ? own : rules;
}

/** Which rules let it through, whoever they are for. */
export function sayBy(world: World, by: readonly string[]): string {
  const rules = telling(world, by);
  return ` ${theRules(rules).replace('t', 'T')} ${rules.length === 1 ? 'allows' : 'allow'} it.`;
}

/**
 * Which rule lets it through, or '' when that is only because of a rule for everything.
 * @param isAway it goes to another namespace, and only the Service there knows which port that is on a pod
 */
export function sayAllowed(world: World, { by, ports }: Reach, about: About, isAway = false): string {
  const open = isAway ? besidesNames(ports) : 'all', at = addressesFor(ports, about);
  if (open !== 'all' && open.every(({ protocol }) => protocol !== '')) return `${sayBy(world, by).slice(0, -1)}, if its pods listen ${sayPorts(open)}.`;
  if (at !== '') return `${sayBy(world, by).slice(0, -1)} if the address is ${at}.`;
  return telling(world, by).some(({ isForAll }) => !isForAll) ? sayBy(world, by) : '';
}

/** What stands in the way of somebody who needs to get there. A rule goes by the port of the pods, and `hands` is what to say when the Service has another one. */
export function sayBlocked(world: World, { ports, by, out, into }: Reach, hands = ''): string {
  const one = (rules: readonly Rule[], verb: string): string => (rules.length === 1 ? `${verb}s` : verb);
  if (ports.length > 0) {
    const rules = telling(world, by);
    return `${hands} But ${theRules(rules)} only ${one(rules, 'let')} it through ${sayPorts(ports)}.`;
  }
  if (into.length === 0) {
    const rules = telling(world, out);
    return ` But ${theRules(rules)} ${rules.length === 1 ? "doesn't" : "don't"} let it out there.`;
  }
  const rules = telling(world, into);
  const who = [...new Set(rules.flatMap((rule) => rule.Ingress.flatMap((r) => peersIn(r.from, world, 'everything here', 'everybody'))))];
  return who.length > 0 ? ` But ${theRules(rules)} only ${one(rules, 'let')} ${names(who)} in.` : ` But ${theRules(rules)} ${one(rules, 'let')} nobody in, and no other rule makes an exception.`;
}
