/*
  A tab with what needs attention in a namespace, or in all of a cluster: what is wrong now, and what could go
  wrong. The engine finds it and says why, in `map/attention.ts`. This shows it, next to the buttons that help.

  `tab.needs` says where it looks, `{ targetId, namespace }` with a namespace of null for all of them. `got` is
  the last answer, `why` what is wrong with that, and `open` which sorts of risk somebody wants to see all of.
*/

import { api, whyFailed } from './api.js';
import { renderNamespaceList, renderTree, selectTarget, targetName } from './clusters.js';
import { $, clear, copies, el, refreshes } from './dom.js';
import { openMap } from './map.js';
import { names } from './mapindex.js';
import { openMenu } from './menu.js';
import { objectMenu } from './rowmenu.js';
import { heardOfSignIn, signInNeeded } from './signin.js';
import { state } from './state.js';
import { activate, openTab, renderTabs } from './tabs.js';
import { foundNothing, fromBefore, objectsRead } from './words.js';

/** What helps, in the words that the menu of a row has for it. */
const DOES = { logs: 'Logs', describe: 'Describe', edit: 'Edit', scale: 'Scale…', yaml: 'YAML', delete: 'Delete…' };
/** So many of one sort of risk are there at first. With all of them you wouldn't see which other sorts there are. */
const SHOWN = 3;
const LIKE = { gone: 'that need something that is gone', copy: 'with one copy', probe: 'without a readiness probe', limit: 'without a memory limit', unused: 'that nothing uses' };

const placeOf = ({ targetId, namespace }) => (namespace === null ? targetName(targetId) : namespace);
export const needsName = (needs) => 'Attention in ' + placeOf(needs);

/** Show what needs attention: `{ targetId, namespace }`. */
export async function openNeeds({ targetId, namespace }) {
  const there = state.tabs.find(({ needs }) => needs && needs.targetId === targetId && needs.namespace === namespace);
  if (there) activate(there);
  await readNeeds(there || openTab({ needs: { targetId, namespace, got: null, why: [], waits: '', filter: '', open: new Set(), asked: null }, pane: 'needs', targetId }));
}

/** Look again. What it showed stays until there is something new. */
async function readNeeds(tab) {
  const { needs } = tab, { targetId, namespace } = needs, asked = needs.asked = {}, need = signInNeeded(targetId);
  needs.waits = need ? `Nothing to show yet. This cluster needs ${need.command} to sign you in.` : 'Reading…';
  paintNeeds(tab);
  if (need) return;
  const r = await api('POST', '/v1/targets/' + encodeURIComponent(targetId) + '/attention', namespace === null ? { everywhere: true } : { namespace });
  // Somebody can have picked another place while this was read.
  if (needs.asked !== asked) return;
  needs.asked = null;
  if (r.status === 200) heardOfSignIn(targetId, r.body);
  const why = r.status !== 200 ? [whyFailed(r)] : r.body.count === 0 ? r.body.unread : [], isKept = why.length > 0 && needs.got !== null && needs.got.count > 0;
  needs.why = isKept ? [fromBefore(why)] : r.status === 200 ? [] : why;
  if (r.status === 200 && !isKept) {
    needs.got = r.body;
    if (r.body.namespaces.length > 0) { state.namespaces[targetId] = r.body.namespaces; renderNamespaceList(); }
  }
  renderTabs();
  if (tab === state.tab) { renderTree(); paintNeeds(tab); }
}

/** Look at another place from now on. */
const goTo = (tab, place) => Object.assign(tab.needs, { ...place, got: null, why: [], filter: '', open: new Set() });

/** A namespace was picked in the tree while this is in front. */
export function lookIn(targetId, namespace) {
  goTo(state.tab, { targetId, namespace });
  // Another cluster has everything read again, and this with it.
  if (targetId !== state.targetId) selectTarget(targetId); else readNeeds(state.tab);
}

