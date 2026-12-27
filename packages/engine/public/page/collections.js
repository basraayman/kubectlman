/*
  The collections in the rail, from the files they are in.

  Every field in one is untrusted text, the same as command output: a collection can be downloaded
  from anywhere, and the engine admits a wider set of characters in a name than anything this page
  should hand to a parser. So every field reaches the DOM through textContent, an input's value or
  `title`, and nothing here builds markup.

  Two examples stay in the page, unsaved and labelled as such, so a fresh install has something
  to click. Everything else is a file.
*/

import { api, whyFailed } from './api.js';
import { $, $$, banner, clear, commitOn, el } from './dom.js';
import { openManifest } from './editor.js';
import { announce, jot } from './log.js';
import { openMap } from './map.js';
import { overflow } from './menu.js';
import { openPrefs, showPane } from './prefs.js';
import { openRunner } from './runner.js';
import { addCurrentCommand, addItem, forgetSaved, loadRequest, removeCollection, renameItem } from './saving.js';
import { searchCollections } from './search.js';
import { EXAMPLES, state } from './state.js';
import { openTab } from './tabs.js';
import { exportCollection } from './transfer.js';

export const collUrl = (id) => '/v1/collections/' + encodeURIComponent(id);

export async function loadCollections(onlyIfNew) {
  searchCollections();
  const { offset, limit, around } = state.page;
  const r = await api('GET', '/v1/collections?offset=' + offset + '&limit=' + limit
    + (around ? '&around=' + encodeURIComponent(around) : ''));
  if (r.body.error === 'workspace-not-configured') { state.collections = null; renderCollections(); return; }
  if (r.status !== 200) {
    const why = whyFailed(r) + (r.body.folder ? ': ' + r.body.folder : '');
    banner($('collectionNote'), 'err', 'the collections could not be read', why);
    if (r.body.error === 'no-folder') {
      const other = el('button', 'ghost', 'Choose another folder');
      other.addEventListener('click', chooseFolder);
      $('collectionNote').append(other);
    }
    // Every look at this window reads them again.
    jot('the collections could not be read', why, 'err');
    return;
  }
  $('collectionNote').hidden = true;
  // The revisions are in the list, so a file that changed shows here, and the copy of it is old.
  const listed = JSON.stringify(r.body);
  if (onlyIfNew) {
    if (listed !== state.listed) await reopenCollections();
    return;
  }
  state.listed = listed;
  state.collections = r.body.collections;
  state.unreadable = r.body.unreadable;
  state.folder = r.body.folder;
  // What the engine ACTUALLY applied, not what was asked for: it clamps both, and a rail paging
  // against numbers it only thinks it sent would skip or repeat a collection at every step.
  state.page = { offset: r.body.offset, limit: r.body.limit, total: r.body.total };
  // A page past the end answers empty, which happens when the last collection on it was
  // deleted. Step back rather than showing nothing with files still on disk.
  if (filesShown() === 0 && state.page.offset > 0) {
    state.page.offset = Math.max(0, state.page.offset - state.page.limit);
    return loadCollections();
  }
  renderCollections();
}

const filesShown = () => (state.collections || []).length + state.unreadable.length;

const chooseFolder = () => { showPane('storage'); openPrefs(); };
$('collectionFolder').addEventListener('click', chooseFolder);

/** The end of a path, which is the part that says which one it is. */
export const endOf = (folder) => folder.replace(/^.*[\\/](?=[^\\/]+[\\/][^\\/]+$)/, '');

/** They are in another folder now. What is open in a tab is looked for in there once it is saved. */
export async function otherFolder() {
  state.expanded.clear();
  state.open = {};
  state.page.offset = 0;
  await loadCollections();
}

/** Move to another page of the directory. The rail's open rows are per id, so they survive. */
async function turnPage(by) {
  const next = state.page.offset + by * state.page.limit;
  if (next < 0 || next >= state.page.total) return;
  state.page.offset = next;
  await loadCollections();
}

