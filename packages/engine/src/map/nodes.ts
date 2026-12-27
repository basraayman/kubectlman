/** The nodes of a cluster: which zone they are in, who they are for, and how much of them is asked for. */

import { at, isRecord, isString, recordIn, recordsIn, textAt } from '../json.js';
import type { Labels } from './reach.js';
import { names } from './words.js';
import type { World } from './world.js';

export const HOST = 'kubernetes.io/hostname';
export const ZONE = 'topology.kubernetes.io/zone';

/** What there is of something: CPU in thousandths of one, memory in bytes, and the rest as it is counted. */
export type Amounts = Readonly<Record<string, number>>;
type Taint = { key: string; value: string; effect: string };
export type Node = {
  name: string; labels: Labels; zone?: string; taints: Taint[];
  /** What pods can have of it. */
  has: Amounts;
  /** What the pods on it ask for, and how many there are. Left out when nobody could read those of all namespaces. */
  asked?: Amounts;
  /** `only for dedicated=database`, and what is the matter with it: `isn't ready`. */
  only?: string; off?: string;
};

const SIZES: Record<string, number> = {
  n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60,
};
/** An amount the way Kubernetes writes one: `500m`, `1.5`, `7Gi`, `1e9`. */
function amountOf(what: string, written: unknown): number {
  const [, digits = '0', unit = ''] = /^([\d.]+(?:[eE][+-]?\d+)?)([numkMGTPE]|[KMGTPE]i)?$/.exec(String(written)) ?? [];
  const amount = Number(digits) * (SIZES[unit] ?? 1);
  return what === 'cpu' ? Math.round(amount * 1000) : amount;
}
const amountsIn = (v: unknown): Amounts => Object.fromEntries(Object.entries(recordIn(v)).map(([what, written]) => [what, amountOf(what, written)]));

const both = (a: Amounts, b: Amounts, how: (x: number, y: number) => number): Amounts =>
  Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((what) => [what, how(a[what] ?? 0, b[what] ?? 0)]));
const sum = (a: Amounts, b: Amounts): Amounts => both(a, b, (x, y) => x + y);

/** What a pod needs of a node. What runs before the rest needs it for itself, next to the sidecars that are there by then. */
export function needsOf(spec: Record<string, unknown>): Amounts {
  const asks = (of: unknown): Amounts => amountsIn(at(of, 'resources', 'requests'));
  let [beside, most]: [Amounts, Amounts] = [{}, {}];
  for (const container of recordsIn(spec.initContainers)) {
    const now = sum(beside, asks(container));
    if (container.restartPolicy === 'Always') beside = now;
    most = both(most, now, Math.max);
  }
  // Who asks for something for the whole pod doesn't mean what its containers ask for.
  return sum({ ...both(most, recordsIn(spec.containers).map(asks).reduce(sum, beside), Math.max), ...asks(spec) }, amountsIn(spec.overhead));
}

const SIDECAR = '.spec.initContainers[?(@.restartPolicy=="Always")]';
/** What kubectl has to print to know how full the nodes are, and no more than that. */
export const ASKED: readonly string[] = [
  'get', 'pods', '-A', '--field-selector=status.phase!=Succeeded,status.phase!=Failed', '--no-headers',
  '-o', `custom-columns=NODE:.spec.nodeName,NAMESPACE:.metadata.namespace,${['.spec.containers[*]', SIDECAR, '.spec'].flatMap((of, i) => ['cpu', 'memory'].map((what) => `${['', 'SIDECAR-', 'POD-'][i]!}${what.toUpperCase()}:${of}.resources.requests.${what}`)).join(',')}`,
];

type Asked = Map<string, { asked: Amounts; others: number }>;
/** That, by node. `others` are the pods of other namespaces. */
export function askedIn(printed: string, namespace: string): Asked {
  const by: Asked = new Map();
  for (const line of printed.split('\n')) {
    const [node, space, ...columns] = line.trim().split(/\s+/);
    if (node === undefined || space === undefined) continue;
    const [cpu, memory, sideCpu, sideMemory, podCpu, podMemory] = columns.map((c) => (c === '<none>' ? [] : c.split(',')));
    const all = (what: string, own: string[] = [], side: string[] = [], whole: string[] = []): number =>
      (whole.length > 0 ? whole : [...own, ...side]).reduce((n, written) => n + amountOf(what, written), 0);
    const { asked, others } = by.get(node) ?? { asked: {}, others: 0 };
    by.set(node, { asked: sum(asked, { cpu: all('cpu', cpu, sideCpu, podCpu), memory: all('memory', memory, sideMemory, podMemory), pods: 1 }), others: others + (space === namespace ? 0 : 1) });
  }
  return by;
}

