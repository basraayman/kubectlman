/** A manifest on its way out of the editor: to the cluster, or to a collection. */

import { api, whyFailed } from './api.js';
import { refreshCapabilities } from './capabilities.js';
import { renderNamespaceList, targetName } from './clusters.js';
import { askApproval, openConfirm } from './confirm.js';
import { $, banner } from './dom.js';
import { ed, fill, manifestBody } from './editor.js';
import { loadHistory } from './history.js';
import { announce } from './log.js';
import { showReceipt } from './receipt.js';
import { blank, changedOn } from './result.js';
import { askAndAdd, changeItem, saveRequest } from './saving.js';
import { setStatus, showFailure } from './send.js';
import { state } from './state.js';
import { dirty, manifestChanged, nameOf, openTab, renderTabs, requestChanged } from './tabs.js';
import { howItEnded } from './words.js';

/*
  Cluster validation. The one thing in this tab that touches a live cluster, and the engine
  treats it as the write-shaped command it is: the first request is REFUSED with a 409 carrying
  the engine's own warning, which this renders in the confirmation dialog before anything runs.
  The approval is about exactly that cluster and that text, computed here, for this launch only -- so
  there is nothing to remember and nothing to switch off, and the gate asks again every time.
*/
export async function dryRun(sent, approval) {
  const { tab, targetId, body } = sent;
  if (tab.result && tab.result.running) { setStatus('still running: stop it first, or wait.', null); return; }
  const btn = $('dryRun');
  btn.disabled = true;
  try {
    const url = '/v1/targets/' + encodeURIComponent(targetId) + (tab.live ? '/manifest/replace-dry-run' : '/manifest/dry-run');
    const r = await api('POST', url, { ...body, ...(approval && { approval }) });
    if (r.status === 409) { openConfirm(r.body, 'dry-run', sent); return; }
    const res = blank('', targetId, tab);
    if (r.status !== 200) { showFailure(r, res); return; }
    showReceipt(r.body, res);
    renderNamespaceList();
  } finally {
    btn.disabled = false;
  }
}
$('dryRun').addEventListener('click', () => { const sent = inEditor(); if (sent) dryRun(sent); });

/** The text in the editor and the cluster it is for, as they are now. A live object goes back where it came from. */
function inEditor() {
  const { tab, targetId } = state;
  if (!ed.editor || targetId === null) return null;
  return { tab, targetId: tab.live ? tab.live.targetId : targetId, body: { text: ed.editor.getModel().getValue() } };
}

/**
  Apply the editor's text to the cluster. Its own route, not a flag on the dry-run one, and the
  gate asks before it runs: `apply` is a confirm-first verb and the approval names the exact
  command, so a confirmation given to a dry run cannot be replayed into a write.
*/
export async function applyManifest(sent, approval) {
  const { tab, targetId, body } = sent;
  if (tab.result && tab.result.running) { setStatus('still running: stop it first, or wait.', null); return; }
  const btn = $('applyManifest');
  btn.disabled = true;
  try {
    const url = '/v1/targets/' + encodeURIComponent(targetId) + '/manifest/apply';
    const r = await api('POST', url, { ...body, ...(approval && { approval }) });
    if (r.status === 409) { openConfirm(r.body, 'apply', sent); return; }
    const res = blank('', targetId, tab);
    if (r.status !== 200) { showFailure(r, res); return; }
    changedOn(targetId);
    showReceipt(r.body, res);
    renderNamespaceList();
    // As after any other command: see `send`.
    state.caps = {};
    refreshCapabilities();
  } finally {
    btn.disabled = false;
  }
}
$('applyManifest').addEventListener('click', () => { const sent = inEditor(); if (sent) applyManifest(sent); });

/*
  kubectl edit. The engine reads the object, this editor stands in for vi, and `replace` puts it
  back on the cluster it came from, whichever one is picked by then. Not `apply`: that leaves a
  field you took out where it was, unless an earlier apply put it there.
*/
export function openLive({ editing, target, display }) {
  fill(openTab({ pane: 'editor', label: editing.name, targetId: target.id, live: { ...editing, targetId: target.id, note: null } }), display.stdout);
}

export function paintLive() {
  const { live } = state.tab;
  // What a collection keeps is cleaned first. This is the object itself, and it goes back as it is.
  for (const id of ['applyManifest', 'saveItem', 'enhance']) $(id).hidden = live !== null;
  $('saveLive').hidden = live === null;
  $('liveNote').hidden = live === null;
  if (live) {
    banner($('liveNote'), ...(live.note || ['', live.kind + ' ' + live.name + (live.namespace ? ' in ' + live.namespace : ''),
      'the live object on ' + targetName(live.targetId) + '. Save to the cluster puts your changes back.']));
  }
}

