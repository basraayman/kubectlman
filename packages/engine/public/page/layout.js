/** Which list is open in the rail, where the dividers are, and whether the panel is open. */

import { browseCluster } from './browse.js';
import { loadCollections, reopenCollections } from './collections.js';
import { $, $$, refreshes } from './dom.js';
import { reopenEnvironments } from './environments.js';
import { loadHistory } from './history.js';
import { openPanel, showPanel } from './panel.js';
import { pstate, savePrefs } from './prefs.js';
import { state } from './state.js';

/**
 * One re-read for the rail, acting on whichever tab is open.
 *
 * It was a glyph in each pane's own bar. The rail can now be dragged down to 180px, and a bar
 * holding "New collection", "Import" and a refresh glyph does not fit there -- so the control
 * that is not specific to a collection moved up to the rail's heading, which is where the
 * Cluster panel above already keeps its own.
 */
async function refreshRail() {
  if (!$('collections').hidden) return reopenCollections();
  if (!$('environments').hidden) return reopenEnvironments();
  if (!$('cluster').hidden) return browseCluster();
  if (!$('history').hidden) return loadHistory();
}
refreshes($('refreshRail'), refreshRail);
// An assistant or the CLI adds to these while somebody is looking at that instead. Rows that did
// not change stay: the click that brought this window back may be on one of them.
window.addEventListener('focus', () => {
  if (!$('history').hidden) loadHistory(true);
  loadCollections(true);
});

export function showRail(which) {
  for (const t of $$('.railtab')) t.classList.toggle('on', t.dataset.rail === which);
  $('collections').hidden = which !== 'collections';
  $('environments').hidden = which !== 'environments';
  $('cluster').hidden = which !== 'cluster';
  $('history').hidden = which !== 'history';
  if (which === 'history') loadHistory();
  if (which === 'cluster' && !state.inventory && state.targetId !== null) browseCluster();
}
for (const t of $$('.railtab')) {
  t.addEventListener('click', () => showRail(t.dataset.rail));
}
// Postman's key for its search. On a Mac Ctrl+K stays what it is in every text field: it deletes to the end of the line.
document.addEventListener('keydown', (e) => {
  const held = /Mac/.test(navigator.platform) ? e.metaKey : e.ctrlKey;
  if (e.key.toLowerCase() !== 'k' || !held || e.altKey || e.shiftKey) return;
  // Also when there is nothing to do: see the keys of the tabs.
  e.preventDefault();
  if (document.querySelector('dialog[open]')) return;
  if ($('history').hidden) showRail('collections');
  const field = $($('history').hidden ? 'findCollection' : 'findRun');
  field.focus();
  field.select();
});

/**
  The three dividers. Sizes live in `prefs.json`, through `PUT /v1/prefs`, and in no browser-side
  store: this page writes to none of the four the browser offers, and a test in `service.test.ts`
  asserts that by searching these bytes for their names — which is why they are not spelled here
  either. The engine is the only thing that remembers, which is also why `applyPanels` runs when
  the preferences arrive rather than at boot.

  The rail's width is stored in CSS pixels, the height of the clusters and of the panel at the
  bottom as a percentage of what they are in. A width is what the pointer gives you directly; a height stored in pixels would keep its
  absolute size when the window got shorter, until it pushed the collections tree off the bottom.
*/
const RAIL_MIN = 180, RAIL_MAX = 560, RAIL_DEFAULT = 264;
const CLUSTER_MIN = 12, CLUSTER_MAX = 88, CLUSTER_DEFAULT = 55;
const BOTTOM_MIN = 10, BOTTOM_MAX = 80, BOTTOM_DEFAULT = 30;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function setRailWidth(px) {
  const v = clamp(Math.round(px), RAIL_MIN, RAIL_MAX);
  document.documentElement.style.setProperty('--rail-w', v + 'px');
  const h = $('splitShell');
  if (h) h.setAttribute('aria-valuenow', String(v));
  return v;
}

/** CLUSTER_DEFAULT is not a height somebody chose: it is as tall as the clusters need, up to that. */
function setClusterHeight(pct) {
  const v = clamp(Math.round(pct * 10) / 10, CLUSTER_MIN, CLUSTER_MAX);
  if (v === CLUSTER_DEFAULT) document.documentElement.style.removeProperty('--cluster-h');
  else document.documentElement.style.setProperty('--cluster-h', v + '%');
  const h = $('splitRail');
  if (h) h.setAttribute('aria-valuenow', String(Math.round(v)));
  return v;
}

function setPanelHeight(pct) {
  const v = clamp(Math.round(pct * 10) / 10, BOTTOM_MIN, BOTTOM_MAX);
  document.documentElement.style.setProperty('--panel-h', v + '%');
  $('splitPanel').setAttribute('aria-valuenow', String(Math.round(v)));
}

