/*
  One thing in the middle, with everything that is one step away from it: what leads there on the left,
  by way of its Services, what it needs on the right with who else needs that, the rules for it above,
  and its pods below.
*/

import { arrow, box, curve, DASH, know, label, labelWidth, lines as wrap, shape, stopSign, symbolOf, text, thing, widthOf, wire } from './mapdraw.js';
import { groupBy } from './maplayout.js';
import { readyOf, squares, squaresWide } from './maptraffic.js';

const DIM = 'var(--dim)', FAINT = 'var(--faint)', BAD = 'var(--bad)', REST = 'var(--map-rest)';
/** The room around it, how high a box is, from the top of one to the next, and how much room lines have to turn. */
const EDGE = 24, HIGH = 46, STEP = 57, TURN = 58, HEAD = 22;
/** How many rules and how many pods are drawn. What matters most comes first, and the rest is a number. */
const MOST = 7;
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
const tallOf = (n) => (n === 0 ? 0 : n * STEP - (STEP - HIGH));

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
  const also = new Map(isRun ? needs.filter((n) => n.of?.some((l) => l.how === 'uses' || l.how === 'call')).map((n) => [n, others(index, order, n.t, me)]) : []);

  // How big the middle is, and where every column starts.
  const { words, good } = isRun ? readyOf(t) : { words: '', good: true }, row = isRun ? squaresWide(t.pods.length) : 0, kind = t.kind === 'Host' ? 'outside the cluster' : (isRun || t.kind === 'Node') && t.more ? `${t.kind}, ${t.more}` : t.kind;
  const midWide = Math.ceil(Math.min(340, Math.max(190, 62 + mono(t.name, 18), 62 + widthOf(kind, { size: 12 }), row > 0 ? 68 + row + widthOf(words, { size: 12, weight: 600 }) : 0))), midHigh = row > 0 ? 104 : 74;
  const said = (items) => Math.max(0, ...items.map((i) => (i.words ? labelWidth(i.words) + 8 : 0)));
  const leadWide = leads.length > 0 ? wideOf(leads) : isRun || isUsed(t) ? 150 : 0, viaWide = via.length > 0 ? wideOf(via) : 0;
  const viaAt = EDGE + (leads.length > 0 ? leadWide + said(leads) + TURN : 0), midAt = via.length > 0 ? viaAt + viaWide + TURN : EDGE + (leadWide > 0 ? leadWide + said(leads) + TURN : 0);
  const needAt = midAt + midWide + TURN + said(needs), needWide = needs.length > 0 ? wideOf(needs) : 0, center = midAt + midWide / 2;
  const means = (t.means || []).map((one) => wrap(one, 300, { size: 12.5 })), meansHigh = means.length > 0 ? 40 + means.reduce((sum, one) => sum + one.length * 18 + 6, 0) : 0;
  /** A row above or below, as close to the middle as it can be. */
  const across = (n, wide) => rowOf(n, wide, Math.max(EDGE, center - (n * (wide + 12) - 12) / 2), midAt, midWide);
  const ruleWide = rules.length > 0 ? wideOf(someRules) : 0, above = across(someRules.length, ruleWide);
  const top = EDGE + (rules.length > 0 ? HEAD + HIGH + above.room : 0), tall = Math.max(midHigh, meansHigh, ...[leads, via, needs].map((all) => tallOf(all.length) + HEAD));
  const mid = top + tall / 2 + (tall > midHigh ? HEAD / 2 : 0), startOf = (n) => mid - tallOf(n) / 2;
  const head = (x, y, says) => { heads.push(text(x, y, says, { bold: true, fill: DIM })); ends.push(x + widthOf(says, { size: 12, weight: 600 })); };
  /** @type {(y: number, i: number, n: number, room: number) => number} */
  const spread = (y, i, n, room) => y + (i - (n - 1) / 2) * Math.min(12, room / Math.max(1, n));

  const middle = know(thing(id, t.says, box(midAt, mid - midHigh / 2, midWide, midHigh, { r: 12 }), shape('rect', { x: midAt, y: mid - midHigh / 2, width: midWide, height: midHigh, rx: 12, fill: t.is && !isRun && t.lost ? BAD : colour, 'fill-opacity': 0.1, stroke: t.lost ? BAD : colour, 'stroke-width': 2.5 }),
    symbolOf(t.away === 'outside' ? 'Outside' : t.kind, midAt + 18, mid - midHigh / 2 + 17, { stroke: DIM, size: 18 }), text(midAt + 46, mid - midHigh / 2 + 32, t.name, { size: 18, bold: true, mono: true, max: midWide - 60 }),
    text(midAt + 46, mid - midHigh / 2 + 52, kind, { fill: DIM, max: midWide - 58 }),
    row > 0 && [squares(midAt + 46, mid + midHigh / 2 - 32, t.pods, colour), index.live && text(midAt + 46 + row + 6, mid + midHigh / 2 - 21.5, words, { bold: !good, fill: good ? DIM : BAD })]), { isAll: true });
  things.push(middle);

  const goesOn = new Map();
  for (const [i, v] of via.entries()) {
    const y = startOf(via.length) + i * STEP, end = spread(mid, i, via.length, midHigh - 24), from = [viaAt + viaWide, y + HIGH / 2], d = `M${from.join(' ')}${curve(from, [midAt - 7, end])}`;
    if (v.of) { const w = know(wire(v.of, d, { tip: [midAt, end], stroke: colour, says: v.says }), { look: 'uses' }); wires.push(w); goesOn.set(v.t.id, w); }
    v.node = besides(index, v, viaAt, y, viaWide, v.of ? undefined : join(d, BAD, { dash: DASH.blocked, tip: [midAt, end], stopAt: [(from[0] + midAt) / 2, (from[1] + end) / 2] }));
    v.y = y + HIGH / 2;
  }
  for (const [i, l] of leads.entries()) {
    const y = startOf(leads.length) + i * STEP + HIGH / 2, flat = said(leads);
    things.push(besides(index, l, EDGE, y - HIGH / 2, leadWide));
    // One that calls two of its Services has a line to each.
    for (const of of groupBy(l.of, (one) => one.to).values()) {
      const [one] = of, v = via.find((s) => s.t.id === one.to), all = leads.filter((other) => other.of.some((o) => o.to === one.to)), at = v ? viaAt : midAt, end = spread(v ? v.y : mid, all.indexOf(l), all.length, v ? HIGH - 12 : midHigh - 20);
      const from = [EDGE + leadWide + flat, y], isBlocked = one.is === 'a rule blocks it', isWay = one.how !== 'call', what = [...new Set(of.map((o) => o.label).filter(Boolean))].join(', ');
      wires.push(know(wire(of, `M${EDGE + leadWide} ${y}H${from[0]}${curve(from, [at - 7, end])}`, {
        tip: [at, end], stroke: one.is ? BAD : one.how === 'uses' ? index.colourOf(one.from) : colour, dash: isBlocked ? DASH.blocked : isWay ? undefined : DASH.calls, says: of.map((o) => o.says).join(' '),
        words: what && label(EDGE + leadWide + 6, y, what, one.is ? BAD : undefined), stopAt: isBlocked ? [(from[0] + at) / 2, (y + end) / 2] : undefined,
      }), { look: isBlocked ? 'blocked' : one.is ? 'nobody' : isWay ? 'uses' : 'call', along: v && goesOn.get(one.to) }));
    }
  }
  things.push(...via.map((v) => v.node));
  if (leads.length > 0 || via.length > 0) head(leads.length > 0 ? EDGE : viaAt, (leads.length > 0 ? startOf(leads.length) : startOf(via.length)) - 12, isUsed(t) ? 'Who uses it' : 'What leads here');
  else if (leadWide > 0) heads.push(text(EDGE, mid + 4, isUsed(t) ? 'Nothing here uses it.' : t.kind === 'CronJob' || t.kind === 'Job' ? 'It starts by itself.' : 'Nothing here leads to it.', { fill: isUsed(t) ? 'var(--warn)' : DIM }));

  let right = midAt + midWide;
  for (const [i, n] of needs.entries()) {
    const y = startOf(needs.length) + i * STEP + HIGH / 2, start = spread(mid, i, needs.length, midHigh - 24), end = needAt - said(needs), from = [midAt + midWide, start];
    const isBlocked = n.is === 'a rule blocks it', isCall = n.of?.[0].how === 'call', d = `M${from.join(' ')}${curve(from, [end - (end === needAt ? 7 : 0), y])}` + (end === needAt ? '' : `H${needAt - 7}`), sign = [(from[0] + end) / 2, (start + y) / 2];
    if (n.of) {
      wires.push(know(wire(n.of, d, {
        tip: [needAt, y], stroke: n.is ? BAD : n.of[0].how === 'uses' ? colour : index.behind(n.t.id) ? index.colourOf(n.t.id) : REST, dash: isBlocked ? DASH.blocked : isCall || n.is ? DASH.calls : undefined, says: n.says,
        words: n.words && label(needAt - 14 - labelWidth(n.words), y, n.words, n.is ? BAD : undefined), stopAt: isBlocked ? sign : undefined,
      }), { look: isBlocked ? 'blocked' : n.is ? 'nobody' : isCall ? 'call' : n.of[0].how === 'runs' ? 'runs' : 'uses' }));
    }
    const node = besides(index, n, needAt, y - HIGH / 2, needWide, n.of ? undefined : join(d, BAD, { dash: DASH.blocked, tip: [needAt, y], stopAt: sign }));
    right = Math.max(right, needAt + needWide);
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
    things.push(node);
  }
  if (needs.length > 0) {
    head(needAt, startOf(needs.length) - 12, isRun ? 'What it needs' : t.kind === 'Node' ? 'What runs on it' : t.lost ? 'Who it was probably meant for' : t.kind === 'Service' || out(id, 'rule').length > 0 ? "What it's for" : 'Where it goes');
    if (also.size > 0) head(needAt + needWide + 14, startOf(needs.length) - 12, 'Who else needs that');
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
    const y = EDGE + HEAD - 6;
    head(above.all[0].x, EDGE + 4, 'The rules for it' + andMore(rules));
    for (const [i, r] of someRules.entries()) {
      const one = above.all[i], tip = [one.mid, mid - midHigh / 2], d = bend([one.box, y + HIGH], [one.mid, tip[1] - 7], y + HIGH + 14 + one.over * 8);
      if (r.of) wires.push(know(wire(r.of, d, { tip, turn: 90, stroke: REST, says: r.says }), { look: 'uses' }));
      things.push(besides(index, r, one.x, y, ruleWide, r.of ? undefined : join(d, REST, { tip, turn: 90 })));
      right = Math.max(right, one.x + ruleWide);
    }
  }
  let bottom = top + tall + (tall > midHigh ? HEAD : 0);
  if (pods.length > 0) {
    const items = pods.slice(0, MOST).map((p) => ({ t: { ...index.thing('Pod/' + p.name), gone: !p.node }, how: p.node ? 'on ' + p.node : 'has no node', is: p.state === 'stuck' ? "a pod isn't ready" : undefined }));
    const wide = wideOf(items), below = across(items.length, wide), y = bottom + below.room;
    for (const [i, p] of items.entries()) {
      const one = below.all[i];
      things.push(besides(index, p, one.x, y, wide, join(bend([one.mid, mid + midHigh / 2], [one.box, y], y - 14 - one.over * 8), p.is ? BAD : colour, { dash: p.is && DASH.blocked })));
      right = Math.max(right, one.x + wide);
    }
    head(below.all[0].x, y + HIGH + 20, (pods.length === 1 ? 'Its pod, and the node it is on' : 'Its pods, and the node each one is on') + andMore(pods));
    bottom = y + HIGH + 24;
  }
  if (maker) {
    const items = [{ t: maker, how: maker.pods.length === 1 ? 'makes it' : `makes it, and ${maker.pods.length - 1} more like it`, is: undefined, says: maker.says }], wide = wideOf(items), y = bottom + 40, x = Math.max(EDGE, center - wide / 2);
    things.push(besides(index, items[0], x, y, wide, join(`M${center} ${mid + midHigh / 2}V${y}`, colour)));
    right = Math.max(right, x + wide);
    bottom = y + HIGH;
  }
  const [width, height] = [Math.max(right, ...ends) + EDGE, bottom + EDGE].map(Math.ceil);
  return shape('svg', { viewBox: `0 0 ${width} ${height}`, width, height }, heads, wires, things);
}
