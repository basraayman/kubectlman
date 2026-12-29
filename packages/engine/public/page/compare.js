/*
  A tab with a namespace on two clusters next to each other, or two namespaces of one. The engine compares
  them, in `map/compare.ts`, and keeps back what can be a password. This only shows it.

  `tab.compare` has the two sides, `left` and `right`, each `{ targetId, namespace }`. The left one is the cluster
  of the tab, so the picker that every tab has is about that. `got` is the last answer, `why` what is wrong
  with that, and `isOnly` whether it only shows what differs.
*/

import { api, whyFailed } from './api.js';
import { listNamespaces, renderNamespaceList, renderTree, selectTarget, targetName } from './clusters.js';
import { $, clear, copies, el, refreshes } from './dom.js';
import { openMap } from './map.js';
import { names } from './mapindex.js';
import { openMenu } from './menu.js';
import { runOnRow } from './rowmenu.js';
import { heardOfSignIn, signInNeeded } from './signin.js';
import { state } from './state.js';
import { activate, openTab, renderTabs } from './tabs.js';
import { foundNothing, fromBefore, wasRead } from './words.js';

const READING = 'Reading…';
/** So many of what is the same get their name in that one line. */
const NAMED = 8;
const isPicked = ({ targetId, namespace }) => Boolean(targetId && namespace);
const isAlike = (a, b) => a.targetId === b.targetId && a.namespace === b.namespace;
const placeOf = ({ targetId, namespace }) => namespace + ' on ' + targetName(targetId);

export function compareName({ left, right }) {
  if (!isPicked(right)) return 'Compare ' + left.namespace;
  if (left.targetId === right.targetId) return `${targetName(left.targetId)}: ${left.namespace}, ${right.namespace}`;
  return left.namespace === right.namespace ? `${left.namespace}: ${targetName(left.targetId)}, ${targetName(right.targetId)}` : `${left.namespace}, ${right.namespace}`;
}

/** Compare this namespace. With what is clear when there is one other cluster, and else for somebody to say. */
export async function openCompare({ targetId, namespace }) {
  const others = state.targets.filter((t) => t.id !== targetId), left = { targetId, namespace };
  const right = others.length === 1 ? { targetId: others[0].id, namespace } : others.length === 0 ? { targetId, namespace: '' } : { targetId: '', namespace };
  const there = state.tabs.find(({ compare }) => compare && isAlike(compare.left, left) && isAlike(compare.right, right));
  if (there) activate(there);
  await readCompare(there || openTab({ compare: { left, right, got: null, why: [], waits: '', filter: '', isOnly: true, asked: null }, pane: 'compare', targetId }));
}

/** Read both again. What it showed stays until there is something new. */
async function readCompare(tab) {
  const { compare } = tab, { left, right } = compare, asked = compare.asked = {}, [need, other] = [left, right].map(({ targetId }) => targetId && signInNeeded(targetId));
  compare.waits = need ? `Nothing to show yet. This cluster needs ${need.command} to sign you in.`
    : !isPicked(right) ? 'Pick what to compare it with.'
      : other ? `${targetName(right.targetId)} needs ${other.command} to sign you in. Press Swap to allow it.` : READING;
  paintCompare(tab);
  if (compare.waits !== READING) {
    // There has to be something to pick from.
    if (!need && !other && right.targetId && !state.namespaces[right.targetId]) { await listNamespaces(state.targets.find((t) => t.id === right.targetId)); paintCompare(tab); }
    return;
  }
  const r = await api('POST', '/v1/compare', { left, right });
  // Somebody can have picked something else while this was read.
  if (compare.asked !== asked) return;
  const isGood = r.status === 200, why = isGood ? [] : [whyFailed(r)];
  if (isGood) {
    for (const [side, said] of [[left, r.body.left], [right, r.body.right]]) {
      heardOfSignIn(side.targetId, { ...said, count: r.body.isRead ? 1 : 0 });
      if (said.namespaces.length > 0) state.namespaces[side.targetId] = said.namespaces;
      why.push(...said.unread.map((words) => `${placeOf(side)}: ${words}`));
    }
    renderNamespaceList();
    if (r.body.skipped.length > 0) why.push(`${names(r.body.skipped, Infinity)} could be read on one side only, so nothing is said about those.`);
  }
  const isNew = isGood && r.body.isRead;
  compare.why = !isNew && compare.got ? [fromBefore(why)] : why;
  if (isNew) compare.got = r.body;
  compare.waits = '';
  renderTabs();
  if (tab === state.tab) { renderTree(); paintCompare(tab); }
}

