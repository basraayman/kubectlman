/*
  Traffic: how a request gets in, who calls whom, and where it stops. You read it from left to right.

  Everything is a box with a height, and `arrange` says where it goes. What runs is one box with the
  Services that are only for it on top, because what is for one of those ends up there.
*/

import {
  box, curve, DASH, know, label, labelWidth, lid, lines as wrap, link, shape, signOf, square, symbolOf, text, thing, widthOf, wire,
} from './mapdraw.js';
import { brief, names, sayPorts } from './mapindex.js';
import { arrange, bestColumns, groupBy, stack } from './maplayout.js';

const DIM = 'var(--dim)', FAINT = 'var(--faint)', BAD = 'var(--bad)', SOFT = 'var(--bg1)', REST = 'var(--map-rest)', LINE = 'var(--map-edge)';
/** How wide a box may be, how wide its ports make it, and how high the parts of one are: a Service on top, and what runs. */
const LEAST = 140, MOST = 320, PORTS = 170, STRIP = 28, BODY = 72;
/** The room around the drawing, above it for the words over the columns, between two boxes, and between two without a line. */
const EDGE = 24, HEAD = 52, GAP = 26, APART = 18;

/** What to pick them by that read a list with everybody's address, and the list. */
const LISTED = 'shares a list of addresses';

/** As wide as the widest of these, within reason. All boxes in a column get as wide as the widest one. */
const wideFor = (...needs) => Math.ceil(Math.min(MOST, Math.max(LEAST, ...needs)));
const small = (words) => widthOf(words, { size: 11 }), mono = (words, size = 12, weight = 400) => widthOf(words, { size, weight, mono: true });

/* ------------------------------------------------------------------ what a thing looks like */

/** A symbol, a name, and a few words under it. */
function plain(t, sub, { kind = t.kind, bad = false, round = false, dash = undefined } = {}) {
  const high = 56, [at, edge, size] = round ? [36, 14, 11.5] : [35, 11, 13];
  return {
    high, wide: wideFor(at + edge + mono(t.name, size, 600), at + edge + small(sub)), draw: (x, y, wide) => thing(t.id, t.says,
      box(x, y, wide, high, { r: round ? high / 2 : 8, fill: bad ? 'var(--map-bad-bg)' : round ? SOFT : undefined, stroke: bad ? BAD : undefined, dash }),
      symbolOf(kind, x + (round ? 14 : 12), y + high / 2 - 7, { stroke: bad ? BAD : FAINT }),
      text(x + at, y + high / 2 - 3, t.name, { size, bold: true, mono: true, max: wide - at - edge }), text(x + at, y + high / 2 + 14, sub, { size: 11, fill: bad ? BAD : FAINT, max: wide - at - edge })),
  };
}

/** Everybody outside, as high as the ways in from there need. */
function outside(t, ways) {
  const high = Math.max(68, ways * 18), middle = high / 2;
  return {
    wide: 72, high, draw: (x, y) => thing(t.id, t.says, box(x, y, 72, high, { r: 34, fill: SOFT }),
      symbolOf('Outside', x + 26, y + middle - 22, { stroke: DIM, size: 20 }), text(x + 36, y + middle + 17, 'outside', { size: 12.5, middle: true, fill: DIM })),
  };
}

