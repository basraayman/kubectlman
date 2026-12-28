/**
 * Who may get to whom, by the NetworkPolicies of a namespace, beside who needs to, by its settings: a row for
 * everybody who could call, and a column for everybody who could be called.
 *
 * What it takes to open what is shut is in `fixes.ts`.
 */

import { isRecord, recordIn, recordsIn } from '../json.js';
import { fixesFor, type Fix } from './fixes.js';
import type { Note } from './map.js';
import { addressesFor, besidesNames, isOpenFor, namesIn, type About, type Labels, type Ports, type Reach, type Side } from './reach.js';
import { anyPort, sayAllowed, sayBlocked, sayBy, sayPorts, sayTheSpaces } from './rules.js';
import { asks, asksNothing, names } from './words.js';
import type { Runner, World } from './world.js';

/** `needed` and `open` are allowed. What is `blocked` is needed too, and what is `shut` isn't. */
export type May = 'needed' | 'open' | 'blocked' | 'shut';
export type Cell = {
  is: May;
  /** `TCP 8080` or `any port`: where it needs to be, or else what is open. */
  over: string[];
  says: string;
  /** The notes of the map that are about this. */
  notes?: string[];
  fix?: Fix[];
};
/**
 * One end of a connection: `Outside`, `Space/<namespace>`, or what runs here. Several that the rules say the same
 * about are one, `Several/<names>`, and then they are in `of`. `notes` are the ones of the map that are about it.
 */
export type End = { id: string; name: string; more?: string; of?: string[]; says: string; notes?: string[] };
/** A cell is null when there is nothing to say: about somebody and itself, or about two that are both somewhere else. `left` is how many didn't fit. */
export type Access = { from: End[]; to: End[]; cells: (Cell | null)[][]; left?: { from: number; to: number } };

/**
 * Somebody that has to get somewhere, on a port of a pod, and what there is to say when that works and when it doesn't.
 * `hands` says that it's another port than the one of the Service, and `address` is of somewhere outside. With a
 * `maybe` it's likely that only others need it, and those are the words that say why.
 */
export type Need = About & { from: string; to: string; address?: string | undefined; works: string; fails: string; hands?: string; note: string; maybe?: string };
/** With what the rules make of it. */
export type Tried = Need & { reach: Reach };

/** An end before there is a sentence about it. `said` is what to call it in one. One that stands for several has them in `all`, and `runner` is the first. */
export type Party = Pick<End, 'id' | 'name' | 'more'> & { said: string; side?: Side; runner?: Runner; all?: Runner[] };
/** `ports` is what is open. It is `odd` when a rule was made for just this, and nothing seems to need it. */
type State = { is: May; reach: Reach; ports: Ports; needs: Tried[]; odd: boolean; maybe?: string };
type Grid = { from: Party[]; to: Party[]; states: (State | null)[][] };

/** With more than this, those that the rules say the same about become one. And more than the second is no grid that anybody can read. */
const MANY = 16, MOST = 40;
const OUTSIDE: Party = { id: 'Outside', name: 'outside', said: 'everybody outside' };
/** A name stays as it is, also at the start of a sentence. */
const sentence = (words: string): string => words.replace(/^(pods (?=in |with )|everybody outside |the namespaces? )/, (start) => start[0]!.toUpperCase() + start.slice(1));

const overOf = (ports: Ports): string[] => (ports === 'all' ? ['any port']
  : [...new Set(ports.map(({ protocol, from, to }) => (from === 1 && to === 65535 ? anyPort(protocol) : `${protocol} ${String(from)}${from === to ? '' : ` to ${String(to)}`}`)))]);

/* ------------------------------------------------------------------ who is in it */

/** Labels that a selector picks, for as far as it says which. */
const labelsFor = (selector: unknown): Labels => ({
  ...recordIn(recordIn(selector).matchLabels) as Labels,
  ...Object.fromEntries(recordsIn(recordIn(selector).matchExpressions).filter(({ operator }) => operator === 'In' || operator === 'Exists')
    .map(({ key, values }) => [String(key), Array.isArray(values) ? String(values[0]) : ''])),
});

