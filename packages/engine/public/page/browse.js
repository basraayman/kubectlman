/*
  What this cluster is running, as a collection you can fill from it.

  Three steps, and the split is the point: the TYPES come from capability discovery, which the
  page has already paid for; the NAMES are `-o name`, kilobytes; the OBJECTS themselves are
  megabytes and are fetched only for what somebody ticked. Nothing here decides what may be
  read -- the engine filters the types to the ones RBAC permits and the gate will read, and
  every one of these requests is a kubectl command that goes through the gate like any other.
*/

import { api, whyFailed } from './api.js';
import { jotGaps, namespaceToAsk } from './capabilities.js';
import { targetName } from './clusters.js';
import { openCollectionFile, renderCollections } from './collections.js';
import { $, banner, clear, el } from './dom.js';
import { openManifest } from './editor.js';
import { showRail } from './layout.js';
import { announce } from './log.js';
import { pstate } from './prefs.js';
import { showCollection } from './saving.js';
import { signInNeeded } from './signin.js';
import { state } from './state.js';
import { runOnRow } from './rowmenu.js';

export const clusterUrl = (what) => '/v1/targets/' + encodeURIComponent(state.targetId) + '/' + what;

/**
 * Where the rail browses: the cluster tab's own field if it names a namespace -- literal, no
 * `{{variable}}` -- else whatever the command bar resolves to. See `loadInventory`.
 */
function browseScope() {
  const raw = $('fBrowseNamespace').value.trim();
  return raw || namespaceToAsk();
}

async function loadInventory(types) {
  if (state.targetId === null) {
    banner($('clusterNote'), '', 'no cluster selected', 'pick one under Clusters, above');
    return null;
  }
  const need = signInNeeded(state.targetId);
  if (need) {
    banner($('clusterNote'), '', 'nothing to browse yet', 'allow the sign-in first: this cluster needs ' + need.command);
    return null;
  }
  // Where the rail browses, in order: the cluster tab's own field if it names one (literal, no
  // `{{variable}}`), else the command bar's field (which reads a `{{variable}}` through the
  // active environment -- see `namespaceToAsk`), else nothing, and the engine answers with the
  // target's own namespace. The engine revalidates whatever it is sent.
  const ns = browseScope();
  const where = ns ? { namespace: ns } : {};
  const asked = state.targetId;
  const r = await api('POST', clusterUrl('inventory'), { ...where, ...(types ? { types } : {}) });
  if (r.status !== 200) {
    banner($('clusterNote'), 'err', 'this cluster could not be browsed', whyFailed(r));
    announce('err', targetName(asked) + ' could not be browsed', whyFailed(r));
    return null;
  }
  $('clusterNote').hidden = true;
  jotGaps(r.body.notes, asked);
  return r.body;
}

/** The last read of what there is. Leaving the namespace field starts one, so a click in the list waits for it. */
let browsing = Promise.resolve();
let reads = 0;
export const browseCluster = () => (browsing = readInventory());

async function readInventory() {
  const asked = state.targetId;
  const mine = ++reads;
  const got = await loadInventory();
  if (!got || asked !== state.targetId || mine !== reads) return;
  state.inventory = got;
  state.picked = new Map();
  renderInventory();
  if (got.types.length === 0) {
    banner($('clusterNote'), '', 'nothing to browse here', got.notes.join(' · ')
      || 'your account may not list anything in the namespace ' + got.namespace + '. Type one it can use above');
  }
}

const spelled = (type) => (type.group ? type.name + '.' + type.group : type.name);

/**
 * The one place a picked object becomes the key `state.picked` holds and the value ingest sends.
 * The individual tick, the group button and the global button all go through here, so the three
 * paths cannot drift into three spellings of the same object.
 */
function pickedEntry(type, o) {
  return {
    key: (o.group ? o.resource + '.' + o.group : o.resource) + '/' + o.namespace + '/' + o.name,
    value: { resource: spelled(type), name: o.name, ...(o.namespace ? { namespace: o.namespace } : {}) },
  };
}

