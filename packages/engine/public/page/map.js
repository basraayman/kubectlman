/*
  A tab with a map: how what is in a namespace or in a collection belongs together, as a drawing.

  `tab.map` says what it is a map of, `{ targetId, namespace }` or `{ collectionId, name, namespace }`,
  what was read, as `index`, or `why` nothing was, and how you look at it: which `view`, what is `lit`,
  and where each drawing is on screen.
*/

import { api, whyFailed } from './api.js';
import { renderNamespaceList, renderTree, selectTarget } from './clusters.js';
import { collUrl } from './collections.js';
import { $, clear, el, refreshes } from './dom.js';
import { symbolFor } from './mapdraw.js';
import { giveColours, indexOf } from './mapindex.js';
import { paintLegend } from './maplegend.js';
import { lightUp, newLight } from './maplight.js';
import { drawParts } from './mapparts.js';
import { newPlace, show } from './mapstage.js';
import { drawTraffic, placesIn } from './maptraffic.js';
import { pstate, savePrefs } from './prefs.js';
import { state } from './state.js';
import { activate, openTab, renderTabs } from './tabs.js';
import { when } from './words.js';

/**
 * The ways to look at it. `asks` is the question it answers, `picks` what you can highlight by, and `stands`
 * what can stand out in it, in the order to pick from. In one that `isFlow` you can follow the lines.
 */
const VIEWS = {
  Traffic: {
    draw: (map) => drawTraffic(map.index), asks: 'How does a request get in, and where does it stop?', empty: 'Nothing runs here.', picks: ['who', 'over', 'is'], isFlow: true,
    stands: ['finds no pods', 'a rule blocks it', "isn't there", "a port isn't there", "a pod isn't ready", 'no address'],
  },
  Parts: {
    draw: (map) => drawParts(map.index, map.order), asks: 'What belongs together, and what do they share?', empty: 'There is nothing here.', picks: ['who', 'kind', 'is'], isFlow: false,
    stands: ["a pod isn't ready", 'no Service finds it', "isn't there", 'used by several', 'nothing uses it', 'is for nobody'],
  },
};
const isOfCluster = (map) => map.collectionId === undefined;
export const mapName = (map) => 'Map of ' + (isOfCluster(map) ? map.namespace : map.name);

/** Show a map: `{ targetId, namespace }` for a namespace, `{ collectionId, name }` for a collection. */
export async function openMap(what) {
  const there = state.tabs.find(({ map }) => map && map.collectionId === what.collectionId && map.targetId === what.targetId
    && (what.namespace === undefined || map.namespace === what.namespace));
  if (there) { activate(there); await readMap(there); return; }
  const map = { namespace: undefined, ...what, index: null, colours: undefined, why: '', view: 'Traffic', middle: null, light: newLight(), places: {}, asked: null, readAt: null };
  await readMap(openTab({ map, pane: 'map', ...(what.targetId && { targetId: what.targetId }) }));
}

/** Read what it is made from. What it showed stays until there is something new. */
async function readMap(tab) {
  const { map } = tab, asked = map.asked = {};
  paintMap(tab);
  const r = isOfCluster(map) ? await api('POST', '/v1/targets/' + encodeURIComponent(map.targetId) + '/map', { namespace: map.namespace })
    : await api('GET', collUrl(map.collectionId) + '/map' + (map.namespace ? '?namespace=' + encodeURIComponent(map.namespace) : ''));
  // Somebody can have picked another one while this was read.
  if (map.asked !== asked) return;
  map.asked = null;
  map.why = r.status === 200 ? '' : whyFailed(r);
  if (r.status === 200) {
    const index = indexOf(r.body), { order } = placesIn(index);
    giveColours(index, order, map.colours);
    if (map.middle && !index.thing(map.middle)) map.middle = null;
    Object.assign(map, { index, order, colours: index.colours, namespace: r.body.namespace, readAt: r.body.readAt ? new Date(r.body.readAt) : null });
    // It came with the names of all of them, so the tree has them too.
    if (isOfCluster(map) && index.namespaces.length > 0) { state.namespaces[map.targetId] = index.namespaces; renderNamespaceList(); }
  }
  renderTabs();
  if (tab === state.tab) { renderTree(); paintMap(tab); }
}

/** Look at another place from now on. What was drawn is not of that one, so it goes. */
function goTo(tab, place) {
  Object.assign(tab.map, { ...place, index: null, why: '', middle: null, places: {} });
}

