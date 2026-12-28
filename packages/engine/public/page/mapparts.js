/*
  Parts: what belongs together, and what do they share?

  Each thing that runs is a band with everything that is only for that one. What several use stands beside
  the bands, and only that gets lines. Everything in the namespace is in here somewhere, once.
*/

import { box, curve, cutInside, know, link, shape, symbolOf, text, thing, widthOf, wire } from './mapdraw.js';
import { bestColumns, groupBy, stack } from './maplayout.js';
import { portsFor, readyOf, squares, squaresWide } from './maptraffic.js';

const DIM = 'var(--dim)', FAINT = 'var(--faint)', BAD = 'var(--bad)', WARN = 'var(--warn)';
const EDGE = 24, HEAD = 52, CHIP = 26, STEP = 32, BAND = 50, BETWEEN = 8, APART = 40;
/** How wide the chips of a band may get before they go on on the next line: ways in, its own things, rules. */
/** @type {[string, number][]} */
const COLUMNS = [['Way in', 280], ['Settings and storage of its own', 320], ['Rules for it', 340]];

/** What to call each kind when you pick what stays lit. */
export const KIND_WORDS = {
  Ingress: 'Ingresses', HTTPRoute: 'HTTPRoutes', Service: 'Services', ConfigMap: 'ConfigMaps', Secret: 'Secrets', PersistentVolumeClaim: 'Storage',
  NetworkPolicy: 'Network rules', HorizontalPodAutoscaler: 'Autoscaling', PodDisruptionBudget: 'Disruption budgets', ServiceAccount: 'Service accounts',
};
const kindOf = (t) => (KIND_WORDS[t.kind] ? [KIND_WORDS[t.kind]] : []);
const mono = (words, size = 12, weight = 400) => widthOf(words, { size, weight, mono: true }), small = (words) => widthOf(words, { size: 11 });

/**
 * Something small that belongs to one of them: a symbol, a name with the `ports` it has, and in a word how it is used.
 * When there isn't room for both, that word gets at least a third of it, and ports more than half of what is left.
 */
function chip(t, says, name, how = '', { bad = false, warn = false, who = undefined, most = 400, ports = [] } = {}) {
  const words = [name, ports.join(', ')].filter(Boolean).join(' '), room = most - 48, beside = Math.ceil(Math.min(small(how), Math.max(room / 3, room - mono(words)))), extra = how === '' ? 0 : beside + 7;
  const wide = Math.min(most, 41 + mono(words) + extra), left = wide - 40 - extra, some = ports.length > 0 ? portsFor({ ports }, name === '' ? left : Math.max(left * 0.6, left - mono(name + ' '))) : '', ink = bad ? BAD : warn ? WARN : undefined;
  return {
    id: t.id, wide,
    /** The same in words. Without the symbol it takes the kind to know what a name is of. */
    said: (words === t.name ? t.kind + ' ' : '') + words + (how === '' ? '' : ` (${how})`),
    draw: (x, y) => know(thing(t.id, says, box(x, y, wide, CHIP, { r: 6, stroke: ink, fill: bad ? 'var(--map-bad-bg)' : undefined }), symbolOf(t.kind, x + 9, y + 6.5, { stroke: ink, size: 13 }),
      text(x + 30, y + 17, some === '' || name === '' ? name + some : cutInside(name, left - mono(' ' + some), { size: 12, weight: 400, mono: true }) + ' ' + some, { mono: true, both: true, max: left }), how !== '' && text(x + wide - 10, y + 17, how, { size: 11, fill: bad ? BAD : FAINT, end: true, max: beside })),
    { about: { who: who && [who], kind: kindOf(t), is: t.is } }),
  };
}

