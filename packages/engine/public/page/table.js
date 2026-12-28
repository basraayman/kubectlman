/** What kubectl and Helm print in columns, as a table. What you can do with a row of it is in `rowmenu.js`. */

import { inOrder } from './cells.js';
import { $, clear, el } from './dom.js';
import { rowName } from './rowmenu.js';

/**
 * kubectl's own columns, read from where its header puts them, or null when the text does not
 * line up under one. Several blocks, because `get pods,svc` prints a table for each.
 */
function readTable(text) {
  const blocks = [];
  let block = null;
  // Helm fills its columns up with spaces and then puts a tab.
  for (const line of text.replaceAll('\t', '  ').split('\n')) {
    if (line.trim() === '') { block = null; continue; }
    if (block === null) {
      // Columns are at least two spaces apart; a single space is inside a heading (`LAST SEEN`).
      const columns = [...line.matchAll(/\S+(?: \S+)*/g)].map((m) => ({ name: m[0], at: m.index }));
      if (!columns.every((c) => /^[A-Z]/.test(c.name))) return null;
      block = { columns, rows: [] };
      blocks.push(block);
      continue;
    }
    const { columns } = block;
    if (columns.some((c) => c.at > 0 && c.at <= line.length && line[c.at - 1] !== ' ')) return null;
    block.rows.push(columns.map((c, i) => line.slice(c.at, columns[i + 1] ? columns[i + 1].at : undefined).trim()));
  }
  return blocks.length === 0 ? null : blocks;
}

/** How a cell stands out: something that is wrong, something that is not done yet, or a sentence. */
function lookOf(columns, i, cells) {
  const { name } = columns[i];
  const cell = cells[i];
  if (name === 'STATUS' || name === 'TYPE') {
    if (/Err|BackOff|Fail|Evicted|OOMKilled|Unknown|NotReady|Invalid|Lost|CannotRun|Deadline/.test(cell)) return 'bad';
    if (cell === 'failed') return 'bad';
    if (/^(pending-|uninstalling|Warning|Pending|Terminating|ContainerCreating|PodInitializing|SchedulingGated|Init:)|SchedulingDisabled/.test(cell)) return 'warn';
  }
  // Of a DaemonSet, `1` with a 3 under DESIRED. Of what an operator adds, mostly `False`.
  const [ready, all = cells[columns.findIndex((c) => c.name === 'DESIRED')]] = name === 'READY' ? cell.split('/') : [];
  if (Number(ready) < Number(all) && !cells.includes('Completed')) return 'warn';
  if (/^(READY|AVAILABLE|HEALTHY|SYNCED|PROGRAMMED|ACCEPTED)$/.test(name) && /^(False|Unknown)\b/.test(cell)) return 'warn';
  if (cell === '<pending>' || (name === 'TARGETS' && cell.includes('<unknown>'))) return 'warn';
  return cell.length > 60 ? 'long' : null;
}

/**
 * Whether there may be something to say about why a row isn't ready. A Job that is busy looks the same
 * as one that can't make its pods, so that is no colour, and still worth the question.
 */
function mayWait(columns, cells) {
  const [done, all] = (cells[columns.findIndex((c) => c.name === 'COMPLETIONS')] || '').split('/').map(Number);
  return done < all || columns.some((_, i) => ['bad', 'warn'].includes(lookOf(columns, i, cells)));
}

/** The object a row is about: `{ resource, name, namespace }`. Null for one of Helm's, and for an event. */
function objectIn({ helm, kind, namespace: everywhere }, cell, namespace = everywhere) {
  if (helm || cell === undefined) return null;
  const slash = cell.indexOf('/');
  const resource = slash === -1 ? kind : cell.slice(0, slash);
  return resource ? { resource, name: cell.slice(slash + 1), ...(namespace && { namespace }) } : null;
}

export const keyOf = ({ resource, name, namespace = '' }) => [namespace, resource, name].join('/');