/**
  How much of the directory is on screen, and whether there is more.

  Always the count and never only the arrows: the whole reason this is a page is that the
  directory can hold more than the rail has read, and a sidebar that silently shows the first
  fifty of a thousand is the thing it replaced.
*/
function renderPager() {
  const pager = $('collectionPager');
  const { offset, limit, total } = state.page;
  const shown = filesShown();
  pager.hidden = state.collections === null || total <= shown;
  if (pager.hidden) return;
  $('collectionCount').textContent = shown === 0
    ? '0 of ' + total
    : (offset + 1) + '\u2013' + (offset + shown) + ' of ' + total;
  $('collectionPrev').disabled = offset === 0;
  $('collectionNext').disabled = offset + limit >= total;
}

/** The whole file, cached per id so expanding one twice does not re-read it. `gone` is for who expects that. */
export async function openCollectionFile(id, force, gone) {
  if (state.open[id] && !force) return state.open[id];
  const r = await api('GET', collUrl(id));
  if (r.status === 404 && gone) {
    delete state.open[id];
    gone();
    return null;
  }
  if (r.status !== 200) {
    announce('err', 'the collection ' + id + ' could not be read', whyFailed(r));
    return null;
  }
  state.open[id] = { rev: r.body.rev, collection: r.body.collection };
  return state.open[id];
}

/**
 * Replace a collection file, carrying the revision it was read at.
 *
 * A 409 means somebody edited the file while this page held an older copy. The page re-reads
 * rather than retrying: retrying with the new revision is exactly the overwrite the revision
 * exists to prevent. It says so and leaves the edit to be made again.
 *
 * On success it re-reads too, because the engine generates the id of an item that arrived
 * without one, and the page needs those ids to record a run against a request.
 */
export async function saveCollection(id, collection, what) {
  const known = state.open[id] || (state.collections || []).find((c) => c.id === id);
  const r = await api('PUT', collUrl(id), { rev: known ? known.rev : '', collection });
  if (r.status === 409) {
    await openCollectionFile(id, true);
    await loadCollections();
    announce('err', what + ' was not saved', 'The file of ' + collection.name + ' was changed by something else, and has been read again. Make the change again.');
    return false;
  }
  if (r.status !== 200) {
    announce('err', what + ' was not saved', whyFailed(r));
    return false;
  }
  await openCollectionFile(id, true);
  await loadCollections();
  return true;
}

export function renderCollections() {
  const box = $('collectionTree');
  clear(box);
  $('findCollection').hidden = !state.page.total && $('findCollection').value === '';
  const at = $('collectionFolder');
  at.hidden = state.folder === undefined;
  if (!at.hidden) {
    at.textContent = endOf(state.folder);
    at.title = 'Your collections are in ' + state.folder + '. Click for another folder.';
  }
  if (filesShown() === 0) {
    const group = el('div', 'group');
    group.append(el('div', 'label', 'Examples'));
    for (const item of EXAMPLES) {
      const b = el('button', 'node leaf');
      b.append(el('span', null, item.label));
      b.title = item.text;
      b.addEventListener('click', () => openTab({ text: item.text }));
      group.append(b);
    }
    box.append(group);
  }
  if (state.collections === null) {
    box.append(el('p', 'hint', 'This service was started without a collection directory, so nothing can be saved.'));
    renderPager();
    return;
  }
  for (const c of state.collections) box.append(collectionGroup(c));
  for (const { file, reason } of state.unreadable) {
    const it = el('div', 'unread', file);
    it.append(el('p', 'hint', reason));
    box.append(it);
  }
  renderPager();
  // A keyboard move rebuilds this subtree, so focus has to be put back on the grip that was
  // driving it or the next arrow key goes nowhere. Last, after every row exists.
  if (state.focusGrip) {
    const grip = box.querySelector('[data-grip="' + cssEscape(state.focusGrip) + '"]');
    state.focusGrip = null;
    if (grip) grip.focus();
  }
}

