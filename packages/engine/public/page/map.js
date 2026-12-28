/*
  A tab with a map: how what is in a namespace or in a collection belongs together, as a drawing.

  `tab.map` says what it is a map of, `{ targetId, namespace }` or `{ collectionId, name, namespace }`,
  what was read, as `index`, and `why` nothing was the last time, and how you look at it: which `view`, which thing is in
  the `middle` instead, what stays lit, and where each drawing is on screen.
*/

import { api, whyFailed } from './api.js';
import { renderNamespaceList, renderTree, selectTarget, targetName } from './clusters.js';
import { collUrl, openCollectionFile } from './collections.js';
import { $, clear, el, refreshes } from './dom.js';
import { openManifest } from './editor.js';
import { plural, viewFor } from './kinds.js';
import { drawAbout } from './mapabout.js';
import { drawAccess } from './mapaccess.js';
import { symbolFor } from './mapdraw.js';
import { openExport } from './mapexport.js';
import { giveColours, indexOf, names } from './mapindex.js';
import { paintLegend } from './maplegend.js';
import { lightUp, newLight } from './maplight.js';
import { drawParts } from './mapparts.js';
import { drawPlacement } from './mapplacement.js';
import { newPlace, show } from './mapstage.js';
import { flowOf, gridText, placeText, tableOf } from './maptext.js';
import { drawTraffic, placesIn, readyOf } from './maptraffic.js';
import { openMenu } from './menu.js';
import { pstate, savePrefs } from './prefs.js';
import { objectMenu } from './rowmenu.js';
import { heardOfSignIn, signInNeeded } from './signin.js';
import { state } from './state.js';
import { activate, openTab, renderTabs } from './tabs.js';
import { when } from './words.js';

/**
 * The ways to look at it. `asks` is the question it answers, `picks` what you can highlight by, with `groups`
 * to call those something else, `stands` what can stand out in it, in the order to pick from, and `asText` what
 * it is in a README. In one that `isFlow` you can follow the lines, and one with `hasNodes` takes a look at all of
 * the cluster. `lacks` says why there can't be one.
 */
const VIEWS = {
  Traffic: {
    draw: (map) => drawTraffic(map.index), asks: 'How does a request get in, and where does it stop?', empty: 'Nothing runs here.', picks: ['who', 'over', 'is'], isFlow: true, asText: flowOf,
    stands: ['finds no pods', 'a rule blocks it', "isn't there", "a port isn't there", "a pod isn't ready", 'no address', 'shares a list of addresses'],
  },
  Parts: {
    draw: (map) => drawParts(map.index, map.order), asks: 'What belongs together, and what do they share?', empty: 'There is nothing here.', picks: ['who', 'kind', 'is'], isFlow: false, asText: tableOf,
    stands: ["a pod isn't ready", 'no Service finds it', "isn't there", 'used by several', 'nothing uses it', 'is for nobody'],
  },
  Placement: {
    draw: (map) => drawPlacement(map.index, map.order), asks: 'Where does it run, and why not there?', empty: 'Nothing runs here.', picks: ['who', 'where', 'is'], isFlow: false, asText: placeText, hasNodes: true,
    stands: ['a pod waits', 'a node has trouble', 'a node takes no new pods', 'rather elsewhere', 'all on one node'],
    lacks: (index, map) => (!index.placement && map.asked ? 'Reading…' : ''),
  },
  Access: {
    draw: (map, open) => drawAccess(map.index, map.order, open), asks: 'Who may talk to whom?', empty: 'Nothing runs here.', picks: ['who', 'over', 'is'], groups: { who: 'Who', is: 'What the rules say' }, isFlow: false, asText: gridText,
    stands: ['allowed and needed', 'open for nothing', 'a rule blocks it', 'no rule guards it'],
    lacks: (index) => (index.access ? '' : 'Nobody could read the network rules, so there is nothing to say about who may talk to whom.'),
  },
};
/** With one thing in the middle there is nothing to pick: everything in it has to do with that one. */
const AROUND = { draw: (map) => drawAbout(map.index, map.middle, map.order), picks: [], isFlow: false, stands: [], asText: flowOf };
const isOfCluster = (map) => map.collectionId === undefined;
export const mapName = (map) => 'Map of ' + (isOfCluster(map) ? map.namespace : map.name);

