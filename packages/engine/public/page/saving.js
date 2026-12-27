/** What you do with a collection: put a command in it, change one, rename, take out. */

import { api, whyFailed } from './api.js';
import {
  collUrl, loadCollections, openCollectionFile, openFolder, renderCollections, saveCollection,
} from './collections.js';
import { literal, settle } from './command-bar.js';
import { $, clear } from './dom.js';
import { renderRequestScope } from './history.js';
import { announce } from './log.js';
import { saveManifest } from './manifest.js';
import { state } from './state.js';
import { activate, openTab, renderTabs } from './tabs.js';
import { testsIn } from './tests.js';

/** Put a saved request in the bar, and remember which one it is so its runs can be found. */
export function loadRequest(collectionId, item, targetId) {
  const there = state.tabs.find((t) => t.request && t.request.collectionId === collectionId && t.request.requestId === item.id);
  if (there) { activate(there); return; }
  openTab({
    text: item.text, tests: testsIn(item.tests), request: savedAs(collectionId, item), ...(targetId !== undefined && { targetId }),
  });
}

const savedAs = (collectionId, item) =>
  ({ collectionId, requestId: item.id, name: item.name, text: item.text, tests: testsIn(item.tests) });

/** The tabs this item is open in, or everything of this collection when no item is named. */
export function tabsOf(collectionId, itemId) {
  const is = (at, id) => at && at.collectionId === collectionId && (itemId === undefined || id === itemId);
  return state.tabs.filter((t) => is(t.request, t.request && t.request.requestId) || is(t.editing, t.editing && t.editing.itemId));
}

/** What was saved there is not any more. The tab keeps its text and belongs to no file. */
export function forgetSaved(collectionId, itemId) {
  for (const t of tabsOf(collectionId, itemId)) {
    if (t.editing) t.label = t.editing.name;
    t.request = null;
    t.editing = null;
  }
  renderTabs();
  renderRequestScope();
}

const commandName = (text) => text.trim().replace(/^kubectl\s+/, '').slice(0, 80);

export async function addCurrentCommand(id) {
  await settle();
  const text = literal.value.trim();
  if (text === '') return;
  const item = await addItem(id, { type: 'request', name: commandName(text), text, folder: '', tests: testsIn(state.tab.tests) }, 'this command');
  if (item) ownRequest(state.tab, id, item);
}

/** Add one item to a collection, after another one or at the end, and answer it as it was stored. */
export async function addItem(id, item, what, after) {
  const file = await openCollectionFile(id, true);
  if (!file) return null;
  const items = [...file.collection.items];
  const at = after === undefined ? items.length : items.findIndex((i) => i.id === after) + 1;
  items.splice(at, 0, item);
  state.expanded.add(id);
  openFolder(id, item.folder || '');
  if (!await saveCollection(id, { ...file.collection, items }, what)) return null;
  renderCollections();
  return state.open[id].collection.items[at];
}

/** Change one item in its file. Re-reads it first: another window may have written it since. */
export async function changeItem(id, itemId, change, what) {
  const file = await openCollectionFile(id, true, () => {
    announce('err', what + ' was not saved', 'Its collection is not there any more. Save again to put it somewhere.');
    forgetSaved(id);
  });
  if (!file) return false;
  if (!file.collection.items.some((i) => i.id === itemId)) {
    announce('err', what + ' was not saved', 'The item is no longer in ' + file.collection.name + '. Save again to put it somewhere.');
    forgetSaved(id, itemId);
    return false;
  }
  const items = file.collection.items.map((i) => (i.id === itemId ? { ...i, ...change } : i));
  if (!await saveCollection(id, { ...file.collection, items }, what)) return false;
  renderCollections();
  return true;
}

function ownRequest(tab, collectionId, item) {
  tab.request = savedAs(collectionId, item);
  renderTabs();
  renderRequestScope();
}

/** Save the command in the bar: back where it came from, or somewhere new when `elsewhere`. */
export async function saveRequest(elsewhere) {
  const { tab } = state;
  await settle();
  if (tab !== state.tab) return false;
  const text = literal.value;
  const tests = testsIn(tab.tests);
  if (text.trim() === '') return false;
  if (tab.request && !elsewhere) {
    const { collectionId, requestId } = tab.request;
    if (!await changeItem(collectionId, requestId, { text, tests }, 'the change')) return false;
    Object.assign(tab.request, { text, tests });
    renderTabs();
    return true;
  }
  const made = await askAndAdd('Save this command', tab.request ? tab.request.name + ' copy' : commandName(text),
    (name) => ({ type: 'request', name, text, folder: '', tests }));
  if (made) ownRequest(tab, made.collectionId, made.item);
  return made !== null;
}
// `kubectl apply -f -` on its own says nothing. What there is to keep is the manifest.
$('saveRequest').addEventListener('click', async () => { await settle(); return state.manifest ? saveManifest() : saveRequest(); });