/** Chips next to each other, going on on the next line when it is full: `[chip, x, y]`, and how many lines that took. */
function flow(chips, wide) {
  let [x, row] = [0, 0];
  const placed = chips.map((c) => {
    if (x > 0 && x + c.wide > wide) { x = 0; row++; }
    const at = [c, x, row * STEP];
    x += c.wide + 8;
    return at;
  });
  return { placed, rows: chips.length === 0 ? 0 : row + 1 };
}
const allIn = (chips) => chips.reduce((sum, c) => sum + c.wide + 8, -8);

const HOW = { env: 'at the start', file: 'as files', image: 'for its image' };

/** What is only for this one, in the three groups of a band. */
function ownOf(index, r, isShared) {
  const [ways, needs, limits] = COLUMNS.map(([, most]) => ({ who: r.name, most }));
  const isOwn = (l, id) => !isShared(id);
  const services = index.own(r.id).map((s) => chip(s, s.says, s.name === r.name && s.ports.length > 0 ? '' : s.name, s.is ? 'no such port' : '', { ...ways, bad: Boolean(s.is), ports: s.ports }));
  const lost = index.lost(r.id).map((s) => chip(s, s.says, s.name, "doesn't find it", { ...ways, bad: true }));
  const entries = [...new Set(index.own(r.id).flatMap((s) => index.into(s.id, 'route')).map((l) => l.from))].filter((id) => !isShared(id)).map(index.thing).map((t) => chip(t, t.says, t.more, '', ways));
  const uses = index.out(r.id, 'uses').filter((l) => isOwn(l, l.to) && l.by !== 'account').map((l) => {
    const t = index.thing(l.to);
    return chip(t, l.says, t.name, l.is ? "isn't there" : HOW[l.by] ?? t.more ?? '', { ...needs, bad: Boolean(l.is) });
  });
  const rules = index.into(r.id, 'rule').filter((l) => isOwn(l, l.from)).map((l) => { const t = index.thing(l.from); return chip(t, l.says, t.more || t.name, '', limits); });
  const account = index.out(r.id, 'uses').filter((l) => isOwn(l, l.to) && l.by === 'account').map((l) => chip(index.thing(l.to), l.says, index.thing(l.to).name, '', limits));
  return [[...services, ...lost, ...entries], uses, [...rules, ...account]];
}