/** Which path goes where. Paths that go to the same place are one row. */
function entry(index, t) {
  const rows = [...groupBy(index.out(t.id, 'route'), (l) => [l.host, l.to, l.label, l.is].join('\n')).values()];
  const hosts = [...new Set(rows.map(([l]) => l.host).filter(Boolean))], [certificate] = index.out(t.id, 'uses');
  const top = 48, row = hosts.length > 1 ? 44 : 34, title = hosts.length === 1 ? hosts[0] : t.name, pathsOf = (lines) => names(lines.map((l) => l.as || '/'), 2);
  const sub = certificate ? 'with ' + index.thing(certificate.to).name : rows.length > 0 ? t.kind : 'goes nowhere';
  return {
    rows, high: top + rows.length * row, wide: wideFor(46 + mono(title, 13, 600), 60 + small(sub), ...rows.map((lines) => 24 + mono(pathsOf(lines))), ...rows.map(([l]) => (hosts.length > 1 ? 24 + small(l.host || '') : 0))),
    leaves: new Map(rows.map((lines, i) => [lines, top + (i + 0.5) * row])),
    draw: (x, y, wide) => thing(t.id, t.says, box(x, y, wide, top + rows.length * row),
      symbolOf(t.kind, x + 12, y + 10), text(x + 34, y + 21, title, { size: 13, bold: true, mono: true, max: wide - 44 }),
      certificate && symbolOf('lock', x + 34, y + 26, { stroke: 'var(--ok)', size: 12 }), text(x + (certificate ? 50 : 34), y + 37, sub, { size: 11, fill: FAINT, max: wide - 60 }),
      rows.map((lines, i) => link(lines, routeSays(lines),
        shape('path', { d: `M${x} ${y + top + i * row}h${wide}`, stroke: LINE }),
        shape('rect', { x: x + 1, y: y + top + i * row + 1, width: wide - 2, height: row - 2, fill: 'transparent' }),
        hosts.length > 1 && text(x + 12, y + top + i * row + 17, lines[0].host || 'every host', { size: 11, fill: FAINT, max: wide - 24 }),
        text(x + 12, y + top + (i + 1) * row - 13, pathsOf(lines), { mono: true, max: wide - 24 })))),
  };
}
/** Several paths to the same place are said in one sentence. */
const routeSays = (lines) => (lines.length === 1 ? lines[0].says
  : 'What comes in for ' + names(lines.map((l) => (l.host || '') + l.as)) + lines[0].says.slice(lines[0].says.indexOf(' goes to ')));

/** A Service that finds nobody, with what it looks for and what those it was probably meant for have. */
function lostService(t) {
  const { asks, have } = t.lost, high = have ? 74 : 56, says = 'finds no pods', long = widthOf(says, { size: 11, weight: 600 });
  const row = (x, y, wide, words, value, fill) => [text(x + 12, y, words, { size: 11, fill: DIM }), text(x + 66, y, value, { size: 11, mono: true, fill, max: wide - 76 })];
  return {
    high, wide: wideFor(48 + mono(t.name, 12, 600) + long, 76 + mono(asks, 11), 76 + mono(have || '', 11)),
    draw: (x, y, wide) => know(thing(t.id, t.says, box(x, y, wide, high, { stroke: BAD, fill: 'var(--map-bad-bg)' }),
      symbolOf('Service', x + 10, y + 7.5, { stroke: BAD, size: 13 }), text(x + 30, y + 19, t.name, { bold: true, mono: true, max: wide - 48 - long }),
      text(x + wide - 10, y + 19, says, { size: 11, bold: true, fill: BAD, end: true }),
      row(x, y + 44, wide, 'looks for', asks, BAD), have && row(x, y + 62, wide, 'they have', have)), { about: { is: t.is } }),
  };
}

/** A Service on top of what it is for: its port, and its name if that is another one. */
const stripWords = (s, r) => (s.is ? 'no such port' : s.name === r.name ? 'Service' : s.name);
const stripRoom = (s, r) => widthOf(stripWords(s, r), { size: 11, weight: s.is ? 600 : 400 });
/** Its ports, as many as fit and how many more there are. */
export function portsFor({ ports }, room = Infinity) {
  if (ports.length === 0) return 'no ports';
  const all = ports.join(', ');
  let some = ports.length - 2;
  while (some > 1 && mono(names(ports, some)) > room) some--;
  const few = names(ports, Math.max(1, some));
  return mono(all) <= Math.max(room, mono(few)) ? all : few;
}
function strip(s, r, x, y, wide) {
  // All that the words beside them leave, or most of it when there isn't room for both.
  const room = Math.max(wide * 0.6 - 30, wide - 50 - stripRoom(s, r)), ports = portsFor(s, room);
  return know(thing(s.id, s.says,
    shape('rect', { x: x + 1, y: y + 1, width: wide - 2, height: STRIP - 1, fill: 'transparent' }),
    symbolOf('Service', x + 10, y + 7.5, { stroke: s.is ? BAD : DIM, size: 13 }), text(x + 30, y + 18.5, ports, { mono: true, fill: s.ports.length === 0 ? FAINT : undefined, max: room }),
    text(x + wide - 10, y + 18.5, stripWords(s, r), { size: 11, bold: Boolean(s.is), fill: s.is ? BAD : FAINT, end: true, max: wide - 48 - Math.min(room, mono(ports)) })),
  s.is ? { about: { who: [r.name], is: s.is } } : {});
}