/*
  An item id in a selector. An id is looser than a filename id on purpose -- an ingested one is
  `apiVersion/kind/namespace/name` -- so it carries slashes and dots, and a selector built by
  concatenation would be a different selector. `CSS.escape` is the browser's own answer; the
  fallback is for nothing in particular and costs one line.
*/
const cssEscape = (v) => (window.CSS && CSS.escape ? CSS.escape(v) : String(v).replace(/[^\w-]/g, '\\$&'));

function collectionGroup(summary) {
  const group = el('div', 'group');
  group.dataset.collection = summary.id;
  const row = el('div', 'row collhead');
  const open = state.expanded.has(summary.id);
  const arrow = el('button', 'icon', open ? '▾' : '▸');
  arrow.title = summary.requests + ' request(s), ' + summary.manifests + ' manifest(s)';
  arrow.addEventListener('click', () => toggleCollection(summary.id));
  const name = el('input', 'collname');
  name.value = summary.name;
  name.spellcheck = false;
  name.title = summary.source
    ? 'pulled from ' + summary.source.context + ' at ' + summary.source.at
    : 'click to rename this collection';
  commitOn(name, async (value) => {
    const file = await openCollectionFile(summary.id);
    if (file && value !== '') await saveCollection(summary.id, { ...file.collection, name: value }, 'the new name');
  });
  /*
    One overflow, not a strip of glyphs. Everything in this menu acts on THIS collection, so it
    belongs to its row; and the rail can be dragged to 180px, where four controls beside an
    editable name do not fit. The twisty and the name stay, because they are the row.
  */
  const more = overflow('Actions for the collection ' + summary.name, [
    ...(summary.requests > 0 ? [['Run all its commands', () => openRunner(summary)]] : []),
    ...(summary.manifests > 0 ? [['Show as a map', () => openMap({ collectionId: summary.id, name: summary.name })]] : []),
    ['Save the command in the bar', () => addCurrentCommand(summary.id)],
    ['Export as a file', () => exportCollection(summary)],
    ['Delete this collection', () => removeCollection(summary), 'rm'],
  ]);
  row.append(arrow, name, more);
  group.append(row);
  if (open) group.append(itemsOf(summary.id));
  return group;
}

/** A collection in the tree, when it is on the page of it that is on screen. */
export const inTree = (id) => $$('#collectionTree > .group').find((g) => g.dataset.collection === id);

async function toggleCollection(id) {
  if (state.expanded.has(id)) state.expanded.delete(id);
  else if (await openCollectionFile(id)) state.expanded.add(id);
  renderCollections();
}

/**
 * The items, in their folders. An ingest makes one per namespace, and one in that per type.
 *
 * The folder headers are drop targets and so is every row, which is why the top level gets a
 * header too: without one there is nowhere to drop an item that should leave a folder. The
 * order within a folder is the order in the FILE, and the order of the folders themselves is
 * alphabetical, so a move writes one line of diff rather than reshuffling the file.
 */
function itemsOf(id) {
  const box = el('div', 'objects');
  const file = state.open[id];
  if (!file) { box.append(el('p', 'hint', 'Reading…')); return box; }
  if (file.collection.items.length === 0) {
    box.append(el('p', 'hint', 'Nothing in it yet.'));
    const add = el('button', 'ghost', 'Save the command in the bar');
    add.addEventListener('click', () => addCurrentCommand(id));
    box.append(add);
    return box;
  }
  const root = foldersIn(file.collection);
  if (root.items.length > 0 && root.folders.length > 0) {
    box.append(folderGroup(id, file, { path: '', name: 'top level', items: root.items, folders: [] }, true));
  } else {
    for (const item of root.items) box.append(itemRow(id, file, item));
  }
  for (const f of root.folders) box.append(folderGroup(id, file, f, root.folders.length === 1 && root.items.length === 0));
  return box;
}

