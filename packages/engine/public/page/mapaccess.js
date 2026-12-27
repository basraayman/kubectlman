/*
  Access: who may talk to whom? A grid, because that many lines through each other say nothing. Who calls is
  at the left and who is called is at the top, and a box says whether that's allowed, and on which port.
  What stands out has a card, with what would help.
*/

import { copies, el } from './dom.js';
import { know, lines as wrap, link, shape, symbolOf, text, thing, widthOf } from './mapdraw.js';
import { names } from './mapindex.js';

const DIM = 'var(--dim)', FAINT = 'var(--faint)', BAD = 'var(--bad)', WARN = 'var(--warn)', REST = 'var(--map-rest)', MAY = 'var(--map-may-line)';
/** The room around it, how big a box is, and how much room the name of a group of rows takes. */
const EDGE = 24, WIDE = 88, HIGH = 36, TITLE = 24;
/** The room in a card and between two of them, how wide one is at least and at most, and how many are drawn. */
const PAD = 16, GAP = 16, CARD = 344, WIDEST = 470, MOST = 12;

/** How a box looks for each thing the rules can say. */
const LOOKS = {
  needed: { fill: 'var(--map-may-bg)', ink: 'var(--map-may)' },
  open: { stroke: MAY, line: 1.5, dash: '4 3', ink: DIM },
  blocked: { fill: 'var(--map-bad-bg)', stroke: BAD, line: 1.75, ink: BAD },
  shut: { stroke: 'var(--bg3)' },
};
/** A box without words. The legend has the same ones. */
export function boxFor(is, x, y, width, height) {
  const { fill = 'var(--bg0)', stroke, line = 1, dash } = LOOKS[is];
  return shape('rect', { x, y, width, height, rx: 5, fill, stroke, 'stroke-width': stroke && line, 'stroke-dasharray': dash });
}
/** What to pick it by. */
const WORDS = { needed: ['allowed and needed'], open: ['open for nothing'], blocked: ['a rule blocks it'], shut: [] };

/* ------------------------------------------------------------------ who, and which port */

/**
 * The rows and the columns in the order of the other views, so that somebody and itself are on a slant.
 * Whoever is somewhere else comes first when they call, and last when they are called.
 */
export function gridOf({ access }, order) {
  if (!access) return { columns: [], rows: [] };
  const inOrder = (ends, away) => ends.map((end, nr) => ({ end, nr, at: Math.min(...(end.of || [end.id]).map((id) => (order.includes(id) ? order.indexOf(id) : away))) })).sort((a, b) => a.at - b.at);
  const columns = inOrder(access.to, order.length);
  return { columns: columns.map((c) => c.end), rows: inOrder(access.from, -1).map(({ end, nr }) => ({ end, cells: columns.map((c) => access.cells[nr][c.nr]) })) };
}

/** Everybody that this one stands for, by name. */
const allIn = (index, { name, of }) => (of ? of.map((id) => index.thing(id).name) : [name]);

/** `8080`, `any`, `UDP 53` or `8000-8100`: the protocol only when it's another one. */
const short = (over) => over.replace(/^TCP /, '').replace(' to ', '-').replace(/ ?port$/, '');
/** All of them if there is room, and else the first and how many more there are. */
export function portsOf({ over }, room = Infinity) {
  const all = over.map(short), whole = all.join(', ');
  return all.length < 2 || widthOf(whole, { size: 12, weight: 600, mono: true }) <= room ? whole : `${all[0]} +${all.length - 1}`;
}

/** A name on as many lines as it takes, cut after a dash or a space, and no more than `most`. */
function linesFor(name, room, look, most) {
  const all = [];
  for (const part of name.split(/(?<=[- ])/)) {
    const longer = (all.at(-1) ?? '') + part;
    if (all.length > 0 && (all.length === most || widthOf(longer.trimEnd(), look) <= room)) all[all.length - 1] = longer; else all.push(part);
  }
  return all.map((line) => line.trimEnd());
}

/* ------------------------------------------------------------------ what stands out */

