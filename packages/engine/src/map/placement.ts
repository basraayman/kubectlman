/** Where everything runs, by which rules, and of what waits why no node takes it and what would help. */

import { at, isString, recordsIn, textAt } from '../json.js';
import { createFit, inOne, placeWord, rulesFor, type Against, type There } from './fit.js';
import { HOST, askedIn, askedOf, isAsked, isClosed, isTolerated, isTrouble, meets, needsOf, readNodes, sayNodes, termsIn, type Node } from './nodes.js';
import type { Note } from './map.js';
import { asks, names } from './words.js';
import type { Obj, Runner, World } from './world.js';

export type Placement = {
  nodes: {
    id: string; name: string; zone?: string;
    /** Who it is for, when it isn't for everybody, and what is the matter with it. */
    only?: string; off?: string;
    /** How much of it is asked for, from 0 to 1. Not there when nobody can tell. */
    cpu?: number; memory?: number;
    on: { id: string; pods: string[] }[];
    /** How many pods of other namespaces are on it. */
    others?: number;
    says: string;
  }[];
  /** What runs, with the rules for where in a few words, and who it goes on a node with. */
  runs: { id: string; rule?: string; isKept?: false; near?: { id: string; isMust?: true }[]; says: string }[];
  /** What has no node. `why` has the nodes that don't take it, and `has` who is in the way there. */
  waits: { id: string; pods: string[]; bad: boolean; says: string; help?: string; why: { node: string; has?: string; words: string; says: string }[] }[];
};
type Rule = { words: string; says: string; near?: { id: string; isMust?: true }[]; note?: Note };
type Refused = { node: Node; against: Against[] };

const MANY: Record<string, string> = { 'has its': 'have their', has: 'have', is: 'are', "isn't": "aren't", takes: 'take', runs: 'run', uses: 'use' };
/** What one node has against a pod, said of that node by its name, or of several: `both have one already`. */
const sayOf = (whom: string, words: string, isOne: boolean): string => (words.startsWith('its ') ? words.replace(/^its (\S+)/, `the $1 of ${whom}`)
  : `${whom} ${isOne ? words : words.replace(/^(has its|has|is|isn't|takes|runs|uses)(?= )/, (verb) => MANY[verb]!)}`);
const capital = (words: string): string => words.replace(/^[a-z]/, (c) => c.toUpperCase());
const stop = (words: string): string => (/[.!?…]$/.test(words) ? words : `${words}.`);
const unique = <T>(list: readonly T[]): T[] => [...new Set(list)];
const all = (n: number): string => (n === 2 ? 'both' : `all ${String(n)}`);
const some = (n: number, one: string, more: string): string => (n === 1 ? one : `${String(n)} ${more}`);
const tally = (n: number, of: number): string => (of === 1 ? n === 1 ? 'it is' : "it isn't" : n === 0 ? `none of ${String(of)} is` : n === of ? `${all(of)} are` : `${String(n)} of ${String(of)} ${n === 1 ? 'is' : 'are'}`);
/** `a, and b`: for parts that can have an "and" in them. */
const list = (parts: readonly string[], word = 'and'): string => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')}, ${word} ${parts.at(-1)!}`);

const NO_NODE = /^no node can take it( yet)?/;

/** The disks that a pod without a node has already. A node that can't reach one doesn't take the pod. */
export function disksOfWaiting(objects: readonly unknown[]): string[] {
  const of = (kind: string): unknown[] => objects.filter((o) => at(o, 'kind') === kind);
  const claims = of('Pod').filter((p) => !isString(at(p, 'spec', 'nodeName'))).flatMap((p) => recordsIn(at(p, 'spec', 'volumes'))).map((v) => textAt(v, 'persistentVolumeClaim', 'claimName'));
  return unique(of('PersistentVolumeClaim').filter((c) => claims.includes(textAt(c, 'metadata', 'name'))).map((c) => textAt(c, 'spec', 'volumeName'))).filter(Boolean);
}