export function renderInventory() {
  const box = $('clusterTypes');
  clear(box);
  updatePicked();
  if (!state.inventory) return;
  // Not a type the cluster has: Helm keeps its releases in Secrets.
  const releases = el('button', 'node', 'Helm releases');
  releases.title = 'List what Helm installed';
  releases.addEventListener('click', () => {
    const namespace = $('fBrowseNamespace').value.trim();
    runOnRow({ targetId: state.targetId }, {
      verb: 'helm list', flags: namespace ? [] : [{ name: '--all-namespaces', enabled: true }], ...(namespace && { namespace }),
    });
  });
  box.append(releases);
  const { namespace, types } = state.inventory;
  const part = (heading, some) => { if (some.length > 0) box.append(el('div', 'label', heading), ...some.map(drawType)); };
  part('In ' + namespace, types.filter((t) => t.namespaced));
  part('Cluster-wide', types.filter((t) => !t.namespaced));
}

function drawType(t) {
  const group = el('div', 'group');
  group.type = t;
  // A header cannot hold a button inside a button, so the row holds both controls as siblings.
  const headRow = el('div', 'group-head');
  const head = el('button', 'node');
  head.append(el('span', null, '▸ ' + t.name));
  if (!t.ingestable) {
    // The reason, not a hidden row: a type left out silently reads as "this cluster has none".
    head.append(el('span', 'withheld', 'withheld'));
    head.disabled = true;
  }
  head.title = spelled(t) + '\n' + t.reason;
  head.addEventListener('click', async () => expandType(await asDrawnNow(t)));
  const all = el('button', 'mini');
  all.textContent = 'Select all';
  all.title = 'select or unselect every name in this group';
  all.disabled = !t.ingestable;
  all.addEventListener('click', async (e) => {
    e.stopPropagation();
    selectAllGroup(await asDrawnNow(t));
  });
  headRow.append(head, all);
  group.append(headRow);
  return group;
}

/** The row of a type once the list has been read. It is gone if that was for a namespace without it. */
async function asDrawnNow(type) {
  await browsing;
  return [...$('clusterTypes').children].find((g) => g.type && g.type.name === type.name && g.type.group === type.group);
}

async function expandType(group) {
  if (!group) return;
  const { type } = group;
  const head = group.querySelector('.group-head .node');
  const already = group.querySelector('.objects');
  if (already) { already.remove(); head.firstChild.textContent = '▸ ' + type.name; return; }
  head.firstChild.textContent = '▾ ' + type.name;
  const got = await loadInventory([spelled(type)]);
  if (got) fillType(group, got.objects, got.problem);
}

/** Say how many there are, and return where that is said. */
function count(group, objects) {
  const head = group.querySelector('.group-head .node');
  (head.querySelector('.kind') || head.appendChild(el('span', 'kind'))).textContent = String(objects.length);
  return head;
}

function fillType(group, objects, problem) {
  const { type } = group;
  count(group, objects).firstChild.textContent = '▾ ' + type.name;
  group.querySelector('.objects')?.remove();
  const list = el('div', 'objects');
  if (problem) list.append(el('p', 'hint', 'These could not all be listed: ' + problem));
  else if (objects.length === 0) list.append(el('p', 'hint', 'No ' + type.name + ' here.'));
  for (const o of objects) {
    const row = el('label', 'node leaf pick');
    const tick = el('input');
    tick.type = 'checkbox';
    row.obj = o;
    const { key, value } = pickedEntry(type, o);
    tick.checked = state.picked.has(key);
    tick.addEventListener('change', () => {
      if (tick.checked) state.picked.set(key, value);
      else state.picked.delete(key);
      updatePicked();
    });
    row.append(tick);
    row.append(el('span', null, o.name));
    list.append(row);
  }
  group.append(list);
}

