/**
 * Why a node doesn't take a pod. The scheduler only says how many nodes had which trouble, and not which ones,
 * so this goes by the same rules again. What it can't know from here, like the pods of other namespaces, counts
 * as no trouble: whoever reads a reason goes and changes something.
 */

import { at, isRecord, isString, recordIn, recordsIn, textAt } from '../json.js';
import { HOST, askedOf, forWhom, isAsked, isClosed, isTolerated, isTrouble, meets, meetsOne, needsOf, sayLack, sayNodes, shortKey, stateOf, termsIn, type Amounts, type Node } from './nodes.js';
import { NAME, matches, type Labels } from './reach.js';
import { asks, names } from './words.js';
import type { Obj, Runner, World } from './world.js';

export type Against = {
  /** After the name of the node: `has one already`. */
  words: string; says: string;
  /** What would take it away, and whether one more node like this one would have it too. */
  help?: string; stays: boolean;
  /** Who is in the way there. */
  has?: string;
};
/** A pod on a node. */
export type There = { runner: Runner; name: string; labels: Labels; node: Node };
type Asking = { runner: Runner; who: string; labels: Labels; spec: Record<string, unknown> };
type Test = (node: Node) => Against | undefined;

/** `node`, `zone`, `region`, or what somebody called a rack. */
export const placeWord = (key: string): string => (key === HOST ? 'node' : shortKey(key));
export const inOne = (key: string): string => { const word = placeWord(key); return `${key === HOST ? 'on' : 'in'} ${/^[aeiou]/.test(word) ? 'an' : 'a'} ${word}`; };

export const rulesFor = (spec: Record<string, unknown>, kind: 'podAffinity' | 'podAntiAffinity', isMust: boolean): Record<string, unknown>[] => (isMust
  ? recordsIn(at(spec, 'affinity', kind, 'requiredDuringSchedulingIgnoredDuringExecution'))
  : recordsIn(at(spec, 'affinity', kind, 'preferredDuringSchedulingIgnoredDuringExecution')).map((p) => recordIn(p.podAffinityTerm)));

const cpu = (n: number): string => (n < 1000 || n % 100 !== 0 ? `${String(n)}m` : String(n / 1000));
const memory = (n: number, isExact = false): string => (n >= 2 ** 30 && !isExact ? `${String(Number((n / 2 ** 30).toFixed(1)))}Gi` : `${String(Math.ceil(n / 2 ** 20))}Mi`);

type Spread = { count: Map<string, number>; least: number; atLeast: number };
export type Fit = {
  there: readonly There[];
  /** What every node has against a pod, by the name of the node. */
  against: (runner: Runner, pod: Obj) => Map<string, Against[]>;
  isThis: (term: Record<string, unknown>, labels: Labels, mine: Labels) => boolean; isHere: (term: Record<string, unknown>) => boolean;
  spreadOf: (rule: Record<string, unknown>, spec: Record<string, unknown>, labels: Labels) => Spread;
};