/** A collection as folders in folders. `web/checks` is `checks` in `web`. */
function foldersIn(collection) {
  const root = { path: '', items: [], folders: [] };
  for (const item of collection.items) {
    let at = root;
    for (const name of (item.folder || '').split('/').filter(Boolean)) {
      let next = at.folders.find((f) => f.name === name);
      if (!next) {
        next = { path: at.path === '' ? name : at.path + '/' + name, name, items: [], folders: [] };
        at.folders.push(next);
      }
      at = next;
    }
    at.items.push(item);
  }
  const sort = (f) => { f.folders.sort((a, b) => (a.name < b.name ? -1 : 1)); f.folders.forEach(sort); };
  sort(root);
  return root;
}

/** What is in a folder and in the folders in it, in the order they are drawn. */
const allIn = (folder) => [...folder.items, ...folder.folders.flatMap(allIn)];

/** The items in the order the rail draws them. */
export const displayOrder = (collection) => allIn(foldersIn(collection));

const folderKey = (id, path) => id + '\n' + path;

/** Open a folder, and the ones it is in, so that what was just put there can be seen. */
export function openFolder(id, path) {
  const names = path.split('/');
  names.forEach((_, i) => state.folders.set(folderKey(id, names.slice(0, i + 1).join('/')), true));
}

/**
 * One folder: its row, and what is in it when it is open. Dropping on the row files an item there,
 * at the end. Opening one draws only that folder, so the list stays where it was scrolled to.
 */
function folderGroup(id, file, folder, startsOpen) {
  const group = el('div');
  const row = el('button', 'node folder');
  const arrow = el('span', 'tw');
  row.append(arrow, el('span', null, folder.name), el('span', 'kind', String(allIn(folder).length)));
  const inside = el('div', 'infolder');
  const isOpen = () => state.folders.get(folderKey(id, folder.path)) ?? startsOpen;
  const paint = () => {
    arrow.textContent = isOpen() ? '▾' : '▸';
    row.setAttribute('aria-expanded', String(isOpen()));
    clear(inside);
    if (!isOpen()) return;
    for (const item of folder.items) inside.append(itemRow(id, file, item));
    // Nothing else to pick from is no choice, so it is not a click either.
    for (const f of folder.folders) inside.append(folderGroup(id, file, f, folder.folders.length === 1 && folder.items.length === 0));
  };
  row.addEventListener('click', () => { state.folders.set(folderKey(id, folder.path), !isOpen()); paint(); });
  dropTarget(row, id, () => ({ folder: folder.path }));
  paint();
  group.append(row, inside);
  return group;
}

/** An ingest files by namespace and type. In those folders all the room is for the name. */
export const isFiled = (item) => (item.folder || '').startsWith((item.namespace || 'cluster-wide') + '/');

/** Whether this item is what the tab in front holds. */
function isInFront(id, itemId) {
  const { request, editing } = state.tab;
  return Boolean((request && request.collectionId === id && request.requestId === itemId)
    || (editing && editing.collectionId === id && editing.itemId === itemId));
}

/** Mark the item in the tab in front, which is another one now. */
export function markOpenItem() {
  for (const b of $$('#collectionTree .itemrow > .leaf')) b.classList.toggle('on', isInFront(b.dataset.collection, b.dataset.item));
}

