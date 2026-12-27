/*
  Placement: where does it run, and why not there? Every node is a box in its zone, with a tile for each thing
  that runs on it. What waits for a node has an arrow to every one that doesn't take it, with what that node has
  against it. The rules for where are below.
*/

import { box, curve, DASH, know, lines as wrap, link, shape, symbolOf, text, thing, widthOf, wire } from './mapdraw.js';
import { groupBy } from './maplayout.js';
import { squares } from './maptraffic.js';

const DIM = 'var(--dim)', FAINT = 'var(--faint)', BAD = 'var(--bad)', WARN = 'var(--warn)', GOOD = 'var(--ok)', SOFT = 'var(--bg1)';
/** The room around it, in a zone, in a node, and between two boxes. */
const EDGE = 16, PAD = 14, INNER = 14, GAP = 14;
/** How high the name of a zone is, a tile, the room between two of those, what stands under two that go together, and a line of small words. */
const TITLE = 28, TILE = 36, BETWEEN = 8, BOND = 20, LINE = 20;
/** How wide a tile may get for a name, and a node at least: also for a long name of its own, or when an arrow with words on it goes there. */
const LEAST = 122, MOST = 262, NODE = 280, AIMED = 410;
/** What waits, the room above and below that for the arrows, and how wide it is at least with the words beside it. */
const WAIT = 46, TURN = 30, SHEET = 900;
/** With more nodes than `ALL` those with nothing on them are left out, and there are never more than `SOME`. */
const ALL = 12, SOME = 24;
/** How many that wait have their reasons beside them, and how many of those a node has room for. */
const TOLD = 4;
/** How wide "CPU ▇▇ 78%" and the same for the memory are when they stand on the line of the name. */
const FULL = [114, 134], INLINE = FULL[0] + 12 + FULL[1];
const NAME = { size: 13.5, bold: true, weight: 600, mono: true }, SMALL = { size: 11 }, REASON = { size: 11.5 }, WHO = { ...REASON, bold: true, weight: 600 };

/** Where a node is, in the words to pick it by. */
export const whereOf = ({ zone, name }) => (zone ? ['zone ' + zone, name] : [name]);

/** Why something waits and what would help, in one text. */
export const whyOf = ({ says, help }) => says + (help ? ' What would help: ' + help.replace(/^[A-Z](?=[a-z ])/, (c) => c.toLowerCase()) : '');

/** Slanted lines all over a box, for a node that isn't for everybody. */
export function stripes(x, y, wide, high, step = 13) {
  let d = '';
  for (let at = step; at < wide + high; at += step) d += `M${x + Math.min(at, wide)} ${y + Math.max(0, at - wide)}L${x + Math.max(0, at - high)} ${y + Math.min(at, high)}`;
  return shape('path', { d, stroke: SOFT, 'stroke-width': step * 0.35, fill: 'none', 'data-look': 'only' });
}
/** How much of something is asked for, as a bar. */
export const share = (x, y, wide, part, high = 9) => shape('g', { 'data-look': 'share' },
  shape('rect', { x, y, width: wide, height: high, rx: high / 2, fill: 'var(--bg2)' }), shape('rect', { x, y, width: wide * Math.min(1, part), height: high, rx: high / 2, fill: DIM }));
/** Whether a rule holds. */
const MARKS = { kept: ['yes', GOOD], rather: ['look', WARN], broken: ['no', BAD] };
export function markOf(look, x, y) {
  const [sign, stroke] = MARKS[look];
  return shape('g', { 'data-look': look }, look === 'rather' ? symbolOf(sign, x, y, { stroke }) : [shape('circle', { cx: x + 7, cy: y + 7, r: 6.2, fill: 'var(--bg0)', stroke, 'stroke-width': 1.3 }), symbolOf(sign, x + 3, y + 3, { stroke, size: 8 })]);
}

/* ------------------------------------------------------------------ what goes where */

