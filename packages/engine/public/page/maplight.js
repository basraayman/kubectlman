/*
  What is lit in a drawing, and what the row above it says: what you point at, what you picked to stay
  lit, or else what stands out.

  Something you point at keeps the lines from and to it, and what those lead to. The rest fades. What you
  pick works the same way and stays until you clear it: within a group any of your choices will do, and
  something has to fit every group you picked from.
*/

import { $, clear, el } from './dom.js';
import { factsOf, homesIn, symbolFor } from './mapdraw.js';
import { groupBy } from './maplayout.js';
import { KIND_WORDS } from './mapparts.js';
import { whereOf } from './mapplacement.js';
import { isDragged, reveal } from './mapstage.js';

const PIECES = '[data-id], [data-from]';
const GROUPS = { who: 'What runs', where: 'Where', kind: 'Kind', over: 'Protocol and port', is: 'What stands out' };
/** What to say when the same thing is the matter with this many. */
const MANY = {
  'finds no pods': (n) => n + ' Services find no pods',
  'a rule blocks it': (n) => n + " can't reach what they need",
  "isn't there": (n) => n + " things they need aren't there",
  "a port isn't there": (n) => n + " ports aren't there",
  "a pod isn't ready": (n) => 'pods of ' + n + " aren't ready",
  'no address': (n) => n + ' have no address yet',
  'no Service finds it': (n) => 'no Service finds ' + n + ' of them',
  'used by several': (n) => n + ' are used by several',
  'shares a list of addresses': (n) => n + " lists don't say who calls whom",
  'nothing uses it': (n) => 'nothing uses ' + n + ' of them',
  'is for nobody': (n) => n + ' are for nobody here',
  'open for nothing': (n) => n + ' are open for nothing',
  'no rule guards it': (n) => 'no rule guards ' + n + ' of them',
  'a pod waits': (n) => n + ' of them wait for a node',
  'a node has trouble': (n) => n + ' nodes have trouble',
  'a node takes no new pods': (n) => n + ' nodes take no new pods',
  'rather elsewhere': (n) => n + ' of them would rather be elsewhere',
  'all on one node': (n) => n + ' of them are all on one node',
};

/** Good to know, and nothing to do anything about. */
const TOLD = ['used by several', 'shares a list of addresses'];

/**
 * What somebody picked to stay lit, by group, and whether that goes for everything on its way too. With `only` it is
 * about some of the things and what belongs to those: their `ids`, in a few `words` which they are, and which
 * of them it `lost`, because they aren't on the map.
 */
export const newLight = () => ({ who: new Set(), where: new Set(), kind: new Set(), over: new Set(), is: new Set(), only: null, isWhole: false, isOpen: false });

/* ------------------------------------------------------------------ which pieces belong together */

/** What there is to pick from in a drawing, `[group, choices]`, in the order somebody would look for it. */
function choicesIn({ svg, map, view }) {
  const there = { who: new Set(), where: new Set(), kind: new Set(), over: new Set(), is: new Set() }, nodes = map.index.placement?.nodes || [];
  for (const piece of svg.querySelectorAll(PIECES)) {
    const { about = {} } = factsOf(piece);
    for (const group of view.picks) for (const choice of about[group] || []) there[group].add(choice);
  }
  const port = (words) => Number((/\d+$/.exec(words) || ['0'])[0]);
  const all = {
    who: [...map.order.map((id) => map.index.thing(id).name), ...there.who], kind: Object.values(KIND_WORDS), is: view.stands,
    where: [...nodes.flatMap((n) => whereOf(n).slice(0, -1)), ...nodes.map((n) => n.name)],
    over: [...there.over].sort((a, b) => port(a) - port(b) || a.localeCompare(b)),
  };
  return view.picks.map((group) => [group, [...new Set(all[group])].filter((choice) => there[group].has(choice))]).filter(([, list]) => list.length > 0);
}

/** The ones that are picked, as far as they mean something here. */
const pickedIn = (sheet) => choicesIn(sheet).map(([group, list]) => [group, list.filter((choice) => sheet.map.light[group].has(choice))]).filter(([, list]) => list.length > 0);

/** The pieces that fit all of these. */
function fitting({ svg, map, view }, picked, isWhole = view.isFlow && map.light.isWhole) {
  const { only } = map.light, fits = ({ about }) => Boolean(about) && picked.every(([group, list]) => (about[group] || []).some((choice) => list.includes(choice)));
  const all = [...svg.querySelectorAll(PIECES)], from = only ? [...new Set(all.filter((piece) => only.ids.has(piece.dataset.id)).flatMap((piece) => [...withItsLines(svg, piece)]))] : all;
  const lit = new Set(picked.length === 0 ? from : from.filter((piece) => fits(factsOf(piece))));
  if (isWhole) follow(svg, lit);
  return lit;
}

