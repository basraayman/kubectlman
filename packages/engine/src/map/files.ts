/** The manifests of a collection as a map of one namespace. */

import { setImmediate } from 'node:timers/promises';
import { isString, textAt } from '../json.js';
import { objectsWritten } from '../manifest.js';
import type { Item } from '../workspace.js';
import { mapOf, type MapAnswer } from './map.js';
import { makesPods } from './world.js';

/**
 * @param wanted the namespace to show, if it is still one of them. Otherwise it is the one where most runs.
 */
export async function mapOfFiles(items: readonly Item[], wanted: unknown, now = Date.now()): Promise<MapAnswer & { namespaces: string[]; unread: string[] }> {
  const objects: Record<string, unknown>[] = [];
  const unread: string[] = [];
  for (const item of items) {
    if (item.type !== 'manifest') continue;
    // A collection can be megabytes, and somebody else can be waiting for an answer.
    await setImmediate();
    try {
      objects.push(...objectsWritten(item.text));
    } catch (e) {
      unread.push(`${item.name} isn't on this map, because it can't be read: ${(e as Error).message}`);
    }
  }
  const runs = new Map<string, number>();
  for (const o of objects) {
    const namespace = textAt(o, 'metadata', 'namespace');
    if (namespace !== '') runs.set(namespace, (runs.get(namespace) ?? 0) + (makesPods(o.kind) ? 1 : 0));
  }
  const namespaces = [...runs.keys()].sort((a, b) => runs.get(b)! - runs.get(a)! || a.localeCompare(b));
  const namespace = isString(wanted) && namespaces.includes(wanted) ? wanted : namespaces[0] ?? '';
  return { ...mapOf(objects, { namespace, live: false, now, read: [] }), namespaces, unread };
}