/** Another cluster was picked, or this one can say more now: somebody was allowed in, or signed in. */
export async function readNeedsAnew() {
  const { tab, targetId } = state, { needs } = tab;
  if (!needs || targetId === null) return;
  if (needs.targetId === targetId && needs.got && needs.why.length === 0 && needs.got.unread.length === 0) return;
  if (needs.targetId !== targetId) goTo(tab, { targetId });
  await readNeeds(tab);
  // The same namespace there, if there is one, and else the one kubectl would use.
  const { got, namespace } = needs, target = state.targets.find((t) => t.id === targetId);
  if (needs.targetId !== targetId || !got || !target || namespace === null || got.namespaces.length === 0 || got.namespaces.includes(namespace) || namespace === target.namespace) return;
  goTo(tab, { namespace: target.namespace });
  await readNeeds(tab);
}

/* ------------------------------------------------------------------ on the screen */

const aboutRow = ({ kind, namespace, ready }, isEverywhere) => kind + (isEverywhere && namespace ? ' in ' + namespace : '') + (ready ? ', ' + ready : '');

/** The things you can do with this one: with its pod for what only a pod has, and else with what the row is about. */
function menuOf(needs, row, button, isPod = false) {
  const { kind, name, namespace } = row, object = isPod ? { resource: 'pod', name: row.pod, namespace } : { resource: kind.toLowerCase(), name, ...(namespace && { namespace }) };
  return objectMenu({ targetId: needs.targetId, table: true }, object, (heading) => (heading === 'READY' && row.ready ? row.ready.replace(/ of (\d+) .*/, '/$1') : ''), button);
}

function buttonFor(needs, row, help) {
  const button = el('button', null, help === 'map' ? 'Show on the map' : DOES[help]);
  if (help === 'edit' && row.made) button.title = row.made;
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    if (help === 'map') { openMap({ targetId: needs.targetId, namespace: row.namespace }, [{ kind: row.kind, name: row.name }]); return; }
    menuOf(needs, row, button, help === 'logs' && row.pod !== undefined).find((item) => item && item[0] === DOES[help])[1]();
  });
  return button;
}

function lineOf(needs, row) {
  const line = el('li', 'need'), who = el('div', 'needwho'), text = el('div', 'needtext'), acts = el('div', 'needacts acts');
  const name = el('button', 'rowname', row.name);
  name.setAttribute('aria-haspopup', 'menu');
  name.addEventListener('click', (e) => { e.stopPropagation(); openMenu(name, menuOf(needs, row, name)); });
  who.append(name, el('div', 'needwhat', aboutRow(row, needs.namespace === null)));
  text.append(el('div', 'needsays', row.says));
  if (row.more) text.append(el('div', 'needmore', row.more));
  acts.append(...row.helps.map((help) => buttonFor(needs, row, help)));
  line.append(el('span', 'needstate ' + row.state.toLowerCase(), row.state), who, text, acts);
  return line;
}

/** The rows that have all of these words in them. */
const found = (needs, rows) => {
  const words = needs.filter.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((row) => { const all = [row.state, aboutRow(row, true), row.name, row.says, row.more].join(' ').toLowerCase(); return words.every((word) => all.includes(word)); });
};

function paintList(needs, id, title, rows, empty) {
  const box = $('needs-' + id), list = el('ul'), some = found(needs, rows), head = el('h3', null, title + ' ');
  head.append(el('span', 'count', String(some.length)));
  box.append(head);
  if (some.length === 0) box.append(el('p', 'hint', rows.length > 0 ? foundNothing('Nothing here', needs.filter.trim().split(/\s+/)) : empty));
  else box.append(list);
  for (const sort of new Set(some.map((row) => row.sort))) {
    const alike = some.filter((row) => row.sort === sort);
    // One more is no longer than a button for it.
    const isAll = !sort || needs.filter.trim() !== '' || needs.open.has(sort) || alike.length <= SHOWN + 1;
    list.append(...(isAll ? alike : alike.slice(0, SHOWN)).map((row) => lineOf(needs, row)));
    if (isAll) continue;
    const rest = el('li', 'needrest'), more = el('button', 'ghost', `Show ${alike.length - SHOWN} more ${LIKE[sort]}`), at = list.querySelectorAll('.need').length;
    more.addEventListener('click', () => {
      needs.open.add(sort);
      paintNeeds(state.tab);
      $('needs-' + id).querySelectorAll('.need .rowname')[at].focus();
    });
    rest.append(more);
    list.append(rest);
  }
}