/** Compare something else from now on. */
function goTo(tab, sides) {
  const { compare } = tab;
  Object.assign(compare, sides, { got: null, why: [] });
  renderTabs();
  // Another cluster has everything read again, and this with it.
  if (compare.left.targetId !== state.targetId) selectTarget(compare.left.targetId); else { renderTree(); readCompare(tab); }
}

/** A namespace was picked in the tree while this is in front. */
export const compareFrom = (targetId, namespace) => goTo(state.tab, { left: { targetId, namespace } });

/** Another cluster was picked, or this one can say more now: somebody was allowed in, or signed in. */
export async function readCompareAnew() {
  const { tab, targetId } = state, { compare } = tab;
  if (!compare || targetId === null) return;
  if (compare.left.targetId !== targetId) Object.assign(compare, { left: { ...compare.left, targetId }, got: null, why: [] });
  renderTabs();
  await readCompare(tab);
}

/* ------------------------------------------------------------------ on the screen */

/** What is left of it with these words: all of something that has them, and else its settings that do. */
function found({ got, filter }) {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean), fits = (...parts) => { const all = parts.join(' ').toLowerCase(); return words.every((word) => all.includes(word)); };
  const things = got.things.flatMap((thing) => {
    if (fits(thing.name, thing.kind)) return [thing];
    const settings = thing.settings.filter((s) => fits(thing.name, thing.kind, s.name, s.left, s.right));
    return settings.length > 0 ? [{ ...thing, settings }] : [];
  });
  return { things, same: got.same.filter((s) => fits(s.name, s.kind)) };
}

const flag = (name, value) => ({ name, value, enabled: true });
function nameCell(compare, { kind, name, on = 'both' }) {
  const cell = el('th', 'ofthing'), button = el('button', 'rowname', name);
  cell.scope = 'row';
  button.setAttribute('aria-haspopup', 'menu');
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(button, ['left', 'right'].filter((side) => on === 'both' || on === side).flatMap((side) => {
      const { targetId, namespace } = compare[side], act = (verb, ...flags) => () => runOnRow({ targetId }, { verb, kind: kind.toLowerCase(), name, namespace, flags });
      return [null, ['YAML in ' + placeOf(compare[side]), act('get', flag('-o', 'yaml'))], ['Edit in ' + placeOf(compare[side]), act('edit')]];
    }));
  });
  cell.append(button, el('span', 'kind', kind));
  return cell;
}

const across = (words, cls) => { const cell = el('td', cls, words); cell.colSpan = 2; return cell; };
const valueCell = (value, side) => (value === undefined ? el('td', 'none', 'not set') : el('td', value === 'not shown' ? side + ' none' : side, value));

function paintRows(compare) {
  const body = $('compareRows'), { things, same } = found(compare);
  clear(body);
  const row = (cls, ...cells) => { const tr = el('tr', cls); tr.append(...cells); body.append(tr); };
  for (const thing of things) {
    if (thing.on !== 'both') { row('thing', nameCell(compare, thing), ...['left', 'right'].map((side) => el('td', thing.on === side ? null : 'none', thing.on === side ? 'is here' : 'is not here'))); continue; }
    row('thing', nameCell(compare, thing), across(''));
    for (const { name, left, right } of thing.settings) {
      const head = el('th', 'ofsetting', name);
      head.scope = 'row';
      row(null, head, valueCell(left, 'left'), valueCell(right, 'right'));
    }
  }
  if (!compare.isOnly) for (const thing of same) row('thing', nameCell(compare, thing), across('the same', 'none'));
  return { things, same };
}

/** In one line, with the kind only for a name that is there more than once. */
function sayAlike(same) {
  const list = same.map(({ kind, name }) => (same.filter((s) => s.name === name).length > 1 ? `${name} (${kind})` : name));
  return 'The same on both: ' + names(list, NAMED);
}
const countOf = ({ things }) => things.reduce((n, { on, settings }) => n + (on === 'both' ? settings.length : 1), 0);

