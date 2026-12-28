/** From an answer of kubectl to a map: which of its objects are on one, and of which namespace. */

import { listNamespaces } from './clusters.js';
import { $ } from './dom.js';
import { kindOf } from './kinds.js';
import { openMap } from './map.js';
import { openMenu } from './menu.js';
import { state } from './state.js';

/** The namespaces that have this on their map. A node has something of each of them, and a namespace is one itself. */
function spacesOf(targetId, kind, { name, namespace }) {
  const target = state.targets.find((t) => t.id === targetId);
  if (!kind || !target) return [];
  if (kind === 'Namespace') return [name];
  return kind === 'Node' ? state.namespaces[targetId] || [target.namespace] : [namespace || target.namespace];
}

/** The maps that these are on, `[namespace, rows]`, in the order of the table. */
function mapsOf(targetId, objects) {
  const maps = new Map();
  for (const object of objects) {
    const kind = kindOf(object.resource);
    for (const namespace of spacesOf(targetId, kind, object)) {
      if (!maps.has(namespace)) maps.set(namespace, []);
      // A namespace is all of its map, and nothing on it.
      if (kind !== 'Namespace') maps.get(namespace).push({ kind, name: object.name });
    }
  }
  return [...maps];
}

/** Open the map that these are on. When they are on more than one, a menu under this button asks which. */
async function showOnMap(targetId, objects, button) {
  if (button.hasAttribute('aria-busy')) return;
  // A node is on the map of every namespace, and maybe nobody asked for those yet.
  if (!state.namespaces[targetId] && objects.some(({ resource }) => kindOf(resource) === 'Node')) {
    const { result } = state.tab;
    button.setAttribute('aria-busy', 'true');
    await listNamespaces(state.targets.find((t) => t.id === targetId));
    button.removeAttribute('aria-busy');
    // This is about an answer that isn't in front any more.
    if (state.tab.result !== result) return;
  }
  const maps = mapsOf(targetId, objects), open = ([namespace, rows]) => openMap({ targetId, namespace }, rows);
  if (maps.length === 1) open(maps[0]); else openMenu(button, maps.map((map) => ['Map of ' + map[0], () => open(map)]));
}

/** What the menu of a row has for this. */
export function mapItem(res, object, button) {
  if (mapsOf(res.targetId, [object]).length === 0) return [];
  return [[kindOf(object.resource) === 'Namespace' ? 'Show as a map' : 'Show on the map', () => showOnMap(res.targetId, [object], button)]];
}

/** What an answer is about: every row of a table, or only those you see, or the one object somebody asked for. */
function objectsIn({ table, shape }, isSeen = false) {
  if (table) return table.blocks.flatMap((block) => block.rows).filter(({ object, tr }) => object && !(isSeen && tr.hidden)).map(({ object }) => object);
  return shape && shape.one ? [{ ...shape.one, resource: shape.one.kind }] : [];
}

/** The button above an answer. With a filter it is about the rows that are left. */
export function paintMapButton(res, isThere) {
  const button = $('mapIt'), maps = mapsOf(res.targetId, objectsIn(res, true));
  button.hidden = !isThere || (maps.length === 0 && mapsOf(res.targetId, objectsIn(res)).length === 0);
  button.disabled = maps.length === 0;
  if (maps.length > 1) button.setAttribute('aria-haspopup', 'menu'); else button.removeAttribute('aria-haspopup');
}
$('mapIt').addEventListener('click', (e) => {
  e.stopPropagation();
  const { result } = state.tab;
  showOnMap(result.targetId, objectsIn(result, true), $('mapIt'));
});
