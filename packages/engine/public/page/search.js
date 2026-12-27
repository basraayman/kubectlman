/**
 * What the field above the collections finds, in place of the tree.
 *
 * The engine looks, in every collection and not only in the ones the sidebar has read. The tree stays
 * as it is underneath, and what is opened from here is unfolded in it for when the field is empty again.
 */

import { api, whyFailed } from './api.js';
import { inTree, isFiled, openCollectionFile, openFolder } from './collections.js';
import { $, clear, el, marked, searches } from './dom.js';
import { openManifest } from './editor.js';
import { announce } from './log.js';
import { goTo } from './problems.js';
import { loadRequest, showCollection } from './saving.js';
import { state } from './state.js';
import { foundNothing } from './words.js';

const field = $('findCollection');
/** The answers that were asked for, and the last one that is on screen. */
let asked = 0;
let drawn = 0;
let shown = '';

/** Show what the field asks for now: what was found, or the tree when it asks for nothing. */
export async function searchCollections() {
  const mine = ++asked;
  const words = field.value.trim();
  const r = words === '' ? null : await api('GET', '/v1/search?q=' + encodeURIComponent(words));
  if (mine < drawn) return;
  drawn = mine;
  const answer = JSON.stringify(r && r.body);
  const same = answer === shown;
  shown = answer;
  $('collectionFound').hidden = r === null;
  $('collectionAll').hidden = r !== null;
  if (r !== null && !same) draw(r);
}
searches(field, $('collectionFound'), async () => {
  await searchCollections();
  const here = document.querySelector('#collectionTree .node.on');
  if (field.value === '' && here) here.scrollIntoView({ block: 'nearest' });
});

function draw(r) {
  const box = $('collectionFound');
  clear(box);
  const say = (text) => box.append(el('p', 'hint', text));
  if (r.status !== 200) { say('The search did not work: ' + whyFailed(r)); return; }
  const { words, total, collections } = r.body;
  let rows = 0;
  for (const c of collections) {
    const group = el('div', 'group');
    const name = c.named ? hitRow(words, [[null, c.name]], () => openCollection(c)) : el('div', 'label', c.name);
    group.append(name, ...c.items.map((item) => itemRow(c, item, words)));
    rows += c.items.length;
    box.append(group);
  }
  if (collections.length === 0) say(foundNothing('Nothing in your collections', words));
  else if (rows < total) say(rows + ' of ' + total + '. Another word narrows it down.');
}

/** A row of `[class, text]` lines, without the ones that say nothing. */
function hitRow(words, lines, click) {
  const row = el('button', 'node hit');
  const said = lines.filter(([, text]) => text);
  for (const [cls, text] of said) {
    const line = el('span', cls);
    line.append(...marked(text, words));
    row.append(line);
  }
  row.title = said.map(([, text]) => text).join('\n');
  row.addEventListener('click', click);
  return row;
}

const itemRow = (collection, item, words) => hitRow(words, [
  [null, item.name],
  ['hit-about', [item.kind, item.namespace, isFiled(item) ? '' : item.folder].filter(Boolean).join(' · ')],
  // A command is called what it says, until somebody gives it a name.
  ['hit-line', item.line === 'kubectl ' + item.name ? '' : item.line],
], () => openItem(collection, item));

async function openItem(collection, hit) {
  const file = await openCollectionFile(collection.id, true);
  if (!file) return;
  const item = file.collection.items.find((i) => i.id === hit.id);
  if (!item) {
    announce('', hit.name + ' is not there any more', 'The file of ' + collection.name + ' was changed since.');
    searchCollections();
    return;
  }
  state.expanded.add(collection.id);
  if (item.folder) openFolder(collection.id, item.folder);
  if (item.type === 'manifest') await openManifest(item, collection.id);
  else loadRequest(collection.id, item);
  if (hit.at && state.tab.editing && state.tab.editing.itemId === item.id) await goTo({ lineNumber: hit.at, column: 1 });
  await showCollection(collection.id);
}

async function openCollection({ id }) {
  if (!await openCollectionFile(id, true)) return;
  state.expanded.add(id);
  field.value = '';
  await showCollection(id);
  const here = inTree(id);
  if (here) here.scrollIntoView({ block: 'nearest' });
}