/** For each rule by its name, who it lets in to something by name, and not as one of many or to everything here. */
export const guestsOf = ({ rules, runners }: World): Map<string, Runner[]> => new Map(rules.filter((r) => !r.isForAll).map((r) => [r.name, r.Ingress.flatMap((entry) => recordsIn(entry.from)).flatMap(({ podSelector, namespaceSelector }) => {
  const picked = namespaceSelector === undefined ? runners.filter((one) => one.isPickedBy(podSelector)) : [];
  return picked.length === 1 ? picked : [];
})]));

/** Who the rules name in other namespaces: a namespace, namespaces with a label, or some of the pods in those. */
function elsewhere({ rules, where }: World): Party[] {
  const [named, other] = [new Map<string, Party>(), new Map<string, Party>()];
  for (const { namespaceSelector, podSelector } of rules.flatMap((r) => r.Ingress.flatMap((entry) => recordsIn(entry.from)))) {
    const more = isRecord(podSelector) && !asksNothing(podSelector) ? asks(podSelector) : undefined;
    if (!isRecord(namespaceSelector) || (asksNothing(namespaceSelector) && more === undefined)) continue;
    const put = (to: Map<string, Party>, name: string, where: string, side: Omit<Side, 'labels'>): void => {
      const id = `Space/${name}${more === undefined ? '' : ` ${more}`}`;
      to.set(id, { id, name, ...(more !== undefined && { more }), said: more !== undefined ? `pods with ${more} in ${where}` : to === named ? where : `pods in ${where}`, side: { ...side, labels: labelsFor(podSelector) } });
    };
    const own = namesIn(namespaceSelector), name = asksNothing(namespaceSelector) ? 'any namespace' : `namespaces with ${asks(namespaceSelector)}`;
    if (own === undefined) put(other, name, name, { namespace: '', spaceLabels: labelsFor(namespaceSelector) });
    else for (const one of own) if (one !== where.namespace) put(named, one, sayTheSpaces([one]), { namespace: one });
  }
  return [named, other].flatMap((all) => [...all.values()].sort((a, b) => (a.id < b.id ? -1 : 1)));
}

