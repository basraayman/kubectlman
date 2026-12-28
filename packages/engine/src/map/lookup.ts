/**
 * A map in words, for somebody who can't see the drawing, like an assistant: all of it in short, or one thing
 * with what it needs, what needs it, and who notices when it changes.
 */

import type { End } from './access.js';
import type { Line, MapAnswer, Thing } from './map.js';
import { sayTheSpaces } from './rules.js';
import { names } from './words.js';

/** What it means for the one an arrow comes from. */
const GOES: Record<Line['how'], string> = { comes: 'leads to', route: 'leads to', serves: 'leads to', call: 'calls', uses: 'uses', rule: 'is for' };
/** How much of a long list is still of use to anybody. */
const ENOUGH = 20;

const everyOne = (ids: readonly string[]): string => names(ids, ids.length);

/** `To let web get to the namespace identity` */
function sayOpening(from: End, to: End): string {
  const called = ({ id, name }: End): string => (id === 'Outside' ? 'everybody outside' : id.startsWith('Space/') ? sayTheSpaces([name]) : name);
  return `To let ${called(from)} ${to.id === 'Outside' ? 'go outside' : `get to ${called(to)}`}`;
}

/** `Deployment/web (3 of 3 pods ready)` */
function headOf({ live }: MapAnswer, { id, pods, wants = 0, more }: Thing): string {
  const isCounted = live && pods !== undefined && !/^(CronJob|Job|Pod)\//.test(id);
  const state = isCounted ? `${String(pods.filter((p) => p.state === 'ready').length)} of ${String(Math.max(pods.length, wants))} pods ready` : more ?? '';
  return state === '' ? id : `${id} (${state})`;
}

/** All of it, with a line for each thing that goes somewhere. */
export function inShort(map: MapAnswer): string {
  const { things, lines, notes } = map, led = new Set(lines.map((l) => l.to));
  const goes = things.flatMap((t) => {
    const by = new Map<string, string[]>();
    for (const { how, to, label, is } of lines.filter((l) => l.from === t.id)) by.set(GOES[how], [...by.get(GOES[how]) ?? [], `${to}${label || is ? ` (${[label, is].filter(Boolean).join(', ')})` : ''}`]);
    if (t.all) by.set(GOES.rule, ['everything here']);
    return by.size === 0 ? [] : [`${headOf(map, t)} ${[...by].map(([verb, to]) => `${verb} ${everyOne(to)}`).join(', and ')}`];
  });
  const alone = things.filter((t) => !t.all && !led.has(t.id) && !lines.some((l) => l.from === t.id)).map((t) => headOf(map, t));
  return [
    ...(notes.length > 0 ? ['What stands out:', ...notes.map((n) => `- ${n.words} (${n.id.replace('>', ' > ')})`), ''] : []),
    ...(goes.length > 0 ? [`How it hangs together${things.some((t) => t.kind === 'Door') ? ' (a Door is an address that people outside can get to)' : ''}:`, ...goes] : []), ...(alone.length > 0 ? [`Not connected to anything: ${everyOne(alone)}`] : []),
  ].join('\n');
}

/** What somebody means by this: one thing by its kind and name, all there is with that name, or what a pod belongs to. */
export function findIn({ things }: MapAnswer, wanted: string): Thing[] {
  const name = wanted.trim().toLowerCase(), all = [(t: Thing) => t.id.toLowerCase() === name, (t: Thing) => t.name.toLowerCase() === name, (t: Thing) => t.pods?.some((p) => p.name === name) === true];
  return all.map((is) => things.filter(is)).find((found) => found.length > 0) ?? [];
}

/**
 * Who notices it first when this changes or fails, and who after that. A Service and an address only pass on
 * what comes in, so it's about who is in front of those.
 */