/** The tab in front, when it is one of these. */
export function paintNeeds(tab) {
  if (tab !== state.tab || !tab.needs) return;
  const { needs } = tab, { got } = needs, pick = $('needsOf'), unread = $('needsUnread'), why = needs.why.length > 0 ? needs.why : got ? got.unread : [];
  clear(pick);
  pick.append(new Option('all namespaces', ''));
  for (const name of [...new Set([...(state.namespaces[needs.targetId] || []), needs.namespace])].filter(Boolean).sort()) pick.append(new Option(name, name));
  pick.value = needs.namespace || '';
  $('needsRead').textContent = got ? objectsRead(got.count, new Date(got.readAt)) : '';
  if ($('needsFilter').value !== needs.filter) $('needsFilter').value = needs.filter;
  $('needsMap').hidden = needs.namespace === null;
  $('needsCopy').disabled = !got;
  clear(unread);
  for (const words of why) unread.append(el('div', 'hint', words));
  unread.hidden = why.length === 0;

  const isNone = got !== null && got.now.length + got.risks.length === 0, isSure = why.length === 0;
  $('needsNone').textContent = !got ? (isSure ? needs.waits : '') : !isNone ? '' : isSure ? 'Nothing needs attention.' : 'Nothing found in what could be read.';
  for (const id of ['now', 'risks']) clear($('needs-' + id));
  $('needsQuiet').textContent = got && got.quiet.length > 0 ? `What could go wrong in ${names(got.quiet)} isn't here. That's up to whoever runs Kubernetes for you.` : '';
  if (!got || isNone) return;
  paintList(needs, 'now', 'Now', got.now, isSure ? 'Nothing is stuck, starting or broken.' : 'Nothing found in what could be read.');
  paintList(needs, 'risks', 'Could go wrong', got.risks, 'Nothing found.');
}

/** What you see, for a ticket or a message. */
function asText({ needs }) {
  const { got } = needs, isEverywhere = needs.namespace === null;
  const lists = [['Now', got.now], ['Could go wrong', got.risks]].map(([title, rows]) => [title, found(needs, rows)]).filter(([, rows]) => rows.length > 0);
  const place = isEverywhere ? targetName(needs.targetId) : needs.namespace + ' on ' + targetName(needs.targetId);
  const line = (row) => `- ${row.state}: ${aboutRow(row, isEverywhere).replace(row.kind, row.kind + ' ' + row.name)}. ${row.says}${row.more ? ` (${row.more})` : ''}\n`;
  return `What needs attention in ${place}, ${new Date(got.readAt).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' })}\n${lists.map(([title, rows]) => `\n${title}\n${rows.map(line).join('')}`).join('')}`;
}

refreshes($('needsRefresh'), () => readNeeds(state.tab));
copies($('needsCopy'), () => asText(state.tab));
$('needsOf').addEventListener('change', (e) => { goTo(state.tab, { namespace: e.target.value || null }); renderTabs(); renderTree(); readNeeds(state.tab); });
$('needsMap').addEventListener('click', () => { const { targetId, namespace } = state.tab.needs; openMap({ targetId, namespace }); });
$('needsFilter').addEventListener('input', (e) => { state.tab.needs.filter = e.target.value; paintNeeds(state.tab); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'f' || !(e.metaKey || e.ctrlKey) || !state.tab.needs || document.querySelector('dialog[open]')) return;
  e.preventDefault();
  $('needsFilter').select();
});