/**
 * Show a map: `{ targetId, namespace }` for a namespace, `{ collectionId, name }` for a collection. With `rows` it is
 * about these objects, `{ kind, name }`, which somebody had in a table.
 */
export async function openMap(what, rows = []) {
  const there = state.tabs.find(({ map }) => map && map.collectionId === what.collectionId && map.targetId === what.targetId
    && (what.namespace === undefined || map.namespace === what.namespace));
  const views = rows.map(({ kind }) => viewFor(kind)), about = rows.length > 0 && { rows, view: Object.keys(VIEWS).find((name) => views.includes(name)), middle: null, last: undefined, light: newLight() };
  if (there) {
    Object.assign(there.map, about);
    // They light up right away when they are on it already, and else once it's read again.
    if (about && there.map.index && rows.every((row) => there.map.index.find(row))) lookAt(there.map);
    activate(there);
    await readMap(there);
    return;
  }
  const map = { namespace: undefined, ...what, index: null, colours: undefined, why: [], waits: '', view: 'Traffic', middle: null, last: undefined, light: newLight(), places: {}, asked: null, readAt: null, ...about };
  await readMap(openTab({ map, pane: 'map', ...(what.targetId && { targetId: what.targetId }) }));
}

/** Look at the rows it was opened for: one goes in the middle, and of several the rest fades, unless they are all there is. */
function lookAt(map) {
  const { rows, index } = map, found = rows.map((row) => index.find(row)).filter(Boolean), lost = rows.filter((row) => !index.find(row)), [{ kind, name }] = rows;
  map.rows = undefined;
  if (rows.length === 1 && found.length === 1) { map.middle = found[0].id; return; }
  const asked = new Set(rows.map((row) => row.kind)), ids = new Set(found.map((t) => t.of || t.id)), kinds = new Set([...ids].map((id) => index.thing(id).kind));
  const nodes = (index.placement?.nodes || []).map(({ id }) => index.thing(id));
  // One without pods isn't in a table of pods.
  const alike = [...index.things, ...nodes].filter((t) => kinds.has(t.kind) && (asked.has(t.kind) || !t.pods || t.pods.length > 0));
  // In Parts there is so much of everything that it helps to see which ones they are.
  if (found.length > 0 && map.view !== 'Parts' && alike.every((t) => ids.has(t.id))) return;
  // Access has who may talk to whom, and not the rules by their names.
  if (map.view === 'Access') map.view = 'Parts';
  const many = asked.size > 1 ? 'objects' : kind === 'Pod' ? 'pods' : plural(kind);
  map.light.only = {
    ids, words: rows.length === 1 ? kind + ' ' + name : rows.length + ' ' + many + ' from your table',
    lost: lost.length === 0 ? '' : names(lost.map((row) => row.name), 2) + (lost.length === 1 ? " isn't on the map." : " aren't on the map."),
  };
}

/** Read what it is made from. What it showed stays until there is something new. */
async function readMap(tab) {
  const { map } = tab, asked = map.asked = {}, isMine = isOfCluster(map), need = isMine && signInNeeded(map.targetId);
  // Asking it now only gives errors, and above the map it says already what to do.
  map.waits = need ? `Nothing to draw yet. This cluster needs ${need.command} to sign you in.` : 'Reading…';
  paintMap(tab);
  if (need) return;
  const r = isMine ? await api('POST', '/v1/targets/' + encodeURIComponent(map.targetId) + '/map', { namespace: map.namespace, ...(VIEWS[map.view].hasNodes && { nodes: true }) })
    : await api('GET', collUrl(map.collectionId) + '/map' + (map.namespace ? '?namespace=' + encodeURIComponent(map.namespace) : ''));
  // Somebody can have picked another one while this was read.
  if (map.asked !== asked) return;
  map.asked = null;
  if (isMine && r.status === 200) heardOfSignIn(map.targetId, r.body);
  // When nothing could be read, what was here says more than nothing at all.
  const why = r.status !== 200 ? [whyFailed(r)] : r.body.count === 0 ? r.body.unread : [], isKept = why.length > 0 && map.index?.count > 0;
  map.why = isKept ? [[...why, 'What you see is from before that'].map((words) => words.replace(/\.?$/, '.')).join(' ')] : r.status === 200 ? [] : why;
  if (r.status === 200 && !isKept) {
    const index = indexOf(r.body), { order } = placesIn(index);
    giveColours(index, order, map.colours);
    if (map.middle && !index.thing(map.middle)) map.middle = null;
    Object.assign(map, { index, order, colours: index.colours, namespace: r.body.namespace, readAt: r.body.readAt ? new Date(r.body.readAt) : null });
    if (map.rows) lookAt(map);
    // It came with the names of all of them, so the tree has them too.
    if (isMine && index.namespaces.length > 0) { state.namespaces[map.targetId] = index.namespaces; renderNamespaceList(); }
  }
  renderTabs();
  if (tab === state.tab) { renderTree(); paintMap(tab); }
}

