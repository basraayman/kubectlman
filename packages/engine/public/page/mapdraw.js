/*
  The pieces every view of a map is drawn with: boxes, words, symbols and lines, as SVG. Built node by
  node like the rest of the page, so a name out of a cluster is never anything but text.

  The colours are the tokens of app.css, so a drawing follows the look of the window by itself.
*/

const NS = 'http://www.w3.org/2000/svg';
const BOLD = 600;

/** @type {(tag: string, attrs?: Record<string, unknown>, ...kids: any[]) => any} */
export function shape(tag, attrs = {}, ...kids) {
  const node = document.createElementNS(NS, tag);
  for (const [name, value] of Object.entries(attrs)) if (value !== undefined && value !== false) node.setAttribute(name, String(value));
  node.append(...kids.flat(9).filter((kid) => kid !== undefined && kid !== null && kid !== false));
  return node;
}

/* ------------------------------------------------------------------ words */

const pen = document.createElement('canvas').getContext('2d');
const families = {};
/** How wide this gets. An SVG doesn't wrap or cut its words, so whoever draws them has to know. */
export function widthOf(words, { size = 12, weight = 400, mono = false } = {}) {
  const token = mono ? '--mono' : '--sans';
  families[token] ||= getComputedStyle(document.documentElement).getPropertyValue(token);
  pen.font = `${weight} ${size}px ${families[token]}`;
  return pen.measureText(words).width;
}

/** As much of it as fits, with … where it was cut. */
export function cut(words, max, look) {
  if (widthOf(words, look) <= max) return words;
  let end = words.length;
  while (end > 1 && widthOf(words.slice(0, end) + '…', look) > max) end--;
  return words.slice(0, end) + '…';
}

/** The same with the … in the middle, for a name. Often its end says which one it is. */
export function cutInside(words, max, look) {
  let keep = words.length;
  const short = () => (keep === words.length ? words : words.slice(0, Math.ceil(keep / 2)) + '…' + words.slice(words.length - Math.floor(keep / 2)));
  while (keep > 2 && widthOf(short(), look) > max) keep--;
  return short();
}

/** Words at a place. `max` is how wide they may get, and `end` puts their end there instead of their start. A name keeps `both` its ends. */
export function text(x, y, words, { size = 12, bold = false, mono = false, fill = 'var(--text)', max = Infinity, end = false, middle = false, both = bold && mono } = {}) {
  const look = { size, weight: bold ? BOLD : 400, mono };
  return shape('text', {
    x, y, fill, 'font-size': size, 'font-weight': bold && BOLD, 'font-family': mono && 'var(--mono)', 'text-anchor': end ? 'end' : middle && 'middle',
  }, (both ? cutInside : cut)(String(words), max, look));
}

/** Words that go on on the next line. A name that is too long for a line goes on after a - or a dot in it, and what is too long then is cut. */
export function lines(words, max, look) {
  const all = [], fits = (line) => widthOf(line, look) <= max;
  for (const word of words.split(' ')) {
    if (all.length > 0 && fits(all.at(-1) + ' ' + word)) { all[all.length - 1] += ' ' + word; continue; }
    all.push('');
    for (const part of word.split(/(?<=[-._/])/)) if (all.at(-1) === '' || fits(all.at(-1) + part)) all[all.length - 1] += part; else all.push(part);
  }
  return all.map((line) => cutInside(line, max, look));
}

/* ------------------------------------------------------------------ boxes and symbols */

export const box = (x, y, width, height, { r = 8, fill = 'var(--bg0)', stroke = 'var(--map-edge)', dash = undefined } = {}) =>
  shape('rect', { x, y, width, height, rx: r, fill, stroke, 'stroke-dasharray': dash });

