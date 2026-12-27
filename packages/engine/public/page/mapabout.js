/*
  One thing in the middle, with everything that is one step away from it: what leads there on the left,
  by way of its Services, what it needs on the right with who else needs that, the rules for it above,
  and its pods below.
*/

import { arrow, box, curve, DASH, know, label, labelWidth, lines as wrap, shape, stopSign, symbolOf, text, thing, widthOf, wire } from './mapdraw.js';
import { names } from './mapindex.js';
import { groupBy } from './maplayout.js';
import { readyOf, squares, squaresWide } from './maptraffic.js';

const DIM = 'var(--dim)', FAINT = 'var(--faint)', BAD = 'var(--bad)', REST = 'var(--map-rest)';
/** The room around it, how high a box is, from the top of one to the next, and how much room lines have to turn. */
const EDGE = 24, HIGH = 46, STEP = 57, TURN = 58, HEAD = 22;
/** How many rules and how many pods are drawn. What matters most comes first, and the rest is a number. */
const MOST = 7;
/** With more than this many on a side they stand in columns, closer together and in a frame with room around them. */
const MANY = 14, CLOSE = 54, ROOM = 12;
/** Settings and the like: they're used, and don't do anything themselves. */
const isUsed = (t) => ['ConfigMap', 'Secret', 'PersistentVolumeClaim', 'ServiceAccount'].includes(t.kind);
const small = (words) => widthOf(words, { size: 11 }), mono = (words, size) => widthOf(words, { size, weight: 600, mono: true });

/** What a line is for, in the few words under the name of what is at the other end. `isHere` when it ends in the middle. */
export function howOf(line, t = undefined, isHere = false) {
  const as = line.as || '';
  if (line.how === 'route') return (isHere ? 'sends ' : 'gets ') + (as || '/') + (isHere ? ' here' : '');
  if (line.how === 'runs') return as;
  if (line.how === 'call') return line.is === 'a rule blocks it' ? 'a rule keeps it out' : line.is ? 'nobody answers' : (as || 'something in its settings') + ' names it';
  if (line.how !== 'uses') return t.pods ? t.kind : t.more || t.kind;
  if (line.is) return "isn't there";
  return { env: as === 'all of it' ? 'all of it, at the start' : 'as ' + as, account: isHere ? 'runs as this' : 'it runs as this', image: 'for its image', certificate: 'its certificate' }[line.by] ?? 'in ' + as;
}

/** What is at the other end of these lines: each thing once, with all the lines to it. */
const itemsOf = (index, lines, end) => [...groupBy(lines, (l) => l[end])].map(([id, of]) => {
  const t = index.thing(id), said = (what) => [...new Set(of.map(what).filter(Boolean))].join(', ');
  return { t, of, how: said((l) => howOf(l, t, end === 'from')), words: said((l) => l.label), is: of.map((l) => l.is).find(Boolean), says: of.map((l) => l.says).join(' ') };
});

const wideOf = (items) => Math.ceil(Math.min(250, Math.max(120, ...items.map(({ t, title = t.name, how }) => 46 + Math.max(mono(title, 12.5), small(how))))));

/**
 * All of them on one side: how wide and how high that is, and where each one goes in it. A few are in a column, and each has
 * its own lines. Many are in as many columns as show best on a screen, and what they have in common is one line.
 */