function gridOf(world: World, needs: readonly Need[]): Grid {
  const here = world.runners.map((runner): Party => ({ id: runner.id, name: runner.name, said: runner.name, side: runner.side, runner }));
  const spaces = elsewhere(world);
  const others: Party = { id: 'Space/', name: spaces.length > 0 ? 'all the others' : 'other namespaces', said: 'pods in other namespaces', side: { namespace: '', labels: {}, spaceLabels: {} } };
  const wanted = new Set(needs.map((n) => n.to));
  const listens = ({ id, runner }: Party): boolean => (runner!.side.ports ?? []).length > 0 || wanted.has(id) || world.services.some((s) => s.runners.includes(runner!));
  const called = [...wanted].filter((id) => id.startsWith('Space/')).map((id) => id.slice(6)).map((name): Party => ({ id: `Space/${name}`, name, said: sayTheSpaces([name]), side: { namespace: name, labels: {}, isUnread: true } }));

  const byPair = new Map<string, Need[]>(), guests = guestsOf(world);
  for (const need of needs) byPair.set(`${need.from}>${need.to}`, [...byPair.get(`${need.from}>${need.to}`) ?? [], need]);
  const stateOf = (from: Party, to: Party): State | null => {
    if (from.id === to.id || (from.runner === undefined && to.runner === undefined)) return null;
    const reach = world.reach(from.side, to.side), all = byPair.get(`${from.id}>${to.id}`) ?? [];
    // Whoever may only leave for names may do that to everybody. It only says something about who has names to give.
    const { enters } = reach, hasNames = to.runner === undefined || to.runner.side.ports?.some((p) => p.containerPort === 53) || (enters !== 'all' && enters.some((p) => p.from === 53 && p.to === 53));
    const ports = hasNames ? reach.ports : besidesNames(reach.ports);
    const mine = all.filter((n) => n.maybe === undefined).map((n) => ({ ...n, reach: n.address === undefined ? reach : world.reach(from.side, { address: n.address }) })), maybe = all.find((n) => n.maybe !== undefined)?.maybe;
    const what = { reach, ports, needs: mine, odd: false, ...(maybe !== undefined && { maybe }) };
    if (from === OUTSIDE) {
      // Whatever the rules say, from outside there is only a way to what has an address there.
      const led = mine.filter((n) => isOpenFor(reach.ports, n)).flatMap(({ protocol, port }) => {
        const at = addressesFor(reach.ports, { protocol, port });
        return typeof port === 'number' ? [{ protocol, from: port, to: port, ...(at !== '' && { at }) }] : [];
      });
      if (mine.length === 0) return { is: 'shut', ...what };
      if (led.length > 0) what.ports = led;
    }
    if (mine.length > 0) return { is: mine.every((n) => isOpenFor(n.reach.ports, n)) ? 'needed' : 'blocked', ...what };
    if (ports.length === 0) return { is: 'shut', ...what };
    // Nobody here knows what those in another namespace need, but somebody can have made a rule for them.
    if (from.runner === undefined) return { is: reach.isAsked ? 'needed' : 'open', ...what };
    // It can need something that is in a Secret, and then nobody knows that either.
    what.odd = to.runner !== undefined && reach.by.some((name) => guests.get(name)?.includes(from.runner!)) && secretsOf(world, from).length === 0;
    return { is: 'open', ...what };
  };
  const from = [OUTSIDE, ...spaces, others, ...here], to = [...here.filter(listens), ...called, OUTSIDE];
  const states = from.map((f) => to.map((t) => stateOf(f, t)));
  // Everybody else is only worth a row when something is open to them.
  const kept = from.map((party, i) => party !== others || states[i]!.some((s) => s !== null && s.is !== 'shut'));
  return { from: from.filter((_, i) => kept[i]), to, states: states.filter((_, i) => kept[i]) };
}

/* ------------------------------------------------------------------ when there are many */

const flip = ({ from, to, states }: Grid): Grid => ({ from: to, to: from, states: to.map((_, j) => states.map((row) => row[j]!)) });
const WEIGHT: Record<May, number> = { blocked: 100, needed: 3, open: 1, shut: 0 };

/**
 * One row for all of whom the rules say the same, and without the ones with the least to say when it's still too many.
 * @param isOwn whether one with this has a sentence of its own, so that it stays a row by itself
 */
function fold({ from, to, states }: Grid, isOwn: (state: State) => boolean): { grid: Grid; left: number } {
  const groups: { looks: (string | undefined)[]; members: number[]; isAlone: boolean }[] = [];
  for (const [i, row] of states.entries()) {
    const looks = row.map((s) => (s === null ? undefined : [s.is, ...overOf(s.ports), ...s.reach.by, s.maybe].join(' ')));
    const isAlone = from[i]!.runner === undefined || row.some((s) => s !== null && isOwn(s));
    const same = isAlone ? undefined : groups.find((g) => !g.isAlone && g.looks.every((one, j) => one === undefined || looks[j] === undefined || one === looks[j]));
    if (same === undefined) { groups.push({ looks, members: [i], isAlone }); continue; }
    same.members.push(i);
    same.looks = same.looks.map((one, j) => one ?? looks[j]);
  }
  const weigh = ({ members: [i] }: { members: number[] }): number => (from[i!]!.runner === undefined ? Infinity : states[i!]!.reduce((sum, s) => sum + (s === null ? 0 : WEIGHT[s.is]), 0));
  const most = new Set([...groups].sort((a, b) => Number(weigh(b) > weigh(a)) - Number(weigh(b) < weigh(a))).slice(0, MOST)), kept = groups.filter((g) => most.has(g));
  return {
    left: from.length - kept.reduce((n, g) => n + g.members.length, 0),
    grid: {
      to,
      from: kept.map(({ members }) => {
        const same = members.map((i) => from[i]!), name = names(same.map((p) => p.name), 3);
        return same.length === 1 ? same[0]! : { ...same[0]!, id: `Several/${name}`, name, said: name, all: same.map((p) => p.runner!) };
      }),
      states: kept.map(({ members }) => to.map((_, j) => members.map((i) => states[i]![j]!).find((s) => s !== null) ?? null)),
    },
  };
}