/** The top of a box with round corners, up to `height`. */
export const lid = (x, y, width, height, fill, opacity) => shape('path', {
  d: `M${x + 0.5} ${y + height}V${y + 8}a7.5 7.5 0 0 1 7.5-7.5H${x + width - 8}a7.5 7.5 0 0 1 7.5 7.5V${y + height}z`, fill, 'fill-opacity': opacity,
});

const SHEETS = 'M4.5 1.5h6a2 2 0 0 1 2 2v6 M3 4.5h5A1.5 1.5 0 0 1 9.5 6v5A1.5 1.5 0 0 1 8 12.5H3A1.5 1.5 0 0 1 1.5 11V6A1.5 1.5 0 0 1 3 4.5z';
const FORK = 'M1.5 3.5h3.8l3 7h4 M10.3 8.4l2.1 2.1-2.1 2.1 M8.6 3.5h3.8';
const CLOCK = 'M7 1.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 0 0 0-11z M7 4v3l2.2 1.6';
/** One for each kind of object, drawn on 14 by 14. */
const SYMBOLS = {
  Outside: 'M7 1.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 0 0 0-11z M1.5 7h11 M7 1.5c2 1.6 2.6 3.5 2.6 5.5S9 10.9 7 12.5 M7 1.5C5 3.1 4.4 5 4.4 7S5 10.9 7 12.5',
  Door: 'M1.5 7h4 M5.5 7l5.5-4.2 M5.5 7h6.5 M5.5 7l5.5 4.2',
  Ingress: FORK, HTTPRoute: FORK,
  Service: 'M7 2a5 5 0 1 0 0 10A5 5 0 0 0 7 2z M7 5.4a1.6 1.6 0 1 0 0 3.2a1.6 1.6 0 0 0 0-3.2z',
  Deployment: SHEETS, ReplicaSet: SHEETS,
  StatefulSet: SHEETS + ' M1.5 8.5h8',
  DaemonSet: 'M1.5 2h4.2v4.2H1.5z M8.3 2h4.2v4.2H8.3z M1.5 8.8h11 M3.6 11.8h.1 M7 11.8h.1 M10.4 11.8h.1',
  Job: 'M7 1.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 0 0 0-11z M4.7 7.2l1.7 1.7 3-3.6',
  CronJob: CLOCK,
  Pod: 'M7 1.5l5 2.8v5.4l-5 2.8-5-2.8V4.3z',
  ConfigMap: 'M3 1.5h6l2.5 2.5v8.5H3z M5 6.5h4.5 M5 9h4.5',
  Secret: 'M4 4.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 0 0 0-5z M6.5 7h6 M10.2 7v2.3 M12.4 7v1.8',
  PersistentVolumeClaim: 'M2 3.5c0-1.1 2.2-2 5-2s5 .9 5 2-2.2 2-5 2-5-.9-5-2z M2 3.5v7c0 1.1 2.2 2 5 2s5-.9 5-2v-7 M2 7c0 1.1 2.2 2 5 2s5-.9 5-2',
  HorizontalPodAutoscaler: 'M4.5 12V2.5 M2 5l2.5-2.5L7 5 M9.5 2v9.5 M7 9l2.5 2.5L12 9',
  PodDisruptionBudget: 'M1.5 8a5.5 5.5 0 0 1 11 0z M7 8v3.2a1.4 1.4 0 0 0 2.8 0 M7 1.4v1',
  NetworkPolicy: 'M7 1.5l4.8 1.8v3.4c0 3-2 5-4.8 6-2.8-1-4.8-3-4.8-6V3.3z',
  ServiceAccount: 'M7 1.8a2.4 2.4 0 1 0 0 4.8a2.4 2.4 0 0 0 0-4.8z M2.2 12.5c.4-2.6 2.2-4 4.8-4s4.4 1.4 4.8 4',
  Namespace: 'M1.5 4.3V2.7a1.2 1.2 0 0 1 1.2-1.2h1.6 M9.7 1.5h1.6a1.2 1.2 0 0 1 1.2 1.2v1.6 M12.5 9.7v1.6a1.2 1.2 0 0 1-1.2 1.2H9.7 M4.3 12.5H2.7a1.2 1.2 0 0 1-1.2-1.2V9.7 M4.8 4.8h4.4v4.4H4.8z',
  Node: 'M2 2.5h10v4H2z M2 7.5h10v4H2z M4.2 4.5h.1 M4.2 9.5h.1',
  Several: 'M1.5 1.5h4.2v4.2H1.5z M8.3 1.5h4.2v4.2H8.3z M1.5 8.3h4.2v4.2H1.5z M8.3 8.3h4.2v4.2H8.3z',
};
const OTHER = 'M2 4.2L7 1.5l5 2.7v5.6l-5 2.7-5-2.7z M2 4.2l5 2.7 5-2.7 M7 6.9v5.6';
/** And the ones that are no kind, but say what is the matter. */
const SIGNS = {
  no: 'M3.5 3.5l7 7 M10.5 3.5l-7 7', yes: 'M2.5 7.5l3 3 6-7', waits: CLOCK, look: 'M7 1.8l5.6 10H1.4z M7 5.6v2.8 M7 10.2v.1', lock: 'M3 6.5h8v5.5H3z M4.8 6.5V4.4a2.2 2.2 0 0 1 4.4 0v2.1',
  light: 'M7 4.4a2.6 2.6 0 1 0 0 5.2a2.6 2.6 0 0 0 0-5.2z M7 1v1.2 M7 11.8V13 M1 7h1.2 M11.8 7H13 M2.8 2.8l.8.8 M10.4 10.4l.8.8 M2.8 11.2l.8-.8 M10.4 3.6l.8-.8',
};