export function createFit({ of, runners, where: { namespace } }: World, nodes: readonly Node[]): Fit {
  const nodeBy = new Map(nodes.map((n) => [n.name, n])), podBy = new Map(of('Pod').map((p) => [p.name, p]));
  const there = runners.flatMap((runner) => runner.pods.flatMap(({ name, node = '', state }): There[] => (nodeBy.has(node) && state !== 'done' ? [{ runner, name, labels: podBy.get(name)?.labels ?? {}, node: nodeBy.get(node)! }] : [])));
  const own = { ...of('Namespace').find(({ name }) => name === namespace)?.labels, [NAME]: namespace };

  /** Whether a rule about other pods is about the ones of this namespace. Without a word about it, that is so. */
  function isHere({ namespaces, namespaceSelector }: Record<string, unknown>): boolean {
    const [list, isPicked] = [Array.isArray(namespaces) ? namespaces : [], isRecord(namespaceSelector)];
    return (list.length === 0 && !isPicked) || list.includes(namespace) || matches(namespaceSelector, own);
  }
  const isOnlyHere = (term: Record<string, unknown>): boolean => isHere(term) && !isRecord(term.namespaceSelector) && (!Array.isArray(term.namespaces) || term.namespaces.every((n) => n === namespace));
  /** Whether pods with these labels are the ones a rule means, of a pod that has labels of its own. */
  function isThis({ labelSelector, matchLabelKeys, mismatchLabelKeys }: Record<string, unknown>, labels: Labels, mine: Labels): boolean {
    const keys = (v: unknown): string[] => (Array.isArray(v) ? v.filter((key): key is string => isString(key) && mine[key] !== undefined) : []);
    return matches(labelSelector, labels) && keys(matchLabelKeys).every((key) => labels[key] === mine[key]) && keys(mismatchLabelKeys).every((key) => labels[key] !== mine[key]);
  }

  const isOff = ({ spec }: Asking): Test[] => [({ name, taints }) => {
    const taint = taints.find((t) => stateOf(t) !== undefined && !isTolerated(t, spec.tolerations));
    if (taint === undefined) return undefined;
    const words = stateOf(taint)!, help = isClosed(taint) ? `letting ${name} take new pods again` : isTrouble(taint) ? `getting ${name} to work again` : undefined;
    return { words, says: isClosed(taint) ? 'Somebody closed it for new pods.' : `It ${words}.`, ...(help !== undefined && { help }), stays: false };
  }];

  const isForOthers = ({ spec, who }: Asking): Test[] => [({ taints }) => {
    const [first, ...more] = [...new Set(taints.filter((t) => stateOf(t) === undefined && !isTolerated(t, spec.tolerations)).map(forWhom))];
    if (first === undefined) return undefined;
    const whom = names([first, ...more]);
    return { words: `is only for ${whom}`, says: `It is only for ${whom}, and ${who} has no toleration for that.`, help: `a toleration for ${whom}`, stays: true };
  }];

  const lacksLabels = ({ spec, who }: Asking): Test[] => {
    const { all, oneOf } = askedOf(spec);
    const isOneOf: Test = (node) => (oneOf.length === 0 || meetsOne(node, oneOf) ? undefined
      : { words: "isn't where it may go", says: `${who} only goes ${oneOf.map((term) => sayNodes(term, false)).join(', or ')}.`, help: 'a rule that allows more nodes', stays: true });
    return [(node) => { const ask = all.find((a) => !meets(node, a)); return ask && { ...sayLack(node, ask, who), stays: true }; }, isOneOf];
  };

  /** A disk that can only be reached from some nodes. Without a disk yet, that is still open. */
  const cannotReachDisk = ({ spec }: Asking): Test[] => recordsIn(spec.volumes).flatMap((volume): Test[] => {
    const claim = textAt(volume, 'persistentVolumeClaim', 'claimName');
    const disk = textAt(of('PersistentVolumeClaim').find(({ name }) => name === claim)?.spec, 'volumeName');
    const terms = disk === '' ? [] : termsIn(at(of('PersistentVolume').find(({ name }) => name === disk)?.spec, 'nodeAffinity', 'required', 'nodeSelectorTerms'));
    const [first = []] = terms, where = sayNodes(first);
    return terms.length === 0 ? [] : [(node) => (meetsOne(node, terms) ? undefined
      : { words: "can't reach its disk", says: `Its disk ${claim} is ${where}.`, ...(where.startsWith('in ') && { help: `one more node ${where}` }), stays: true })];
  });

  /** One of these pods for every zone, or for every node, whichever the rule is about. */
  const byPlace = (key: string, pods: readonly There[]): Map<string, There> => new Map(pods.flatMap((pod) => { const place = pod.node.labels[key]; return place === undefined ? [] : [[place, pod]]; }));
  const isNear = (key: string, by: ReadonlyMap<string, There>, say: (pod: There, place: string) => Omit<Against, 'stays' | 'help'>): Test => ({ labels }) => {
    const place = labels[key], pod = by.get(place ?? '');
    return pod && { ...say(pod, place!), help: 'a rule that says "rather not" instead of "never"', stays: key !== HOST };
  };

  function isApart({ runner, who, labels, spec }: Asking): Test[] {
    const mine = rulesFor(spec, 'podAntiAffinity', true).filter(isHere).map((term): Test => {
      const key = textAt(term, 'topologyKey'), word = placeWord(key);
      return isNear(key, byPlace(key, there.filter((t) => isThis(term, t.labels, labels))), (pod, place) => {
        const [isOwn, isNode] = [pod.runner === runner, key === HOST];
        const [words, lead] = [isOwn ? 'has one already' : `runs ${pod.runner.name}`, isOwn ? pod.name : pod.runner.name];
        return {
          words: isNode ? words : `its ${word} ${words}`, ...(isNode && { has: pod.runner.id }),
          says: `${isNode && isOwn ? `It has ${lead} already` : `${lead} runs ${isNode ? 'on it' : `in its ${word}, ${place}`}`}, and ${isOwn ? `never two of them go ${inOne(key).replace(/ an? /, ' one ')}` : `${who} never goes ${inOne(key).replace(/ an? /, ' the same ')}`}.`,
        };
      });
    });
    // It counts as well when the others don't want this one near them.
    const theirs = runners.flatMap((other) => (other === runner ? [] : rulesFor(other.spec, 'podAntiAffinity', true).filter((term) => isHere(term) && isThis(term, labels, other.side.labels)).map((term): Test => {
      const key = textAt(term, 'topologyKey'), word = placeWord(key), isNode = key === HOST;
      return isNear(key, byPlace(key, there.filter((t) => t.runner === other)), (_, place) => ({
        words: isNode ? `runs ${other.name}` : `its ${word} runs ${other.name}`, ...(isNode && { has: other.id }),
        says: `${other.name} runs ${isNode ? 'on it' : `in its ${word}, ${place}`}, and that never goes ${inOne(key).replace(/ an? /, ' the same ')} as ${who}.`,
      }));
    })));
    return [...mine, ...theirs];
  }

  function isAlone({ who, labels, spec }: Asking): Test[] {
    return rulesFor(spec, 'podAffinity', true).filter(isOnlyHere).flatMap((term): Test[] => {
      const key = textAt(term, 'topologyKey'), word = placeWord(key), isNode = key === HOST;
      const found = there.filter((t) => isThis(term, t.labels, labels));
      // The first of its own kind can go anywhere.
      if (found.length === 0 && isThis(term, labels, labels)) return [];
      const by = byPlace(key, found), whom = found.length > 0 ? names([...new Set(found.map((t) => t.runner.name))]) : `pods with ${asks(term.labelSelector)}`;
      return [(node) => {
        const place = node.labels[key];
        if (place !== undefined && by.has(place)) return undefined;
        const [none, that] = found.length > 0 ? [`There is no ${whom}`, 'that'] : [`There are no ${whom}`, 'those'];
        return {
          words: place === undefined ? `is in no ${word}` : isNode ? `has no ${whom}` : `its ${word} has no ${whom}`,
          says: `${none} ${isNode ? 'on it' : place === undefined ? `near it, because it is in no ${word}` : `in its ${word}, ${place}`}, and ${who} only goes ${inOne(key)} with ${that}.`,
          help: 'a rule that says "rather" instead of "only"', stays: true,
        };
      }];
    });
  }

  function isUneven({ labels, spec }: Asking): Test[] {
    return recordsIn(spec.topologySpreadConstraints).filter((c) => c.whenUnsatisfiable !== 'ScheduleAnyway').map((rule): Test => {
      const key = textAt(rule, 'topologyKey'), word = placeWord(key), { count, least, atLeast } = spreadOf(rule, spec, labels);
      const most = Number(rule.maxSkew ?? 1), self = isThis(rule, labels, labels) ? 1 : 0;
      return (node) => {
        const place = node.labels[key], over = `They have to be spread over ${atLeast > count.size ? `${String(atLeast)} ${word}s or more` : `the ${word}s`}`;
        const about = { help: 'a rule that says "rather spread" instead of "spread"', stays: key !== HOST };
        if (place === undefined) return { ...about, words: `is in no ${word}`, says: `${over}, and it is in no ${word}.` };
        const has = count.get(place) ?? 0;
        if (has + self - least <= most) return undefined;
        return {
          ...about, words: key === HOST ? 'has its share already' : `its ${word} has its share already`,
          says: `${over}, and ${key === HOST ? 'it' : place} has ${String(has)} already${atLeast > count.size ? '' : ` while another has ${least === 0 ? 'none' : String(least)}`}.`,
        };
      };
    });
  }
  /** How many there are in every zone, or on every node, that counts for a rule about spreading. */
  function spreadOf(rule: Record<string, unknown>, spec: Record<string, unknown>, labels: Labels): Spread {
    const key = textAt(rule, 'topologyKey');
    const counts = (node: Node): boolean => (rule.nodeAffinityPolicy === 'Ignore' || isAsked(node, spec)) && (rule.nodeTaintsPolicy !== 'Honor' || node.taints.every((t) => isTolerated(t, spec.tolerations)));
    const count = new Map(nodes.filter((n) => n.labels[key] !== undefined && counts(n)).map((n) => [n.labels[key]!, 0]));
    for (const { node, labels: its } of there) { const place = node.labels[key] ?? ''; if (count.has(place) && counts(node) && isThis(rule, its, labels)) count.set(place, count.get(place)! + 1); }
    const atLeast = Number(rule.minDomains ?? 1);
    return { count, atLeast, least: count.size < atLeast ? 0 : Math.min(...count.values()) };
  }

  const portsOf = (spec: Record<string, unknown>): string[] => recordsIn(spec.containers).flatMap((c) => recordsIn(c.ports)).flatMap((p) => {
    const port = p.hostPort ?? (spec.hostNetwork === true ? p.containerPort : undefined), protocol = textAt(p, 'protocol') || 'TCP';
    return typeof port === 'number' && port > 0 ? [`${protocol === 'TCP' ? '' : `${protocol} `}port ${String(port)}`] : [];
  });
  const isTaken = ({ spec }: Asking): Test[] => portsOf(spec).map((port): Test => {
    const by = new Map(there.filter((t) => portsOf(t.runner.spec).includes(port)).map((t) => [t.node, t]));
    return (node) => { const other = by.get(node); return other && { words: `uses ${port} already`, says: `${other.name} uses ${port} of it already, and only one can.`, help: `not asking for ${port} of a node`, stays: false, has: other.runner.id }; };
  });

  /** What it asks for, beside what there is. When those look the same they are written down to the megabyte. */
  function sayAmounts(what: readonly string[], [has, needs]: readonly [Amounts, Amounts]): [string, string] {
    const say = (of: Amounts, isExact: boolean): string[] => what.map((w) => (w === 'cpu' ? cpu(of[w]!) : memory(of[w]!, isExact)));
    const isClose = say(has, false).some((words, i) => words === say(needs, false)[i]);
    return [names(say(has, isClose).map((n, i) => `${/^0/.test(n) ? 'no' : n} ${what[i] === 'cpu' ? 'CPU' : 'memory'}`)), names(say(needs, isClose))];
  }
  const isFull = ({ spec, who }: Asking): Test[] => {
    const needs = needsOf(spec), usual = ['cpu', 'memory'].filter((what) => (needs[what] ?? 0) > 0);
    const others = Object.keys(needs).filter((what) => !['cpu', 'memory'].includes(what) && needs[what]! > 0);
    const room: Test = ({ has, asked }) => {
      const left = asked && Object.fromEntries(usual.map((what) => [what, Math.max(0, (has[what] ?? 0) - (asked[what] ?? 0))]));
      const small = usual.filter((what) => needs[what]! > (has[what] ?? Infinity)), full = usual.filter((what) => left !== undefined && has[what] !== undefined && needs[what]! > left[what]!);
      const short = small.length > 0 ? small : full;
      if (short.length === 0) return asked !== undefined && (asked.pods ?? 0) >= (has.pods ?? Infinity) ? { words: 'can take no more pods', says: `It has ${String(asked.pods)} pods already, and can take no more.`, stays: false } : undefined;
      const [is, wants] = sayAmounts(short, [small.length > 0 ? has : left!, needs]);
      const less = names(usual.filter((what) => small.includes(what) || full.includes(what)).map((what) => (what === 'cpu' ? 'CPU' : 'memory')));
      return { words: small.length > 0 ? 'is too small' : 'is too full', says: `It has ${is} ${small.length > 0 ? 'in all' : 'left'}, and ${who} asks for ${wants}.`, help: `asking for less ${less}`, stays: small.length > 0 };
    };
    return [...others.map((what): Test => ({ has }) => {
      const [here, asked] = [has[what] ?? 0, needs[what]!], isSize = /storage|hugepages/.test(what);
      return here >= asked || Object.keys(has).length === 0 ? undefined
        : { words: here === 0 ? `has no ${shortKey(what)}` : `has too little ${shortKey(what)}`, says: `It has ${here === 0 ? `no ${what}` : `${isSize ? memory(here) : String(here)} ${what} in all`}, and ${who} asks for ${isSize ? memory(asked) : String(asked)}.`, stays: true };
    }), room];
  };

  const CHECKS = [isOff, isForOthers, lacksLabels, cannotReachDisk, isApart, isAlone, isUneven, isTaken, isFull];
  return {
    there, isThis, isHere, spreadOf,
    against: (runner, { spec, labels }) => {
      const tests = CHECKS.flatMap((check) => check({ runner, who: runner.name, labels, spec }));
      return new Map(nodes.map((node) => [node.name, [...new Map(tests.flatMap((test) => test(node) ?? []).map((a) => [a.words, a])).values()]]));
    },
  };
}