/* ------------------------------------------------------------------ in words */

const isMany = (p: Party): boolean => p.all !== undefined || p.said.startsWith('pods ');
/** The Secrets that can have the address of something in them. This map doesn't read those. */
const secretsOf = (world: World, { runner, all = runner ? [runner] : [] }: Party): string[] => [...new Set(all.flatMap((r) => world.usesOf(r)).filter((u) => u.kind === 'Secret' && u.by !== 'image').map((u) => u.name))];

function sayShut({ entries, services }: World, f: Party, t: Party, { reach, maybe }: State): string {
  if (f.runner !== undefined) {
    return `${f.said} can't ${t === OUTSIDE ? 'go outside' : `get to ${t.said}`}, and ${maybe ? `may not need to: ${maybe}` : `nothing in ${isMany(f) ? 'their' : 'its'} settings names ${t === OUTSIDE ? 'anything there' : 'it'}.`}`;
  }
  if (f !== OUTSIDE) return sentence(`${f.said} can't get to ${t.said}: no rule lets ${isMany(f) ? 'them' : 'it'} in.`);
  const isBehind = (name: string): boolean => services.some((s) => s.name === name && s.runners.includes(t.runner!));
  const ways = entries.map((e) => ({ e, routes: e.routes.filter((r) => r.namespace === undefined && isBehind(r.service)) })).filter(({ routes }) => routes.length > 0);
  const by = ways.length > 0 ? ` What comes in for ${names([...new Set(ways.flatMap(({ routes }) => routes.map((r) => r.host + r.path)))], 3)} goes by way of the ${names(ways.map(({ e }) => `${e.kind} ${e.name}`))}.`
    : reach.ports.length > 0 ? ' No rule is against it, but it has no address there.' : '';
  return `Nobody outside gets straight to ${t.said}.${by}`;
}