/** Add every line on the way to these, from where it comes in, and on the way from them, to where it ends. */
function follow(svg, lit) {
  const homes = homesIn(svg), wires = [...svg.children].filter((top) => top.dataset.from);
  const start = [...lit].map(factsOf);
  for (const [near, far] of [['to', 'from'], ['from', 'to']]) {
    const next = start.map(({ id, of }) => homes.get(id || of[0][far])), seen = new Set();
    while (next.length > 0) {
      const place = next.pop();
      if (seen.has(place)) continue;
      seen.add(place);
      for (const wire of wires) { const [line] = factsOf(wire).of; if (homes.get(line[near]) === place) { lit.add(wire); next.push(homes.get(line[far])); } }
    }
  }
}

/** This piece with everything in it, and the lines from and to that. */
function withItsLines(svg, piece) {
  const lit = new Set([piece, ...piece.querySelectorAll(PIECES)]), mine = factsOf(piece);
  const ids = new Set([...lit].map((part) => factsOf(part).id));
  for (const line of svg.querySelectorAll('[data-from]')) {
    const { of } = factsOf(line);
    if (mine.id ? of.some((l) => ids.has(l.from) || ids.has(l.to)) : of === mine.of) lit.add(line);
  }
  // One that goes to a Service goes along with the line from there.
  for (const line of [...lit]) { const { along } = factsOf(line); if (along) lit.add(along); }
  for (const end of mine.ends || []) lit.add(end);
  return lit;
}

/** Every piece that has nothing to do with these: they aren't one of them, or in or around one, or at the end of a line. */
function restOf(svg, lit) {
  const ids = new Set(), lines = new Set();
  for (const { id, of, ends } of [...lit].map(factsOf)) if (id) ids.add(id); else { lines.add(of); if (!ends) for (const l of of) ids.add(l.from).add(l.to); }
  const isLit = (piece) => { const { id, of } = factsOf(piece); return lit.has(piece) || (id ? ids.has(id) : lines.has(of)); };
  return [...svg.querySelectorAll(PIECES)].filter((piece) => {
    if (isLit(piece) || [...piece.querySelectorAll(PIECES)].some(isLit)) return false;
    // A part with nothing of its own to pick it by goes along with what it's a part of.
    const whole = piece.parentNode.closest('[data-id]'), { id, about } = factsOf(piece);
    return !(id && whole && !about && isLit(whole));
  });
}

/** What fades in this drawing for what is picked, or null when nothing is. For an exported picture too. */
export function fadedIn(sheet) {
  const picked = pickedIn(sheet), lit = (picked.length > 0 || sheet.map.light.only) && fitting(sheet, picked);
  return lit && lit.size > 0 ? restOf(sheet.svg, lit) : null;
}

/* ------------------------------------------------------------------ on screen */

/**
 * The drawing on screen: `{ svg, map, view, says, open, at }`. `says` is what the row says when there is nothing
 * else, instead of what stands out, `open` puts a thing in the middle, and `at` is the one to start at with the
 * keyboard, instead of the first.
 */
let sheet = null;
/** What fades for what is picked, and the piece you point at. */
let faded = null, over = null;
/** Where the pointer is, and where it was when what is under it changed by itself. Then it only counts again once it moves. */
let last = { x: 0, y: 0 }, still = null, leaving;

/** The row above the drawing. While you point at something it stays as high as it was, or the drawing would move. */
function say(isPointing, ...what) {
  const row = $('mapSaid');
  row.style.minHeight = isPointing ? row.offsetHeight + 'px' : '';
  row.classList.toggle('pointing', isPointing);
  row.replaceChildren(...what);
}

function paint(lit) {
  for (const piece of sheet.svg.querySelectorAll('.back, .hot, .peek')) piece.classList.remove('back', 'hot', 'peek');
  for (const piece of lit || []) piece.classList.add('back');
}

/** Light what belongs to this piece. With something picked that stays as it is, and this only comes forward. */
function point(piece, isSaid = true) {
  clearTimeout(leaving);
  over = piece;
  if (!piece) { paint(faded); rest(); return; }
  const mine = factsOf(piece).isAll ? new Set(sheet.svg.querySelectorAll(PIECES)) : withItsLines(sheet.svg, piece);
  paint(faded || restOf(sheet.svg, mine));
  if (faded) {
    for (let part = piece; part; part = part.parentNode.closest(PIECES)) part.classList.add('peek');
    for (const part of piece.querySelectorAll(PIECES)) part.classList.add('peek');
  }
  piece.classList.add('hot');
  for (const part of mine) if (part.dataset.from && !part.classList.contains('back')) part.classList.add('hot');
  if (isSaid) say(true, el('span', null, factsOf(piece).says));
}
/** From one piece to the next there is always a bit of nothing. */
const leave = () => { clearTimeout(leaving); over = null; leaving = setTimeout(() => { if (sheet) point(null); }, 140); };