/** The symbol of a kind, from its top left corner. The legend looks for the kinds that are in a drawing. */
export const symbolOf = (kind, x, y, { stroke = 'var(--faint)', size = 14 } = {}) => shape('path', {
  d: SIGNS[kind] ?? SYMBOLS[kind] ?? OTHER, 'data-kind': !SIGNS[kind] && kind, transform: `translate(${x} ${y})` + (size === 14 ? '' : ` scale(${size / 14})`),
  fill: 'none', stroke, 'stroke-width': 1.3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
});

/** The same as a picture among words. */
export const symbolFor = (kind) => shape('svg', { viewBox: '0 0 14 14', class: 'mapsym', 'aria-hidden': 'true' }, symbolOf(kind, 0, 0, { stroke: 'currentColor' }));

/** Which symbol goes with a thing: an address that something goes to is outside, or it's one of a node here. */
export const signOf = (t) => (t.away === 'outside' ? 'Outside' : t.kind === 'Host' ? 'Node' : t.kind);

/** A square for a pod: full when it is ready, open while it is on its way, and open and red when it doesn't get there. */
export function square(x, y, state, colour, size = 12) {
  if (state === 'ready') return shape('rect', { x, y, width: size, height: size, rx: 3, fill: colour, 'data-pod': state });
  const [stroke, dash] = { stuck: ['var(--bad)', '2.5 2'], starting: [colour, '2.5 2'], done: ['var(--map-rest)'] }[state];
  return shape('rect', { x: x + 0.75, y: y + 0.75, width: size - 1.5, height: size - 1.5, rx: 2.5, fill: 'var(--bg0)', stroke, 'stroke-width': 1.5, 'stroke-dasharray': dash, 'data-pod': state });
}

/* ------------------------------------------------------------------ things and lines */

/**
 * What the page knows about a piece of a drawing, for when somebody points at it or picks what stays lit:
 * the `id` of a thing, or the lines of the map that a line is `of`; what it `says`; how it `look`s, for the
 * legend; what it is about, as `about.who`, `about.over`, `about.kind` and `about.is`; and the `notes` that are
 * about it. A line keeps what is at its ends lit, except when it has `ends`: then those are only for when you
 * point at it. A thing that has them keeps those lit too. `as` tells a thing from the same one in another place.
 */