export function placementOf(world: World, printed: string | undefined): { placement: Placement; notes: Note[] } {
  const { runners, where: { namespace, read }, of } = world;
  const load = printed === undefined ? undefined : askedIn(printed, namespace);
  const known = read.includes('Node') ? readNodes(world, load) : [];
  // Nobody may have been allowed to list them, and one can be gone by now. Its pods still have its name.
  const named = unique(runners.flatMap((r) => r.pods.flatMap((p) => p.node ?? []))).filter((name) => !known.some((n) => n.name === name));
  const nodes: Node[] = [...known, ...named.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((name) => ({ name, labels: { [HOST]: name }, taints: [], has: {} }))];
  const { there, against, isThis, isHere, spreadOf } = createFit(world, nodes);
  const notes: Note[] = [];
  const podBy = new Map(of('Pod').map((p) => [p.name, p]));
  const on = new Map<Runner, There[]>(runners.map((r) => [r, []]));
  for (const t of there) on.get(t.runner)!.push(t);
  const waiting = (r: Runner): Runner['pods'] => r.pods.filter((p) => p.node === undefined);
  /** The nodes a pod like this may go on, whether there is room or not. */
  const openTo = (spec: Record<string, unknown>): Node[] => known.filter((n) => isAsked(n, spec) && n.taints.every((t) => isTolerated(t, spec.tolerations)));

  /* ---------------------------------------------------------------- the rules for where */

  function rulesOf(r: Runner): Rule[] {
    const { id, name, spec, side: { labels }, kind, wants = 0 } = r;
    const [mine, wait] = [on.get(r)!, waiting(r).length];
    const rather = (words: string, about = id): Note => ({ id: about, is: 'rather elsewhere', words, bad: false });
    const rules: Rule[] = [];

    if (kind === 'DaemonSet') {
      const isShort = mine.length < wants;
      rules.push({ words: `one on every node that takes it${isShort ? `: ${String(mine.length)} of ${String(wants)}` : ''}`, says: `It has one on every node that takes it${isShort ? `, and ${String(mine.length)} of ${String(wants)} so far` : ''}.` });
    }
    // A pod that is there always has its node in it. For something that makes pods it is a choice.
    if (r.object !== undefined && kind !== 'Pod' && textAt(spec, 'nodeName') !== '') rules.push({ words: `only on ${textAt(spec, 'nodeName')}`, says: `It only goes on ${textAt(spec, 'nodeName')}.` });
    // Nearly every chart asks for Linux, and that says nothing where there is nothing else.
    const { all: asked, oneOf } = askedOf(spec), own = asked.filter((a) => !(/^(beta\.)?kubernetes\.io\/os$/.test(a.key) && known.every((n) => meets(n, a))));
    for (const terms of [own.length > 0 ? [own] : [], oneOf]) {
      if (terms.length > 0) rules.push({ words: `only ${terms.map((t) => sayNodes(t)).join(', or ')}`, says: `It only goes ${terms.map((t) => sayNodes(t, false)).join(', or ')}.` });
    }

    /** Who a rule about other pods is about: more of itself, others here, or whoever it asks for. */
    function about(term: Record<string, unknown>): { key: string; self: boolean; others: Runner[]; whom: string } {
      const isOurs = isHere(term), others = isOurs ? runners.filter((o) => o !== r && isThis(term, o.side.labels, labels)) : [];
      return { key: textAt(term, 'topologyKey'), self: isOurs && isThis(term, labels, labels), others, whom: names(others.map((o) => o.name), 3) || `pods with ${asks(term.labelSelector)}${isOurs ? '' : ' of another namespace'}` };
    }
    const isWith = (key: string, others: readonly Runner[]) => ({ node }: There): boolean => node.labels[key] !== undefined && there.some((t) => others.includes(t.runner) && t.node.labels[key] === node.labels[key]);
    const oneOfThem = (key: string): string => inOne(key).replace(/ an? /, ' one ');

    for (const term of rulesFor(spec, 'podAntiAffinity', true)) {
      const { key, self, others, whom } = about(term), fits = mine.length > 0 && wait > 0 ? `: ${String(mine.length)} fit, ${some(wait, '1 waits', 'wait')}` : '';
      if (self) rules.push({ words: `never two ${inOne(key)}${fits}`, says: `Never two of them go ${oneOfThem(key)}.` });
      if (!self || others.length > 0) rules.push({ words: `never ${inOne(key)} with ${whom}`, says: `It never goes ${inOne(key)} with ${whom}.` });
    }
    for (const term of rulesFor(spec, 'podAffinity', true)) {
      const { key, self, others, whom } = about(term), with1 = others.length === 0 && self ? 'the others of its own' : whom;
      rules.push({ words: `only ${inOne(key)} with ${with1}`, says: `It only goes ${inOne(key)} with ${with1}.`, ...(key === HOST && others.length > 0 && { near: others.map((o) => ({ id: o.id, isMust: true as const })) }) });
    }
    for (const rule of recordsIn(spec.topologySpreadConstraints)) {
      const isMust = rule.whenUnsatisfiable !== 'ScheduleAnyway', key = textAt(rule, 'topologyKey'), over = `spread over the ${placeWord(key)}s`;
      const counts = [...spreadOf(rule, spec, labels).count.values()].sort((a, b) => b - a), [most = 0, least = 0] = [counts[0], counts.at(-1)];
      const how = mine.length < 2 || counts.length === 0 ? '' : counts.length > 4 ? `: ${most === least ? '' : `${String(least)} to `}${String(most)} ${key === HOST ? 'on' : 'in'} each` : `: ${names(counts.map(String))}`;
      rules.push({
        words: `${isMust ? '' : 'rather '}${over}${how}`, says: mine.length < 2 ? `With more of them they would ${isMust ? '' : 'rather '}be ${over}.` : `They ${isMust ? 'are' : 'would rather be'} ${over}${how}.`,
        ...(!isMust && how !== '' && most - least > Number(rule.maxSkew ?? 1) && { note: rather(`${name} would rather be ${over}`) }),
      });
    }
    for (const { preference } of recordsIn(at(spec, 'affinity', 'nodeAffinity', 'preferredDuringSchedulingIgnoredDuringExecution'))) {
      const [term = []] = termsIn([preference]), is = mine.filter(({ node }) => term.every((a) => meets(node, a))).length;
      const how = mine.length === 0 ? '' : tally(is, mine.length), where = sayNodes(term);
      rules.push({
        words: `rather ${where}${how && `: ${how}`}`, says: `It would rather be ${sayNodes(term, false)}${how && `, and ${how}`}.`,
        ...(is < mine.length && known.some((node) => term.every((a) => meets(node, a))) && { note: rather(`${some(mine.length - is, 'a pod', 'pods')} of ${name} would rather be ${where}`) }),
      });
    }
    for (const term of rulesFor(spec, 'podAffinity', false)) {
      const { key, others, whom } = about(term), is = mine.filter(isWith(key, others)).length, isNode = key === HOST;
      const how = mine.length > 0 && there.some((t) => others.includes(t.runner)) ? tally(is, mine.length) : '', where = `${isNode ? 'near' : `${inOne(key)} with`} ${whom}`;
      rules.push({
        words: `rather ${where}${how && `: ${how}`}`, says: `It would rather be ${where}${how && `, and ${how}`}.`, ...(isNode && others.length > 0 && { near: others.map((o) => ({ id: o.id })) }),
        ...(how !== '' && is < mine.length && { note: rather(`${some(mine.length - is, 'a pod', 'pods')} of ${name} would rather be ${where}`, `${id}>${others[0]!.id}`) }),
      });
    }
    for (const term of rulesFor(spec, 'podAntiAffinity', false)) {
      const { key, self, others, whom } = about(term);
      if (self) {
        const by = new Map<string, number>();
        for (const { node } of mine) { const place = node.labels[key]; if (place !== undefined) by.set(place, (by.get(place) ?? 0) + 1); }
        const share = [...by.values()].filter((n) => n > 1).reduce((a, b) => a + b, 0), word = placeWord(key), places = new Set(openTo(spec).flatMap((n) => n.labels[key] ?? [])).size;
        rules.push({
          words: `rather not two ${inOne(key)}${share > 0 ? `: ${share === mine.length ? all(share) : `${String(share)} of ${String(mine.length)}`} share one` : ''}`,
          says: `Rather not two of them ${oneOfThem(key)}${share > 0 ? `, and ${share === mine.length ? all(share) : `${String(share)} of ${String(mine.length)}`} share one` : ''}.`,
          ...(share > 0 && by.size < places && { note: rather(`${String(share)} pods of ${name} share a ${word}, and would rather not`) }),
        });
      }
      if (self && others.length === 0) continue;
      const is = mine.filter(isWith(key, others)).length, where = `${key === HOST ? 'near' : `${inOne(key)} with`} ${whom}`, how = is === 0 ? '' : tally(is, mine.length);
      rules.push({
        words: `rather not ${where}${how && `: ${how}`}`, says: `It would rather not be ${where}${how && `, and ${how}`}.`,
        ...(is > 0 && { note: rather(`${some(is, 'a pod', 'pods')} of ${name} would rather not be ${where}`, `${id}>${others[0]!.id}`) }),
      });
    }
    return rules;
  }

  /** With all of them on one node, that node is all it takes. Unless there is nowhere else to go. */
  function isAllOnOne(r: Runner): void {
    const mine = on.get(r)!, [first] = mine, { id, kind, name, spec } = r;
    if (mine.length < 2 || ['DaemonSet', 'Job', 'CronJob'].includes(kind) || mine.some(({ node }) => node !== first!.node)) return;
    if (rulesFor(spec, 'podAffinity', true).some((term) => textAt(term, 'topologyKey') === HOST)) return;
    if (openTo(spec).some((n) => n !== first!.node)) notes.push({ id: `${id}>Node/${first!.node.name}`, is: 'all on one node', words: `${all(mine.length)} pods of ${name} are on ${first!.node.name}`, bad: false });
  }

  function runOf(r: Runner): Placement['runs'][number] {
    const { id, name } = r, [mine, wait] = [on.get(r)!, waiting(r)], rules = rulesOf(r), own = rules.flatMap((rule) => rule.note ?? []);
    notes.push(...own);
    if (own.length === 0) isAllOnOne(r);
    const where = names(unique(mine.map(({ node }) => node.name)));
    const lead = where !== '' ? `${name} runs on ${where}${wait.length === 0 ? '' : `, and ${some(wait.length, 'one pod waits', 'pods wait')}`}.`
      : wait.length === 0 ? `${name} has no pods now.` : wait.length === 1 ? `The pod of ${name} has no node yet.` : `None of the ${String(wait.length)} pods of ${name} has a node yet.`;
    const near = rules.flatMap((rule) => rule.near ?? []);
    return {
      id, ...(rules.length > 0 && { rule: rules.map((rule) => rule.words).join(', ') }), ...(rules.length > 0 && wait.some((p) => p.state === 'stuck') && { isKept: false as const }), ...(near.length > 0 && { near }),
      says: `${lead} ${rules.length > 0 ? rules.map((rule) => rule.says).join(' ') : 'It has no rules about where.'}`,
    };
  }

  /* ---------------------------------------------------------------- what waits */

  /** `4 have one already, and 2 are only for dedicated=database`: every node counts once, for the first thing it has against it. */
  function sayWhyNot(refused: readonly Refused[]): string {
    const by = new Map<string, string[]>();
    for (const { node, against: [first] } of refused) by.set(first!.words, [...by.get(first!.words) ?? [], node.name]);
    const groups = [...by].sort(([, a], [, b]) => b.length - a.length), shown = groups.length > 4 ? groups.slice(0, 3) : groups;
    const rest = groups.slice(shown.length).reduce((n, [, its]) => n + its.length, 0);
    const parts = shown.map(([words, its]) => sayOf(its.length === 1 ? its[0]! : its.length === refused.length ? all(its.length) : String(its.length), words, its.length === 1));
    return list([...parts, ...(rest > 0 ? [`${String(rest)} more have something else`] : [])]);
  }

  function sayHelp(r: Runner, pod: Obj, refused: readonly Refused[]): string | undefined {
    const { kind, wants = 0 } = r, [has, wait] = [on.get(r)!.length, waiting(r).length], isEverywhere = kind === 'DaemonSet';
    const could = isEverywhere ? [] : refused.filter((n) => n.against.every((a) => !a.stays));
    const needs = needsOf(pod.spec), isApart = rulesFor(pod.spec, 'podAntiAffinity', true).some((term) => textAt(term, 'topologyKey') === HOST && isHere(term) && isThis(term, pod.labels, pod.labels));
    const each = isApart ? 1 : Math.max(1, Math.min(wait, ...['cpu', 'memory'].map((what) => (needs[what] ? Math.floor((could[0]?.node.has[what] ?? 0) / needs[what]) : wait))));
    const alone = unique(refused.flatMap(({ against: [first, ...more] }) => (more.length === 0 ? first?.help ?? [] : []))).filter((help) => could.length === 0 || !help.startsWith('one more node'))
      // What is enough for one node is enough.
      .filter((help, _, others) => help !== 'asking for less CPU and memory' || !others.some((other) => /^asking for less (CPU|memory)$/.test(other)));
    const parts = [
      ...(could.length === 0 ? [] : [`${some(Math.ceil(wait / each), 'one more node', 'more nodes')}${could.length < refused.length ? ` like ${could[0]!.node.name}` : ''}`]),
      ...(isEverywhere || has === 0 || has >= wants ? [] : [`${some(has, '1 pod', 'pods')} instead of ${String(wants)}`]), ...alone,
    ];
    return parts.length === 0 ? undefined : `${capital(parts.length === 2 ? parts.join(' or ') : list(parts.slice(0, 4), 'or'))}.`;
  }

  function waitOf(r: Runner): Placement['waits'][number] | undefined {
    const wait = waiting(r), { id, name, kind } = r;
    if (wait.length === 0) return undefined;
    const { words = 'waits for a node to be picked', state, name: podName } = wait.find((p) => p.state === 'stuck') ?? wait[0]!;
    const isRefused = (p: Obj | undefined): p is Obj => recordsIn(at(p?.raw, 'status', 'conditions')).some((c) => c.type === 'PodScheduled' && c.reason === 'Unschedulable');
    const pod = podBy.get(podName);
    // Each pod of a DaemonSet is for a node of its own, and the others have nothing to do with it.
    const looked = (kind === 'DaemonSet' ? wait.flatMap((p) => podBy.get(p.name) ?? []) : [pod]).filter(isRefused);
    const byNode = new Map(looked.flatMap((p) => { const no = against(r, p); return known.filter((n) => kind !== 'DaemonSet' || isAsked(n, p.spec)).map((node) => [node, no.get(node.name)!] as const); }));
    const refused = [...byNode].map(([node, it]): Refused => ({ node, against: it }));
    const why = refused.filter((n) => n.against.length > 0), isAll = why.length > 0 && why.length === refused.length;
    const [it, bad, whyNot] = [wait.length === 1 ? 'it' : 'them', state === 'stuck', isAll ? sayWhyNot(why) : ''];

    const said: string[] = [], isAdding = /cluster is adding one$/.test(words);
    if (NO_NODE.test(words)) {
      const rest = words.replace(NO_NODE, ''), isMore = rest.startsWith(', and ');
      said.push(`No node takes ${it}${whyNot !== '' ? `: ${whyNot}` : isMore ? '' : rest}`, ...(isMore ? [capital(rest.slice(6))] : []));
    } else {
      const [They, are] = wait.length === 1 ? ['It', 'is'] : ['They', 'are'];
      said.push(words.startsWith('waits ') ? `${They} ${wait.length === 1 ? words : words.replace('waits', 'wait')}` : words.startsWith('held ') ? `${They} ${are} ${words}` : capital(whyNot === '' ? words : words.replace(/(it is not there): .*/, '$1')));
      if (whyNot !== '') said.push(`No node takes ${it} now: ${whyNot}`);
    }
    const help = looked.length > 0 && !isAdding ? sayHelp(r, looked[0]!, isAll ? why : []) : undefined, pods = `${some(wait.length, 'a pod', 'pods')} of ${name}`;
    notes.push({ id: `${id}>nowhere`, is: 'a pod waits', words: NO_NODE.test(words) && bad ? `no node takes ${pods}` : `${pods} ${wait.length === 1 ? 'waits' : 'wait'} for a node`, bad });
    return {
      id, pods: wait.map((p) => p.name), bad, says: said.map(stop).join(' '), ...(help !== undefined && { help }),
      why: why.map(({ node, against: them }) => {
        const who = them.find((a) => a.has !== undefined)?.has;
        return { node: `Node/${node.name}`, ...(who !== undefined && { has: who }), words: them.slice(0, 2).map((a) => a.words).join(' and '), says: `${node.name} can't take it. ${them.map((a) => a.says).join(' ')}` };
      }),
    };
  }

  /* ---------------------------------------------------------------- the nodes */

  function nodeOf(node: Node): Placement['nodes'][number] {
    const { name, zone, only, off, has, asked } = node, id = `Node/${name}`;
    const its = runners.flatMap((r) => { const pods = on.get(r)!.filter((t) => t.node === node).map((t) => t.name); return pods.length > 0 ? [{ id: r.id, name: r.name, pods }] : []; });
    const others = load?.get(name)?.others ?? 0, elsewhere = some(others, 'a pod of another namespace', 'pods of other namespaces');
    const share = (what: string): number | undefined => (asked !== undefined && has[what] ? (asked[what] ?? 0) / has[what] : undefined);
    const [cpu, memory] = [share('cpu'), share('memory')];
    const is = [zone === undefined ? '' : `is in the zone ${zone}`, only === undefined ? '' : `${zone === undefined ? 'is ' : ''}${only}`, off ?? ''].filter(Boolean);
    const isKnown = is.length > 0, hasLoad = Boolean(cpu || memory), it = isKnown || hasLoad ? 'it' : name;
    const amounts = ([['CPU', cpu], ['memory', memory]] as const).flatMap(([what, part]) => (part === undefined ? [] : [`${String(Math.round(part * 100))}% of ${isKnown ? 'its' : 'the'} ${what}`]));
    return {
      id, name, ...(zone !== undefined && { zone }), ...(only !== undefined && { only }), ...(off !== undefined && { off }), ...(cpu !== undefined && { cpu }), ...(memory !== undefined && { memory }),
      on: its.map(({ id: of1, pods }) => ({ id: of1, pods })), ...(others > 0 && { others }),
      says: [
        isKnown ? `${name} ${list(is)}.` : '', hasLoad ? `${names(amounts)}${isKnown ? '' : ` of ${name}`} is asked for.` : '',
        its.length > 0 ? `${names(its.map((r) => r.name))} ${its.length === 1 ? 'runs' : 'run'} on ${it}${others > 0 ? `, and ${elsewhere}` : ''}.` : `Nothing of ${namespace} runs on ${it}${others > 0 ? `, only ${elsewhere}` : ''}.`,
      ].filter(Boolean).join(' '),
    };
  }

  const waits = runners.flatMap((r) => waitOf(r) ?? []), runs = runners.map(runOf);
  for (const { name, off, taints } of known) {
    if (taints.some(isTrouble)) notes.push({ id: `Node/${name}`, is: 'a node has trouble', words: `${name} ${off!}`, bad: true });
    else if (taints.some(isClosed)) notes.push({ id: `Node/${name}`, is: 'a node takes no new pods', words: `${name} takes no new pods`, bad: false });
  }
  return { placement: { nodes: nodes.map(nodeOf), runs, waits }, notes };
}