async function selectAllGroup(group) {
  if (!group) return;
  const { type } = group;
  if (!group.querySelector('.objects')) await expandType(group);
  const rows = [...group.querySelectorAll('.objects .pick')];
  const allChecked = rows.every((row) => row.querySelector('input').checked);
  for (const row of rows) {
    const tick = row.querySelector('input');
    tick.checked = !allChecked;
    const { key, value } = pickedEntry(type, row.obj);
    if (tick.checked) state.picked.set(key, value);
    else state.picked.delete(key);
  }
  updatePicked();
}

/** How many types the engine lists with one command. */
const TYPES_AT_ONCE = 20;

async function openTypes(groups) {
  const [now, later] = [groups.slice(0, TYPES_AT_ONCE), groups.slice(TYPES_AT_ONCE)];
  if (now.length === 0) return;
  const rest = openTypes(later);
  const got = await loadInventory(now.map((group) => spelled(group.type)));
  // A no doesn't say which of them it was for. Asked one by one it does.
  if (got?.problem) await Promise.all(now.map(expandType));
  else if (got) {
    for (const group of now) {
      const objects = got.objects.filter((o) => o.kind === group.type.kind && o.group === group.type.group);
      // Folded when there are none, or the ones there are get lost between "No statefulsets here".
      if (objects.length > 0) fillType(group, objects);
      else count(group, objects);
    }
  }
  await rest;
}

/**
 * What Select all is about: what somebody made in this namespace. What the cluster makes itself, such
 * as the pods of a Deployment, comes back by itself, and applying a copy of it only gets in the way.
 * What is cluster-wide belongs to everybody, and there is a lot of it. Both can be ticked by hand.
 */
const typesForAll = () => [...$('clusterTypes').children].filter((group) => group.type?.namespaced && group.type.ingestable && !group.type.made);
const rowsForAll = () => typesForAll().flatMap((group) => [...group.querySelectorAll('.pick')]
  .filter((row) => !row.obj.made).map((row) => ({ tick: row.querySelector('input'), ...pickedEntry(group.type, row.obj) })));

function allPicked() {
  const rows = rowsForAll();
  return rows.length > 0 && rows.every(({ key }) => state.picked.has(key));
}

async function selectAllNames() {
  await browsing;
  if (!state.inventory) return;
  if (allPicked()) {
    state.picked.clear();
    renderInventory();
    return;
  }
  await openTypes(typesForAll().filter((group) => !group.querySelector('.objects')));
  const rows = rowsForAll();
  for (const { tick, key, value } of rows) {
    tick.checked = true;
    state.picked.set(key, value);
  }
  const { namespace } = state.inventory;
  updatePicked(rows.length > 0 ? 'all of ' + namespace + ', without what the cluster makes itself, such as pods'
    : namespace + ' has nothing in it but what the cluster makes itself');
}

/** What Select all said about the ticks, until one of them changes. */
let about = '';
function updatePicked(said = '') {
  about = said;
  showPicked();
}

export function showPicked() {
  $('ingestCount').textContent = String(state.picked.size);
  $('ingestSelected').disabled = state.picked.size === 0;
  const limit = pstate.prefs && typeof pstate.prefs.ingestLimitEffective === 'number' ? pstate.prefs.ingestLimitEffective : null;
  // Not before anything is ticked: a number with nothing beside it says nothing.
  const room = limit === null || state.picked.size === 0 ? ''
    : state.picked.size > limit ? `${String(state.picked.size - limit)} will be left out: the ingest limit is ${String(limit)}` : `limit ${String(limit)}`;
  const hint = $('ingestLimitHint');
  hint.textContent = [about, room].filter(Boolean).join(' · ');
  hint.hidden = hint.textContent === '';
  const all = $('selectAllBtn');
  all.textContent = allPicked() ? 'Untick all' : 'Select all';
  all.disabled = !state.inventory;
  for (const button of $('clusterTypes').querySelectorAll('.mini')) {
    const ticks = [...button.closest('.group').querySelectorAll('.pick input')];
    button.textContent = ticks.length > 0 && ticks.every((tick) => tick.checked) ? 'Untick all' : 'Select all';
  }
}