/** What to show of a fix: of a whole manifest only what it says, and not how every manifest starts. */
const linesOf = ({ name, where, yaml }) => [`# ${where}${name ? ', under spec' : ''}`, ...(name ? yaml.slice(yaml.indexOf('\nspec:\n') + 7).replace(/^ {2}/gm, '') : yaml).split('\n')];
/** What comes before that. */
export const leadOf = (fixes) => (fixes.length > 1 ? 'These two would let it through:' : 'This would let it through:');

/** What there is to say in a card, the worst first: `{ of, title, says, fixes, stroke, ink, sign, about, ends }`. */
function remarksIn(index, { rows, columns }, boxes, heads) {
  const all = [];
  for (const { is, words, ...look } of [{ is: 'blocked', words: 'is blocked', stroke: BAD, ink: BAD, sign: 'no' }, { is: 'open', words: 'is open for nothing', stroke: MAY, sign: 'look' }]) {
    rows.forEach(({ end, cells }, i) => cells.forEach((cell, j) => {
      if (cell?.is === is && cell.notes) all.push({ of: boxes[i][j].of, title: `${end.name} to ${columns[j].name} ${words}`, says: cell.says, fixes: cell.fix || [], ...look });
    }));
  }
  const bare = columns.filter((end) => end.notes), who = bare.flatMap((end) => allIn(index, end));
  if (bare.length > 0) {
    all.push({
      of: bare.map((end) => ({ from: '', to: 'to ' + end.id })), title: `No rule guards ${who.length === 1 ? who[0] : who.length + ' of them'}`, sign: 'look', stroke: 'var(--map-edge)', fixes: [],
      says: who.length === 1 ? bare[0].says : `No rule says who may get to ${names(who)}, so everything in the cluster may.`,
      about: { who, is: ['no rule guards it'] }, ends: bare.map((end) => heads[columns.indexOf(end)]),
    });
  }
  return all;
}

/** One of those, `wide` across, and how high that is. `open` is there when somebody can press a button in it. */
function card({ of, title, says, fixes, stroke, ink = 'var(--text)', sign, about, ends }, wide, open) {
  const room = wide - 2 * PAD, body = { size: 12.5 }, kids = [symbolOf(sign, PAD, 16, { stroke: ink === BAD ? BAD : WARN })];
  let y = 10;
  for (const line of wrap(title, room - 22, { size: 14, weight: 600 })) kids.push(text(PAD + 22, y += 18, line, { size: 14, bold: true, fill: ink, max: room - 22 }));
  y += 6;
  const say = (words, look) => { for (const line of wrap(words, room, body)) kids.push(text(PAD, y += 18, line, { ...body, ...look })); };
  say(says, { fill: DIM });
  if (fixes.length > 0) { y += 8; say(leadOf(fixes), { bold: true }); }
  for (const fix of fixes) {
    const all = linesOf(fix), high = all.length * 16 + 14, step = widthOf(' ', { mono: true });
    kids.push(shape('rect', { x: PAD, y: y + 10, width: room, height: high, rx: 6, fill: 'var(--bg1)' }),
      all.map((line, i) => text(PAD + 12 + step * line.search(/\S/), y + 29 + i * 16, line.trim(), { mono: true, fill: i === 0 ? FAINT : undefined, max: room - 24 })));
    y += 10 + high;
    if (!open) continue;
    const box = el('div', 'mapacts'), copy = el('button', 'ghost', 'Copy'), show = el('button', 'ghost', fix.rule ? 'Open ' + fix.rule.split('/')[1] : 'Open it as a new manifest');
    copies(copy, () => fix.yaml);
    show.addEventListener('click', () => open(fix));
    box.append(copy, show);
    kids.push(shape('foreignObject', { x: PAD, y: y + 8, width: room, height: 32 }, box));
    y += 40;
  }
  const high = y + 16;
  const node = know(link(of, says, shape('rect', { width: wide, height: high, rx: 10, fill: 'var(--bg0)', stroke }), kids), { about, ends, card: { title, says, fixes } });
  node.classList.add('card');
  return { node, high };
}