const facts = new WeakMap();
export const factsOf = (node) => facts.get(node);
export const know = (node, more) => { facts.set(node, { ...facts.get(node), ...more }); return node; };

/** A thing you can point at. One can be in another, like a Service in what it is for. */
export const thing = (id, says, ...kids) => know(shape('g', { 'data-id': id }, ...kids), { id, says });
/** What stands for these lines of the map, which all go the same way. More than one piece can be of the same ones. */
export const link = (of, says, ...kids) => know(shape('g', { 'data-from': of[0].from, 'data-to': of[0].to }, ...kids), { of, says });

/** For every thing in a drawing, also one in another: the piece it is in that stands on its own. */
export function homesIn(svg) {
  const homes = new Map();
  for (const top of svg.children) if (top.dataset.id) for (const part of [top, ...top.querySelectorAll('[data-id]')]) homes.set(part.dataset.id, top);
  return homes;
}

const LABEL = { size: 11, weight: BOLD };
/** How much room the words on a line take. */
export const labelWidth = (words) => widthOf(words, LABEL) + 8;
/** Words on a line, on a bit of background so that the line doesn't run through them. */
export const label = (x, y, words, fill = 'var(--dim)') => shape('g', {},
  shape('rect', { x, y: y - 8.5, width: labelWidth(words), height: 17, rx: 5, fill: 'var(--bg0)' }), text(x + 4, y + 4, words, { size: 11, bold: true, fill }));

/**
 * A curve that leaves and lands level, or upright with `down`.
 * @param {number[]} from
 * @param {number[]} to
 */
export function curve(from, to, down = false) {
  const [[x1, y1], [x2, y2]] = [from, to];
  const reach = Math.max(18, Math.abs(down ? y2 - y1 : x2 - x1) / 2) * Math.sign(down ? y2 - y1 : x2 - x1);
  return down ? `C${x1} ${y1 + reach} ${x2} ${y2 - reach} ${x2} ${y2}` : `C${x1 + reach} ${y1} ${x2 - reach} ${y2} ${x2} ${y2}`;
}

/** How a line looks: a way in that was set up, a name in somebody's settings, or one that gets nowhere. */
export const DASH = { calls: '1 5', blocked: '6 5' };

/** Its tip is here, and it points right, or this many degrees on. */
export const arrow = (tip, turn, fill) => shape('path', { d: 'M0 0l-9 -5v10z', transform: `translate(${tip.join(' ')})` + (turn ? ` rotate(${turn})` : ''), fill });

/**
 * One line for these of the map, along the path `d`, which ends 7 short of `tip`. The arrow is there.
 * `turn` is the way it points in degrees. A wide line that nobody sees lies on top, to point at.
 */
export function wire(of, d, { tip, turn = 0, stroke, dash = undefined, words = undefined, stopAt = undefined, says, length = 200 }) {
  const seconds = Math.min(2.4, Math.max(0.9, length / 130)).toFixed(2);
  const node = link(of, says,
    shape('path', { d, fill: 'none', stroke, 'stroke-width': 2, 'stroke-dasharray': dash, 'stroke-linecap': 'round' }),
    arrow(tip, turn, stroke),
    shape('path', { d, class: 'hit' }),
    shape('circle', { r: 4.5, class: 'go', fill: stroke, style: `offset-path:path("${d}");animation-duration:${seconds}s` }),
    words, stopAt && stopSign(...stopAt));
  if (stopAt) node.classList.add('stop');
  return node;
}

/** On a line where nothing gets through. */
export const stopSign = (x, y) => shape('g', {}, shape('circle', { cx: x, cy: y, r: 9, fill: 'var(--bg0)', stroke: 'var(--bad)', 'stroke-width': 1.5 }),
  symbolOf('no', x - 5.5, y - 5.5, { stroke: 'var(--bad)', size: 11 }));