/**
 * The table that a result is, made once and kept with it: `{ text, node, ways, blocks }`, or null when it
 * is none. A block is what is under one row of headings, with its rows in kubectl's order. A row is
 * `{ cells, object, waits, tr, reason, why }`: `waits` when it may not be ready, and `reason` is the line
 * under it that says why. One that goes on has its lines from `watch.js`.
 */
export function tableOf(res, text) {
  if (res.watch) return res.table;
  if (res.running || !res.shape || res.shape.format !== 'table') return null;
  if (res.table && res.table.text === text) return res.table;
  const blocks = readTable(text);
  res.table = blocks && emptyTable(text);
  for (const { columns, rows } of blocks || []) {
    const block = addBlock(res, columns);
    for (const cells of rows) addRow(res, block, cells, block.rows.length);
  }
  return res.table;
}

export function emptyTable(text) {
  const table = { text, node: el('div'), ways: el('span', 'waysof'), counted: '', blocks: [] };
  table.ways.setAttribute('role', 'group');
  table.ways.setAttribute('aria-label', 'What is not ready');
  table.node.addEventListener('animationend', (e) => e.target.classList.remove('changed'));
  return table;
}

/** The headings of one more table under the others. */
export function addBlock(res, columns) {
  const { blocks, node } = res.table;
  const nth = blocks.length;
  const block = {
    columns, body: el('tbody'), rows: [], heads: columns.map((c) => headOf(res, nth, c.name)),
    nameAt: columns.findIndex((c) => c.name === (res.shape.helm === 'revisions' ? 'REVISION' : 'NAME')),
    spaceAt: columns.findIndex((c) => c.name === 'NAMESPACE'),
  };
  blocks.push(block);
  const [table, top, head] = ['table', 'thead', 'tr'].map((tag) => el(tag));
  head.append(...block.heads);
  top.append(head);
  table.append(top, block.body);
  node.append(table);
  return block;
}

/** A row in this place among the others. */
export function addRow(res, block, cells, at) {
  const { columns, nameAt, spaceAt, rows } = block;
  const row = { cells: [], object: objectIn(res.shape, cells[nameAt], cells[spaceAt]), waits: false, tr: el('tr'), reason: null, why: null };
  const under = (name) => row.cells[columns.findIndex((c) => c.name === name)] || '';
  cells.forEach((cell, i) => {
    const td = el('td');
    if (i === nameAt) td.append(rowName(res, cell, spaceAt === -1 ? res.shape.namespace : cells[spaceAt], row.object, under));
    row.tr.append(td);
  });
  fillRow(block, row, cells);
  rows.splice(at, 0, row);
  return row;
}

/** Write these cells in a row, as far as it does not have them, and answer the ones that are new. Its name stays. */
export function fillRow({ columns, nameAt }, row, cells) {
  const changed = [];
  cells.forEach((cell, i) => {
    if (i === nameAt) return;
    const td = row.tr.children[i];
    td.className = lookOf(columns, i, cells) || '';
    if (cell === row.cells[i]) return;
    td.textContent = cell;
    changed.push(i);
  });
  row.cells = cells;
  row.waits = row.object !== null && mayWait(columns, cells);
  return changed;
}

/** A heading, and a click on it puts the rows in order: up, down, and as kubectl had them. */
function headOf(res, nth, name) {
  const th = el('th');
  const button = el('button', null, name);
  button.title = 'Sort by ' + name.toLowerCase();
  button.addEventListener('click', () => {
    const { sorted } = res;
    const was = sorted[nth] && sorted[nth].name === name ? sorted[nth] : null;
    sorted[nth] = was && was.down ? null : { name, down: was !== null };
    putInOrder(res);
  });
  th.append(button);
  return th;
}