const dot = (name) => {
  const { index, order } = sheet.map, n = el('i', 'mapdot');
  n.style.background = index.colourOf(order.find((id) => index.thing(id).name === name));
  return n;
};
const button = (cls, words, run) => { const b = el('button', cls, words); b.addEventListener('click', run); return b; };

/** What the row says while you point at nothing. */
function rest() {
  const picked = pickedIn(sheet), { light, index } = sheet.map;
  if (sheet.says !== undefined) { say(false, el('span', null, sheet.says)); return; }
  if (picked.length > 0 || light.only) {
    const chipOf = (what, drop, ...first) => {
      const chip = button('mapnote picked', '', () => { drop(); relight(); });
      chip.title = 'Take this out of the highlight';
      chip.append(...first, what, el('span', 'mapx', '×'));
      return chip;
    };
    const chips = picked.flatMap(([group, list]) => list.map((choice) => chipOf(choice, () => light[group].delete(choice), ...(group === 'who' ? [dot(choice)] : []))));
    say(false, ...(light.only ? [chipOf(light.only.words, () => { light.only = null; })] : []), ...chips, ...(sheet.view.isFlow && light.isWhole ? [el('span', 'maplabel', 'with everything on its way')] : []),
      ...(light.only?.lost ? [el('span', 'maplabel', light.only.lost)] : []),
      ...(faded || light.only?.ids.size === 0 ? [] : [el('span', 'maplabel', picked.length > 0 ? 'Nothing in this drawing is all of that.' : "That isn't in this drawing.")]), button('maplink', 'Clear', clearLight));
    return;
  }
  // Only what is in this drawing: another one can say the same thing in a better way.
  const pieces = [...sheet.svg.querySelectorAll(PIECES)], first = (is) => pieces.find((piece) => is(factsOf(piece)));
  const place = ({ id }) => first((f) => f.notes?.includes(id)) ?? first((f) => f.id === id || f.of?.some((l) => l.from + '>' + l.to === id));
  const notes = index.notes.filter((note) => sheet.view.stands.includes(note.is) && place(note));
  const alike = notes.length > 4 ? [...groupBy(notes, (note) => note.is).values()] : notes.map((note) => [note]);
  say(false, el('span', 'maplabel', notes.length > 0 ? 'What stands out' : 'Nothing stands out. Point at something to see what belongs to it.'), ...alike.map((same) => {
    const [note] = same, isOne = same.length === 1, isTold = TOLD.includes(note.is), kinds = new Set(same.map(({ id }) => index.thing(id)?.kind));
    const chip = button('mapnote' + (note.bad ? ' bad' : isTold ? '' : ' warn'), '', () => {
      if (isOne) sheet.open(note.id.split('>')[0]); else { light.is = new Set([note.is]); relight(); }
    });
    chip.append(symbolFor(note.bad ? 'no' : !isTold ? 'look' : kinds.size === 1 ? [...kinds][0] : 'Several'), isOne ? note.words : MANY[note.is](same.length));
    // The row stays as it is, or the chip would be gone from under the pointer.
    let isShown = false;
    const show = () => { if (isShown) return; isShown = true; if (isOne) point(place(note), false); else paint(restOf(sheet.svg, new Set(same.map(place)))); };
    chip.addEventListener('pointermove', () => { if (!still) show(); });
    chip.addEventListener('focus', show);
    for (const end of ['pointerleave', 'blur']) chip.addEventListener(end, () => { isShown = false; paint(faded); });
    return chip;
  }));
}