/** How a pod is, in the words of the legend. */
export const PODS = { ready: 'ready', starting: 'on its way', stuck: "doesn't get ready", done: 'done' };
/** `4 of 5 ready`, whether that is as it should be, and otherwise in which colour: red isn't for what is on its way. */
export function readyOf({ pods, wants, kind }) {
  if (kind === 'Pod') return { all: 1, words: PODS[pods[0].state], good: pods[0].state !== 'stuck', ink: BAD };
  const all = Math.max(pods.length, wants || 0), ready = pods.filter((p) => p.state === 'ready').length;
  return { all, words: `${ready} of ${all} ready`, good: ready === all || kind === 'CronJob' || kind === 'Job', ink: pods.some((p) => p.state === 'stuck') || pods.length < all ? BAD : 'var(--warn)' };
}
/** How big the square of a pod is, how far apart they are, and how many are in a row. */
const sizeOf = (n) => (n > 5 ? { size: 7, step: 9.4, fit: 8 } : { size: 12, step: 15, fit: 5 });
export const squaresWide = (n) => (n === 0 ? 0 : Math.min(n, sizeOf(n).fit) * sizeOf(n).step);
/** A square for each pod. When there are many they get smaller, and those that aren't ready come first. */
export function squares(x, y, pods, colour) {
  const { size, step, fit } = sizeOf(pods.length), last = fit * 2;
  const some = pods.length > last ? [...pods].sort((a, b) => Number(a.state === 'ready') - Number(b.state === 'ready')).slice(0, last) : pods;
  return some.map((p, i) => square(x + (i % fit) * step, y + (size === 12 ? 0 : some.length > fit ? -2 : 3) + Math.floor(i / fit) * step, p.state, colour, size));
}

/** Who a rule keeps it away from, in the words that go under it. */
function keptOut(index, r) {
  const blocked = index.out(r.id, 'call').filter((l) => l.is === 'a rule blocks it');
  const nameOf = (l) => { const t = index.thing(l.to); return !t.more || t.away === 'node' ? t.name : t.more.startsWith('in ') ? t.name + ' ' + t.more : t.more; };
  if (blocked.length === 0) return '';
  const [first] = blocked;
  return blocked.length === 1 && first.as && !first.as.startsWith('-') ? `${first.as} names ${nameOf(first)}, but a rule keeps it out.` : `A rule keeps it out of ${names(blocked.map(nameOf))}.`;
}