function sideOf(items) {
  const n = items.length, each = n > 0 ? wideOf(items) : 0;
  if (n <= MANY) return { items, isMany: false, each, wide: each, high: n === 0 ? 0 : n * STEP - (STEP - HIGH), at: (i) => [0, i * STEP] };
  const wide = (columns) => 2 * ROOM + columns * (each + 10) - 10, high = (columns) => 2 * ROOM + Math.ceil(n / columns) * CLOSE - (CLOSE - HIGH);
  // With the middle and the other side next to it that is about 700 more, in a window that is about 1000 by 480.
  const size = (columns) => Math.min(1000 / (700 + wide(columns)), 480 / high(columns));
  let columns = 1;
  while (columns < n && size(columns + 1) > size(columns)) columns++;
  const rows = Math.ceil(n / columns);
  return { items: [...items].sort((a, b) => Number(Boolean(b.is)) - Number(Boolean(a.is))), isMany: true, each, wide: wide(columns), high: high(columns), at: (i) => [ROOM + Math.floor(i / rows) * (each + 10), ROOM + (i % rows) * CLOSE] };
}
/** The lines of a side that go together, as `[lines, how far down they start]`: from every one to every place it goes, or the same for many of them at once. */
function bundlesOf({ items, isMany, high, at }, end) {
  if (!isMany) return items.flatMap((item, i) => (item.of ? [...groupBy(item.of, (l) => l[end]).values()].map((of) => ({ of, item, y: at(i)[1] + HIGH / 2 })) : []));
  const all = [...groupBy(items.flatMap((item) => item.of || []), (l) => `${l[end]} ${l.is ?? ''} ${l.how === 'call'}`).values()];
  return all.map((of, i) => ({ of, item: undefined, y: high / 2 + (i - (all.length - 1) / 2) * 30 }));
}
/** What these lines say. They differ in what is at this end, so it's said of the first, and then who else that goes for. */
function saidOf(index, of, end) {
  const [[, first], ...others] = groupBy(of, (l) => l[end]);
  return first.map((l) => l.says).join(' ') + (others.length > 0 ? ` The same goes for ${names(others.map(([id]) => index.thing(id).name), 2)}.` : '');
}
/** What is written on them. */
const wordsOf = (of) => [...new Set(of.map((l) => l.label).filter(Boolean))].join(', ');

/** One that is a step away. What goes in first, like a line that isn't in the map, is a part of it. */
function besides(index, item, x, y, wide, ...first) {
  const { t, how, is } = item, bad = Boolean(is), runner = index.behind(t.id), ink = bad ? BAD : FAINT;
  return thing(t.id, item.says || t.says, first, box(x, y, wide, HIGH, { stroke: bad ? BAD : undefined, dash: t.gone && '5 4' }),
    runner && shape('rect', { x, y: y + 7, width: 4, height: HIGH - 14, rx: 2, fill: index.colourOf(t.id) }), symbolOf(t.away === 'outside' ? 'Outside' : t.kind, x + 13, y + 16, { stroke: ink }),
    text(x + 36, y + 20, item.title ?? t.name, { size: 12.5, bold: true, mono: true, max: wide - 44 }), text(x + 36, y + 36, how, { size: 11, fill: ink, max: wide - 44 }));
}

/** A line to something that isn't in the map as a line: a pod, or a Service that looks for something else. */
const join = (d, stroke, { dash = undefined, stopAt = undefined, tip = undefined, turn = 0 } = {}) => [
  shape('path', { d, fill: 'none', stroke, 'stroke-width': 2, 'stroke-dasharray': dash, 'stroke-linecap': 'round' }), tip && arrow(tip, turn, stroke), stopAt && stopSign(...stopAt)];

/**
 * How the lines go between the middle and a row of boxes above or below it, for the `n` boxes from `x0` on:
 * each one up or down, then over, and up or down again. They go over in the room next to that row, where
 * nothing else is, and the outer ones farthest from it, so that they don't cross.
 */