/** Look at another place from now on. What was drawn is not of that one, so it goes. */
function goTo(tab, place) {
  Object.assign(tab.map, { ...place, index: null, why: [], rows: undefined, middle: null, last: undefined, places: {} });
  tab.map.light.only = null;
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
  if (map.targetId === targetId && map.index && map.why.length === 0 && map.index.unread.length === 0) return;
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

/** What there is to see of a map now, drawn: `{ svg, map, view, middle }`. In a window you can also press what is in it. */
function sheetOf(map, isInWindow = false) {
  const middle = (map.middle && map.index.thing(map.middle)) || null, view = middle ? AROUND : VIEWS[map.view];
  return { svg: view.draw(map, isInWindow ? (fix) => openRule(map, fix) : undefined), map, view, middle };
}

/** The tab in front, when it has a map. */
export function paintMap(tab) {
  if (tab !== state.tab || !tab.map) return;
  const { map } = tab, { index } = map, view = VIEWS[map.view], stage = $('mapPaper');
  document.querySelector('.work').classList.toggle('offiles', !isOfCluster(map));
  paintHeader(map);
  const unread = $('mapUnread');
  clear(unread);
  const why = map.why.length > 0 ? map.why : index ? index.unread : [];
  for (const words of why) unread.append(el('div', 'hint', words));
  unread.hidden = !unread.firstChild;
  const sheet = index && sheetOf(map, true), middle = sheet?.middle;
  $('mapAsks').textContent = middle ? '' : view.asks;
  for (const b of $('mapViews').querySelectorAll('.tab')) {
    b.classList.toggle('on', b.textContent === map.view);
    // Files aren't on a node.
    b.hidden = Boolean(VIEWS[b.textContent].hasNodes) && !isOfCluster(map);
  }
  paintActs(map, middle);
  $('mapBack').hidden = !middle;
  $('mapBack').textContent = '‹ ' + map.view;
  clear(stage);
  const svg = sheet?.svg, isDrawn = Boolean(svg) && svg.querySelector('[data-id]') !== null;
  $('mapExport').disabled = !isDrawn;
  if (!isDrawn) stage.append(el('p', 'hint', (index && view.lacks?.(index, map)) || (why.length > 0 ? '' : index ? view.empty : map.waits)));
  else {
    svg.setAttribute('role', 'group');
    svg.setAttribute('aria-label', middle ? 'What is around ' + middle.name : map.view + ' of ' + (map.name || map.namespace));
    stage.append(svg);
    paintLegend(index, svg);
  }
  paintFold(isDrawn);
  show(isDrawn ? svg : null, map.places[middle ? middle.id : map.view] ||= newPlace());
  lightUp(isDrawn ? { ...sheet, says: middle ? middle.says : undefined, open: (id) => putInMiddle(tab, id), at: map.last } : null);
}

/** What has nothing around it here. */
const NOBODY = [undefined, 'Outside', 'Namespace', 'Several'];
/** Put this one in the middle, or go back with null. Whoever got here with the keyboard goes on from the same thing. */
function putInMiddle(tab, id) {
  const { map } = tab;
  if (id === map.middle || (id !== null && NOBODY.includes(map.index.thing(id)?.kind))) return;
  const isHere = $('pane-map').contains(document.activeElement);
  map.last = id ?? map.middle;
  map.middle = id;
  paintMap(tab);
  if (isHere) $('mapPaper').querySelector('[data-id][tabindex="0"]')?.focus({ preventScroll: true });
}

/** This drawing as a file. It says when it was made, because a document gets older than you think. */
export function exportMap() {
  const { map } = state.tab;
  if ($('mapExport').disabled) return;
  const { middle } = sheetOf(map), spaces = map.index.namespaces, isMine = isOfCluster(map);
  const place = isMine ? 'namespace ' + map.namespace + ' on ' + targetName(map.targetId) : 'collection ' + map.name + (spaces.length > 1 ? ', namespace ' + map.namespace : '');
  openExport({
    draw: () => sheetOf(map), title: middle ? middle.name : VIEWS[map.view].asks,
    sub: `${middle ? middle.kind : map.view} · ${place} · ${(map.readAt || new Date()).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`,
    name: (isMine ? map.namespace : map.collectionId) + '-' + (middle ? middle.name : map.view.toLowerCase()),
  });
}

/* ------------------------------------------------------------------ what you can do with the one in the middle */

/** What the cluster has under this name, the way kubectl wants it. Nothing for what is only a name in a map. */
const objectOf = (map, t) => (t.gone || t.away || ['Outside', 'Door', 'Host'].includes(t.kind) ? null : { resource: t.kind.toLowerCase(), name: t.name, ...(t.kind !== 'Node' && { namespace: map.namespace }) });

function paintActs(map, t) {
  const box = $('mapActs');
  clear(box);
  const act = (words, run) => { const b = el('button', null, words); b.addEventListener('click', run); box.append(b); return b; };
  const more = el('button', 'icon more', '⋯'), all = t && isOfCluster(map) ? menuOf(map, t, more) : [];
  if (t?.item) act('Open its manifest', () => openFileOf(map.collectionId, t.item));
  if (all.length === 0) return;
  const [logs, edit] = ['Logs', 'Edit'].map((name) => all.find((item) => item && item[0] === name));
  if (logs) act('Show its logs', logs[1]);
  act('Open its manifest', edit[1]);
  more.title = 'More';
  more.setAttribute('aria-label', 'More for ' + t.name);
  more.setAttribute('aria-haspopup', 'menu');
  more.addEventListener('click', (e) => { e.stopPropagation(); openMenu(more, all.filter((item) => item !== logs && item !== edit)); });
  box.append(more);
}

/** The same things a row of a table has in its menu. */
function menuOf(map, t, button) {
  const object = objectOf(map, t), { words = '' } = t.pods ? readyOf(t) : {};
  return object ? objectMenu({ targetId: map.targetId }, object, (heading) => (heading === 'READY' ? words.replace(/ of (\d+) .*/, '/$1') : ''), button) : [];
}

/** The rule that is in the way, or else a new one that lets it through. That is only in the editor, until somebody applies it. */
function openRule(map, { rule, name, yaml }) {
  if (!rule) { openManifest({ kind: 'NetworkPolicy', name, text: yaml + '\n', notes: [] }, undefined); return; }
  const t = map.index.thing(rule);
  if (t.item) openFileOf(map.collectionId, t.item); else menuOf(map, t, $('mapPaper')).find((item) => item && item[0] === 'Edit')[1]();
}

async function openFileOf(collectionId, id) {
  const file = await openCollectionFile(collectionId);
  const item = file && file.collection.items.find((one) => one.id === id);
  if (item) openManifest(item, collectionId);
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
  tab.addEventListener('click', () => {
    const { map } = state.tab;
    Object.assign(map, { view: name, middle: null, last: undefined });
    if (VIEWS[name].hasNodes && !map.index?.placement) readMap(state.tab); else paintMap(state.tab);
  });
  $('mapAsks').before(tab);
}
$('mapLight').prepend(symbolFor('light'));
$('mapBack').addEventListener('click', () => putInMiddle(state.tab, null));
document.addEventListener('keydown', (e) => {
  const { tab } = state, { activeElement } = document;
  if (e.key !== 'Escape' || e.defaultPrevented || !tab.map || !tab.map.middle || document.querySelector('dialog[open], .menu')) return;
  if (activeElement === document.body || $('pane-map').contains(activeElement)) putInMiddle(tab, null);
});
$('mapExport').addEventListener('click', exportMap);
refreshes($('mapRefresh'), () => readMap(state.tab));
$('mapOf').addEventListener('change', (e) => { goTo(state.tab, { namespace: e.target.value }); readMap(state.tab); });