/** What runs, under the Services that are only for it. */
function card(index, r) {
  const services = index.own(r.id), calls = new Set(index.out(r.id, 'call').map((l) => l.to)).size, colour = index.colourOf(r.id), isListed = index.out(r.id, 'uses').some((l) => index.thing(l.to).list);
  const top = services.length * STRIP, high = top + Math.max(BODY, calls * 18 + 10), { words, good, all, ink } = readyOf(r), row = squaresWide(r.pods.length);
  const isTimed = r.kind === 'CronJob' || r.kind === 'Job' || (r.pods.length === 0 && r.wants === undefined);
  const low = isTimed ? r.more || '' : !index.live ? `asks for ${r.wants} pod${r.wants === 1 ? '' : 's'}` : all === 0 ? 'no pods' : words, bad = !good && index.live;
  const wide = wideFor(45 + mono(r.name, 14, 600), 26 + row + 8 + widthOf(low, { size: 11, weight: bad ? 600 : 400 }), ...services.map((s) => 50 + Math.min(PORTS, mono(portsFor(s))) + stripRoom(s, r)));
  const said = keptOut(index, r), remark = said === '' ? [] : wrap(said, wide - 4, { size: 11.5 });
  return {
    wide, high: high + (remark.length > 0 ? remark.length * 15 + 8 : 0), out: [top + 9, high - 9],
    lands: new Map([...services.map((s, i) => [s.id, i * STRIP + STRIP / 2]), [r.id, top + (high - top) / 2]]),
    draw: (x, y, w) => know(thing(r.id, r.says, box(x, y, w, high), top > 0 && lid(x, y, w, top, colour, 0.14),
      services.map((s, i) => [i > 0 && shape('path', { d: `M${x} ${y + i * STRIP}h${w}`, stroke: LINE }), strip(s, r, x, y + i * STRIP, w)]),
      shape('rect', { x, y: y + (top || 8), width: 4, height: high - top - (top > 0 ? 8 : 16), fill: colour }),
      symbolOf(r.kind, x + 13, y + top + 11), text(x + 34, y + top + 23, r.name, { size: 14, bold: true, mono: true, max: w - 44 }), text(x + 34, y + top + 39, r.kind, { size: 11, fill: FAINT }),
      squares(x + 14, y + top + 49, r.pods, colour),
      text(row > 0 ? x + w - 10 : x + 14, y + top + 59, low, { size: 11, bold: bad, fill: bad ? ink : FAINT, end: row > 0, max: w - 26 - row }),
      remark.map((line, i) => text(x + 2, y + high + 17 + i * 15, line, { size: 11.5, fill: BAD }))), { about: { who: [r.name], is: [...(r.is || []), ...(isListed ? [LISTED] : [])] } }),
  };
}

/** What runs, below the Services that were meant for it and don't find it. */
function together(parts) {
  const tops = [];
  let high = 0;
  for (const part of parts) { tops.push(high); high += part.high + 12; }
  return {
    tops, high: high - 12, wide: Math.max(...parts.map((part) => part.wide)), out: parts.at(-1).out.map((y) => y + tops.at(-1)),
    draw: (x, y, wide) => parts.map((part, i) => part.draw(x, y + tops[i], wide)),
  };
}

/* ------------------------------------------------------------------ all of it */

const WAYS = ['comes', 'route', 'serves', 'call'];
/** The words over the columns of what runs. All that is between the first two and the last one is further back. */
const heads = (n) => (n === 1 ? ['What runs'] : ['In front', 'Behind that', ...Array.from({ length: Math.max(0, n - 3) }, (_, i) => (i === 0 ? 'Further back' : '')), ...(n > 2 ? ['At the back'] : [])].slice(0, n));
/** And over a column before those. What only calls, like a load generator, is next to where a request comes in. */
function headOf(index, here) {
  if (here.some(({ id }) => id === 'Outside')) return 'Outside';
  const isCaller = ({ id }) => Boolean(index.thing(id).pods), ways = here.filter((b) => !isCaller(b)), isMixed = ways.length < here.length;
  return ways.some((b) => b.rows) ? (isMixed ? 'Paths and callers' : 'Which path goes where') : isMixed ? 'Front doors and callers' : 'Front door';
}