function noticedBy({ lines }: MapAnswer, id: string): { first: string[]; later: string[] } {
  const seen = new Set([id]);
  const isNew = (one: string): boolean => { const isOld = seen.has(one); seen.add(one); return !isOld; };
  const before = (ids: readonly string[]): string[] => lines.filter((l) => ids.includes(l.to) && l.how !== 'rule').map((l) => l.from).filter(isNew)
    .flatMap((from) => (/^(Service|Door)\//.test(from) ? before([from]) : [from]));
  // A rule is noticed by who it is for. How many pods there are is of no concern to anybody else.
  const isFor = lines.filter((l) => l.from === id && l.how === 'rule').map((l) => l.to).filter(isNew);
  const first = isFor.length > 0 ? isFor : before([id]), later: string[] = [];
  if (!/^(HorizontalPodAutoscaler|PodDisruptionBudget)\//.test(id)) for (let next = before(first); next.length > 0; next = before(next)) later.push(...next);
  return { first, later };
}

/**
 * Everything there is to say about one thing.
 * @param isAll nothing is missing from the map, so that it can say what is not affected
 */
export function aboutIt(map: MapAnswer, t: Thing, isAll = true): string {
  const { things, lines, access } = map, isIt = ({ id, of }: { id: string; of?: string[] }): boolean => id === t.id || of?.includes(t.id) === true;
  const part = (head: string, all: readonly string[]): string[] => (all.length === 0 ? []
    : ['', head, ...all.slice(0, ENOUGH).map((one) => `- ${one}`), ...(all.length > ENOUGH ? [`- and ${String(all.length - ENOUGH)} more`] : [])]);
  const comes = (id: string): Line[] => lines.filter((l) => l.to === id && l.how !== 'rule');
  const [row, column] = [access?.from.findIndex(isIt) ?? -1, access?.to.findIndex(isIt) ?? -1];
  const fixes = (access?.cells ?? []).flatMap((cells, i) => cells.flatMap((cell, j) => (i !== row && j !== column ? [] : (cell?.fix ?? []).map((fix) =>
    `\n${sayOpening(access!.from[i]!, access!.to[j]!)}, add this ${fix.rule === undefined ? 'NetworkPolicy' : `to ${fix.where}`}:\n${fix.yaml}`))));
  const { first, later } = noticedBy(map, t.id), dns = things.find((one) => one.dns && [t.id, ...first, ...later].includes(one.id));
  const rest = things.filter((one) => one.pods !== undefined && !isIt(one) && !first.includes(one.id) && !later.includes(one.id)).map((one) => one.id);
  return [
    headOf(map, t), t.says, ...(t.made === undefined ? [] : [t.made]), ...t.means ?? [],
    ...part('What it needs:', lines.filter((l) => l.from === t.id && l.how !== 'rule').map((l) => `${l.to}: ${l.says}`)),
    ...part('What needs it:', comes(t.id).flatMap((l) => [`${l.from}: ${l.says}`, ...(l.how === 'serves' ? comes(l.from).map((far) => `${far.from}, by way of ${l.from}: ${far.says}`) : [])])),
    ...part('Rules for it:', [
      ...lines.filter((l) => l.to === t.id && l.how === 'rule').map((l) => `${l.from}: ${l.says}`),
      ...(row < 0 ? [] : [`Where it may go: ${access!.from[row]!.says}`]), ...(column < 0 ? [] : [`Who may get in: ${access!.to[column]!.says}`]),
    ]),
    ...fixes,
    ...(t.all ? ['', 'When it changes, everything that runs here can notice.'] : first.length === 0 && !dns ? ['', 'Nothing on this map is set up to use it, which is no proof that nothing does.'] : part('When it changes or fails, as far as this map knows:', [
      ...(first.length > 0 ? [`First to notice: ${everyOne(first)}`] : []), ...(later.length > 0 ? [`After that: ${names(later, ENOUGH)}`] : []),
      ...(dns ? [`Anything in the cluster that looks up a name can notice, because ${dns.name} answers those (DNS)`] : isAll && rest.length > 0 ? [`Not affected: ${names(rest, ENOUGH)}`] : []),
    ])),
  ].join('\n');
}