/** Ask for a name and a collection, and put the item there. Null when somebody thought better of it. */
export async function askAndAdd(title, suggested, itemNamed) {
  const answer = await askWhere(title, suggested, true);
  if (!answer) return null;
  const item = itemNamed(answer.name);
  if (answer.collectionId !== '') {
    const stored = await addItem(answer.collectionId, item, answer.name);
    return stored && { collectionId: answer.collectionId, item: stored };
  }
  const r = await api('POST', '/v1/collections', { collection: { schema: 1, name: answer.collectionName, items: [item] } });
  if (r.status !== 201) {
    announce('err', answer.name + ' was not saved', whyFailed(r));
    return null;
  }
  state.expanded.add(r.body.id);
  await showCollection(r.body.id);
  const file = await openCollectionFile(r.body.id);
  renderCollections();
  return file && { collectionId: r.body.id, item: file.collection.items[0] };
}

/** The Save dialog, or with `where` false the same one asking only for a name. */
async function askWhere(title, suggested, where) {
  const pick = $('saveCollection');
  $('saveTitle').textContent = title;
  $('saveName').value = suggested;
  $('saveCollectionRow').hidden = !where;
  if (where) {
    const r = await api('GET', '/v1/collections?limit=200');
    const list = (r.status === 200 && r.body.collections) || [];
    clear(pick);
    for (const c of list) pick.append(new Option(c.name, c.id));
    pick.append(new Option('a new collection…', ''));
    // The one last looked in is the likeliest, and the first in the list is nobody's choice.
    const near = list.find((c) => state.expanded.has(c.id)) || list[0];
    pick.value = near ? near.id : '';
    $('saveCollectionName').value = 'My commands';
  }
  const newRow = () => {
    $('saveCollectionNameRow').hidden = !where || pick.value !== '';
    $('saveCollectionName').required = !$('saveCollectionNameRow').hidden;
  };
  pick.onchange = newRow;
  newRow();
  const dialog = $('saveDialog');
  dialog.returnValue = '';
  dialog.showModal();
  $('saveName').select();
  await new Promise((resolve) => { dialog.addEventListener('close', resolve, { once: true }); });
  if (dialog.returnValue !== 'save') return null;
  return { name: $('saveName').value.trim(), collectionId: pick.value, collectionName: $('saveCollectionName').value.trim() };
}
$('saveCancel').addEventListener('click', () => $('saveDialog').close(''));
$('saveForm').addEventListener('submit', (e) => { e.preventDefault(); $('saveDialog').close('save'); });

export async function renameItem(id, item) {
  const answer = await askWhere('Rename ' + item.name, item.name, false);
  if (!answer || answer.name === '' || answer.name === item.name) return;
  if (!await changeItem(id, item.id, { name: answer.name }, 'the new name')) return;
  for (const t of tabsOf(id, item.id)) (t.request || t.editing).name = answer.name;
  renderTabs();
}

async function newCollection() {
  const r = await api('POST', '/v1/collections', { name: 'Collection ' + new Date().toISOString().slice(0, 10) });
  if (r.status !== 201) {
    announce('err', 'the collection could not be created', whyFailed(r));
    return;
  }
  state.expanded.add(r.body.id);
  await openCollectionFile(r.body.id);
  await showCollection(r.body.id);
}

/** Bring one collection onto the screen, whatever page of the directory it is on. */
export async function showCollection(id) {
  state.page.around = id;
  await loadCollections();
  delete state.page.around;
}

export async function removeCollection(summary) {
  if (!confirm('Delete the collection "' + summary.name + '"? Its file is removed from disk.')) return;
  const r = await api('DELETE', collUrl(summary.id));
  if (r.status !== 200) {
    announce('err', 'the collection ' + summary.name + ' was not deleted', whyFailed(r));
    return;
  }
  delete state.open[summary.id];
  state.expanded.delete(summary.id);
  forgetSaved(summary.id);
  await loadCollections();
}

$('newCollection').addEventListener('click', () => newCollection());