/** Every box of the drawing, where each thing is in one, and the lines between them. */
function boxesOf(index) {
  const boxes = [], at = new Map();
  /** @type {(id: string, unit: any, lands?: Iterable<[string, number]>, column?: number) => void} */
  const put = (id, unit, lands = [[id, unit.high / 2]], column = undefined) => {
    const one = { id, height: unit.high, out: unit.out, column, ...unit };
    boxes.push(one);
    for (const [thingId, y] of lands) at.set(thingId, { one, y });
  };
  const doors = index.things.filter((t) => t.kind === 'Door');
  const entries = index.things.filter((t) => t.kind !== 'Outside' && t.kind !== 'Door' && (index.into(t.id, 'comes').length > 0 || index.out(t.id, 'route').length > 0) && t.kind !== 'Service');
  // Access knows about outside too, also when nothing comes in.
  const world = index.things.find((t) => t.kind === 'Outside'), first = (world ? 1 : 0) + (doors.length > 0 ? 1 : 0) + (entries.length > 0 ? 1 : 0);
  if (world) put('Outside', outside(world, index.out('Outside', 'comes').length), undefined, 0);
  for (const t of doors) put(t.id, plain(t, t.more || 'front door', { bad: Boolean(t.is) }), undefined, 1);
  for (const t of entries) put(t.id, entry(index, t), undefined, first - 1);

  const isAlone = new Set(index.runs.flatMap((r) => index.own(r.id).map((s) => s.id)));
  for (const r of index.runs) {
    const lost = index.lost(r.id), own = card(index, r);
    if (lost.length === 0) { put(r.id, own, own.lands); continue; }
    const unit = together([...lost.map(lostService), own]);
    for (const s of lost) isAlone.add(s.id);
    put(r.id, unit, [...lost.map((s, i) => [s.id, unit.tops[i] + STRIP / 2]), ...[...own.lands].map(([id, y]) => [id, y + unit.tops.at(-1)])]);
  }
  const isNamed = (t) => index.into(t.id, ...WAYS).length > 0;
  for (const t of index.things) {
    if (at.has(t.id) || isAlone.has(t.id) || !(t.kind === 'Service' || t.kind === 'Host')) continue;
    if (t.away) { if (isNamed(t) || t.kind === 'Service') put(t.id, plain(t.away === 'outside' ? { ...t, name: t.more || t.name } : t, t.away === 'outside' ? 'outside the cluster' : t.more, { kind: signOf(t), round: true })); }
    else if (t.lost) put(t.id, lostService(t), [[t.id, STRIP / 2]]);
    else put(t.id, plain(t, t.gone ? "isn't there" : 'Service, ' + sayPorts(t), { bad: Boolean(t.gone || t.is), dash: t.gone && '5 4' }));
  }
  return { boxes, at, first };
}

/** What a line is about, how it looks, and what it leads to. */
function linesOf(index, { at }) {
  const ways = [];
  const add = (of, says, leaves) => {
    const [line] = of, from = at.get(line.from), to = at.get(line.to);
    if (!from || !to || from.one === to.one) return;
    const isWay = line.how !== 'call', bad = Boolean(line.is), away = index.thing(line.to)?.away;
    const who = [line.from, line.to].map((id) => index.behind(id)?.name).filter(Boolean);
    ways.push({
      from: from.one.id, to: to.one.id, leaves, lands: to.y, of, says, words: line.label,
      stroke: bad ? BAD : away || line.how === 'comes' && !index.behind(line.to) ? REST : index.colourOf(line.to),
      dash: line.is === 'a rule blocks it' ? DASH.blocked : isWay ? undefined : DASH.calls, isBlocked: line.is === 'a rule blocks it',
      facts: { about: { who, over: line.label ? line.label.split(', ') : [], is: line.is ? [line.is] : [] }, look: line.is === 'a rule blocks it' ? 'blocked' : bad ? 'nobody' : isWay ? 'way' : 'call' },
    });
  };
  for (const line of index.lines) if (WAYS.includes(line.how) && line.how !== 'route') add([line], line.says);
  for (const { one } of at.values()) for (const row of one.rows || []) add(row, routeSays(row), one.leaves.get(row));
  return ways;
}

