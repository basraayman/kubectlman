/*
  Where the drawing is on screen: how big it is, and which part of it you see. It fits by itself until
  somebody moves it, and its place is kept with the tab, so it's still there when you come back.
*/

import { $ } from './dom.js';

/** How far you can go, and how small it gets by itself: any smaller and nobody can read the names. */
const SMALLEST = 0.15, BIGGEST = 4, READABLE = 0.5;
/** A small drawing isn't blown up to fill a big window. This much of it always stays in sight, and this much room is for what lies over it at the bottom. */
const FULL = 1.15, KEPT = 60, LOW = 30;

/** Where a drawing is. `isWhole` once somebody asked for all of it, however small that is. */
export const newPlace = () => ({ scale: 1, x: 0, y: 0, isMoved: false, isWhole: false });

const stage = $('mapStage');
let svg = null, at = newPlace();

function put() {
  svg.style.transform = `translate(${at.x}px, ${at.y}px) scale(${at.scale})`;
  $('mapScale').textContent = Math.round(at.scale * 100) + '%';
}

function fit() {
  const { width, height } = svg.viewBox.baseVal, { clientWidth } = stage, high = stage.clientHeight - LOW;
  if (clientWidth === 0) return;
  const [across, down] = [clientWidth / width, high / height], all = Math.min(across, down, FULL);
  // When you'd see less than two thirds of it anyway, it's one to read bit by bit: as big as its other side allows.
  at.scale = at.isWhole ? all : Math.max(READABLE, all < READABLE * 0.66 ? Math.min(1, Math.max(across, down)) : all);
  at.x = Math.max(0, (clientWidth - width * at.scale) / 2);
  at.y = Math.max(0, Math.min(18, (high - height * at.scale) / 2));
  put();
}

/** Put this drawing on the stage, in its place. Null for none. */
export function show(drawing, place) {
  svg = drawing;
  $('mapZoom').hidden = !svg;
  if (!svg) return;
  at = place;
  if (at.isMoved) put(); else fit();
}

function move(x, y, scale = at.scale) {
  const { width, height } = svg.viewBox.baseVal;
  at.scale = scale;
  at.x = Math.min(stage.clientWidth - KEPT, Math.max(KEPT - width * scale, x));
  at.y = Math.min(stage.clientHeight - KEPT, Math.max(KEPT - height * scale, y));
  at.isMoved = true;
  put();
}

/** So many times as big, and what is at this point of the stage stays there. */
function zoom(times, x = stage.clientWidth / 2, y = stage.clientHeight / 2) {
  const scale = Math.min(BIGGEST, Math.max(Math.min(SMALLEST, at.scale), at.scale * times)), grows = scale / at.scale;
  move(x - (x - at.x) * grows, y - (y - at.y) * grows, scale);
}

/** Move it so that this piece is in sight. For the keyboard, which gets to places you don't see. */
export function reveal(piece) {
  const box = piece.getBoundingClientRect(), around = stage.getBoundingClientRect(), room = 24;
  const by = (from, to, low, high) => (from < low + room ? low + room - from : to > high - room ? Math.max(high - room - to, low + room - from) : 0);
  const [dx, dy] = [by(box.left, box.right, around.left, around.right), by(box.top, box.bottom, around.top, around.bottom)];
  if (dx !== 0 || dy !== 0) move(at.x + dx, at.y + dy);
}

$('mapSmaller').addEventListener('click', () => zoom(1 / 1.2));
$('mapBigger').addEventListener('click', () => zoom(1.2));
$('mapFit').addEventListener('click', () => { Object.assign(at, { isMoved: false, isWhole: true }); fit(); });
new ResizeObserver(() => { if (svg && !at.isMoved) fit(); }).observe(stage);

stage.addEventListener('wheel', (e) => {
  if (!svg) return;
  e.preventDefault();
  const { left, top } = stage.getBoundingClientRect();
  // Two fingers that pinch on a trackpad arrive as a wheel with Ctrl.
  if (e.ctrlKey || e.metaKey) zoom(Math.exp(-e.deltaY / 200), e.clientX - left, e.clientY - top);
  else move(at.x - e.deltaX, at.y - e.deltaY);
}, { passive: false });

/** Where the pointer went down and where the drawing was then, while it is held. */
let grip = null, wasDragged = false;
/** Whether it is being dragged, or the click that is coming only ends that. */
export const isDragged = () => wasDragged;
stage.addEventListener('pointerdown', (e) => {
  wasDragged = false;
  if (svg && e.button === 0 && !e.target.closest('button')) grip = { x: e.clientX, y: e.clientY, from: { ...at } };
});
window.addEventListener('pointermove', (e) => {
  if (!grip) return;
  const [dx, dy] = [e.clientX - grip.x, e.clientY - grip.y];
  // A hand that clicks isn't still either.
  if (!wasDragged && Math.hypot(dx, dy) < 4) return;
  wasDragged = true;
  move(grip.from.x + dx, grip.from.y + dy);
});
for (const end of ['pointerup', 'pointercancel']) window.addEventListener(end, () => { grip = null; });