/** Beside the grid or below it, in as many columns as make all of it the easiest to read in a window. The grid ends at `right` and `bottom`. */
function placeCards(cards, wide, right, bottom) {
  const stackAt = (n, x0, y0) => {
    const ends = Array(n).fill(y0), at = cards.map(({ high }) => { const c = ends.indexOf(Math.min(...ends)), y = ends[c]; ends[c] += high + GAP; return [x0 + c * (wide + GAP), y]; });
    const low = Math.max(...ends) - GAP;
    return { at, low, width: Math.max(right, x0 + n * (wide + GAP) - GAP), height: Math.max(bottom, low) };
  };
  const ways = Array.from({ length: Math.min(4, cards.length) }, (_, i) => i + 1).flatMap((n) => [stackAt(n, right + 32, EDGE), stackAt(n, EDGE, bottom + 28)]);
  const sizeOf = ({ width, height }) => Math.min(1000 / width, 560 / height);
  return ways.reduce((best, one) => (sizeOf(one) > sizeOf(best) ? one : best), ways[0]);
}

/* ------------------------------------------------------------------ all of it */

/** The drawing. With `open` there are buttons in it, to open a rule or make one. In a file there are none. */
export function drawAccess(index, order, open = undefined) {
  const grid = gridOf(index, order), { rows, columns } = grid, { left } = index.access || {};
  if (rows.length === 0) return shape('svg', { viewBox: '0 0 1 1', width: 1, height: 1 });
  const nameLook = { size: 12.5, weight: 600, mono: true }, headLook = { size: 11.5, weight: 600, mono: true };
  const side = Math.ceil(Math.min(320, Math.max(130, ...rows.map(({ end }) => 46 + (end.of ? 150 : Math.max(widthOf(end.name, nameLook), widthOf(end.more || '', { size: 11 })))))));
  const over = columns.map((end) => linesFor(end.name, WIDE - 4, headLook, 3)), most = Math.max(...over.map((all) => all.length));
  const x0 = EDGE + side + 8, top = EDGE + 38 + most * 13, colourOf = (end) => index.colourOf(end.id);

  // From here to there: the way you read it.
  const words = [text(EDGE + 6, top - 14, 'from', { bold: true, fill: DIM }), text(x0 + 4, EDGE + 10, 'to', { bold: true, fill: DIM }),
    shape('path', { d: `M${EDGE + 42} ${top - 18}H${x0 - 34}q12 0 12 -12V${EDGE + 18}q0 -12 12 -12h2`, fill: 'none', stroke: REST, 'stroke-width': 1.5 }), shape('path', { d: `M${x0} ${EDGE + 6}l-8 -4.5v9z`, fill: REST })];

  const tops = [];
  let y = top;
  rows.forEach(({ end }, i) => {
    const groupOf = (one) => (one.id === 'Outside' ? '' : one.id.startsWith('Space/') ? 'Other namespaces' : index.namespace || 'What runs'), title = groupOf(end);
    if (title !== '' && (i === 0 || groupOf(rows[i - 1].end) !== title)) { words.push(text(EDGE + 6, y + 17, title, { size: 11, fill: FAINT })); y += TITLE; }
    tops.push(y);
    y += HIGH;
  });

  const froms = rows.map(({ end }, i) => {
    const at = tops[i], room = side - 46, lines = end.of ? linesFor(end.name, room, headLook, 2) : [end.name], small = end.more, mid = at + HIGH / 2;
    return know(thing(end.id, end.says, shape('rect', { x: EDGE, y: at + 2, width: side, height: HIGH - 4, rx: 5, fill: 'transparent' }), shape('rect', { x: EDGE + 6, y: at + 7, width: 4, height: HIGH - 14, rx: 2, fill: colourOf(end) }),
      symbolOf(index.thing(end.id).kind, EDGE + 19, mid - 7), lines.map((line, nr) => text(EDGE + 40, mid + 4.5 + (nr - (lines.length - 1) / 2) * 14 - (small ? 7 : 0), line, { size: end.of ? 11.5 : 12.5, bold: true, mono: true, max: room })),
      small && text(EDGE + 40, mid + 12, small, { size: 11, fill: FAINT, max: room })), { as: 'from', about: { who: allIn(index, end) } });
  });
  const tos = columns.map((end, j) => {
    const x = x0 + j * WIDE, all = over[j];
    return know(thing(end.id, end.says, shape('rect', { x: x + 2, y: top - 26 - (most - 1) * 13, width: WIDE - 4, height: 20 + (most - 1) * 13, rx: 5, fill: 'transparent' }),
      all.map((line, nr) => text(x + WIDE / 2, top - 16 - (all.length - 1 - nr) * 13, line, { size: 11.5, bold: true, mono: true, middle: true, max: WIDE - 2 })), shape('rect', { x: x + 4, y: top - 9, width: WIDE - 8, height: 4, rx: 2, fill: colourOf(end) })),
    { id: 'to ' + end.id, as: 'to', notes: end.notes, about: { who: allIn(index, end), is: end.notes && ['no rule guards it'] } });
  });

  const boxes = rows.map(({ end, cells }, i) => cells.map((cell, j) => {
    const to = columns[j], [x, at] = [x0 + j * WIDE, tops[i]], [w, h] = [WIDE - 4, HIGH - 4];
    // There is nothing to say about somebody and itself, or about two that are both somewhere else.
    if (!cell) return { node: end.id === to.id && shape('rect', { x: x + 2, y: at + 2, width: w, height: h, rx: 5, fill: 'var(--bg1)' }) };
    const { ink } = LOOKS[cell.is], isBlocked = cell.is === 'blocked', ports = portsOf(cell, w - (isBlocked ? 26 : 8)), of = [{ from: end.id, to: 'to ' + to.id }];
    const node = know(link(of, cell.says, open && shape('path', { class: 'cross', d: `M${EDGE + side} ${at + 2}H${x + 2}v${h}H${EDGE + side}z M${x + 2} ${top - 4}h${w}V${at + 2}h${-w}z` }), boxFor(cell.is, x + 2, at + 2, w, h),
      isBlocked && symbolOf('no', x + 8, at + HIGH / 2 - 6, { stroke: BAD, size: 12 }), ports !== '' && text(x + WIDE / 2 + (isBlocked ? 7 : 0), at + HIGH / 2 + 4, ports, { bold: cell.is !== 'open', mono: true, fill: ink, middle: true, max: w - 6 })),
    { look: 'box ' + cell.is, notes: cell.notes, about: { who: [...allIn(index, end), ...allIn(index, to)], over: cell.over, is: WORDS[cell.is] }, ends: cell.is === 'shut' ? [froms[i], tos[j]] : undefined });
    node.dataset.to = to.id;
    node.classList.add('cell');
    return { node, of };
  }));

  const right = x0 + columns.length * WIDE;
  if (left) {
    const more = [[left.from, 'at the left'], [left.to, 'at the top']].filter(([n]) => n > 0).map(([n, where], i) => `${n} more ${i > 0 ? '' : n === 1 ? 'belongs ' : 'belong '}${where}`);
    words.push(text(EDGE + 6, y + 20, `This is too much to draw: ${more.join(', and ')}.`, { fill: DIM }));
    y += 26;
  }
  let width = right, height = y;
  const all = remarksIn(index, grid, boxes, tos), some = all.slice(0, MOST), drawn = [];
  if (some.length > 0) {
    const wide = Math.ceil(Math.min(WIDEST, Math.max(CARD, ...some.flatMap((one) => one.fixes.flatMap(linesOf)).map((line) => widthOf(line, { mono: true }) + 2 * PAD + 26))));
    const cards = some.map((one) => card(one, wide, open)), place = placeCards(cards, wide, right, y);
    cards.forEach(({ node }, i) => { node.setAttribute('transform', `translate(${place.at[i].join(' ')})`); drawn.push(node); });
    ({ width, height } = place);
    if (all.length > MOST) {
      words.push(text(place.at[0][0], place.low + 22, `And ${all.length - MOST} more like these. Point at a box to see why.`, { fill: DIM }));
      height = Math.max(height, place.low + 28);
    }
  }
  [width, height] = [width + EDGE, height + EDGE].map(Math.ceil);
  // What is about nobody in particular fades along when somebody picks one.
  const [cells, others] = [boxes.flat().filter((b) => b.of), boxes.flat().filter((b) => !b.of)].map((all) => all.map((b) => b.node));
  return shape('svg', { viewBox: `0 0 ${width} ${height}`, width, height }, shape('g', { class: 'aside' }, words, others), froms, cells, tos, drawn);
}