/** Where everything is. The other views show what runs in the same order, so it is worked out once. */
export function placesIn(index) {
  const all = boxesOf(index), ways = linesOf(index, all), named = new Set(ways.flatMap((w) => [w.from, w.to]));
  const boxes = all.boxes.filter((b) => named.has(b.id)), alone = all.boxes.filter((b) => !named.has(b.id));
  const plan = arrange(boxes, ways, { first: all.first, gap: GAP });
  const placeOf = (id) => [plan.columns.get(id) ?? Infinity, plan.tops.get(id) ?? 0];
  const order = index.runs.map((r) => r.id).sort((a, b) => { const [p, q] = [placeOf(a), placeOf(b)]; return (p[0] === q[0] ? 0 : p[0] - q[0]) || p[1] - q[1]; });
  return { ...all, boxes, alone, ways, plan, order };
}

/** The drawing. */
export function drawTraffic(index) {
  const { boxes, alone, ways, plan, first } = placesIn(index);
  const count = boxes.length === 0 ? 0 : Math.max(...plan.columns.values()) + 1, columns = Array.from({ length: count }, (_, i) => i);
  const wide = columns.map((c) => Math.max(0, ...boxes.filter((b) => plan.columns.get(b.id) === c).map((b) => b.wide)));
  // The words on a line are in the gap where it starts, and for one that goes back where it ends. There the same words are read once, and when it's more than two the others are a number.
  const isBack = (w) => plan.ways.get(w).back, said = new Map(ways.map((w) => [w, w.words && brief(w.words)]));
  const backs = [...groupBy(ways.filter((w) => w.words && isBack(w)), (w) => `${w.to} ${w.lands}`).values()].flatMap((here) => {
    const each = [...groupBy(here, (w) => w.words).values()];
    if (each.length <= 2) return each;
    const all = brief([...new Set(here.flatMap((w) => w.words.split(', ')))].join(', '), 1);
    for (const w of here) said.set(w, all);
    return [here];
  });
  const words = columns.map(() => 0);
  for (const w of ways) if (w.words) { const c = plan.columns.get(isBack(w) ? w.to : w.from); words[c] = Math.max(words[c], labelWidth(said.get(w)) + 8); }
  const flat = words.map((n) => Math.max(n, 8)), left = [];
  // Different ones are under each other, above those of what leaves there.
  const wordsAt = new Map();
  for (const [to, there] of groupBy(backs, ([w]) => w.to)) {
    const all = there.map((same) => ({ same, want: same.reduce((sum, w) => sum + plan.ways.get(w).lands, 0) / same.length, height: 18, weight: same.length })).sort((a, b) => a.want - b.want);
    const leaves = ways.filter((w) => w.from === to && w.words && !isBack(w)).map((w) => plan.ways.get(w).leaves), at = stack(all), up = Math.max(0, at.at(-1) + 18 - Math.min(...leaves));
    at.forEach((y, i) => { for (const w of all[i].same) wordsAt.set(w, plan.tops.get(to) + HEAD + y - up); });
  }
  // And then room to turn: more of it for a line that goes far up or down.
  const topOf = (id) => HEAD + plan.tops.get(id), stopsOf = (w) => {
    const { leaves, lands, back, lanes } = plan.ways.get(w);
    const stops = [[plan.columns.get(w.from), topOf(w.from) + leaves], ...lanes.map((lane) => [lane.column, HEAD + lane.y]), [plan.columns.get(w.to), topOf(w.to) + lands]];
    return { back, stops };
  };
  const steep = columns.map(() => 0);
  for (const w of ways) { const { stops } = stopsOf(w); stops.slice(1).forEach(([c, y], i) => { const [d, z] = stops[i], gap = Math.min(c, d); steep[gap] = Math.max(steep[gap], Math.abs(y - z)); }); }
  let x = EDGE;
  for (const c of columns) { left.push(x); x += wide[c] + flat[c] + 24 + Math.min(26, steep[c] * 0.16); }
  const right = (c) => left[c] + wide[c], width1 = count === 0 ? 0 : right(count - 1) + EDGE;

  const things = boxes.map((b) => { const c = plan.columns.get(b.id); return b.draw(left[c], topOf(b.id), wide[c]); });
  const drawn = ways.map((w) => {
    const { back, stops } = stopsOf(w), [[a, start]] = stops, [b] = stops.at(-1);
    let [c, y, length] = [a, start, 0], middle;
    let d = `M${back ? left[a] : right(a)} ${y}`;
    for (const [next, y2] of stops.slice(1)) {
      const isLast = next === b;
      /** @type {[number, number][]} */
      const turn = back ? [[left[c], y], [right(next) + flat[next], y2]] : [[right(c) + flat[c], y], [left[next] - (isLast ? 7 : 0), y2]];
      d += `H${turn[0][0]}${curve(turn[0], turn[1])}` + (back ? `H${isLast ? right(next) + 7 : left[next]}` : isLast ? '' : `H${right(next)}`);
      middle ??= [(turn[0][0] + turn[1][0]) / 2, (y + y2) / 2];
      length += Math.abs(turn[1][0] - turn[0][0]) + Math.abs(y2 - y) + flat[c];
      [c, y] = [next, y2];
    }
    const node = wire(w.of, d, {
      tip: [back ? right(b) : left[b], y], turn: back ? 180 : 0, stroke: w.stroke, dash: w.dash, length, says: w.says, stopAt: w.isBlocked && middle,
      words: w.words && label(back ? right(b) + 12 : right(a) + 6, wordsAt.get(w) ?? start, said.get(w), w.stroke === BAD ? BAD : undefined),
    });
    return know(node, w.facts);
  });
  const over = columns.map((c) => text(left[c], HEAD - 24, c >= first ? heads(count - first)[c - first] : headOf(index, boxes.filter((b) => plan.columns.get(b.id) === c)), { bold: true, fill: DIM }));

  // What nothing leads to and what calls nothing, as far as anybody can tell, goes below that in rows.
  let bottom = count === 0 ? 0 : HEAD + plan.height + EDGE, width = width1;
  if (alone.length > 0) {
    const top = HEAD + (count === 0 ? 0 : bottom + 6), each = Math.max(...alone.map((b) => b.wide)), wideOf = (n) => Math.max(width1, 2 * EDGE + n * (each + APART) - APART);
    const rowsOf = (n) => Array.from({ length: Math.ceil(alone.length / n) }, (_, i) => { const row = alone.slice(i * n, (i + 1) * n); return { row, high: Math.max(...row.map((b) => b.high)) + APART }; });
    const highOf = (rows) => rows.reduce((sum, { high }) => sum + high, top - APART + EDGE), across = bestColumns(alone.length, (n) => [wideOf(n), highOf(rowsOf(n))]), rows = rowsOf(across);
    over.push(text(EDGE, top - 24, 'No setting says who these talk to', { bold: true, fill: DIM }));
    let y = top;
    for (const { row, high } of rows) { row.forEach((b, nr) => things.push(b.draw(EDGE + nr * (each + APART), y, each))); y += high; }
    [width, bottom] = [wideOf(across), highOf(rows)];
  }
  // And below that what else there is to say: a list that several read has addresses in it, but no calls.
  const nodes = new Map(things.flat(9).map((node) => [node.dataset.id, node])), lists = index.things.filter((t) => t.list);
  for (const t of lists) {
    const said = wrap(t.list, width - 2 * EDGE - 22, { size: 12 }), high = said.length * 17, y = bottom + 4, readers = index.into(t.id, 'uses').map((l) => index.thing(l.from));
    things.push(know(thing(t.id, t.list, shape('rect', { x: EDGE, y, width: width - 2 * EDGE, height: high, fill: 'transparent' }), symbolOf(t.kind, EDGE, y + 1), said.map((line, i) => text(EDGE + 22, y + 13 + i * 17, line, { fill: DIM }))),
      { about: { who: readers.map((r) => r.name), is: [LISTED] }, ends: readers.map((r) => nodes.get(r.id)) }));
    bottom = y + high + EDGE;
  }
  return shape('svg', { viewBox: `0 0 ${Math.ceil(width)} ${Math.ceil(bottom)}`, width: Math.ceil(width), height: Math.ceil(bottom) }, over, drawn, things);
}