/** What Kubernetes puts on a node that is not as it should be. */
const TROUBLE: Record<string, string> = {
  'node.kubernetes.io/unreachable': "can't be reached", 'node.kubernetes.io/not-ready': "isn't ready", 'node.kubernetes.io/out-of-service': 'is out of service',
  'node.cloudprovider.kubernetes.io/shutdown': 'is shut down', 'node.kubernetes.io/network-unavailable': 'has no network',
  'node.kubernetes.io/memory-pressure': 'is short of memory', 'node.kubernetes.io/disk-pressure': 'is short of disk space', 'node.kubernetes.io/pid-pressure': 'runs too many processes',
};
const CLOSED = 'node.kubernetes.io/unschedulable';
/** What belongs to how it goes, with whatever adds and removes nodes. */
const PASSING: Record<string, string> = {
  [CLOSED]: 'takes no new pods', 'node.cloudprovider.kubernetes.io/uninitialized': 'is still starting',
  ToBeDeletedByClusterAutoscaler: 'is about to go', 'karpenter.sh/disrupted': 'is about to go', 'karpenter.sh/disruption': 'is about to go',
};

export const isClosed = ({ key }: Taint): boolean => key === CLOSED;
export const isTrouble = ({ key }: Taint): boolean => key in TROUBLE;
/** What a taint says about the node, or nothing when it says who the node is for. */
export const stateOf = ({ key }: Taint): string | undefined => TROUBLE[key] ?? PASSING[key] ?? (key.endsWith('/agent-not-ready') ? 'is still starting' : undefined);
export const forWhom = ({ key, value }: Taint): string => (/^node-role\.kubernetes\.io\/(control-plane|master)$/.test(key) ? 'the control plane' : value === '' ? key : `${key}=${value}`);

/** The taints of a node that keep pods away, with what is wrong first. Kubernetes writes the added ones down too, but not at the same moment. */
function taintsOf(raw: unknown): Taint[] {
  const written = recordsIn(at(raw, 'spec', 'taints')).map((t) => ({ key: textAt(t, 'key'), value: textAt(t, 'value'), effect: textAt(t, 'effect') }));
  const ready = recordsIn(at(raw, 'status', 'conditions')).find((c) => c.type === 'Ready')?.status ?? 'True';
  const more = [...(at(raw, 'spec', 'unschedulable') === true ? [CLOSED] : []), ...(ready === 'True' ? [] : ['node.kubernetes.io/not-ready'])];
  const all = [...written.filter((t) => t.effect !== 'PreferNoSchedule'), ...more.map((key) => ({ key, value: '', effect: 'NoSchedule' }))];
  return [...all.filter(isTrouble), ...all.filter((t) => !isTrouble(t))];
}

/** In the order somebody would put them in: node-2 before node-10, and what has no zone after the rest. */
const inOrder = (a = '', b = ''): number => (a === '' ? 1 : 0) - (b === '' ? 1 : 0) || a.localeCompare(b, 'en', { numeric: true });

export function readNodes({ of }: World, load?: Asked): Node[] {
  return of('Node').map(({ name, labels, raw }): Node => {
    const taints = taintsOf(raw), whom = [...new Set(taints.filter((t) => stateOf(t) === undefined).map(forWhom))];
    const state = taints.find((t) => stateOf(t) !== undefined);
    return {
      name, labels, taints, has: amountsIn(at(raw, 'status', 'allocatable')),
      ...(labels[ZONE] !== undefined && { zone: labels[ZONE] }), ...(whom.length > 0 && { only: `only for ${names(whom)}` }), ...(state !== undefined && { off: stateOf(state)! }),
      ...(load && { asked: load.get(name)?.asked ?? {} }),
    };
  }).sort((a, b) => inOrder(a.zone, b.zone) || Number(a.only !== undefined) - Number(b.only !== undefined) || inOrder(a.name, b.name));
}

/** Whether a pod may be on a node in spite of this, the way Kubernetes reads it. */
export function isTolerated(taint: Taint, tolerations: unknown): boolean {
  return recordsIn(tolerations).some(({ key = '', operator = 'Equal', value = '', effect = '' }) =>
    (effect === '' || effect === taint.effect) && (key === '' || key === taint.key) && (operator !== 'Equal' || value === taint.value));
}

/** What a rule asks of the label of a node, or of its name. */
export type Ask = { key: string; operator: string; values: string[] };
const NAME = 'metadata.name';
const isName = ({ key }: Ask): boolean => key === HOST || key === NAME;
/** Whoever makes the disks has a label of its own for the zone. */
const isZone = ({ key }: Ask): boolean => /(^|\/)zone$/.test(key);
const isNot = ({ operator }: Ask): boolean => operator === 'NotIn' || operator === 'DoesNotExist';