function itemRow(id, file, item) {
  const row = el('div', 'row itemrow');
  /*
    The grip. A drag that can only be done with a pointer is a reorder a keyboard cannot do at
    all, which is the same reason the panel dividers answer arrow keys. Both paths end in
    `moveItem`, so what a drop does and what a keypress does cannot drift apart.
  */
  const grip = el('button', 'icon grip', '⠿');
  grip.dataset.grip = item.id;
  grip.setAttribute('aria-label', 'Move ' + item.name);
  grip.setAttribute('aria-describedby', 'moveHint');
  grip.title = 'Drag to move. Or focus and use the arrow keys.';
  grip.addEventListener('keydown', (e) => stepItem(e, id, item));
  const b = el('button', 'node leaf' + (isInFront(id, item.id) ? ' on' : ''));
  Object.assign(b.dataset, { collection: id, item: item.id });
  if (item.type === 'manifest') {
    const filed = isFiled(item);
    if (!filed) b.append(el('span', 'kind', item.kind));
    b.append(el('span', null, item.namespace && !filed ? item.namespace + '/' + item.name : item.name));
    b.title = item.apiVersion + ' ' + item.kind + ' ' + item.name + (item.namespace ? ' in ' + item.namespace : '')
      + (file.collection.source ? '\nfrom ' + file.collection.source.context + ' at ' + file.collection.source.at : '')
      + (item.applied.length ? '\nenhanced: ' + item.applied.join(', ') : '');
    b.addEventListener('click', () => openManifest(item, id));
  } else {
    b.append(el('span', null, item.name));
    b.title = item.text;
    b.addEventListener('click', () => loadRequest(id, item));
  }
  const more = overflow('Actions for ' + item.name, [
    ['Rename…', () => renameItem(id, item)],
    ['Duplicate', () => addItem(id, { ...item, id: undefined, name: item.name + ' copy' }, 'the copy', item.id)],
    ['Delete…', async () => {
      if (!confirm('Remove "' + item.name + '" from ' + file.collection.name + '?')) return;
      const kept = file.collection.items.filter((i) => i.id !== item.id);
      if (await saveCollection(id, { ...file.collection, items: kept }, 'the removal')) forgetSaved(id, item.id);
      renderCollections();
    }, 'rm'],
  ]);
  row.append(grip, b, more);

  // The whole row drags, so the grip is an affordance rather than the only place that works.
  row.draggable = true;
  row.addEventListener('dragstart', (e) => {
    state.dragging = { collectionId: id, itemId: item.id };
    row.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    // Something has to be set or Firefox will not start a drag at all. It is the item's NAME
    // and not its id: a drop reads `state.dragging`, never the transfer, so what lands in
    // another window's text field is a label and not a key into this collection.
    e.dataTransfer.setData('text/plain', item.name);
  });
  row.addEventListener('dragend', () => {
    state.dragging = null;
    for (const n of $$('.dragover')) n.classList.remove('dragover');
    row.classList.remove('dragging');
  });
  // Dropping on a row puts the item before it, in that row's folder.
  dropTarget(row, id, () => ({ folder: item.folder || '', before: item.id }));
  return row;
}

/** Why an item stays in its collection. */
const NOT_ACROSS = 'Those are two files, and one that is written and one that is not would leave it in both or in neither. Save it there and delete it here.';

/**
 * Make a node accept a dropped item.
 *
 * `where()` is called at DROP time rather than at wiring time, so it reads the row as it is then
 * rather than as it was when the tree was drawn. The collection has to match: a move between
 * two collections is two file writes with nothing atomic between them, so one that half
 * succeeded would leave the item in both files or in neither, and it is refused with a reason
 * rather than offered and then regretted.
 */
function dropTarget(node, id, where) {
  node.addEventListener('dragover', (e) => {
    if (!state.dragging) return;
    e.preventDefault();
    if (state.dragging.collectionId === id) {
      e.dataTransfer.dropEffect = 'move';
      node.classList.add('dragover');
      return;
    }
    /*
      A foreign collection. `dropEffect = 'none'` is the right pointer -- it says no before the
      button comes up -- but a browser then fires no `drop` event at all, so the refusal below
      never runs and the drag simply does nothing. Measured, by dragging between two open
      collections and seeing nothing said. So the reason is said HERE, once per drag.
    */
    e.dataTransfer.dropEffect = 'none';
    if (state.dragging.warned) return;
    state.dragging.warned = true;
    announce('err', 'an item cannot be dragged to another collection', NOT_ACROSS);
  });
  node.addEventListener('dragleave', () => node.classList.remove('dragover'));
  node.addEventListener('drop', async (e) => {
    e.preventDefault();
    node.classList.remove('dragover');
    const held = state.dragging;
    state.dragging = null;
    if (!held) return;
    if (held.collectionId !== id) { announce('err', 'an item cannot be dragged to another collection', NOT_ACROSS); return; }
    const target = where();
    if (target.before === held.itemId) return; // Dropped on itself.
    await moveItem(id, { itemId: held.itemId, ...target });
  });
}