/** What stands beside the bands: something several of them use, with a row for each of those. */
function sharedBox(index, t, order) {
  const isFrom = !['ConfigMap', 'Secret', 'PersistentVolumeClaim', 'ServiceAccount'].includes(t.kind);
  const lines = isFrom ? index.out(t.id, 'route', 'rule', 'serves') : index.into(t.id, 'uses');
  const users = [...groupBy(lines, (l) => index.behind(isFrom ? l.to : l.from)?.id).entries()].filter(([id]) => id !== undefined)
    .map(([id, all]) => ({ r: index.thing(id), all, how: all.map((l) => l.as).filter(Boolean).join(', ') })).sort((a, b) => order.indexOf(a.r.id) - order.indexOf(b.r.id));
  const certificates = index.out(t.id, 'uses'), count = users.length;
  const sub = t.kind === 'Ingress' || t.kind === 'HTTPRoute' ? t.more : `${t.kind}, ${isFrom ? 'for ' + count + ' of them' : count + ' use it'}`;
  const top = 48, row = 21, high = top + (users.length + certificates.length) * row + 8, rowAt = (i) => top + i * row;
  /** How wide the row of one of them gets, with this much of how it's used. The name comes first. */
  const rowWide = ({ r, how }, most) => 50 + mono(r.name, 11, 600) + (how ? Math.min(most, mono(how, 11)) + 8 : 0);
  const wide = Math.ceil(Math.max(190, Math.min(320, Math.max(46 + mono(t.name, 13, 600), 46 + small(sub), ...users.map((u) => rowWide(u, 320)), ...certificates.map((l) => 120 + mono(index.thing(l.to).name, 11)))), ...users.map((u) => Math.min(420, rowWide(u, 120)))));
  return {
    t, isFrom, users, ids: [t.id, ...certificates.map((l) => l.to)], high, wide, middleOf: (i) => rowAt(i) + row / 2,
    draw: (x, y, w) => know(thing(t.id, t.says, box(x, y, w, high), symbolOf(t.kind, x + 12, y + 12), text(x + 34, y + 23, t.name, { size: 13, bold: true, mono: true, max: w - 44 }), text(x + 34, y + 39, sub, { size: 11, fill: FAINT, max: w - 44 }),
      users.map(({ r, all, how }, i) => know(link(all, all.map((l) => l.says).join(' '), shape('rect', { x: x + 4, y: y + rowAt(i), width: w - 8, height: row, fill: 'transparent' }),
        shape('rect', { x: x + 13, y: y + rowAt(i) + 6, width: 9, height: 9, rx: 2.5, fill: index.colourOf(r.id) }), text(x + 29, y + rowAt(i) + 14.5, r.name, { size: 11, bold: true, mono: true, max: how ? Math.max(w * 0.6, w - 138) - 29 : w - 39 }),
        how && text(x + w - 10, y + rowAt(i) + 14.5, how, { size: 11, mono: true, fill: FAINT, end: true, max: w - 47 - Math.min(Math.max(w * 0.6, w - 138) - 29, mono(r.name, 11, 600)) })), { about: { who: [r.name], kind: kindOf(t), is: t.is } })),
      certificates.map((l, i) => { const s = index.thing(l.to), yy = y + rowAt(users.length + i); return know(thing(s.id, l.says, shape('rect', { x: x + 4, y: yy, width: w - 8, height: row, fill: 'transparent' }), symbolOf('Secret', x + 11, yy + 4, { size: 13 }), text(x + 29, yy + 14.5, s.name, { size: 11, mono: true, max: w - 110 }), text(x + w - 10, yy + 14.5, 'certificate', { size: 11, fill: FAINT, end: true })), { about: { kind: ['Secrets'] } }); })),
    { about: { kind: kindOf(t), is: t.is } }),
  };
}

/** What belongs to none of them, in rows at the bottom, by why. */
function restOf(index, drawn) {
  const left = index.things.filter((t) => !drawn.has(t.id) && !['Outside', 'Door', 'Host'].includes(t.kind) && t.away !== 'namespace' && !(t.gone && t.kind === 'Service'));
  const groups = [
    ['For everything here', (t) => t.all], ['Nothing here uses', (t) => t.is?.includes('nothing uses it')], ['For nobody here', (t) => t.is?.includes('is for nobody') || t.is?.includes('finds no pods')], ['Names for something outside', (t) => t.away === 'outside'], ['On their own', () => true],
  ];
  return groups.map(([words, is]) => {
    const mine = left.filter(is);
    for (const t of mine) left.splice(left.indexOf(t), 1);
    return [words, mine.map((t) => chip(t, t.says, t.name, t.more ?? '', { warn: Boolean(t.is) })), mine.some((t) => t.is)];
  }).filter(([, chips]) => chips.length > 0);
}

/** What there is of each: the bands in this order, what stands beside them, and what is left. */
export function partsOf(index, order) {
  /** What more than one of them uses, or is for. */
  const isShared = (() => {
    const users = new Map(), add = (id, r) => { if (r) users.set(id, (users.get(id) || new Set()).add(r.id)); };
    for (const l of index.lines) {
      if (l.how === 'uses') add(l.to, index.thing(l.from)?.pods && index.thing(l.from));
      if (l.how === 'route' || l.how === 'rule' || l.how === 'serves') add(l.from, index.behind(l.to));
      if (l.how === 'route' && !index.behind(l.to)) add(l.from, { id: l.to });
    }
    return (id) => (users.get(id)?.size ?? 0) > 1;
  })();
  const bands = order.map(index.thing).map((r) => ({ r, groups: ownOf(index, r, isShared) }));
  const boxes = index.things.filter((t) => isShared(t.id)).map((t) => sharedBox(index, t, order)).filter((b) => b.users.length > 0);
  const drawn = new Set([...order, ...bands.flatMap((b) => b.groups.flat().map((c) => c.id)), ...boxes.flatMap((b) => b.ids)]);
  return { bands, boxes, rest: restOf(index, drawn) };
}