/**
  Write the sizes back, at most once every 400 ms. A pointermove fires per frame, so saving on
  each one would be ~60 PUTs a second for one drag. The trailing call is the one that counts:
  whatever the last frame set is what lands.
*/
let saveTimer = null;
export function savePanels() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    if (!pstate.prefs) return; // Preferences have not arrived; there is nothing to merge into.
    const panels = { rail: currentRail(), cluster: currentCluster(), bottom: currentBottom(), open: openPanel() };
    await savePrefs({ ...pstate.prefs, panels });
  }, 400);
}

/** What the page is showing right now, read back from the custom properties. */
const readVar = (name, fallback) => {
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));
  return Number.isFinite(v) ? v : fallback;
};
const currentRail = () => readVar('--rail-w', RAIL_DEFAULT);
const currentCluster = () => readVar('--cluster-h', CLUSTER_DEFAULT);
const currentBottom = () => readVar('--panel-h', BOTTOM_DEFAULT);

/**
  One divider. `setPointerCapture` is what makes a drag survive leaving the 7px handle: without
  it the first fast flick off the handle ends the drag, which is how hand-rolled splitters come
  to feel broken. The captured element keeps receiving moves wherever the pointer goes, so there
  is no window-level listener to add and remove.
*/
function wireSplit(id, onMove, onReset, cursor) {
  const handle = $(id);
  if (!handle) return;
  let active = false;

  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return; // A right-click is not a drag.
    active = true;
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    document.body.classList.add('resizing');
    document.body.style.setProperty('--resize-cursor', cursor);
    e.preventDefault();
  });

  handle.addEventListener('pointermove', (e) => { if (active) onMove(e); });

  const end = (e) => {
    if (!active) return;
    active = false;
    try { handle.releasePointerCapture(e.pointerId); } catch { /* already gone */ }
    handle.classList.remove('dragging');
    document.body.classList.remove('resizing');
    document.body.style.removeProperty('--resize-cursor');
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);

  // Double-click puts it back. Cheaper to discover than any preference window.
  handle.addEventListener('dblclick', onReset);

  // The handle is focusable, so it has to be operable from the keyboard: a pointer-only
  // splitter is one a person using a keyboard cannot move at all.
  handle.addEventListener('keydown', (e) => {
    const horizontal = handle.getAttribute('aria-orientation') === 'horizontal';
    const less = horizontal ? 'ArrowUp' : 'ArrowLeft';
    const more = horizontal ? 'ArrowDown' : 'ArrowRight';
    if (e.key !== less && e.key !== more && e.key !== 'Home') return;
    e.preventDefault();
    if (e.key === 'Home') { onReset(); return; }
    onMove(null, e.key === more ? 1 : -1);
  });
}

/**
  Apply the stored sizes. Called when the preferences arrive rather than at boot, because the
  page may not read web storage at all (see the note on `panels` in prefs.ts) and the engine is
  the only thing that remembers. The dividers are draggable before this lands.
*/
export function applyPanels(prefs) {
  if (!prefs || !prefs.panels) return;
  setRailWidth(prefs.panels.rail);
  setClusterHeight(prefs.panels.cluster);
  setPanelHeight(prefs.panels.bottom);
  showPanel(prefs.panels.open);
}

/** Make the dividers draggable. The sizes themselves arrive with the preferences. */
export function restoreSplits() {
  const rail = $('splitShell'), railSec = document.querySelector('.rail');

  wireSplit('splitShell', (e, step) => {
    // A drag reads the pointer's absolute x, so the edge lands under the pointer and does not
    // drift. A keypress has no pointer, so it steps from where the rail is now.
    const next = e
      ? e.clientX - (rail ? rail.getBoundingClientRect().width / 2 : 0)
      : (railSec ? railSec.getBoundingClientRect().width : RAIL_DEFAULT) + step * 16;
    setRailWidth(next); savePanels();
  }, () => { setRailWidth(RAIL_DEFAULT); savePanels(); }, 'col-resize');

  wireSplit('splitRail', (e, step) => {
    if (!railSec) return;
    const box = railSec.getBoundingClientRect();
    if (box.height === 0) return; // Hidden; a percentage of nothing is not a size.
    const cur = (document.querySelector('.rail-sec.cluster')?.getBoundingClientRect().height || 0);
    const next = e
      ? ((e.clientY - box.top) / box.height) * 100
      : ((cur + step * 24) / box.height) * 100;
    setClusterHeight(next); savePanels();
  }, () => { setClusterHeight(CLUSTER_DEFAULT); savePanels(); }, 'row-resize');

  // The one that grows when its divider goes up.
  wireSplit('splitPanel', (e, step) => {
    const box = document.querySelector('.work').getBoundingClientRect();
    const next = e ? box.bottom - e.clientY : $('panel').getBoundingClientRect().height - step * 24;
    setPanelHeight((next / box.height) * 100); savePanels();
  }, () => { setPanelHeight(BOTTOM_DEFAULT); savePanels(); }, 'row-resize');
}
