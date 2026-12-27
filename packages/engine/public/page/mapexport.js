/*
  A drawing as a file, for somebody who doesn't have this app: an SVG, a picture, or text for a README.

  What the dialog shows is the file itself. It is drawn again for it, so it can have another look than the
  window, and nothing goes along that isn't in sight: not what a thing says when you point at it either.
*/

import { $, clear, copies, el } from './dom.js';
import { announce } from './log.js';
import { lines, shape, text, widthOf } from './mapdraw.js';
import { honest, legendOf } from './maplegend.js';
import { fadedIn } from './maplight.js';
import { plain } from './maptext.js';

const EDGE = 24, ROW = 22, FADED = 0.14;
const DIM = 'var(--dim)', FAINT = 'var(--faint)';
/** What a file may have. Everything else means something only in here, or does something. */
const KEPT = new Set(['viewBox', 'width', 'height', 'x', 'y', 'cx', 'cy', 'r', 'rx', 'd', 'transform', 'opacity', 'fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-dasharray',
  'stroke-linecap', 'stroke-linejoin', 'font-family', 'font-size', 'font-weight', 'text-anchor', 'textLength', 'lengthAdjust']);

/** What was asked for: `draw` makes the drawing, and `title`, `sub` and `name` are what to call it. */
let about = null;
/** The file as it is now. */
let file = '';
/** @type {(name: string) => HTMLInputElement[]} */
const choices = (name) => [...document.querySelectorAll('#mapExportDialog input')].map((n) => /** @type {HTMLInputElement} */ (n)).filter((n) => n.name === name);
const picked = (name) => choices(name).find((n) => n.checked).value;

/* ------------------------------------------------------------------ a picture */

/** The legend in rows as wide as the drawing. */
function legendRows(groups, says, room) {
  const nodes = [], look = { size: 11.5 };
  let [x, y] = [0, 0];
  const put = (cell, next = cell.wide) => {
    if (x > 0 && x + next > room) [x, y] = [0, y + ROW];
    nodes.push(cell.draw(x, y));
    x += cell.wide + 16;
  };
  for (const [title, items] of groups) {
    const cells = items.map(({ sign, words }) => ({ wide: sign.wide + 6 + widthOf(words, look), draw: (cx, cy) => [sign.draw(cx, cy), text(cx + sign.wide + 6, cy + 11, words, { ...look, fill: DIM })] }));
    const wide = widthOf(title, { ...look, weight: 600 });
    // The name of a group never stands at the end of a row by itself.
    put({ wide, draw: (cx, cy) => text(cx, cy + 11, title, { ...look, bold: true, fill: FAINT }) }, wide + 16 + cells[0].wide);
    for (const cell of cells) put(cell);
    x += 14;
  }
  for (const line of lines(says, room, look)) nodes.push(text(0, (y += ROW) + 11, line, { ...look, fill: FAINT }));
  return { nodes, high: y + ROW };
}

/** The colours and the letters of a look, also when it isn't the one of the window. */
function tokensOf(look) {
  const root = document.documentElement, now = root.getAttribute('data-theme'), found = {};
  root.setAttribute('data-theme', look);
  const style = getComputedStyle(root), valueOf = (name) => (found[name] ??= style.getPropertyValue(name).trim());
  return { read: (value) => value.replace(/var\((--[\w-]+)\)/g, (_, name) => valueOf(name)), done: () => root.setAttribute('data-theme', now) };
}

/** Only what makes the picture, with the colours in it. */
function strip(svg, look) {
  for (const n of svg.querySelectorAll('.hit, .go')) n.remove();
  const tokens = tokensOf(look);
  for (const n of [svg, ...svg.querySelectorAll('*')]) {
    if (n.tagName === 'text') {
      // On a computer with other letters the words still have to fit in their boxes.
      const mono = n.getAttribute('font-family') === 'var(--mono)', size = Number(n.getAttribute('font-size')), weight = Number(n.getAttribute('font-weight') || 400);
      n.setAttribute('textLength', widthOf(n.textContent, { size, weight, mono }).toFixed(1));
      n.setAttribute('lengthAdjust', 'spacingAndGlyphs');
    }
    for (const { name, value } of [...n.attributes]) if (KEPT.has(name)) n.setAttribute(name, tokens.read(value)); else n.removeAttribute(name);
  }
  tokens.done();
  return svg;
}