const readAsk = ({ key, operator, values }: Record<string, unknown>): Ask => ({ key: String(key), operator: String(operator), values: Array.isArray(values) ? values.filter(isString) : [] });
/** A list of these is what one node has to have all of. */
export const termsIn = (terms: unknown): Ask[][] => recordsIn(terms).map((t) => [...recordsIn(t.matchExpressions), ...recordsIn(t.matchFields)].map(readAsk));
/** The nodes a pod can go on: everything in the first has to be right, and one of the others. */
export function askedOf(spec: Record<string, unknown>): { all: Ask[]; oneOf: Ask[][] } {
  const own = Object.entries(recordIn(spec.nodeSelector)).map(([key, value]): Ask => ({ key, operator: 'In', values: [String(value)] }));
  const required = at(spec, 'affinity', 'nodeAffinity', 'requiredDuringSchedulingIgnoredDuringExecution');
  const terms = isRecord(required) ? termsIn(required.nodeSelectorTerms) : [];
  return terms.length === 1 ? { all: [...own, ...terms[0]!], oneOf: [] } : { all: own, oneOf: terms };
}

export function meets({ name, labels }: Node, { key, operator, values }: Ask): boolean {
  const value = key === NAME ? name : labels[key];
  const isAmong = value !== undefined && values.includes(value);
  switch (operator) {
    case 'In': return isAmong;
    case 'NotIn': return !isAmong;
    case 'Exists': return value !== undefined;
    case 'DoesNotExist': return value === undefined;
    case 'Gt': return Number(value) > Number(values[0]);
    case 'Lt': return Number(value) < Number(values[0]);
    default: return true;
  }
}
export const meetsOne = (node: Node, terms: readonly (readonly Ask[])[]): boolean => terms.some((term) => term.length > 0 && term.every((ask) => meets(node, ask)));
/** Whether the rules for its labels let a pod with this spec on a node. */
export function isAsked(node: Node, spec: Record<string, unknown>): boolean {
  const { all, oneOf } = askedOf(spec);
  return all.every((ask) => meets(node, ask)) && (oneOf.length === 0 || meetsOne(node, oneOf));
}

const either = (list: readonly string[]): string => names(list).replace(/ and (?=[^,]*$)/, ' or ');
/** Without what is in front of it: `pool` for example.com/pool. */
export const shortKey = (key: string): string => key.slice(key.lastIndexOf('/') + 1);
function sayAsk({ key, operator, values }: Ask, isShort: boolean): string {
  const label = isShort ? shortKey(key) : key;
  return operator === 'Gt' || operator === 'Lt' ? `${label} ${operator === 'Gt' ? 'over' : 'under'} ${String(values[0])}`
    : values.length === 0 ? label : values.length === 1 ? `${label}=${values[0]!}` : `${label} in (${values.join(', ')})`;
}
/** Which nodes these are, after the word "only": `in west`, `on nodes with disk=ssd`. */
export function sayNodes(asks: readonly Ask[], isShort = true): string {
  const rest = asks.filter((a) => !isName(a) && !isZone(a));
  const [has, not] = [false, true].map((no) => names(rest.filter((a) => isNot(a) === no).map((a) => sayAsk(a, isShort)))) as [string, string];
  return [
    ...asks.filter(isZone).map((a) => (a.values.length === 0 ? isNot(a) ? 'in no zone' : 'in a zone' : `${isNot(a) ? 'outside' : 'in'} ${either(a.values)}`)),
    ...asks.filter(isName).map((a) => `on ${isNot(a) ? 'others than ' : ''}${either(a.values) || 'any node'}`),
    ...(rest.length === 0 ? [] : [`on nodes ${[has && `with ${has}`, not && `without ${not}`].filter(Boolean).join(' and ')}`]),
  ].join(', ');
}

/** What a node lacks, or has too much of: on the node itself, as a sentence, and what would change that. */
export function sayLack({ labels }: Node, ask: Ask, who: string): { words: string; says: string; help: string } {
  const { key, values, operator } = ask;
  const more = isZone(ask) ? 'a rule that allows more zones' : 'a rule that allows more nodes';
  const own = labels[key];
  if (isName(ask)) return { words: isNot(ask) ? 'is where it may not go' : `isn't ${either(values)}`, says: `${who} only goes ${sayNodes([ask])}.`, help: more };
  if (isZone(ask)) {
    return { words: own === undefined ? 'is in no zone' : isNot(ask) || values.length === 0 ? `is in ${own}` : `isn't in ${either(values)}`, says: `It is in ${own === undefined ? 'no zone' : `the zone ${own}`}, and ${who} only goes ${sayNodes([ask])}.`, help: more };
  }
  const is = own === undefined || own === '' ? '' : `=${own}`;
  if (isNot(ask)) return { words: `has ${shortKey(key)}${is}`, says: `It has the label ${key}${is}, and ${who} never goes on nodes with that.`, help: more };
  if (operator === 'Gt' || operator === 'Lt') return { words: `has no ${sayAsk(ask, true)}`, says: `${who} only goes on nodes with ${sayAsk(ask, false)}${own === undefined ? '' : `, and here it is ${own}`}.`, help: more };
  return { words: `has no ${sayAsk(ask, true)}`, says: `It has no label ${sayAsk(ask, false)}, and ${who} only goes on nodes with that.`, help: `the label ${sayAsk({ ...ask, values: values.slice(0, 1) }, false)} on a node` };
}
