/** What kubectl and Helm print in columns, as a table. What you can do with a row of it is in `rowmenu.js`. */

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

const keyOf = ({ resource, name, namespace = '' }) => [namespace, resource, name].join('/');

/**
 * The table that a result is, made once and kept with it: `{ text, node, ways, rows }`, or null when the
 * text is none. A row is `{ cells, object, waits, tr, reason }`. `waits` when it may not be ready, and
 * `reason` is the line under it that says why.
 */
export function tableOf(res, text) {
  if (res.table && res.table.text === text) return res.table;
  const blocks = readTable(text);
  res.table = blocks && draw(res, text, blocks);
  return res.table;
}

function draw(res, text, blocks) {
  const table = { text, node: el('div'), ways: el('div', 'ways'), rows: [] };
  table.ways.setAttribute('role', 'group');
  table.ways.setAttribute('aria-label', 'What is not ready');
  table.node.append(table.ways);
  for (const { columns, rows } of blocks) {
    const node = el('table');
    const head = el('tr');
    for (const c of columns) head.append(el('th', null, c.name));
    const top = el('thead');
    top.append(head);
    const body = el('tbody');
    const nameAt = columns.findIndex((c) => c.name === (res.shape.helm === 'revisions' ? 'REVISION' : 'NAME'));
    const spaceAt = columns.findIndex((c) => c.name === 'NAMESPACE');
    for (const cells of rows) {
      const object = objectIn(res.shape, cells[nameAt], cells[spaceAt]);
      const tr = el('tr');
      cells.forEach((cell, i) => {
        const td = el('td', i === nameAt ? null : lookOf(columns, i, cells), i === nameAt ? null : cell);
        if (i === nameAt) td.append(rowName(res, cell, spaceAt === -1 ? res.shape.namespace : cells[spaceAt], object));
        tr.append(td);
      });
      body.append(tr);
      table.rows.push({ cells, object, tr, waits: object !== null && mayWait(columns, cells), reason: null });
    }
    node.append(top, body);
    table.node.append(node);
  }
  return table;
}

/** The worst first. One that is ready by now is not one of them. */
const WAYS = ['failed', 'stuck', 'waiting', 'starting', 'stopping'];

/** Put the table of a result on the screen, with what is known of why its rows wait, and as far as that matches. */
export function paintTable(res, want) {
  const { node, ways, rows } = res.table;
  const box = $('rows');
  if (node.parentNode !== box) { clear(box); box.append(node); }
  let shown = 0;
  for (const row of rows) {
    const why = res.why && row.object && res.why.get(keyOf(row.object));
    if (why) explain(row, why);
    const hit = want === '' || [...row.cells, why ? why.state + ' ' + why.words : ''].some((c) => c.toLowerCase().includes(want));
    row.tr.hidden = !hit;
    if (row.reason) row.reason.hidden = !hit;
    if (hit) shown += 1;
  }
  $('filterCount').textContent = want === '' ? '' : shown + ' of ' + rows.length;

  clear(ways);
  const all = [...(res.why || new Map()).values()].map((why) => why.state);
  for (const way of WAYS) {
    const n = all.filter((state) => state === way).length;
    if (n === 0) continue;
    const button = el('button', 'ghost ' + way, n + ' ' + way);
    button.setAttribute('aria-pressed', String(want === way));
    button.addEventListener('click', () => {
      $('filter').value = want === way ? '' : way;
      $('filter').dispatchEvent(new Event('input'));
    });
    ways.append(button);
  }
}

/** The line under a row that says what it waits for. */
function explain(row, { state, words }) {
  if (!row.reason) {
    row.reason = el('tr', 'reason');
    row.tr.after(row.reason);
  }
  const td = el('td');
  td.colSpan = row.cells.length;
  const line = el('div', state);
  line.append(el('b', null, state[0].toUpperCase() + state.slice(1)), ' ' + words);
  td.append(line);
  row.reason.replaceChildren(td);
}

/** The objects in a table that may not be ready, each once, and by what `res.why` knows them. */
export const waitingIn = ({ rows }) => new Map(rows.filter((r) => r.waits).map((r) => [keyOf(r.object), r.object]));