/** Every row where it belongs, with the line under it. Only what stands somewhere else is moved, and not what is gone. */
function putInOrder(res) {
  const had = /** @type {HTMLElement} */ (document.activeElement);
  res.table.blocks.forEach(({ columns, body, rows, heads }, nth) => {
    const { name, down } = res.sorted[nth] || {};
    const at = columns.findIndex((c) => c.name === name);
    heads.forEach((th, i) => {
      if (i === at) th.setAttribute('aria-sort', down ? 'descending' : 'ascending'); else th.removeAttribute('aria-sort');
    });
    const there = (node) => { while (node && node.classList.contains('gone')) node = node.nextElementSibling; return node; };
    let next = there(body.firstElementChild);
    for (const { tr, reason } of at === -1 ? rows : inOrder(rows, at, down)) {
      for (const node of reason ? [tr, reason] : [tr]) {
        if (node === next) next = there(next.nextElementSibling); else body.insertBefore(node, next);
      }
    }
  });
  if (had !== document.activeElement && had.isConnected) had.focus({ preventScroll: true });
}

/** The worst first. One that is ready by now is not one of them. */
const WAYS = ['failed', 'stuck', 'waiting', 'starting', 'stopping'];

/** Put the table of a result on the screen, and how many of its rows wait beside the exit code, with what is known of why its rows wait, and as far as that matches. */
export function paintTable(res, want) {
  const { node, blocks } = res.table;
  const box = $('rows');
  if (node.parentNode !== box) { clear(box); box.append(node); }
  const rows = blocks.flatMap((block) => block.rows);
  const states = new Map();
  let shown = 0;
  for (const row of rows) {
    const why = (row.waits && res.why && res.why.get(keyOf(row.object))) || null;
    if (why !== row.why) explain(row, why);
    if (why) states.set(keyOf(row.object), why.state);
    const hit = want === '' || [...row.cells, why ? why.state + ' ' + why.words : ''].some((c) => c.toLowerCase().includes(want));
    row.tr.hidden = !hit;
    if (row.reason) row.reason.hidden = !hit;
    if (hit) shown += 1;
  }
  $('filterCount').textContent = want === '' ? '' : shown + ' of ' + rows.length;
  putInOrder(res);
  paintWays(res.table, [...states.values()], want);
}

/** How many there are of each, on buttons that show only those. */
function paintWays(table, states, want) {
  const counts = WAYS.map((way) => [way, states.filter((state) => state === way).length]).filter(([, n]) => n > 0);
  // Not when nothing is new: somebody may be pressing one.
  const counted = JSON.stringify([counts, want]);
  if (counted === table.counted) return;
  table.counted = counted;
  clear(table.ways);
  for (const [way, n] of counts) {
    const button = el('button', 'ghost ' + way, n + ' ' + way);
    button.setAttribute('aria-pressed', String(want === way));
    button.addEventListener('click', () => {
      $('filter').value = want === way ? '' : way;
      $('filter').dispatchEvent(new Event('input'));
    });
    table.ways.append(button);
  }
}

/** The line under a row that says what it waits for, or none. */
function explain(row, why) {
  row.why = why;
  if (row.reason && !why) { row.reason.remove(); row.reason = null; }
  if (!why) return;
  row.reason ||= el('tr', 'reason');
  const td = el('td');
  td.colSpan = row.cells.length;
  const line = el('div', why.state);
  line.append(el('b', null, why.state[0].toUpperCase() + why.state.slice(1)), ' ' + why.words);
  td.append(line);
  row.reason.replaceChildren(td);
}

/** The objects in a table that may not be ready, each once, and by what `res.why` knows them. */
export const waitingIn = ({ blocks }) => new Map(blocks.flatMap((block) => block.rows).filter((r) => r.waits).map((r) => [keyOf(r.object), r.object]));

/** What stands in it now, the way kubectl would print it. */
export const textIn = ({ blocks }) => blocks.map(({ columns, rows }) => {
  const all = [columns.map((c) => c.name), ...rows.map((row) => row.cells)];
  const widths = columns.map((_, i) => all.reduce((most, cells) => Math.max(most, cells[i].length), 0) + 3);
  return all.map((cells) => cells.map((cell, i) => cell.padEnd(widths[i])).join('').trimEnd() + '\n').join('');
}).join('\n');