/** The tab in front, when it is one of these. */
export function paintCompare(tab) {
  if (tab !== state.tab || !tab.compare) return;
  const { compare } = tab, { left, right, got, why, waits, isOnly } = compare;
  const fill = (id, options, value, ask) => { const pick = $(id); clear(pick); if (!value) pick.append(new Option(ask, '')); pick.append(...options.map(([words, id]) => new Option(words, id))); pick.value = value; };
  const spaces = ({ targetId, namespace }) => [...new Set([...(state.namespaces[targetId] || state.targets.filter((t) => t.id === targetId).map((t) => t.namespace)), namespace])].filter(Boolean).map((name) => [name, name]);
  fill('compareOf', spaces(left), left.namespace, '');
  fill('besideOf', spaces(right), right.namespace, 'pick a namespace…');
  fill('besideOn', state.targets.map((t) => [targetName(t.id) + ' · ' + t.namespace, t.id]), right.targetId, 'pick a cluster…');

  const count = got ? countOf(got) : 0;
  $('besideRead').textContent = !got ? '' : (count === 0 ? 'the same' : count + (count === 1 ? ' difference' : ' differences')) + ', ' + wasRead(new Date(got.left.readAt));
  if ($('compareFilter').value !== compare.filter) $('compareFilter').value = compare.filter;
  $('compareOnly').setAttribute('aria-pressed', String(isOnly));
  $('compareSwap').disabled = !isPicked(right);
  $('compareCopy').disabled = !got;
  clear($('compareUnread'));
  for (const words of why) $('compareUnread').append(el('div', 'hint', words));
  $('compareUnread').hidden = why.length === 0;

  const { things, same } = got ? paintRows(compare) : { things: [], same: [] }, isEmpty = things.length === 0 && (isOnly || same.length === 0);
  $('compareLeft').textContent = placeOf(left);
  $('compareRight').textContent = isPicked(right) ? placeOf(right) : '';
  $('compareTable').hidden = isEmpty;
  $('compareNone').textContent = !got ? waits : !isEmpty ? '' : count > 0 || (compare.filter.trim() !== '' && same.length === 0) ? foundNothing('Nothing here', compare.filter.trim().split(/\s+/)) : 'No differences.';
  $('compareSame').hidden = !got || !isOnly || same.length === 0;
  $('compareSame').textContent = got ? sayAlike(same) : '';
  const isHidden = got && got.things.some(({ settings }) => settings.some((s) => s.left === s.right));
  $('compareHint').textContent = !got ? '' : "Secrets aren't compared, because the app doesn't read them." + (isHidden ? " Where both sides say the same, they do differ, in something that can be a password." : '');
}

/** What you see, for a ticket or a message. */
function asText({ compare }) {
  const { left, right, got, isOnly } = compare, { things, same } = found(compare), say = (value) => (value === undefined ? 'not set' : value);
  const lines = things.flatMap(({ kind, name, on, settings }) => (on === 'both' ? [`${kind} ${name}`, ...settings.map((s) => `- ${s.name}: ${say(s.left)} | ${say(s.right)}`)] : [`${kind} ${name} is only in ${placeOf(compare[on])}`]));
  const alike = same.length === 0 ? [] : isOnly ? [sayAlike(same)] : ['The same on both:', ...same.map(({ kind, name }) => `- ${kind} ${name}`)];
  return [`${placeOf(left)} beside ${placeOf(right)}, ${new Date(got.left.readAt).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' })}`, lines.join('\n'), alike.join('\n')].filter(Boolean).join('\n\n') + '\n';
}

refreshes($('compareRefresh'), () => readCompare(state.tab));
copies($('compareCopy'), () => asText(state.tab));
$('compareOf').addEventListener('change', (e) => goTo(state.tab, { left: { ...state.tab.compare.left, namespace: e.target.value } }));
$('besideOf').addEventListener('change', (e) => goTo(state.tab, { right: { ...state.tab.compare.right, namespace: e.target.value } }));
$('besideOn').addEventListener('change', (e) => goTo(state.tab, { right: { ...state.tab.compare.right, targetId: e.target.value } }));
$('compareSwap').addEventListener('click', () => { const { left, right } = state.tab.compare; goTo(state.tab, { left: right, right: left }); });
$('compareOnly').addEventListener('click', () => { const { compare } = state.tab; compare.isOnly = !compare.isOnly; paintCompare(state.tab); });
$('compareMap').addEventListener('click', (e) => {
  e.stopPropagation();
  const { left, right } = state.tab.compare;
  openMenu($('compareMap'), [left, right].filter(isPicked).map((side) => ['Map of ' + placeOf(side), () => openMap(side)]));
});
$('compareFilter').addEventListener('input', (e) => { state.tab.compare.filter = e.target.value; paintCompare(state.tab); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'f' || !(e.metaKey || e.ctrlKey) || !state.tab.compare || document.querySelector('dialog[open]')) return;
  e.preventDefault();
  $('compareFilter').select();
});
