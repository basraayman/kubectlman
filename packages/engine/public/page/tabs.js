/** The request tabs along the top, and the panes of the one in front. */

import { needsName, paintNeeds } from './attention.js';
import { selectTarget } from './clusters.js';
import { compareName, paintCompare } from './compare.js';
import { markOpenItem } from './collections.js';
import { checkUnstored, literal, readNow } from './command-bar.js';
import { $, $$, clear, el } from './dom.js';
import { ed, openEditor } from './editor.js';
import { closeEnhance } from './enhance.js';
import { renderRequestScope } from './history.js';
import { maySaveFirst, paintLive, saveLive, saveManifest } from './manifest.js';
import { exportMap, mapName, paintMap } from './map.js';
import { paintProblems } from './problems.js';
import { paintTab } from './result.js';
import { paintRunner, stopRunner } from './runner.js';
import { saveRequest } from './saving.js';
import { stopRun } from './send.js';
import { freshTab, state } from './state.js';
import { shutTerminal } from './terminal.js';
import { paintTests, sameTests } from './tests.js';

const textIn = (tab) => (tab === state.tab ? literal.value : tab.text);
export const requestChanged = (tab) => (tab.request === null ? tab.tests.length > 0
  : textIn(tab) !== tab.request.text || !sameTests(tab.tests, tab.request.tests));
export const manifestChanged = (tab) => tab.model !== null && tab.model.getValue() !== tab.saved;
/** Holds something that is in no file. A command that was never saved is not that: it is in History. Its tests are not. */
export const dirty = (tab) => requestChanged(tab) || manifestChanged(tab);

export const nameOf = (tab) => (tab.runner && 'Run ' + tab.runner.name) || (tab.map && mapName(tab.map)) || (tab.needs && needsName(tab.needs)) || (tab.compare && compareName(tab.compare)) || (tab.request && tab.request.name) || (tab.editing && tab.editing.name)
  || (tab.label && (textIn(tab) === tab.opened || / -f -( |$)/.test(textIn(tab))) && tab.label)
  || textIn(tab).trim().replace(/^(\$ )?(kubectl|k)\s+/, '') || 'New command';

export const isRunning = (tab) => Boolean((tab.result && tab.result.running) || (tab.runner && tab.runner.busy));

export function renderTabs() {
  const strip = $('tabStrip');
  clear(strip);
  for (const tab of state.tabs) {
    const box = el('div', 'reqtab' + (tab === state.tab ? ' on' : '') + (dirty(tab) ? ' dirty' : '')
      + (isRunning(tab) ? ' running' : ''));
    const name = el('button', 'reqname', nameOf(tab));
    name.setAttribute('role', 'tab');
    name.setAttribute('aria-selected', String(tab === state.tab));
    name.title = nameOf(tab) + (dirty(tab) ? '\nhas changes that are not saved' : '');
    name.addEventListener('click', () => activate(tab));
    const shut = el('button', 'icon reqclose', '×');
    shut.title = 'Close this tab (⌘W or Ctrl+W)';
    shut.setAttribute('aria-label', 'Close ' + nameOf(tab));
    shut.addEventListener('click', () => closeTab(tab));
    box.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); closeTab(tab); } });
    box.append(name, shut);
    strip.append(box);
  }
  markOpenItem();
  const save = $('saveRequest');
  save.disabled = literal.value.trim() === '' || (state.tab.request !== null && !requestChanged(state.tab));
  const [editor] = $$('[data-tab="editor"]');
  editor.textContent = manifestChanged(state.tab) ? 'Editor •' : 'Editor';
  editor.title = manifestChanged(state.tab) ? 'Has changes that are not saved' : '';
}

/** Put what only the page holds back into the tab that is about to go behind. */
function leave() {
  const tab = state.tab;
  tab.text = literal.value;
  tab.targetId = state.targetId;
  if (ed.editor && tab.model) tab.view = ed.editor.saveViewState();
  closeEnhance();
}

function comeForward(tab) {
  state.tab = tab;
  literal.value = tab.text;
  document.querySelector('.work').classList.toggle('collection', tab.runner !== null);
  for (const [cls, is] of [['mapped', tab.map], ['needing', tab.needs], ['comparing', tab.compare], ['bare', tab.map || tab.needs || tab.compare]]) document.querySelector('.work').classList.toggle(cls, is !== null);
  // One whose cluster is gone from the list has none, and Send asks which. Never another one instead.
  if (tab.targetId !== null && tab.targetId !== state.targetId) {
    selectTarget(state.targets.some((t) => t.id === tab.targetId) ? tab.targetId : null, false);
  }
  checkUnstored();
  readNow();
  renderRequestScope();
  showTab(tab.pane);
  paintTests();
  paintTab();
  if (tab.runner) paintRunner(tab);
  paintMap(tab);
  paintNeeds(tab);
  paintCompare(tab);
  paintLive();
  paintProblems();
  renderTabs();
  const front = $('tabStrip').querySelector('.on');
  if (front) front.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (tab.pane === 'response' && tab.result && tab.result.term && tab.result.live) tab.result.term.xterm.focus();
}