/** The drawing with everything around it, as the text of an SVG. */
function pictureOf({ isTitled, isExplained, isLit, look }) {
  const sheet = about.draw(), { svg, map: { index } } = sheet, { width, height } = svg.viewBox.baseVal;
  const wide = Math.max(width, 720), top = isTitled ? 64 : 0;
  const legend = isExplained ? legendRows(legendOf(index, svg), honest(index, svg), wide - 2 * EDGE) : { nodes: [], high: 0 };
  const faded = isLit && fadedIn(sheet);
  if (faded) {
    for (const n of faded) if (!faded.includes(n.parentNode.closest('[data-id]'))) n.setAttribute('opacity', FADED);
    for (const n of svg.children) if (n.matches('text, .aside')) n.setAttribute('opacity', 0.5);
  }
  const high = top + height + (isExplained ? legend.high + EDGE : 0);
  const all = shape('svg', { viewBox: `0 0 ${wide} ${high}`, width: wide, height: high, 'font-family': 'var(--sans)' }, isTitled && shape('title', {}, `${about.title} ${about.sub}`),
    shape('rect', { width: wide, height: high, fill: 'var(--bg0)' }),
    isTitled && [text(EDGE, EDGE + 16, about.title, { size: 19, bold: true }), text(EDGE, EDGE + 36, about.sub, { size: 12.5, fill: DIM })],
    shape('g', { transform: `translate(${(wide - width) / 2} ${top})` }, [...svg.children]),
    isExplained && [shape('path', { d: `M0 ${top + height + 0.5}H${wide}`, stroke: 'var(--line)' }), shape('g', { transform: `translate(${EDGE} ${top + height + 14})` }, legend.nodes)]);
  return new XMLSerializer().serializeToString(strip(all, look));
}

const urlOf = (svg) => 'data:image/svg+xml,' + encodeURIComponent(svg);

/** Twice as many dots as it is big, so it stays sharp. As far as a canvas goes. */
async function pngOf(svg) {
  const img = new Image();
  img.src = urlOf(svg);
  await img.decode();
  const { naturalWidth: wide, naturalHeight: high } = img, times = Math.min(2, 16_000 / Math.max(wide, high), Math.sqrt(200e6 / (wide * high)));
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = [Math.floor(wide * times), Math.floor(high * times)];
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => { canvas.toBlob(resolve, 'image/png'); });
}

/* ------------------------------------------------------------------ text */

function textOf({ isTitled, isExplained, isLit }) {
  const sheet = about.draw(), { text: body, means } = sheet.view.asText(sheet, isLit ? fadedIn(sheet) : null);
  return [...(isTitled ? ['### ' + plain(about.title), plain(about.sub)] : []), body, ...(isExplained ? [`${means} ${honest(sheet.map.index, sheet.svg)}`.trim()] : [])].join('\n\n') + '\n';
}

/* ------------------------------------------------------------------ the dialog */

/** Make it as it was picked, and show that. */
function again() {
  const isText = picked('mapFormat') === 'md', box = $('exportPreview');
  for (const one of choices('mapLook')) one.disabled = isText;
  $('exportWhy').textContent = '';
  $('exportCopy').hidden = !isText;
  const how = { look: picked('mapLook'), isTitled: $('exportTitle').checked, isExplained: $('exportLegend').checked, isLit: !$('exportLitRow').hidden && $('exportLit').checked };
  file = isText ? textOf(how) : pictureOf(how);
  clear(box);
  if (isText) { box.append(el('pre', 'mono', file)); return; }
  const img = el('img');
  img.src = urlOf(file);
  img.alt = about.title;
  box.append(img);
}

let wasOpen = false;
/** Ask what kind of file somebody wants of this drawing: `{ draw, title, sub, name }`. */
export function openExport(what) {
  about = what;
  $('exportLitRow').hidden = fadedIn(about.draw()) === null;
  // As the window looks, until somebody picks another look here.
  if (!wasOpen) for (const one of choices('mapLook')) one.checked = one.value === document.documentElement.getAttribute('data-theme');
  wasOpen = true;
  again();
  $('mapExportDialog').showModal();
}

async function save() {
  const format = picked('mapFormat'), name = about.name.replace(/[^\w.-]+/g, '-') + '.' + format;
  // It takes a moment to make a picture of something big.
  $('exportSave').disabled = true;
  const blob = format === 'png' ? await pngOf(file).catch(() => null) : new Blob([file], { type: format === 'md' ? 'text/markdown' : 'image/svg+xml' });
  $('exportSave').disabled = false;
  if (!blob) { $('exportWhy').textContent = 'This drawing is too big for a PNG. An SVG can have any size.'; return; }
  const a = el('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  $('exportSave').after(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 0);
  $('mapExportDialog').close();
  announce('', 'exported ' + name, 'What you saw in the preview is in it, names and addresses too, and nothing else.');
}

$('mapExportDialog').addEventListener('change', again);
$('exportCancel').addEventListener('click', () => $('mapExportDialog').close());
$('exportSave').addEventListener('click', save);
copies($('exportCopy'), () => file);