function rowOf(n, wide, x0, midAt, midWide) {
  const all = Array.from({ length: n }, (_, i) => ({ x: x0 + i * (wide + 12), box: x0 + i * (wide + 12) + wide / 2, mid: midAt + (midWide * (i + 1)) / (n + 1), over: 0 }));
  all.filter((one) => one.box < one.mid - 1).reverse().forEach((one, i) => { one.over = i; });
  all.filter((one) => one.box > one.mid + 1).forEach((one, i) => { one.over = i; });
  return { all, room: 26 + Math.max(0, ...all.map((one) => one.over)) * 8 + 14 };
}
/** From one point straight up or down to `y`, over to where the other one is, and straight on to that. */
function bend([x1, y1], [x2, y2], y) {
  const r = Math.min(8, Math.abs(x2 - x1) / 2), down = Math.sign(y2 - y1) * r, over = Math.sign(x2 - x1) * r;
  return `M${x1} ${y1}` + (r < 0.5 ? '' : `V${y - down}Q${x1} ${y} ${x1 + over} ${y}H${x2 - over}Q${x2} ${y} ${x2} ${y + down}`) + `V${y2}`;
}

/** Who else needs the same as the one in the middle. */
function others(index, order, t, id) {
  const all = new Set(index.into(t.id, 'uses', 'call').map((l) => l.from));
  return order.filter((one) => one !== id && all.has(one)).map(index.thing);
}

/** What the index says about lines, for a pod: it has those of what makes it, with itself in the place of that. */
function seenFrom(index, { id, of = id }) {
  const mine = (one) => (one === of ? id : one), swap = (l) => (of === id ? l : { ...l, from: mine(l.from), to: mine(l.to) });
  return {
    out: (one, ...how) => index.out(one === id ? of : one, ...how).map(swap),
    into: (one, ...how) => index.into(one === id ? of : one, ...how).map(swap),
  };
}