/** Everything there is to pick, beside the drawing. What would leave nothing lit together with the rest can't be picked. */
function paintPanel() {
  const { light } = sheet.map, box = $('mapPick'), groups = choicesIn(sheet), picked = pickedIn(sheet), kept = box.scrollTop;
  $('mapLight').hidden = groups.length === 0;
  $('mapLight').setAttribute('aria-expanded', String(light.isOpen));
  box.hidden = !light.isOpen || groups.length === 0;
  const held = box.contains(document.activeElement) ? document.activeElement.getAttribute('data-choice') : null;
  clear(box);
  if (box.hidden) return;
  for (const [group, list] of groups) {
    const part = el('section'), chips = el('div', 'mapopts'), others = picked.filter(([one]) => one !== group);
    for (const choice of list) {
      const is = light[group].has(choice), b = button('mapopt', '', () => { if (!light[group].delete(choice)) light[group].add(choice); relight(); });
      if (group === 'who') b.append(dot(choice));
      b.append(choice);
      b.dataset.choice = group + ' ' + choice;
      b.setAttribute('aria-pressed', String(is));
      b.disabled = !is && (others.length > 0 || light.only !== null) && fitting(sheet, [...others, [group, [choice]]], false).size === 0;
      if (b.disabled) b.title = 'Nothing here is both this and what you picked in another group.';
      chips.append(b);
    }
    part.append(el('h4', null, sheet.view.groups?.[group] ?? GROUPS[group]), chips);
    box.append(part);
  }
  if (sheet.view.isFlow) {
    const label = el('label', 'mapwhole'), tick = el('input'), words = el('span');
    tick.type = 'checkbox';
    tick.checked = light.isWhole;
    tick.dataset.choice = 'whole';
    tick.addEventListener('change', () => { light.isWhole = tick.checked; relight(); });
    words.append(el('b', null, 'With everything on its way'), el('small', null, 'All the way from outside to where it ends.'));
    label.append(tick, words);
    box.append(label);
  }
  const done = el('div', 'mapdone'), none = button('ghost', 'Clear', clearLight);
  none.disabled = picked.length === 0 && !light.only;
  done.append(none, button('ghost', 'Done', () => { light.isOpen = false; relight(); $('mapLight').focus(); }));
  box.append(done);
  box.scrollTop = kept;
  if (held !== null) box.querySelector(`[data-choice="${CSS.escape(held)}"]`)?.focus();
}

function clearLight() {
  for (const group of Object.keys(GROUPS)) sheet.map.light[group].clear();
  sheet.map.light.only = null;
  relight();
}

/** After something was picked or cleared. */
function relight() {
  still = last;
  faded = fadedIn(sheet);
  paintPanel();
  point(null);
}

/** Light this drawing, now that it's on screen. Null for none. */
export function lightUp(next) {
  sheet = next;
  clearTimeout(leaving);
  over = null;
  $('mapSaid').parentNode.hidden = !sheet;
  if (!sheet) { $('mapPick').hidden = true; return; }
  const things = [...sheet.svg.querySelectorAll('[data-id]')], first = things.find((t) => t.dataset.id === sheet.at) ?? things[0];
  for (const thing of things) {
    const { kind, name } = sheet.map.index.thing(thing.dataset.id), { as } = factsOf(thing);
    thing.setAttribute('role', thing.querySelector('[data-id]') ? 'group' : 'button');
    thing.setAttribute('aria-label', (as ? as + ' ' : '') + (kind === name || kind === 'Outside' ? name : kind + ' ' + name));
    thing.setAttribute('tabindex', thing === first ? '0' : '-1');
  }
  relight();
}

$('mapLight').addEventListener('click', () => { sheet.map.light.isOpen = !sheet.map.light.isOpen; relight(); });

const paper = $('mapPaper');
// Before anything under it hears of it.
window.addEventListener('pointermove', ({ clientX: x, clientY: y }) => {
  last = { x, y };
  if (still && Math.hypot(x - still.x, y - still.y) >= 6) still = null;
}, true);
paper.addEventListener('pointermove', (e) => {
  if (!sheet || still || isDragged()) return;
  const piece = e.target.closest(PIECES);
  if (piece === over) return;
  if (piece) point(piece); else leave();
});
$('mapStage').addEventListener('pointerleave', () => { if (over) leave(); });
paper.addEventListener('click', (e) => {
  const piece = !isDragged() && e.target.closest('[data-open], [data-id]');
  if (piece) sheet.open(piece.dataset.open || piece.dataset.id);
});

// With the keyboard the drawing is one stop, and the arrows go through what is in it.
paper.addEventListener('focusin', (e) => { if (e.target.matches(':focus-visible')) { point(e.target.closest(PIECES)); reveal(e.target); } });
paper.addEventListener('focusout', () => { if (over) leave(); });
paper.addEventListener('keydown', (e) => {
  const things = [...paper.querySelectorAll('[data-id]')], nr = things.indexOf(document.activeElement);
  if (nr === -1 || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sheet.open(things[nr].dataset.id); return; }
  const next = { ArrowDown: nr + 1, ArrowRight: nr + 1, ArrowUp: nr - 1, ArrowLeft: nr - 1, Home: 0, End: things.length - 1 }[e.key];
  if (next === undefined) return;
  e.preventDefault();
  if (!things[next]) return;
  things[nr].setAttribute('tabindex', '-1');
  things[next].setAttribute('tabindex', '0');
  things[next].focus({ preventScroll: true });
});