/**
 * One step of a keyboard move: up, down, or to either end.
 *
 * Crossing into another folder lands at the near edge of it -- down puts the item at the top of
 * the folder below, up puts it at the bottom of the one above -- so every folder is reachable by
 * holding one key, which is the whole point of having this at all.
 */
async function stepItem(e, id, item) {
  const keys = ['ArrowUp', 'ArrowDown', 'Home', 'End'];
  if (!keys.includes(e.key)) return;
  e.preventDefault();
  const file = state.open[id];
  if (!file) return;
  const list = displayOrder(file.collection);
  const at = list.findIndex((i) => i.id === item.id);
  if (at === -1) return;
  const folder = item.folder || '';
  let move = null;
  if (e.key === 'Home') move = { folder: list[0].folder || '', before: list[0].id };
  else if (e.key === 'End') move = { folder: list[list.length - 1].folder || '' };
  else if (e.key === 'ArrowUp' && at > 0) {
    const up = list[at - 1];
    move = (up.folder || '') === folder ? { folder, before: up.id } : { folder: up.folder || '' };
  } else if (e.key === 'ArrowDown' && at < list.length - 1) {
    const down = list[at + 1];
    const after = list[at + 2];
    move = (down.folder || '') === folder
      ? { folder, ...(after ? { before: after.id } : {}) }
      : { folder: down.folder || '', before: down.id };
  }
  if (!move) return;
  state.focusGrip = item.id;
  await moveItem(id, { itemId: item.id, ...move });
}

/**
 * Ask the engine to move an item, and show what came back.
 *
 * The move is DESCRIBED -- this item, before that one -- and the engine applies it to the file
 * as it stands, so a stale revision is not a refusal: `reapplied` says the file had changed
 * under this window and the move landed anyway. That is the whole reason this is not a `PUT` of
 * the whole collection, which must refuse a stale revision because it cannot tell which part of
 * the document the caller meant.
 *
 * The re-read is forced. `state.expanded` only says a row is open; the items come from
 * `state.open`, and a move that updated the summary and not the file would redraw the tree from
 * the order it had before -- the same split that left an ingested collection reading "Reading…".
 */
async function moveItem(id, move) {
  const file = state.open[id];
  if (!file) return false;
  const r = await api('POST', collUrl(id) + '/move', { rev: file.rev, ...move });
  if (r.status !== 200) {
    announce('err', 'the item was not moved', whyFailed(r));
    await openCollectionFile(id, true);
    renderCollections();
    return false;
  }
  await openCollectionFile(id, true);
  if (move.folder !== undefined) openFolder(id, move.folder);
  // This renders, which is where the grip gets focus back. Nothing may redraw the tree after it
  // or a keyboard move loses its place after every step.
  await loadCollections();
  if (r.body.reapplied) {
    announce('', file.collection.name + ' had changed on disk', 'The item was moved in the file as it is now, so nothing of the other change is lost.');
  }
  return true;
}

$('collectionPrev').addEventListener('click', () => turnPage(-1));
$('collectionNext').addEventListener('click', () => turnPage(1));

/**
 * Re-read every collection file, including the ones whose rows are open.
 *
 * `state.expanded` says a row is open and `state.open` holds what is drawn in it. What is drawn
 * stays until the new files are in: dropping it first left "Reading…" where the items were, and
 * the list back at its top. The files of closed rows are dropped, and read when one is opened.
 */
export async function reopenCollections() {
  for (const id of Object.keys(state.open)) if (!state.expanded.has(id)) delete state.open[id];
  await loadCollections();
  for (const id of [...state.expanded]) await openCollectionFile(id, true, () => state.expanded.delete(id));
  renderCollections();
}