/** The nodes to draw, how many more have nothing on them, and how many more are too much. */
function nodesIn({ nodes }) {
  if (nodes.length <= ALL) return { some: nodes, empty: 0, left: 0 };
  const used = nodes.filter((n) => n.on.length > 0), countOf = (n) => n.on.reduce((sum, one) => sum + one.pods.length, 0);
  const most = used.length === 0 ? nodes.slice(0, ALL) : [...used].sort((a, b) => countOf(b) - countOf(a)).slice(0, SOME);
  return { some: nodes.filter((n) => most.includes(n)), empty: nodes.length - Math.max(used.length, most.length), left: Math.max(0, used.length - most.length) };
}

/** The rule that two of them go on one node, whichever of the two has it. */
function bondOf(runs, a, b) {
  for (const [who, whom] of [[a, b], [b, a]]) {
    const near = runs.get(who)?.near?.find((n) => n.id === whom);
    if (near) return { who, whom, isMust: Boolean(near.isMust) };
  }
  return undefined;
}

/** What runs on a node, in the order of the other views, and with those that go together next to each other. */
function tilesOn(node, order, runs) {
  const byId = new Map(node.on.map((one) => [one.id, one])), all = order.filter((id) => byId.has(id)).map((id) => byId.get(id)), placed = new Set();
  const put = (one) => {
    if (placed.has(one)) return;
    placed.add(one);
    for (const other of all) if (bondOf(runs, one.id, other.id)) put(other);
  };
  all.forEach(put);
  return [...placed];
}

/** Those in rows of so many. Two that go together aren't in different ones when there is room for that. */
function rowsOf(tiles, across, runs) {
  const rows = [];
  tiles.forEach((tile, i) => {
    const row = rows.at(-1), [before, next] = [tiles[i - 1], tiles[i + 1]], isWith = (other) => Boolean(other && bondOf(runs, tile.id, other.id));
    if (!row || row.length === across || (row.length === across - 1 && isWith(next) && !isWith(before))) rows.push([tile]); else row.push(tile);
  });
  return rows.map((row) => ({ row, high: TILE + (row.some((tile, i) => i > 0 && bondOf(runs, row[i - 1].id, tile.id)) ? BOND : 0) }));
}

/** The nodes in rows of at most so many. A zone that fits beside the one before it stands there. */
function bandsIn(zones, most) {
  const rows = [];
  for (const [zone, nodes] of zones) {
    for (let i = 0; i < nodes.length; i += most) {
      const band = { zone, nodes: nodes.slice(i, i + most) }, last = rows.at(-1), taken = last?.reduce((n, b) => n + b.nodes.length, 0);
      if (last && taken + band.nodes.length <= most) last.push(band); else rows.push([band]);
    }
  }
  return rows;
}

const isKnown = (node) => node.cpu !== undefined || node.memory !== undefined;
const tagOf = (node) => node.off ?? node.only;
/** How high the top of a node is. What doesn't fit on the line with the name stands under that. */
const topOf = (node, isInLine) => (isKnown(node) && (!isInLine || tagOf(node)) ? 62 : 40);
const sum = (all, of) => all.reduce((n, one) => n + of(one), 0);
/** A number of things, with so much between them. */
const row = (n, wide, between) => n * (wide + between) - between;

/* ------------------------------------------------------------------ all of it */

