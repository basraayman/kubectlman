/**
 * The table of a `kubectl get -w`. kubectl prints a line for every change, with what happened in front, and
 * here that goes into the row it is about.
 */

import { asAge, secondsIn } from './cells.js';
import { onScreen, paintOutput } from './result.js';
import { addBlock, addRow, emptyTable, fillRow, waitingIn } from './table.js';
import { askWhy } from './why.js';

/** How long one that is gone still stands there, so that you see which it was. */
const GOES = 2000;
/** What is listed at the start comes at once. A row that comes later than this is new. */
const LISTED = 1000;
/** The least time between two questions why something isn't ready, and the most when nothing changes. */
const SOON = 3000;
const SELDOM = 120_000;

/**
 * Begin with one: `res.watch` is what it takes to read its lines.
 *
 *   rest, widths     the line that is not whole yet, and how wide each column was so far
 *   rows             every row by its namespace and its name
 *   changed, asked, wait   whether one that waits has changed, and when `askWhy` was asked and is asked again
 */
export function startWatch(res) {
  res.watch = { rest: '', widths: [], rows: new Map(), began: 0, painting: false, changed: true, asking: false, asked: 0, wait: SOON };
}

/** What kubectl printed next, which ends anywhere. What can't be read as a table is shown as the text it is. */
export function addLines(res, text) {
  const { watch } = res;
  const lines = (watch.rest + text).split('\n');
  watch.rest = lines.pop();
  if (!lines.every((line) => addLine(res, line))) {
    res.watch = res.table = res.shape = null;
    if (onScreen(res)) paintOutput(res);
    return;
  }
  // Room for the longest that ever stood in it, or the others would jump at every change. The first is not on the screen.
  const [, ...widths] = watch.widths;
  widths.forEach((width, i) => { res.table.blocks[0].heads[i].style.minWidth = 'calc(' + (width - 3) + 'ch + 1.4rem)'; });
  // Hundreds of lines can come at once, and are painted once.
  if (watch.painting) return;
  watch.painting = true;
  requestAnimationFrame(() => {
    watch.painting = false;
    if (res.watch && onScreen(res)) paintOutput(res);
  });
}

/** Cut a line into cells. There are three spaces after a cell or more, and kubectl never makes a column smaller again. */
function cellsOf(line, widths) {
  const letters = [...line];
  const text = (from, to) => letters.slice(from, to).join('');
  const cells = [];
  let at = 0;
  for (const i of widths.keys()) {
    let end = at + widths[i] - 3;
    if (text(end, end + 3).trim() !== '') {
      const further = text(end).indexOf('   ');
      if (further === -1) return null;
      end += [...text(end).slice(0, further)].length;
      widths[i] = end + 3 - at;
    }
    cells.push(text(at, end).trimEnd());
    at = end + 3;
  }
  return [...cells, text(at).trim()];
}

/** Do what a line says. False when it says something else than what happened to a row. */
function addLine(res, line) {
  const { watch } = res;
  if (!res.table) {
    const [event, ...columns] = [...line.matchAll(/\S+(?: \S+)*/g)].map((m) => ({ name: m[0], at: m.index }));
    if (!event || event.name !== 'EVENT' || columns.length === 0) return false;
    watch.widths = columns.map((c, i) => c.at - (i === 0 ? 0 : columns[i - 1].at));
    watch.began = Date.now();
    res.table = emptyTable(null);
    addBlock(res, columns);
    setTimeout(() => goOn(res), 200);
    const clock = setInterval(() => { if (!goOn(res)) clearInterval(clock); }, 1000);
    return true;
  }
  const [event, ...cells] = cellsOf(line, watch.widths) || [];
  const [block] = res.table.blocks;
  if (!['ADDED', 'MODIFIED', 'DELETED'].includes(event)) return false;
  // Rows without a name, such as events, are only ever more.
  const key = block.nameAt === -1 ? '' : [cells[block.spaceAt], cells[block.nameAt]].join('/');
  const row = watch.rows.get(key);
  if (event === 'DELETED') {
    if (!row) return true;
    // Out of the table, while its line still stands there. One that comes back under the same name is another one.
    watch.rows.delete(key);
    block.rows.splice(block.rows.indexOf(row), 1);
    row.tr.classList.add('gone');
    if (row.reason) row.reason.remove();
    setTimeout(() => row.tr.remove(), GOES);
    return true;
  }
  const waited = Boolean(row && row.waits);
  const now = row ? changeRow(block, row, cells) : newRow(res, block, cells, key);
  if (waited || now.waits) watch.changed = true;
  now.clocks = clocksIn(block.columns, cells);
  return true;
}

function newRow(res, block, cells, key) {
  const { rows } = block;
  let at = rows.length;
  while (key !== '' && at > 0 && rows[at - 1].key > key) at -= 1;
  const row = addRow(res, block, cells, at);
  row.key = key;
  if (key !== '') res.watch.rows.set(key, row);
  if (Date.now() - res.watch.began > LISTED) for (const td of row.tr.children) td.classList.add('changed');
  return row;
}

function changeRow(block, row, cells) {
  const before = row.cells;
  for (const i of fillRow(block, row, cells)) {
    if (!SINCE.test(block.columns[i].name) && bare(before[i]) !== bare(cells[i])) row.tr.children[i].classList.add('changed');
  }
  return row;
}

/* ---------------------------------------------------------------- what goes on by itself */

/** The columns that say how long ago something was. A Job that is done took as long as it says. */
const SINCE = /^(AGE|LAST SEEN|FIRST SEEN|LAST SCHEDULE|DURATION)$/;
/** `3 (5m ago)` without how long ago. */
const bare = (cell) => cell.replace(/ \(\S+ ago\)$/, '');

/** Where in a row it says how long ago something was, and when that would have been. */
function clocksIn(columns, cells) {
  const [done, all] = (cells[columns.findIndex((c) => c.name === 'COMPLETIONS')] || '').split('/');
  return cells.flatMap((cell, i) => {
    const { name } = columns[i];
    const [, before, age, after] = SINCE.test(name) ? ['', '', cell, ''] : /^(.* \()(\S+)( ago\))$/.exec(cell) || [];
    const seconds = age === undefined || (name === 'DURATION' && done === all) ? null : secondsIn(age);
    return seconds === null ? [] : [{ i, before, after, from: Date.now() - seconds * 1000 }];
  });
}

/**
 * Every second. kubectl only prints how old something is when something else about it changes, and why it
 * isn't ready can change without a line. False when the table is over.
 */
function goOn(res) {
  const { watch, table } = res;
  if (!watch || !res.running) return false;
  if (!onScreen(res)) return true;
  for (const { tr, cells, clocks } of table.blocks[0].rows) {
    for (const { i, before, after, from } of clocks) {
      const text = before + asAge((Date.now() - from) / 1000) + after;
      if (text !== cells[i]) tr.children[i].textContent = cells[i] = text;
    }
  }
  const since = Date.now() - watch.asked;
  if (!watch.asking && since >= (watch.changed ? SOON : watch.wait) && waitingIn(table).size > 0) ask(res);
  return true;
}

/** Less and less often, for as long as nothing changes. */
async function ask(res) {
  const { watch } = res;
  watch.wait = watch.changed ? 2 * SOON : Math.min(2 * watch.wait, SELDOM);
  watch.changed = false;
  watch.asking = true;
  await askWhy(res);
  watch.asking = false;
  watch.asked = Date.now();
}