/** A namespace was picked in the tree while a map is in front, so that is what somebody wants a map of. */
export function showNamespace(targetId, namespace) {
  const { tab } = state;
  if (!isOfCluster(tab.map)) { openMap({ targetId, namespace }); return; }
  goTo(tab, { targetId, namespace });
  // Another cluster has everything read again, and this with it.
  if (targetId !== state.targetId) selectTarget(targetId); else readMap(tab);
}

/** Another cluster was picked, or this one can say more now: somebody was allowed in, or signed in. */
export async function readMapAnew() {
  const { tab, targetId } = state, { map } = tab;
  if (!map || !isOfCluster(map) || targetId === null) return;
  if (map.targetId === targetId && map.index && map.index.unread.length === 0) return;
  if (map.targetId !== targetId) goTo(tab, { targetId });
  await readMap(tab);
  // The same namespace there, if there is one, and else the one kubectl would use.
  const { index } = map, target = state.targets.find((t) => t.id === targetId);
  if (map.targetId !== targetId || !index || !target || index.namespaces.length === 0 || index.namespaces.includes(map.namespace) || map.namespace === target.namespace) return;
  goTo(tab, { namespace: target.namespace });
  await readMap(tab);
}

/* ------------------------------------------------------------------ around the drawing */

function paintHeader(map) {
  const { index } = map, pick = $('mapOf'), of = isOfCluster(map);
  const spaces = index ? index.namespaces : [];
  clear(pick);
  for (const name of [...new Set([...spaces, map.namespace])].filter(Boolean).sort()) pick.append(new Option(name, name));
  pick.value = map.namespace || '';
  pick.hidden = !of && spaces.length < 2;
  $('mapFile').hidden = of;
  $('mapFile').textContent = of ? '' : map.name + (spaces.length > 1 ? ',' : '');
  const count = index ? index.count + (index.count === 1 ? ' object' : ' objects') : '';
  const isNew = map.readAt && Date.now() - map.readAt.getTime() < 60_000;
  $('mapRead').textContent = !index ? '' : count + (of ? ', read ' + (isNew ? 'just now' : 'at ' + when(map.readAt)) : ', out of your own files');
}

/** The tab in front, when it has a map. */
export function paintMap(tab) {
  if (tab !== state.tab || !tab.map) return;
  const { map } = tab, { index } = map, view = VIEWS[map.view], stage = $('mapPaper');
  document.querySelector('.work').classList.toggle('offiles', !isOfCluster(map));
  paintHeader(map);
  const unread = $('mapUnread');
  clear(unread);
  for (const words of map.why ? [map.why] : index ? index.unread : []) unread.append(el('div', 'hint', words));
  unread.hidden = !unread.firstChild;
  $('mapAsks').textContent = view.asks;
  for (const b of $('mapViews').querySelectorAll('.tab')) b.classList.toggle('on', b.textContent === map.view);
  clear(stage);
  const svg = index && view.draw(map), isDrawn = Boolean(svg) && svg.querySelector('[data-id]') !== null;
  if (!isDrawn) stage.append(el('p', 'hint', map.why || (index && index.unread.length > 0) ? '' : index ? view.empty : 'Reading…'));
  else {
    svg.setAttribute('role', 'group');
    svg.setAttribute('aria-label', map.view + ' of ' + (map.name || map.namespace));
    stage.append(svg);
    paintLegend(index, svg);
  }
  paintFold(isDrawn);
  show(isDrawn ? svg : null, map.places[map.view] ||= newPlace());
  lightUp(isDrawn ? { svg, map, view, says: undefined, open: () => {} } : null);
}

/** Whether the legend is there. That goes for every map, and for the next time too. */
function paintFold(isDrawn) {
  $('legendFold').hidden = !isDrawn;
  $('mapLegend').hidden = !isDrawn || $('legendFold').getAttribute('aria-expanded') !== 'true';
}
$('legendFold').addEventListener('click', () => {
  const isOpen = $('legendFold').getAttribute('aria-expanded') !== 'true';
  $('legendFold').setAttribute('aria-expanded', String(isOpen));
  paintFold(true);
  if (pstate.prefs) savePrefs({ mapLegend: isOpen });
});

for (const name of Object.keys(VIEWS)) {
  const tab = el('button', 'tab', name);
  tab.addEventListener('click', () => { state.tab.map.view = name; paintMap(state.tab); });
  $('mapAsks').before(tab);
}
$('mapLight').prepend(symbolFor('light'));
refreshes($('mapRefresh'), () => readMap(state.tab));
$('mapOf').addEventListener('change', (e) => { goTo(state.tab, { namespace: e.target.value }); readMap(state.tab); });