/** The drawing, with what runs in this order. */
export function drawParts(index, order) {
  const { bands, boxes: shared, rest } = partsOf(index, order), runs = bands.map((b) => b.r);
  const wide = COLUMNS.map(([words, most], i) => { const need = Math.max(...bands.map((b) => Math.min(most, allIn(b.groups[i])))); return need > 0 ? Math.max(need, widthOf(words, { size: 12, weight: 600 })) : 0; });
  const names = Math.min(300, Math.max(96, ...runs.map((r) => mono(r.name, 13.5, 600)), ...runs.map((r) => squaresWide(r.pods.length) + 50), ...runs.map((r) => (r.pods.length === 0 && r.more ? small(r.more) : 0))));
  const starts = [EDGE + 38 + names + 26];
  wide.forEach((w, i) => starts.push(starts[i] + (w > 0 ? w + 26 : 0)));
  const right = starts.at(-1) - (starts.at(-1) > starts[0] ? 12 : 0), step = right - EDGE + APART;
  for (const b of bands) {
    b.flows = b.groups.map((chips, i) => flow(chips, wide[i]));
    b.high = Math.max(BAND, Math.max(...b.flows.map((f) => f.rows)) * STEP + 12);
  }
  // The lines to what stands beside them need the room there. Without any of those they can go on in a next column.
  const columnsOf = (n) => Array.from({ length: n }, (_, i) => bands.slice(i * Math.ceil(bands.length / n), (i + 1) * Math.ceil(bands.length / n))), underOf = (all) => HEAD - BETWEEN + Math.max(...all.map((column) => column.reduce((sum, b) => sum + b.high + BETWEEN, 0)));
  const columns = columnsOf(shared.length > 0 ? 1 : bestColumns(bands.length, (n) => [2 * EDGE - APART + n * step, underOf(columnsOf(n)) + EDGE])), under = underOf(columns);
  columns.forEach((column, i) => { let y = HEAD; for (const b of column) { Object.assign(b, { left: i * step, top: y }); y += b.high + BETWEEN; } });

  const node = (b) => {
    const { r, left, top, high } = b, colour = index.colourOf(r.id), { words, good, all, ink } = readyOf(r), row = squaresWide(r.pods.length), low = r.pods.length > 0 ? (good ? '' : words.replace(' ready', '')) : r.more || (index.live ? all === 0 ? '' : 'no pods' : r.wants === undefined ? '' : `asks for ${r.wants} pod${r.wants === 1 ? '' : 's'}`);
    const bad = !good && index.live;
    return know(thing(r.id, r.says,
      know(shape('g', { class: 'maphead' }, shape('rect', { x: left + EDGE, y: top, width: right - EDGE, height: high, rx: 8, fill: colour, 'fill-opacity': 0.1 }), shape('rect', { x: left + EDGE, y: top, width: 5, height: high, rx: 2.5, fill: colour }), symbolOf(r.kind, left + EDGE + 15, top + 8),
        text(left + EDGE + 36, top + 20, r.name, { size: 13.5, bold: true, mono: true, max: names }), squares(left + EDGE + 36, top + 28, r.pods, colour), low !== '' && text(left + EDGE + 36 + (row > 0 ? row + 5 : 0), top + 38, low, { size: 11, bold: bad, fill: bad ? ink : FAINT, max: names - row })), {}),
      b.flows.map((f, i) => f.placed.map(([c, x, dy]) => c.draw(left + starts[i] + x, top + (high - (f.rows * STEP - 6)) / 2 + dy)))),
    { about: { who: [r.name], is: r.is } });
  };
  const things = bands.map(node);

  // Beside them, each as close as it can be to who uses it.
  const nrOf = (id) => order.indexOf(id), middle = (id) => { const b = bands[nrOf(id)]; return b.top + b.high / 2; };
  const boxes = shared.map((b) => ({ ...b, want: b.users.reduce((sum, u) => sum + middle(u.r.id), 0) / b.users.length })).sort((a, b) => a.want - b.want);
  const tops = stack(boxes.map((b) => ({ want: b.want - b.high / 2, height: b.high + 20, weight: b.users.length })));
  const lift = Math.max(0, HEAD - (tops[0] ?? HEAD)), side = right + 90, beside = Math.max(0, ...boxes.map((b) => b.wide));
  boxes.forEach((b, i) => { b.top = Math.round(tops[i] + lift); });
  for (let i = boxes.length - 1, free = Math.max(under, HEAD + boxes.reduce((sum, b) => sum + b.high + 20, -20)); i >= 0; i--) { boxes[i].top = Math.min(boxes[i].top, free - boxes[i].high); free = boxes[i].top - 20; }
  for (const b of boxes) things.push(b.draw(side, b.top, beside));

  const ends = groupBy(boxes.flatMap((b) => b.users.map((u, i) => ({ b, u, y: b.top + b.middleOf(i) }))), (e) => e.u.r.id);
  const wires = [...ends].flatMap(([id, all]) => {
    const band = bands[nrOf(id)], apart = Math.min(13, (band.high - 16) / all.length);
    return all.sort((a, b) => a.y - b.y).map(({ b, u, y: there }, i) => {
      const here = band.top + band.high / 2 + (i - (all.length - 1) / 2) * apart, look = { stroke: index.colourOf(id), says: u.all.map((one) => one.says).join(' '), length: side - right + Math.abs(there - here) };
      const w = b.isFrom ? wire(u.all, `M${side} ${there}${curve([side, there], [right + 7, here])}`, { ...look, tip: [right, here], turn: 180 }) : wire(u.all, `M${right} ${here}${curve([right, here], [side - 7, there])}`, { ...look, tip: [side, there] });
      return know(w, { about: { who: [u.r.name], kind: kindOf(b.t), is: b.t.is }, look: 'uses' });
    });
  });

  const head = (x, words) => text(x, HEAD - 18, words, { bold: true, fill: DIM });
  const heads = [...columns.flatMap((_, n) => [head(n * step + EDGE + 15, 'What runs'), ...COLUMNS.map(([words], i) => wide[i] > 0 && head(n * step + starts[i], words))]), boxes.length > 0 && head(side, 'Used by several')];
  let bottom = Math.max(under, ...boxes.map((b) => b.top + b.high));
  const full = Math.max(boxes.length > 0 ? side + beside : (columns.length - 1) * step + right, 700);
  if (rest.length > 0) bottom = Math.max(under, boxes.some((b) => b.top + b.high > under + 20) ? bottom : 0) + 22;
  // Next to each other as far as they fit, because there is often only one of each.
  let [from, tall] = [EDGE + 15, 0];
  for (const [words, chips, isOdd] of rest) {
    const label = widthOf(words, { size: 12, weight: 600 }) + 14;
    if (from > EDGE + 15 && from + label + allIn(chips) > full) { [from, bottom, tall] = [EDGE + 15, bottom + tall + 8, 0]; }
    const f = flow(chips, full - from - label);
    things.push(text(from, bottom + 17, words, { bold: true, fill: isOdd ? WARN : DIM }), ...f.placed.map(([c, x, dy]) => c.draw(from + label + x, bottom + dy)));
    [from, tall] = [from + label + Math.min(allIn(chips), full - from - label) + 34, Math.max(tall, f.rows * STEP)];
  }
  bottom += tall;
  const [width, height] = [full + EDGE, bottom + EDGE].map(Math.ceil);
  return shape('svg', { viewBox: `0 0 ${width} ${height}`, width, height }, heads, wires, things);
}