/** The drawing with this one in the middle. */
export function drawAbout(index, id, order) {
  const t = index.thing(id), me = t.of || id, isRun = Boolean(t.pods), colour = index.behind(id) ? index.colourOf(id) : REST;
  const { out, into } = seenFrom(index, t), heads = [], wires = [], things = [], ends = [];

  // What leads here, by way of its Services when it has any.
  const own = isRun ? into(id, 'serves').map((l) => ({ t: index.thing(l.from), of: [l], how: 'port ' + (index.thing(l.from).ports || []).join(', '), says: l.says, is: undefined })) : [];
  const lost = isRun ? index.lost(me).map((s) => ({ t: s, of: undefined, how: 'looks for ' + s.lost.asks, says: s.says, is: 'finds no pods' })) : [];
  const via = [...own, ...lost], doors = new Set([id, ...via.map((v) => v.t.id)]);
  const leads = itemsOf(index, [...doors].flatMap((one) => into(one, 'comes', 'route', 'call', ...(isRun ? [] : ['uses', 'serves']))).filter((l) => l.from !== id), 'from');
  // What it needs, or where it goes. A Service that finds nobody goes to who it was probably meant for.
  const needs = itemsOf(index, ['uses', 'comes', 'route', 'serves', 'rule', 'call', 'runs'].flatMap((how) => out(id, how)).filter((l) => !doors.has(l.to)), 'to');
  if (t.lost?.meant) needs.push({ t: index.thing(t.lost.meant), of: undefined, how: 'has ' + t.lost.have, words: '', is: 'finds no pods', says: index.thing(t.lost.meant).says });
  const rules = [...into(id, 'rule').map((l) => ({ t: index.thing(l.from), of: [l], title: index.thing(l.from).more, how: l.from.split('/')[0], says: l.says })),
    ...(isRun ? index.things.filter((r) => r.all).map((r) => ({ t: r, of: undefined, how: 'for everything here' })) : [])];
  const someRules = rules.slice(0, MOST), maker = t.of && index.thing(t.of), pods = isRun && t.kind !== 'Pod' ? [...t.pods].sort((a, b) => Number(a.state === 'ready') - Number(b.state === 'ready')) : [];
  const leadSide = sideOf(leads), viaSide = sideOf(via), needSide = sideOf(needs), leadLines = bundlesOf(leadSide, 'to'), needLines = bundlesOf(needSide, 'from');
  const also = new Map(isRun && !needSide.isMany ? needs.filter((n) => n.of?.some((l) => l.how === 'uses' || l.how === 'call')).map((n) => [n, others(index, order, n.t, me)]) : []);

  // How big the middle is, and where every column starts.
  const { words, good } = isRun ? readyOf(t) : { words: '', good: true }, row = isRun ? squaresWide(t.pods.length) : 0, kind = t.kind === 'Host' ? 'outside the cluster' : (isRun || t.kind === 'Node') && t.more ? `${t.kind}, ${t.more}` : t.kind;
  const midWide = Math.ceil(Math.min(340, Math.max(190, 62 + mono(t.name, 18), 62 + widthOf(kind, { size: 12 }), row > 0 ? 68 + row + widthOf(words, { size: 12, weight: 600 }) : 0))), midHigh = row > 0 ? 104 : 74;
  const said = (bundles) => Math.max(0, ...bundles.map(({ of }) => (wordsOf(of) ? labelWidth(wordsOf(of)) + 8 : 0)));
  const leadWide = leads.length > 0 ? leadSide.wide : isRun || isUsed(t) ? 150 : 0, viaWide = viaSide.wide;
  const viaAt = EDGE + (leads.length > 0 ? leadWide + said(leadLines) + TURN : 0), midAt = via.length > 0 ? viaAt + viaWide + TURN : EDGE + (leadWide > 0 ? leadWide + said(leadLines) + TURN : 0);
  const needAt = midAt + midWide + TURN + said(needLines), needWide = needSide.wide, center = midAt + midWide / 2;
  const means = (t.means || []).map((one) => wrap(one, 300, { size: 12.5 })), meansHigh = means.length > 0 ? 40 + means.reduce((sum, one) => sum + one.length * 18 + 6, 0) : 0;
  /** A row above or below, as close to the middle as it can be. */
  const across = (n, wide) => rowOf(n, wide, Math.max(EDGE, center - (n * (wide + 12) - 12) / 2), midAt, midWide);
  /** What is beside the middle, with its lines: from where to where, and how far up and down it goes from there. Many in a frame have theirs in one place, so there's room above and below those. */
  const beside = [
    leads.length > 0 && { from: EDGE, to: leadSide.isMany ? EDGE + leadWide : via.length > 0 ? viaAt : midAt, reach: leadSide.high / 2 + HEAD },
    via.length > 0 && { from: viaAt, to: midAt, reach: viaSide.high / 2 + HEAD },
    { from: needSide.isMany ? needAt : midAt + midWide, to: Infinity, reach: needs.length > 0 || meansHigh > 0 ? Math.max(needSide.high, meansHigh) / 2 + HEAD : 0 },
  ].filter(Boolean);
  /** How far up or down it is free for a row from here to there. */
  const past = (from, to) => Math.max(midHigh / 2, ...beside.filter((one) => one.from < to + 12 && one.to > from - 12).map((one) => one.reach));
  const ruleWide = rules.length > 0 ? wideOf(someRules) : 0, above = across(someRules.length, ruleWide), full = past(-Infinity, Infinity);
  const rulesUp = rules.length > 0 ? past(above.all[0].x, above.all.at(-1).x + ruleWide) + above.room + HIGH : 0, mid = EDGE + Math.max(full, rules.length > 0 ? rulesUp + HEAD : 0), startOf = (side) => mid - side.high / 2;
  const head = (x, y, says) => { heads.push(text(x, y, says, { bold: true, fill: DIM })); ends.push(x + widthOf(says, { size: 12, weight: 600 })); };
  /** @type {(y: number, i: number, n: number, room: number) => number} */
  const spread = (y, i, n, room) => y + (i - (n - 1) / 2) * Math.min(12, room / Math.max(1, n));

  const middle = know(thing(id, t.says, box(midAt, mid - midHigh / 2, midWide, midHigh, { r: 12 }), shape('rect', { x: midAt, y: mid - midHigh / 2, width: midWide, height: midHigh, rx: 12, fill: t.is && !isRun && t.lost ? BAD : colour, 'fill-opacity': 0.1, stroke: t.lost ? BAD : colour, 'stroke-width': 2.5 }),
    symbolOf(t.away === 'outside' ? 'Outside' : t.kind, midAt + 18, mid - midHigh / 2 + 17, { stroke: DIM, size: 18 }), text(midAt + 46, mid - midHigh / 2 + 32, t.name, { size: 18, bold: true, mono: true, max: midWide - 60 }),
    text(midAt + 46, mid - midHigh / 2 + 52, kind, { fill: DIM, max: midWide - 58 }),
    row > 0 && [squares(midAt + 46, mid + midHigh / 2 - 32, t.pods, colour), index.live && text(midAt + 46 + row + 6, mid + midHigh / 2 - 21.5, words, { bold: !good, fill: good ? DIM : BAD })]), { isAll: true });
  things.push(middle);
  /** Everything on one side, `x` from the left, and in a frame when there are many. */
  const put = (side, x) => {
    if (side.isMany) heads.push(shape('rect', { x, y: startOf(side), width: side.wide, height: side.high, rx: 10, fill: 'var(--bg1)' }));
    return side.items.map((item, i) => { const [dx, dy] = side.at(i); return [item, x + dx, startOf(side) + dy]; });
  };
  const inAll = (side) => (side.isMany ? `, ${side.items.length} in all` : '');

  const goesOn = new Map();
  for (const [i, v] of via.entries()) {
    const y = startOf(viaSide) + i * STEP, end = spread(mid, i, via.length, midHigh - 24), from = [viaAt + viaWide, y + HIGH / 2], d = `M${from.join(' ')}${curve(from, [midAt - 7, end])}`;
    if (v.of) { const w = know(wire(v.of, d, { tip: [midAt, end], stroke: colour, says: v.says }), { look: 'uses' }); wires.push(w); goesOn.set(v.t.id, w); }
    v.node = besides(index, v, viaAt, y, viaWide, v.of ? undefined : join(d, BAD, { dash: DASH.blocked, tip: [midAt, end], stopAt: [(from[0] + midAt) / 2, (from[1] + end) / 2] }));
    v.y = y + HIGH / 2;
  }
  // Many of them have a line together, and that one keeps only those lit that you point at.
  const nodeOf = new Map([{ t, node: middle }, ...via].map((one) => [one.t.id, one.node])), endsOf = (of) => [...new Set(of.flatMap((l) => [l.from, l.to]))].map((one) => nodeOf.get(one));
  const keep = (side, item, node) => { nodeOf.set(item.t.id, node); things.push(side.isMany ? know(node, { ends: [middle] }) : node); };
  for (const [l, x, y] of put(leadSide, EDGE)) keep(leadSide, l, besides(index, l, x, y, leadSide.each));
  // One that calls two of its Services has a line to each.
  for (const bundle of leadLines) {
    const { of, item } = bundle, [one] = of, y = startOf(leadSide) + bundle.y, v = via.find((s) => s.t.id === one.to), all = leadLines.filter((other) => other.of[0].to === one.to), at = v ? viaAt : midAt, end = spread(v ? v.y : mid, all.indexOf(bundle), all.length, v ? HIGH - 12 : midHigh - 20);
    const from = [EDGE + leadWide + said(leadLines), y], isBlocked = one.is === 'a rule blocks it', isWay = one.how !== 'call', what = wordsOf(of);
    wires.push(know(wire(of, `M${EDGE + leadWide} ${y}H${from[0]}${curve(from, [at - 7, end])}`, {
      tip: [at, end], stroke: one.is ? BAD : one.how !== 'uses' ? colour : item ? index.colourOf(one.from) : REST, dash: isBlocked ? DASH.blocked : isWay ? undefined : DASH.calls, says: item ? of.map((o) => o.says).join(' ') : saidOf(index, of, 'from'),
      words: what && label(EDGE + leadWide + 6, y, what, one.is ? BAD : undefined), stopAt: isBlocked ? [(from[0] + at) / 2, (y + end) / 2] : undefined,
    }), { look: isBlocked ? 'blocked' : one.is ? 'nobody' : isWay ? 'uses' : 'call', along: v && goesOn.get(one.to), ends: item ? undefined : endsOf(of) }));
  }
  things.push(...via.map((v) => v.node));
  if (leads.length > 0 || via.length > 0) head(leads.length > 0 ? EDGE : viaAt, startOf(leads.length > 0 ? leadSide : viaSide) - 12, (isUsed(t) ? 'Who uses it' : 'What leads here') + inAll(leadSide));
  else if (leadWide > 0) heads.push(text(EDGE, mid + 4, isUsed(t) ? 'Nothing here uses it.' : t.kind === 'CronJob' || t.kind === 'Job' ? 'It starts by itself.' : 'Nothing here leads to it.', { fill: isUsed(t) ? 'var(--warn)' : DIM }));

  let right = midAt + midWide;
  /** The way from the middle to there, for the one that is `i` of `n`, and the place halfway. */
  const wayTo = (y, i, n) => {
    const from = [midAt + midWide, spread(mid, i, n, midHigh - 24)], end = needAt - said(needLines);
    return { d: `M${from.join(' ')}${curve(from, [end - (end === needAt ? 7 : 0), y])}` + (end === needAt ? '' : `H${needAt - 7}`), half: [(from[0] + end) / 2, (from[1] + y) / 2] };
  };
  if (needs.length > 0) right = needAt + needWide;
  for (const [n, atX, atY] of put(needSide, needAt)) {
    const y = atY + HIGH / 2, { d, half } = wayTo(y, 0, 1);
    const node = besides(index, n, atX, atY, needSide.each, n.of ? undefined : join(d, BAD, { dash: DASH.blocked, tip: [needAt, y], stopAt: half }));
    if (also.has(n)) {
      const all = also.get(n), some = all.length > 4 ? all.slice(0, 3) : all, group = shape('g', { 'data-also': n.t.id });
      let x = needAt + needWide + 14;
      for (const one of some) {
        const wide = 15 + widthOf(one.name, { mono: true });
        group.append(shape('g', { 'data-open': one.id }, shape('rect', { x: x - 3, y: y - 12, width: wide + 6, height: 24, fill: 'transparent' }), shape('rect', { x, y: y - 5, width: 10, height: 10, rx: 2.5, fill: index.colourOf(one.id) }), text(x + 15, y + 4, one.name, { mono: true })));
        x += wide + 14;
      }
      if (some.length < all.length) { const more = `and ${all.length - some.length} more`; group.append(text(x, y + 4, more, { fill: FAINT })); x += widthOf(more); }
      if (all.length === 0) { group.append(text(x, y + 4, 'nobody', { fill: FAINT })); x += 44; }
      node.append(group);
      right = Math.max(right, x);
    }
    keep(needSide, n, node);
  }
  for (const [i, { of, item, y: down }] of needLines.entries()) {
    const [one] = of, is = item ? item.is : one.is, y = startOf(needSide) + down, { d, half } = wayTo(y, i, needLines.length), isBlocked = is === 'a rule blocks it', isCall = one.how === 'call', what = wordsOf(of);
    wires.push(know(wire(of, d, {
      tip: [needAt, y], stroke: is ? BAD : one.how === 'uses' ? colour : item && index.behind(one.to) ? index.colourOf(one.to) : REST, dash: isBlocked ? DASH.blocked : isCall || is ? DASH.calls : undefined, says: item ? item.says : saidOf(index, of, 'to'),
      words: what && label(needAt - 14 - labelWidth(what), y, what, is ? BAD : undefined), stopAt: isBlocked ? half : undefined,
    }), { look: isBlocked ? 'blocked' : is ? 'nobody' : isCall ? 'call' : one.how === 'runs' ? 'runs' : 'uses', ends: item ? undefined : endsOf(of) }));
  }
  if (needs.length > 0) {
    head(needAt, startOf(needSide) - 12, (isRun ? 'What it needs' : t.kind === 'Node' ? 'What runs on it' : t.lost ? 'Who it was probably meant for' : t.kind === 'Service' || out(id, 'rule').length > 0 ? "What it's for" : 'Where it goes') + inAll(needSide));
    if (also.size > 0) head(needAt + needWide + 14, startOf(needSide) - 12, 'Who else needs that');
  }
  if (means.length > 0) {
    let y = mid - meansHigh / 2 + 22;
    heads.push(shape('rect', { x: needAt, y: mid - meansHigh / 2, width: 336, height: meansHigh, rx: 10, fill: 'var(--bg1)' }), text(needAt + 18, y, 'If you change it', { size: 13, bold: true }));
    for (const one of means) { y += 6; for (const line of one) heads.push(text(needAt + 18, y += 18, line, { size: 12.5, fill: DIM })); }
    right = Math.max(right, needAt + 336);
  }
  if (t.all) { heads.push(text(needAt, mid + 4, "It's for everything here.", { fill: DIM })); right = needAt + 150; }

  const andMore = (all) => (all.length > MOST ? `. And ${all.length - MOST} more.` : '');
  if (rules.length > 0) {
    const y = mid - rulesUp;
    head(above.all[0].x, y - 12, 'The rules for it' + andMore(rules));
    for (const [i, r] of someRules.entries()) {
      const one = above.all[i], tip = [one.mid, mid - midHigh / 2], d = bend([one.box, y + HIGH], [one.mid, tip[1] - 7], y + HIGH + 14 + one.over * 8);
      if (r.of) wires.push(know(wire(r.of, d, { tip, turn: 90, stroke: REST, says: r.says }), { look: 'uses' }));
      things.push(besides(index, r, one.x, y, ruleWide, r.of ? undefined : join(d, REST, { tip, turn: 90 })));
      right = Math.max(right, one.x + ruleWide);
    }
  }
  let bottom = mid + full;
  if (pods.length > 0) {
    const items = pods.slice(0, MOST).map((p) => ({ t: { ...index.thing('Pod/' + p.name), gone: !p.node }, how: p.node ? 'on ' + p.node : 'has no node', is: p.state === 'stuck' ? "a pod isn't ready" : undefined }));
    const wide = wideOf(items), below = across(items.length, wide), y = mid + past(below.all[0].x, below.all.at(-1).x + wide) + below.room;
    for (const [i, p] of items.entries()) {
      const one = below.all[i];
      things.push(besides(index, p, one.x, y, wide, join(bend([one.mid, mid + midHigh / 2], [one.box, y], y - 14 - one.over * 8), p.is ? BAD : colour, { dash: p.is && DASH.blocked })));
      right = Math.max(right, one.x + wide);
    }
    head(below.all[0].x, y + HIGH + 20, (pods.length === 1 ? 'Its pod, and the node it is on' : 'Its pods, and the node each one is on') + andMore(pods));
    bottom = Math.max(bottom, y + HIGH + 24);
  }
  if (maker) {
    const items = [{ t: maker, how: maker.pods.length === 1 ? 'makes it' : `makes it, and ${maker.pods.length - 1} more like it`, is: undefined, says: maker.says }], wide = wideOf(items), x = Math.max(EDGE, center - wide / 2), y = mid + past(x, x + wide) + 40;
    things.push(besides(index, items[0], x, y, wide, join(`M${center} ${mid + midHigh / 2}V${y}`, colour)));
    right = Math.max(right, x + wide);
    bottom = Math.max(bottom, y + HIGH);
  }
  const [width, height] = [Math.max(right, ...ends) + EDGE, bottom + EDGE].map(Math.ceil);
  return shape('svg', { viewBox: `0 0 ${width} ${height}`, width, height }, heads, wires, things);
}