/** The drawing, with what runs in this order. */
export function drawPlacement(index, order) {
  const { placement, namespace } = index;
  if (!placement || index.runs.length === 0) return shape('svg', { viewBox: '0 0 1 1', width: 1, height: 1 });
  const runs = new Map(placement.runs.map((r) => [r.id, r])), nameOf = (id) => index.thing(id).name, { some, empty, left } = nodesIn(placement);
  const waits = [...placement.waits].sort((a, b) => Number(b.bad) - Number(a.bad)), told = waits.length > TOLD ? waits.slice(0, TOLD - 1) : waits, inkOf = (wait) => (wait.bad ? BAD : DIM);
  /** What each node has against those that wait. */
  const against = new Map(some.map((n) => [n.id, []]));
  for (const wait of waits) for (const why of wait.why) against.get(why.node)?.push({ wait, why });
  const isZoned = some.some((n) => n.zone), zones = [...groupBy(some, (n) => n.zone)], tiles = new Map(some.map((n) => [n, tilesOn(n, order, runs)]));

  /* How big everything gets. */

  const tile = Math.ceil(Math.min(MOST, Math.max(LEAST, ...some.flatMap((n) => n.on).map(({ id }) => widthOf(nameOf(id), { mono: true }) + 26))));
  const waitWide = Math.ceil(Math.min(240, Math.max(160, ...waits.map((wait) => 50 + widthOf(nameOf(wait.id), NAME)))));
  const longest = Math.max(0, ...some.map((n) => widthOf(n.name, NAME)));
  /** How wide the names of those that wait are in a node, and all of such a line. */
  const whoWide = Math.min(110, Math.ceil(Math.max(0, ...waits.map((wait) => widthOf(nameOf(wait.id), WHO))))), saidWide = Math.max(0, ...[...against.values()].flat().slice(0, 200).map(({ why }) => 27 + whoWide + widthOf(why.words, REASON)));

  /** What is in a node: its tiles, and what it has against those that wait when there are no arrows for that. */
  function fill(node, { across, isDirect, isInLine }, isAbove) {
    const rows = rowsOf(tiles.get(node), across, runs), no = isDirect ? [] : against.get(node.id), said = no.length > TOLD ? no.slice(0, TOLD - 1) : no, more = no.length - said.length;
    // The words on an arrow are on the edge of it.
    const lift = isDirect && !isAbove ? 10 : 0, high = lift + topOf(node, isInLine) + sum(rows, (r) => r.high + BETWEEN) + (rows.length === 0 || node.others ? LINE : 0) + (no.length > 0 ? 8 + (1 + said.length + (more > 0 ? 1 : 0)) * LINE : 0) + INNER - BETWEEN + (isAbove ? 20 : 0);
    return { rows, said, more, lift, high };
  }

  /** The words beside one that waits: why, and what would help. Each on a side of it, or both at the right. */
  function wordsOf(wait, room) {
    const says = [[wait.pods.length === 1 ? 'Why it waits' : 'Why they wait', wait.says], ...(wait.help ? [['What would help', wait.help]] : [])].map(([title, words]) => ({ title, all: wrap(words, room, { size: 12 }) }));
    return { room, says, high: Math.max(WAIT, ...says.map(({ all }) => 20 + all.length * 17)) };
  }
  /** Where those that wait go, from the top of that. */
  function waitsIn(width, isDirect) {
    if (waits.length === 0) return { high: 0, all: [] };
    if (isDirect) { const words = wordsOf(waits[0], (width - waitWide) / 2 - EDGE - PAD - 36); return { high: words.high, all: [{ wait: waits[0], x: (width - waitWide) / 2, y: 0, words }] }; }
    const room = (width - 2 * EDGE - waitWide - 30 - 36) / 2, all = [];
    let y = 0;
    for (const wait of told) { const words = wordsOf(wait, room); all.push({ wait, x: EDGE, y, words }); y += words.high + 18; }
    // The others are all there too, and say why when you point at them.
    const others = waits.slice(told.length), fit = Math.max(1, Math.floor((width - 2 * EDGE + 12) / (waitWide + 12)));
    others.forEach((wait, i) => all.push({ wait, x: EDGE + (i % fit) * (waitWide + 12), y: y + Math.floor(i / fit) * (WAIT + 12) }));
    return { high: y + Math.ceil(others.length / fit) * (WAIT + 12) + (others.length > 0 ? 6 : 0), all };
  }

  const isSomewhere = new Set([...placement.nodes.flatMap((n) => n.on.map((one) => one.id)), ...waits.map((wait) => wait.id)]);
  const ruled = order.map((id) => runs.get(id)).filter((r) => r.rule || !isSomewhere.has(r.id)).map((r) => {
    const isThere = isSomewhere.has(r.id), notes = index.notes.filter((n) => n.is === 'rather elsewhere' && (n.id === r.id || n.id.startsWith(r.id + '>'))).map((n) => n.id);
    return { r, notes, words: isThere ? r.rule : r.rule ? r.rule + ' (no pods now)' : 'no pods now', look: !isThere ? undefined : r.isKept === false ? 'broken' : notes.length > 0 ? 'rather' : 'kept' };
  });
  /** Where the rules go, from the top of that: in one row when they fit, or else in columns. */
  function rulesIn(width) {
    if (ruled.length === 0) return { high: 0, all: [] };
    const room = width - 2 * EDGE, wides = ruled.map(({ r, words }) => 30 + Math.max(widthOf(nameOf(r.id), { ...NAME, size: 13 }), widthOf(words, { size: 12 }))), isOneRow = sum(wides, (w) => w + 24) - 24 <= room;
    const columns = isOneRow ? ruled.length : Math.max(1, Math.floor((room + GAP) / (240 + GAP))), cell = (room + GAP) / columns - GAP, apart = Math.min(60, (room - sum(wides, (w) => w)) / Math.max(1, ruled.length - 1));
    const all = [];
    let y = ruled.some(({ r }) => r.rule) ? 22 : 0;
    for (let i = 0; i < ruled.length; i += columns) {
      let x = EDGE;
      const cells = ruled.slice(i, i + columns).map((one, nr) => { const wide = isOneRow ? wides[i + nr] + 1 : cell, at = x; x += wide + (isOneRow ? apart : GAP); return { ...one, x: at, y, wide, all: wrap(one.words, wide - 30, { size: 12 }) }; });
      const high = 28 + Math.max(...cells.map((c) => c.all.length)) * 16;
      all.push(...cells.map((c) => ({ ...c, high })));
      y += high + 4;
    }
    return { high: y, all };
  }

  const least = Math.max(NODE, Math.min(AIMED, Math.max(36 + longest + INNER, waits.length > 1 ? saidWide + 2 * INNER : 0)));
  /** All of it, with so many more tiles next to each other in a node than it needs to have, and so many nodes in a row. */
  function planOf(extra, inRow) {
    const bands = bandsIn(zones, inRow);
    // With one that waits there is an arrow to every node. With more of them, or with more rows, the nodes have the words in them.
    const isDirect = waits.length === 1 && bands.length <= 2, room = (isDirect ? AIMED : least) - 2 * INNER, across = Math.max(1, Math.floor((room + BETWEEN) / (tile + BETWEEN))) + extra;
    const inside = Math.max(room, row(across, tile, BETWEEN)), wide = inside + 2 * INNER, isInLine = 36 + longest + 12 + INLINE + INNER <= wide, plan = { across, wide, cell: (inside + BETWEEN) / across - BETWEEN, isDirect, isInLine };
    const bandWide = (band) => row(band.nodes.length, wide, GAP) + (isZoned ? 2 * PAD : 0);
    const rows = bands.map((all, i) => {
      const isAbove = isDirect && bands.length === 2 && i === 0;
      // The words on an arrow come above the edge of a node, and stay clear of the name of its zone.
      return { all: all.map((band) => ({ ...band, wide: bandWide(band) })), isAbove, title: !isZoned ? 0 : isDirect && !isAbove ? TITLE + 8 : TITLE, wide: sum(all, (band) => bandWide(band) + GAP) - GAP, high: Math.max(...all.flatMap((band) => band.nodes).map((n) => fill(n, plan, isAbove).high)) };
    });
    const width = Math.max(waits.length > 0 ? SHEET : 0, ...rows.map((r) => r.wide)) + 2 * EDGE, waiting = waitsIn(width, isDirect), rules = rulesIn(width);
    const height = 2 * EDGE + sum(rows, (r) => r.title + r.high + (isZoned ? PAD : 0) + GAP) + (waits.length > 0 ? waiting.high + (isDirect ? (rows.length === 2 ? 2 : 1) * TURN : 0) : 0) + (left > 0 ? 24 : 0) + (empty > 0 ? 24 : 0) + rules.high;
    return { ...plan, rows, width, height, waiting, rules, size: Math.min(1000 / width, 500 / height) };
  }
  // As many tiles in a node, and as many nodes in a row, as make all of it the easiest to read in a window.
  const plans = [0, 1, 2, 3, 4].flatMap((extra) => Array.from({ length: Math.min(6, Math.max(1, some.length)) }, (_, i) => planOf(extra, i + 1)));
  const plan = plans.reduce((best, one) => (one.size > best.size * 1.02 ? one : best)), { wide, cell, isDirect, isInLine, rows, width, waiting, rules } = plan, middle = width / 2;

  /* And the drawing of it. */

  /** Every piece that is about one of them, to keep lit when you point at another one of those. */
  const family = new Map(order.map((id) => [id, []]));
  const join = (piece, ...ids) => { for (const id of ids) family.get(id).push(piece); return piece; };
  const back = [], waiters = [], nodes = [], arrows = [], ruleBoxes = [];
  /** The tile that is in the way of what waits, by node, and where the nodes are. */
  const wayOf = new Map(), placeOf = new Map();

  function tileAt(node, { id, pods }, x, y) {
    const r = index.thing(id), colour = index.colourOf(id), isInTheWay = against.get(node.id).some(({ why }) => why.has === id), isAll = index.notes.some((n) => n.is === 'all on one node' && n.id === `${id}>${node.id}`);
    const piece = know(thing(id, runs.get(id).says, shape('rect', { x, y, width: cell, height: TILE, rx: 6, fill: 'var(--bg0)', stroke: isInTheWay && BAD, 'stroke-width': isInTheWay && 2, 'data-look': isInTheWay && 'way' }),
      shape('rect', { x, y, width: cell, height: TILE, rx: 6, fill: colour, 'fill-opacity': 0.13 }), shape('rect', { x, y: y + 5, width: 4, height: TILE - 10, rx: 2, fill: colour }),
      text(x + 13, y + 13.5, r.name, { mono: true, both: true, max: cell - 20 }), squares(x + 13, y + 20.5, r.pods.filter((p) => pods.includes(p.name)), colour), pods.length > 5 && text(x + cell - 8, y + 30, pods.length, { ...SMALL, fill: DIM, end: true })), {
      id: `${id} on ${node.id}`, ends: family.get(id), notes: [`${id}>${node.id}`], about: { who: [r.name], where: whereOf(node), is: [...(isInTheWay ? ['a pod waits'] : []), ...(isAll ? ['all on one node'] : [])] },
    });
    if (isInTheWay) wayOf.set(`${id} ${node.id}`, piece);
    return join(piece, id);
  }

  /** Under two tiles next to each other that go together. */
  function bondAt(node, a, b, x, y) {
    const { who, whom, isMust } = bondOf(runs, a.id, b.id), [one, other] = [nameOf(who), nameOf(whom)], at = x + cell + BETWEEN;
    return join(know(link([{ from: `${who} on ${node.id}`, to: `${whom} on ${node.id}` }], `${one} ${isMust ? 'only goes on a node' : 'would rather be on a node'} with ${other}, and here it is.`,
      shape('path', { d: `M${x + 20} ${y + 4}v5H${at + cell - 20}v-5`, fill: 'none', stroke: GOOD, 'stroke-width': 1.5 }), text(at - BETWEEN / 2, y + 20.5, isMust ? 'only together' : 'rather together', { ...SMALL, fill: GOOD, middle: true })),
    { about: { who: [one, other], where: whereOf(node) } }), a.id, b.id);
  }

  /** `CPU ▇▇ 78%`, with so much room for the words and the bar. */
  const gauge = (words, part, x, y, room, bar) => part !== undefined && [text(x, y + 8, words, { ...SMALL, fill: FAINT }), share(x + room, y, bar, part), text(x + room + bar + 6, y + 8, `${Math.round(part * 100)}%`, { ...SMALL, fill: DIM })];
  function headAt(node, note, x, y) {
    const tag = tagOf(node), ink = node.off && note ? (note.bad ? BAD : WARN) : undefined, isUnder = isInLine && isKnown(node);
    const tagWide = tag ? Math.min(isUnder ? wide - 2 * INNER : wide * 0.55, widthOf(tag, SMALL) + 20) : 0, tagAt = isUnder ? [x + INNER, y + 35] : [x + wide - INNER - tagWide, y + 9], bar = Math.min(84, (wide - 2 * INNER - 16) / 2 - 86);
    return [
      symbolOf('Node', x + INNER, y + 11), text(x + 36, y + 23, node.name, { ...NAME, max: wide - 36 - INNER - (isUnder ? INLINE + 12 : tag ? tagWide + 8 : 0) }),
      tag && [box(tagAt[0], tagAt[1], tagWide, 20, { r: 10, stroke: ink }), text(tagAt[0] + tagWide / 2, tagAt[1] + 14, tag, { ...SMALL, fill: ink ?? DIM, middle: true, max: tagWide - 16 })],
      isInLine ? [gauge('CPU', node.cpu, x + wide - INNER - INLINE, y + 14, 30, 52), gauge('memory', node.memory, x + wide - INNER - FULL[1], y + 14, 50, 52)]
        : [gauge('CPU', node.cpu, x + INNER, y + 41, 52, bar), gauge('memory', node.memory, x + wide / 2 + 8, y + 41, 52, bar)],
    ];
  }

  /** What an arrow and a line in a node know about it: what is in the way stays lit with it. */
  const refusal = (node, { wait, why }) => ({ along: wayOf.get(`${why.has} ${node.id}`), about: { who: [nameOf(wait.id)], where: whereOf(node), is: ['a pod waits'] } });
  const linesOf = (node, wait) => [{ from: `${wait.id} waits`, to: node.id }];

  function nodeAt(node, x, y, high, isAbove) {
    const note = index.notes.find((n) => n.id === node.id), { rows: tileRows, said, more, lift } = fill(node, plan, isAbove), { others } = node;
    placeOf.set(node.id, { x, y, high });
    const kids = [box(x, y, wide, high, { r: 10, stroke: node.off && note?.bad ? BAD : undefined }), node.only && stripes(x + 5, y + 5, wide - 10, high - 10), headAt(node, note, x, y + lift)];
    let at = y + lift + topOf(node, isInLine);
    for (const { row: all, high: rowHigh } of tileRows) {
      all.forEach((one, i) => kids.push(tileAt(node, one, x + INNER + i * (cell + BETWEEN), at)));
      all.forEach((one, i) => { if (i > 0 && bondOf(runs, all[i - 1].id, one.id)) kids.push(bondAt(node, all[i - 1], one, x + INNER + (i - 1) * (cell + BETWEEN), at + TILE)); });
      at += rowHigh + BETWEEN;
    }
    const elsewhere = others === 1 ? 'a pod of another namespace' : `${others} pods of other namespaces`;
    if (tileRows.length === 0 || others) { kids.push(text(x + INNER, at + 10, tileRows.length > 0 ? 'and ' + elsewhere : `nothing of ${namespace}${others ? ', only ' + elsewhere : ''}`, { ...SMALL, fill: FAINT, max: wide - 2 * INNER })); at += LINE; }
    if (said.length > 0) {
      kids.push(shape('path', { d: `M${x + INNER} ${at}h${wide - 2 * INNER}`, stroke: 'var(--map-edge)' }), text(x + INNER, at + 20, 'Not here, because this node', { ...SMALL, fill: FAINT }));
      at += 8 + LINE;
      for (const { wait, why } of said) {
        const stroke = inkOf(wait);
        kids.push(know(link(linesOf(node, wait), why.says, shape('rect', { x: x + INNER, y: at, width: wide - 2 * INNER, height: LINE, fill: 'transparent' }), symbolOf('no', x + INNER, at + 4.5, { stroke, size: 11 }),
          text(x + INNER + 17, at + 14, nameOf(wait.id), { ...WHO, both: true, max: whoWide }), text(x + INNER + 27 + whoWide, at + 14, why.words, { ...REASON, fill: stroke, max: wide - 2 * INNER - 27 - whoWide })), refusal(node, { wait, why })));
        at += LINE;
      }
      if (more > 0) kids.push(text(x + INNER + 17, at + 14, `and ${more} more`, { ...REASON, fill: FAINT }));
    }
    nodes.push(know(thing(node.id, node.says, kids), { about: { where: whereOf(node), is: note ? [note.is] : [] } }));
  }

  /** One that waits, with the words beside it. */
  function waitAt({ wait, x, y: from, words }, y0) {
    const name = nameOf(wait.id), n = wait.pods.length, stroke = inkOf(wait), high = words?.high ?? WAIT, y = y0 + from, top = y + (high - WAIT) / 2;
    const starts = words && (isDirect ? [x - 36 - words.room, x + waitWide + 36] : [x + waitWide + 30, x + waitWide + 66 + words.room]);
    waiters.push(join(know(thing(wait.id, runs.get(wait.id).says + (words ? '' : ' ' + whyOf(wait)), shape('rect', { x, y: top, width: waitWide, height: WAIT, rx: 7, fill: 'var(--bg0)', stroke, 'stroke-width': 2, 'stroke-dasharray': '5 4', 'data-look': 'waits' }),
      shape('rect', { x: x + 5, y: top + 8, width: 4, height: WAIT - 16, rx: 2, fill: index.colourOf(wait.id) }), text(x + 19, top + 20, name, { ...NAME, max: waitWide - 50 }), text(x + 19, top + 36, n === 1 ? '1 pod waits' : `${n} pods wait`, { ...SMALL, fill: stroke }),
      symbolOf('waits', x + waitWide - 26, top + 16, { stroke }),
      words?.says.map(({ title, all }, i) => [text(starts[i], y + 13, title, { size: 13, bold: true, fill: i === 0 && wait.bad ? BAD : undefined }), all.map((line, nr) => text(starts[i], y + 32 + nr * 17, line, { fill: DIM, max: words.room }))])), {
      id: `${wait.id} waits`, as: 'waiting', ends: family.get(wait.id), notes: [`${wait.id}>nowhere`], about: { who: [name], is: ['a pod waits'] }, waits: wait,
    }), wait.id));
    return top;
  }

  /** From the one that waits, with its top there, to every node that doesn't take it, and on the edge of that why it doesn't. */
  function arrowsFrom(top) {
    const [wait] = waits, stroke = inkOf(wait);
    for (const { all, isAbove } of rows) {
      const targets = all.flatMap((band) => band.nodes).flatMap((node) => against.get(node.id).map(({ why }) => ({ node, why, ...placeOf.get(node.id) })));
      const apart = Math.min(46, (waitWide - 24) / targets.length);
      targets.forEach(({ node, why, x, y, high }, i) => {
        const edge = isAbove ? y + high : y, to = [x + wide / 2, edge + (isAbove ? 14 : -14)], from = [middle + (i - (targets.length - 1) / 2) * apart, isAbove ? top : top + WAIT];
        const long = Math.min(wide - 20, 42 + widthOf(why.words, WHO)), start = to[0] - long / 2;
        const pill = shape('g', {}, box(start, edge - 13, long, 26, { r: 13, fill: wait.bad ? 'var(--map-bad-bg)' : undefined, stroke }), symbolOf('no', start + 11, edge - 5.5, { stroke, size: 11 }), text(start + 28, edge + 4, why.words, { ...WHO, fill: stroke, max: long - 38 }));
        arrows.push(know(wire(linesOf(node, wait), `M${from.join(' ')}${curve(from, [to[0], to[1] + (isAbove ? 7 : -7)], true)}`,
          { tip: to, turn: isAbove ? -90 : 90, stroke, dash: DASH.blocked, words: pill, says: why.says, length: Math.abs(to[0] - from[0]) + Math.abs(to[1] - from[1]) }), { ...refusal(node, { wait, why }), look: 'refuses' }));
      });
    }
  }

  function ruleAt({ r, notes, words, look, x, y: from, wide: cell, high, all }, y0) {
    const y = y0 + from, name = nameOf(r.id);
    ruleBoxes.push(join(know(thing(r.id, r.says, shape('rect', { x, y, width: cell, height: high, rx: 6, fill: 'transparent' }), look && markOf(look, x + 4, y + 7), text(x + 28, y + 18, name, { ...NAME, size: 13, max: cell - 30 }),
      all.map((line, i) => text(x + 28, y + 35 + i * 16, line, { fill: look === 'broken' ? BAD : look ? DIM : FAINT, max: cell - 28 }))), {
      id: r.id + ' rule', as: 'rule for', ends: family.get(r.id), notes, about: { who: [name], is: notes.length > 0 ? ['rather elsewhere'] : [] }, rule: { name, words },
    }), r.id));
  }

  let y = EDGE, boxTop;
  const putWaits = (above) => { y += above; const tops = waiting.all.map((one) => waitAt(one, y)); boxTop = tops[0]; y += waiting.high + (isDirect ? TURN : 0); };
  if (waits.length > 0 && !rows[0]?.isAbove) putWaits(0);
  for (const { all, isAbove, wide: rowWide, title, high } of rows) {
    let x = isDirect ? middle - rowWide / 2 : EDGE;
    const top = y + title;
    for (const band of all) {
      if (isZoned) back.push(shape('rect', { x, y, width: band.wide, height: title + high + PAD, rx: 12, fill: SOFT }), text(x + PAD, y + 19, band.zone ? 'zone ' + band.zone : 'in no zone', { bold: true, fill: DIM }));
      band.nodes.forEach((node, i) => nodeAt(node, x + (isZoned ? PAD : 0) + i * (wide + GAP), top, high, isAbove));
      x += band.wide + GAP;
    }
    y = top + high + (isZoned ? PAD : 0) + GAP;
    if (isAbove) putWaits(TURN);
  }
  if (isDirect) arrowsFrom(boxTop);
  for (const [n, words] of /** @type {[number, string][]} */ ([[left, `with something of ${namespace} on ${left === 1 ? 'it' : 'them'}. This is too much to draw.`], [empty, `with nothing of ${namespace} on ${empty === 1 ? 'it' : 'them'}.`]])) {
    if (n > 0) { back.push(text(EDGE, y + 14, `And ${n} more node${n === 1 ? '' : 's'}${n === empty ? ',' : ''} ${words}`, { fill: DIM })); y += 24; }
  }
  if (ruled.some(({ r }) => r.rule)) back.push(text(EDGE, y + 13, 'The rules for where', { bold: true, fill: DIM }));
  for (const one of rules.all) ruleAt(one, y);
  return shape('svg', { viewBox: `0 0 ${Math.ceil(width)} ${Math.ceil(plan.height)}`, width: Math.ceil(width), height: Math.ceil(plan.height) }, back, waiters, nodes, arrows, ruleBoxes);
}
