/**
 * Calls that are only in a ConfigMap that several read. What's in there is for all of them together, and
 * nothing says which address is for whom. So what one of them doesn't seem to need isn't a call of that one,
 * and a list with the addresses of those who read it doesn't say who calls whom.
 */

import { guestsOf, type Need } from './access.js';
import type { Line } from './map.js';
import type { Setting } from './mentions.js';
import type { Runner, World } from './world.js';

/** With the addresses of this many of those who read it, a ConfigMap is such a list. */
const LIST = 3;

/** A line to what `by` names, with who is behind that. Its `needs` say the same to who draws up who may get where. */
export type Call = { from: Runner; to: readonly Runner[]; line: Line; by: readonly Setting[]; needs: readonly Need[] };
export type Shared = {
  calls: Call[];
  /** For a ConfigMap that is a list of addresses: the words that say so. */
  lists: ReadonlyMap<string, string>;
  /** The lists that somebody reads, and whether it's in one of them. */
  about: (r: Runner) => { reads: string[]; isIn: boolean };
};

const add = <T>(to: Map<string, Set<T>>, key: string, one: T): void => { to.set(key, (to.get(key) ?? new Set<T>()).add(one)); };

/** @param sayWhere which settings name it, and in which ConfigMap */
export function withoutGuesses(world: World, settings: ReadonlyMap<Runner, readonly Setting[]>, calls: readonly Call[], sayWhere: (by: readonly Setting[]) => string): Shared {
  /** Who reads all of a ConfigMap, and which of them it has the address of. */
  const [readers, named] = [new Map<string, Set<Runner>>(), new Map<string, Set<Runner>>()];
  for (const [r, all] of settings) for (const { map, whole } of all) if (whole && map !== undefined) add(readers, map, r);
  for (const { to, by } of calls) for (const { map, whole } of by) if (whole && map !== undefined) for (const r of to) if (readers.get(map)!.has(r)) add(named, map, r);
  const isList = (map: string): boolean => (named.get(map)?.size ?? 0) >= LIST;

  /** Who gets where, and who a rule was made for by name. */
  const [gets, guests] = [new Map<string, Set<Runner>>(), new Set<string>()], byRule = guestsOf(world);
  for (const { from, line } of calls) if (line.is === undefined) add(gets, line.to, from);
  for (const rule of world.rules) for (const guest of byRule.get(rule.name) ?? []) for (const r of rule.runners) guests.add(`${guest.id}>${r.id}`);

  /** The ConfigMaps it is in, when it's in nothing else and others read all of those too. */
  function sharedIn(by: readonly Setting[]): string[] {
    const isShared = by.every(({ map, whole }) => whole && map !== undefined && readers.get(map)!.size > 1);
    return isShared ? [...new Set(by.map(({ map }) => map!))] : [];
  }
  function isForOthers({ from, to, line }: Call, maps: readonly string[]): boolean {
    if (maps.length === 0 || to.some((r) => guests.has(`${from.id}>${r.id}`))) return false;
    if (to.length > 0 && maps.every((map) => isList(map) && to.every((r) => readers.get(map)!.has(r)))) return true;
    // A rule keeps it out and lets another one in that reads the same: then that is who it's for.
    return line.is === 'a rule blocks it' && maps.some((map) => [...gets.get(line.to) ?? []].some((other) => readers.get(map)!.has(other)));
  }

  const kept = calls.filter((call) => {
    const maps = sharedIn(call.by);
    if (!isForOthers(call, maps)) return true;
    for (const need of call.needs) need.maybe = `${sayWhere(call.by)}, but ${maps.length === 1 ? `${String(readers.get(maps[0]!)!.size)} read that` : 'several read those'}.`;
    return false;
  });
  const sayList = (map: string): string => {
    const [some, all] = [named.get(map)!.size, readers.get(map)!.size];
    return `The ConfigMap ${map} has the addresses of ${some === all ? `all ${String(all)}` : `${String(some)} of the ${String(all)}`} that read it, so it doesn't say who calls whom.`;
  };
  const lists = new Map([...named.keys()].filter(isList).map((map) => [map, sayList(map)]));
  return {
    calls: kept, lists,
    about: (r) => { const reads = [...lists.keys()].filter((map) => readers.get(map)!.has(r)); return { reads, isIn: reads.some((map) => named.get(map)!.has(r)) }; },
  };
}