/**
 * Pull what was ticked and land it as a collection.
 *
 * The objects come back already stripped of what the cluster put on them -- `status`, `uid`,
 * `resourceVersion`, `creationTimestamp`, `managedFields` -- because that is part of the ingest
 * and not something to do afterwards. Formatting is NOT applied: it is a group in the Enhance
 * panel and it starts off, which is what the design asks for.
 */
async function ingestPicked() {
  if (state.picked.size === 0 || state.targetId === null) return;
  const btn = $('ingestSelected');
  const types = state.inventory ? state.inventory.types : [];
  const wanted = state.picked.size;
  const objects = (n) => String(n) + (n === 1 ? ' object' : ' objects');
  // What is over the limit is left out, as the hint beside the button said.
  const most = Math.min(wanted, pstate.prefs?.ingestLimitEffective ?? wanted);
  announce('busy', 'reading ' + objects(wanted) + ' from ' + targetName(state.targetId) + '…');
  btn.disabled = true;
  try {
    const r = await api('POST', clusterUrl('ingest'), { objects: [...state.picked.values()] });
    if (r.status !== 200) {
      announce('err', objects(wanted) + ' could not be ingested', whyFailed(r));
      return;
    }
    const got = r.body.items.length;
    const said = r.body.notes.join('\n');
    if (got === 0) { announce('err', 'nothing was ingested', said); return; }
    /*
      Straight to a file. The whole collection goes in one POST rather than being created and
      then replaced, so what the cluster answered is on disk before the editor opens. Each item
      goes in a folder for its namespace and, in that, one for its type, called what Browse
      calls it.
    */
    const typeOf = (i) => {
      const group = i.apiVersion.includes('/') ? i.apiVersion.split('/')[0] : '';
      const type = types.find((t) => t.kind === i.kind && t.group === group);
      return type ? type.name : i.kind;
    };
    const collection = {
      schema: 1,
      name: r.body.name,
      source: r.body.source,
      items: r.body.items.map((i) => ({
        type: 'manifest',
        id: i.id,
        name: i.name,
        folder: (i.namespace || 'cluster-wide') + '/' + typeOf(i),
        apiVersion: i.apiVersion,
        kind: i.kind,
        namespace: i.namespace,
        applied: i.applied,
        reformatted: i.reformatted,
        notes: i.notes,
        text: i.text,
      })),
    };
    const saved = await api('POST', '/v1/collections', { collection });
    state.picked = new Map();
    renderInventory();
    if (saved.status === 201) {
      state.expanded.add(saved.body.id);
      // The page the new collection is ON, not whichever page the rail was showing: the rail
      // reads a window of the directory and a create is invisible outside its own window.
      await showCollection(saved.body.id);
      /*
        Read the file too. `state.expanded` only says the row is open; the items come from
        `state.open`, which `openCollectionFile` fills and which only `toggleCollection` used to
        populate. Marking it expanded without reading it left the new collection showing
        "Reading…" for as long as the page stayed up -- the one collection whose contents the
        user had just watched arrive.
      */
      await openCollectionFile(saved.body.id);
      renderCollections();
      showRail('collections');
      announce(got < most ? 'err' : '', (got === wanted ? '' : String(got) + ' of ') + objects(wanted) + ' ingested into ' + r.body.name, said);
    } else {
      // Said out loud, because the editor is about to open the manifest either way and a
      // collection the user believes is saved and is not is the worst of the three outcomes.
      announce('err', objects(got) + ' came from the cluster but could not be saved', whyFailed(saved));
    }
    // With the collection it was just filed under, so Save works straight away. The ingest
    // response and the stored item share an id, which is what makes this the same item.
    openManifest(r.body.items[0], saved.status === 201 ? saved.body.id : undefined);
  } finally {
    updatePicked();
  }
}

// Through the arrow above the list, which turns while it is being read.
$('clusterRefresh').addEventListener('click', () => $('refreshRail').click());
$('fBrowseNamespace').addEventListener('change', () => $('refreshRail').click());
$('selectAllBtn').addEventListener('click', () => selectAllNames());
$('ingestSelected').addEventListener('click', () => ingestPicked());