export function activate(tab) {
  if (tab === state.tab) return;
  leave();
  comeForward(tab);
}

/**
 * Open something in a tab: in the one in front while nothing has been done there, and in a new
 * one beside it otherwise. `isNew` asks for a new one whatever is in front.
 */
export function openTab(what, isNew) {
  const old = state.tab;
  const tab = {
    ...freshTab(), targetId: state.targetId, vars: { ...old.vars }, ...what, opened: what.text || '',
  };
  // A result out of History can be opened from there again, so it does not hold a tab open.
  const untouched = !dirty(old) && !old.runner && !old.map && !old.needs && !old.compare && literal.value === old.opened && (old.result === null || old.result.at !== null);
  leave();
  const at = state.tabs.indexOf(old);
  if (untouched && !isNew) {
    state.tabs.splice(at, 1, tab);
    drop(old);
  } else state.tabs.splice(at + 1, 0, tab);
  comeForward(tab);
  return tab;
}

function newTab() {
  openTab({}, true);
  literal.focus();
}

/** Let go of what Monaco holds for a tab that is gone. It must not be the one on screen. */
function drop(tab) {
  const { model } = tab;
  tab.model = null;
  shutTerminal(tab.result);
  if (model && ed.editor && ed.editor.getModel() === model) ed.editor.setModel(null);
  if (model) model.dispose();
}

async function closeTab(tab) {
  if (isRunning(tab) && !confirm(nameOf(tab) + ' is still running. Stop it and close this tab?')) return;
  if (dirty(tab)) {
    activate(tab);
    if (!await maySaveFirst(tab)) return;
  }
  if (isRunning(tab)) { if (tab.runner) stopRunner(tab.runner); else stopRun(tab.result); }
  const at = state.tabs.indexOf(tab);
  if (at === -1) return;
  state.tabs.splice(at, 1);
  if (state.tabs.length === 0) state.tabs.push({ ...freshTab(), targetId: state.targetId });
  if (tab === state.tab) {
    leave();
    comeForward(state.tabs[Math.min(at, state.tabs.length - 1)]);
  } else renderTabs();
  drop(tab);
}

$('newTab').addEventListener('click', newTab);
// Postman's own keys. In a browser it keeps ⌘T and ⌘W for itself, and the buttons are there.
document.addEventListener('keydown', (e) => {
  const key = e.key.toLowerCase();
  if (!(e.metaKey || e.ctrlKey) || e.altKey || !(key === 's' || ((key === 't' || key === 'w') && !e.shiftKey))) return;
  // Taken even when there is nothing to do: the desktop menu presses any it sees go unused again.
  e.preventDefault();
  if (document.querySelector('dialog[open]')) return;
  if (key === 's' && state.tab.map) exportMap();
  else if (key === 's' && state.tab.live && state.tab.pane === 'editor') saveLive();
  else if (key === 's') (state.tab.pane === 'editor' ? saveManifest : saveRequest)(e.shiftKey);
  else if (key === 't') newTab();
  else closeTab(state.tab);
});

export function showTab(name) {
  state.tab.pane = name;
  for (const t of $$('[data-tab]')) t.classList.toggle('on', t.dataset.tab === name);
  $('ways').hidden = name !== 'response';
  for (const pane of ['response', 'tests', 'editor', 'receipt', 'runner', 'map', 'needs', 'compare']) $('pane-' + pane).hidden = pane !== name;
  // Lazily, on the first visit: Monaco is 3.9 MB and most sessions never open this tab.
  if (name === 'editor') openEditor();
}
for (const t of $$('[data-tab]')) {
  t.addEventListener('click', () => {
    showTab(t.dataset.tab);
    // What Send would do with the manifest, where there is no command yet. Not a change of the tab.
    const { tab } = state;
    if (t.dataset.tab !== 'editor' || tab.live || literal.value.trim() !== '') return;
    if (tab.opened === '') tab.opened = tab.applyWith;
    literal.value = tab.applyWith;
    renderTabs();
    readNow();
  });
}