/** True when there is nothing left to save. */
export async function saveLive() {
  const { tab } = state;
  const say = (...note) => { tab.live.note = note; paintLive(); };
  if (!manifestChanged(tab)) { say('', 'Nothing was changed', 'so there is nothing to save.'); return true; }
  const text = tab.model.getValue();
  const url = '/v1/targets/' + encodeURIComponent(tab.live.targetId) + '/manifest/replace';
  $('saveLive').disabled = true;
  try {
    let r = await api('POST', url, { text });
    if (r.status === 409) {
      const approval = await askApproval(r.body, 'replace', tab);
      if (!approval) { say('', 'Not saved', 'Your changes are still here.'); return false; }
      r = await api('POST', url, { text, approval });
    }
    if (r.status !== 200) { say('err', 'Not saved', whyFailed(r)); return false; }
    loadHistory();
    const { exitCode, display } = r.body;
    if (exitCode !== 0) {
      say('err', 'Not saved', /object has been modified/.test(display.stderr)
        ? 'Somebody changed it after you opened it. Your text is still here: open the object again, and put your change in that one.'
        : display.stderr.trim() || howItEnded(r.body));
      return false;
    }
    tab.saved = text;
    // What the cluster made of it, with the version that the next change has to name.
    if (tab.model && tab.model.getValue() === text) {
      const view = tab === state.tab ? ed.editor.saveViewState() : null;
      tab.model.setValue(display.stdout);
      tab.saved = tab.model.getValue();
      if (view) ed.editor.restoreViewState(view);
    }
    changedOn(tab.live.targetId);
    say('', 'Saved to ' + targetName(tab.live.targetId), 'This is the object as it is there now.');
    renderTabs();
    return true;
  } finally {
    $('saveLive').disabled = false;
  }
}
$('saveLive').addEventListener('click', () => saveLive());

/** Ask about what is in no file before its tab goes. Whether it may go, after saving if asked to. */
export async function maySaveFirst(tab) {
  const dialog = $('unsavedDialog');
  $('unsavedTitle').textContent = 'Save your changes to ' + nameOf(tab) + '?';
  dialog.returnValue = '';
  dialog.showModal();
  // Escape closes it with no answer, which is Cancel.
  await new Promise((resolve) => { dialog.addEventListener('close', resolve, { once: true }); });
  if (dialog.returnValue === 'discard') return true;
  return dialog.returnValue === 'save'
    && (!manifestChanged(tab) || await (tab.live ? saveLive() : saveManifest()))
    && (!requestChanged(tab) || await saveRequest());
}
$('unsavedCancel').addEventListener('click', () => $('unsavedDialog').close(''));
$('unsavedDiscard').addEventListener('click', () => $('unsavedDialog').close('discard'));
$('unsavedSave').addEventListener('click', () => $('unsavedDialog').close('save'));

// The browser asks in its own words. The desktop window has none, so it asks in `main.ts`.
window.addEventListener('beforeunload', (e) => { if (state.tabs.some((t) => dirty(t) || atWork(t)) || Object.keys(state.envDrafts).length > 0) e.preventDefault(); });

/** Whether something ends with the page that can't be had back by sending it again: a shell, a port, a change, a run of a collection. */
const atWork = ({ result: res, runner }) => Boolean((runner && runner.busy)
  || (res && res.running && (res.sent === null || res.term || res.forwards.length > 0)));

/** Save the manifest in the editor: back where it came from, or somewhere new when `elsewhere`. */
export async function saveManifest(elsewhere) {
  const { tab } = state;
  if (!tab.model) return false;
  // The text that is sent, not what the editor holds by the time it is written.
  const text = tab.model.getValue();
  if (tab.editing && !elsewhere) {
    if (!await changeItem(tab.editing.collectionId, tab.editing.itemId, { text }, 'the change')) return false;
  } else {
    // What it is, from the engine: there is no YAML parser in this page.
    const r = await api('POST', '/v1/manifest', manifestBody(text));
    const about = r.status === 200 && r.body.documents[0];
    if (!about || !about.kind || !about.apiVersion) {
      announce('err', 'this manifest was not saved', r.status === 200 ? 'a saved manifest needs an apiVersion and a kind' : whyFailed(r));
      return false;
    }
    const made = await askAndAdd('Save this manifest', tab.label || about.name || about.kind, (name) => ({
      type: 'manifest', name, folder: '', apiVersion: about.apiVersion, kind: about.kind, namespace: about.namespace || '',
      applied: [], reformatted: false, notes: [], text,
    }));
    if (!made) return false;
    tab.editing = { collectionId: made.collectionId, itemId: made.item.id, name: made.item.name };
  }
  tab.saved = text;
  renderTabs();
  announce('', 'saved to ' + tab.editing.name);
  return true;
}
$('saveItem').addEventListener('click', () => saveManifest());