function sayOpen(world: World, f: Party, t: Party, { ports, reach: { by }, maybe }: State): string {
  const may = `${f.said} may ${t === OUTSIDE ? 'go outside' : `get to ${t.said}`}`, secrets = secretsOf(world, f);
  const hidden = secrets.length === 0 ? '' : ` It can be in ${isMany(f) ? 'one of their Secrets' : `the ${secrets.length === 1 ? 'Secret' : 'Secrets'} ${names(secrets)}`}, and this map reads no Secrets.`;
  const nothing = f.runner === undefined ? '' : `othing in ${isMany(f) ? 'their' : 'its'} settings names ${t === OUTSIDE ? 'anything there' : 'it'}.${hidden}`;
  const others = maybe === undefined ? '' : ` ${isMany(f) ? 'They' : 'It'} may not need to: ${maybe}`;
  if (by.length > 0) return sentence(`${may}, ${sayPorts(ports)}${others ? `.${others}` : nothing === '' ? '.' : `, but n${nothing}`}${sayBy(world, by)}`);
  const onNode = [f, t].find((p) => p.side?.hostNetwork);
  return sentence(`${may} on any port, because ${onNode === undefined ? 'no rule is about that' : `${onNode.said} uses the network of its node and these rules aren't about that`}.${others || (nothing === '' ? '' : ` N${nothing}`)}`);
}

/** Whether there is a rule that says who may get to it. */
const isGuarded = ({ rules }: World, r: Runner): boolean => rules.some((rule) => rule.types.includes('Ingress') && rule.runners.includes(r));

type Along = { party: Party; state: State }[];
const along = (parties: readonly Party[], states: readonly (State | null)[]): Along => states.flatMap((state, i) => (state === null ? [] : [{ party: parties[i]!, state }]));
const isMay = ({ state: { is } }: Along[number]): boolean => is === 'needed' || is === 'open';
const isLost = ({ state: { is } }: Along[number]): boolean => is === 'blocked';
/** What to call all of these in one sentence: `web, cart and the namespaces default and ops`. */
function saidOf(all: Along): string {
  const isSpace = ({ party: { name, said } }: Along[number]): boolean => said === sayTheSpaces([name]);
  const [rest, spaces] = [all.filter((one) => !isSpace(one)).map(({ party }) => party.said), all.filter(isSpace).map(({ party }) => party.name)];
  const last = spaces.length === 0 ? [] : [sayTheSpaces(spaces)];
  return rest.length > 6 ? [names(rest), ...last].join(', and ') : names([...rest, ...last]);
}

/** Who goes with which ports, first who is in here and then by how many they are: `web and cart on TCP port 6379, and monitoring on 9090`. */
function byPort(all: Along, first: (who: string) => string, more: (who: string) => string): string {
  const groups = new Map<string, Along>(), isAway = (same: Along): number => Number(same.every(({ party }) => party.runner === undefined));
  for (const one of all) { const key = sayPorts(one.state.ports); groups.set(key, [...groups.get(key) ?? [], one]); }
  return [...groups.values()].sort((a, b) => isAway(a) - isAway(b) || b.length - a.length).map((same, i) => {
    const on = sayPorts(same[0]!.state.ports);
    return i === 0 ? `${first(saidOf(same))} ${on}` : `${more(saidOf(same))} ${on.replace('on TCP port ', 'on ')}`;
  }).join(', and ');
}

function sayFrom({ entries }: World, f: Party, all: Along): string {
  const near = all.filter(({ party }) => party !== OUTSIDE), may = near.filter(isMay), far = all.find((one) => one.party === OUTSIDE && isMay(one)), lost = all.filter(isLost);
  const to = (who: string): string => `to ${who}`, same = (who: string): string => who;
  if (f === OUTSIDE) {
    return [
      may.length === 0 ? 'Nobody outside gets straight to anything here.' : `Whoever comes from outside gets to ${byPort(may, same, to)}.`,
      lost.length > 0 && `They need ${saidOf(lost)}${may.length > 0 ? ' too' : ''}, but no rule lets them in.`,
      entries.length > 0 && `What comes in goes by way of the ${names(entries.map((e) => `${e.kind} ${e.name}`))}.`,
    ].filter(Boolean).join(' ');
  }
  const it = isMany(f) ? 'They' : 'It', isFirst = near.length === 0 && far === undefined;
  return sentence([
    near.length > 0 && `${f.said} may get to ${may.length > 0 ? byPort(may, same, to) : 'nothing here'}.`,
    far && `${near.length > 0 ? it : f.said} may go outside ${sayPorts(far.state.ports)}.`,
    lost.length > 0 && `${isFirst ? f.said : it} ${it === 'It' ? 'needs' : 'need'} ${names(lost.map(({ party }) => (party === OUTSIDE ? 'to go outside' : party.said)))}${isFirst ? '' : ' too'}, but can't get there.`,
  ].filter(Boolean).join(' '));
}

function sayTo(world: World, t: Party, all: Along): string {
  const may = all.filter(isMay), lost = all.filter(isLost), there = t === OUTSIDE ? 'go outside' : `get to ${t.said}`;
  const but = lost.length === 0 ? '' : ` ${sentence(`${saidOf(lost)} can't, but ${lost.length === 1 ? 'needs' : 'need'} to.`)}`;
  if (t.runner !== undefined && !isGuarded(world, t.runner)) {
    const outside = may.find(({ party }) => party === OUTSIDE);
    return `No rule says who may ${there}, so everything in the cluster may.${outside ? ` Everybody outside may too, ${sayPorts(outside.state.ports)}.` : ''}${but}`;
  }
  return sentence(`${may.length === 0 ? `Nobody here may ${there}` : byPort(may, (who) => `${who} may ${there}`, (who) => who)}.${but}`);
}

/* ------------------------------------------------------------------ all of it */

function cellOf(world: World, f: Party, t: Party, state: State): Cell {
  const { is, needs } = state;
  if (is === 'shut') return { is, over: [], says: sayShut(world, f, t, state) };
  if (needs.length === 0) return { is, over: overOf(state.ports), says: sayOpen(world, f, t, state) };
  const isBlocked = is === 'blocked', about = isBlocked ? needs.filter((n) => !isOpenFor(n.reach.ports, n)) : needs;
  const fix = isBlocked ? fixesFor(world, f, t, about) : [];
  /** For several ports of one Service this can be the same sentence, and that is said once. So is what a rule does with all of them. */
  const say = (all: string[], between = ' '): string => [...new Set(all)].join(between);
  const isAway = t.id.startsWith('Space/') && about.some(({ port }) => port === undefined);
  const why = (n: Tried, hands = ''): string => (isBlocked ? sayBlocked(world, n.reach, hands) : sayAllowed(world, n.reach, n, isAway));
  const groups = new Map<string, Tried[]>();
  for (const n of about) groups.set(why(n), [...groups.get(why(n)) ?? [], n]);
  return {
    is, over: [...new Set(about.flatMap((n) => (typeof n.port === 'number' ? [`${n.protocol} ${String(n.port)}`] : overOf(besidesNames(state.ports)))))],
    says: [...groups.values()].map((same) => `${say(same.map((n) => (isBlocked ? n.fails : n.works)))}${why(same[0]!, say(same.map(({ hands = '' }) => hands), ''))}`).join(' '),
    notes: [...new Set(about.map((n) => n.note))], ...(fix.length > 0 && { fix }),
  };
}

export function accessOf(world: World, needs: readonly Need[]): { access: Access; notes: Note[] } {
  if (world.runners.length === 0) return { access: { from: [], to: [], cells: [] }, notes: [] };
  let grid = gridOf(world, needs);
  const left = { from: 0, to: 0 };
  if (Math.max(grid.from.length, grid.to.length) > MANY) {
    const rows = fold(grid, (s) => s.odd || s.needs.length > 0), columns = fold(flip(rows.grid), (s) => s.needs.length > 0);
    grid = flip(columns.grid);
    Object.assign(left, { from: rows.left, to: columns.left });
  }
  const { from, to, states } = grid, notes: Note[] = [];
  const cells = states.map((row, i) => row.map((state, j): Cell | null => {
    if (state === null) return null;
    const [f, t] = [from[i]!, to[j]!], cell = cellOf(world, f, t, state);
    if (!state.odd) return cell;
    const id = `${f.id}>${t.id}`;
    notes.push({ id, is: 'open for nothing', words: `${f.said} may reach ${t.said}, and nothing seems to need that`, bad: false });
    return { ...cell, notes: [id] };
  }));
  const endOf = ({ id, name, more, all }: Party, says: string, about: readonly Note[] = []): End => ({
    id, name, ...(more !== undefined && { more }), ...(all && { of: all.map((r) => r.id) }), says, ...(about.length > 0 && { notes: about.map((n) => n.id) }),
  });
  const bare = to.map(({ runner, all = runner ? [runner] : [] }) => all.filter((r) => !isGuarded(world, r)).map((r): Note => ({ id: r.id, is: 'no rule guards it', words: `no rule guards ${r.name}`, bad: false })));
  notes.push(...bare.flat());
  return {
    notes,
    access: {
      from: from.map((f, i) => endOf(f, sayFrom(world, f, along(to, states[i]!)))), to: to.map((t, j) => endOf(t, sayTo(world, t, along(from, states.map((row) => row[j]!))), bare[j])), cells,
      ...(left.from + left.to > 0 && { left }),
    },
  };
}
