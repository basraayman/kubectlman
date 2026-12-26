/** What kubectl and Helm print in columns, as a table, and what you can do with a row of it. */

import { api, whyFailed } from './api.js';
import { askCapabilities, typeNamed } from './capabilities.js';
import { selectTarget, targetName } from './clusters.js';
import { fKind, fName, settle } from './command-bar.js';
import { $, clear, el } from './dom.js';
import { openManifest } from './editor.js';
import { announce } from './log.js';
import { openMenu } from './menu.js';
import { send } from './send.js';
import { state } from './state.js';
import { openTab } from './tabs.js';

/**
 * kubectl's own columns, read from where its header puts them, or null when the text does not
 * line up under one. Several blocks, because `get pods,svc` prints a table for each.
 */
export function readTable(text) {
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
function lookOf(column, cell, cells) {
  if (column === 'STATUS' || column === 'TYPE') {
    if (/Err|BackOff|Fail|Evicted|OOMKilled|Unknown|NotReady|Invalid|Lost|CannotRun|Deadline/.test(cell)) return 'bad';
    if (cell === 'failed') return 'bad';
    if (/^(pending-|uninstalling|Warning|Pending|Terminating|ContainerCreating|PodInitializing|Init:)|SchedulingDisabled/.test(cell)) return 'warn';
  }
  const [ready, all] = column === 'READY' ? cell.split('/').map(Number) : [];
  if (ready < all && !cells.includes('Completed')) return 'warn';
  return cell.length > 60 ? 'long' : null;
}

export function paintTable(res, blocks, want) {
  const box = $('rows');
  clear(box);
  let all = 0;
  let shown = 0;
  for (const { columns, rows } of blocks) {
    const table = el('table');
    const head = el('tr');
    for (const c of columns) head.append(el('th', null, c.name));
    const top = el('thead');
    top.append(head);
    const body = el('tbody');
    const nameAt = columns.findIndex((c) => c.name === (res.shape.helm === 'revisions' ? 'REVISION' : 'NAME'));
    const spaceAt = columns.findIndex((c) => c.name === 'NAMESPACE');
    for (const cells of rows) {
      const tr = el('tr');
      cells.forEach((cell, i) => {
        const td = el('td', i === nameAt ? null : lookOf(columns[i].name, cell, cells), i === nameAt ? null : cell);
        if (i === nameAt) td.append(rowName(res, cell, spaceAt === -1 ? res.shape.namespace : cells[spaceAt]));
        tr.append(td);
      });
      all += 1;
      tr.hidden = want !== '' && !cells.some((c) => c.toLowerCase().includes(want));
      if (!tr.hidden) shown += 1;
      body.append(tr);
    }
    table.append(top, body);
    box.append(table);
  }
  $('filterCount').textContent = want === '' ? '' : shown + ' of ' + all;
}

/** The kinds `kubectl logs` and `kubectl exec` can find a pod for, in every spelling, so it needs no answer from a cluster. */
const HAS_PODS = /^(po|pods?|deploy|deployments?|sts|statefulsets?|ds|daemonsets?|rs|replicasets?|jobs?)(\.|$)/;

/** What can be done with a release, with one of its revisions, or with a chart. */
function helmMenu(res, cell, namespace) {
  const { helm } = res.shape;
  const release = helm === 'releases' ? cell : res.shape.release;
  const of = (verb, more) => ({ verb: 'helm ' + verb, name: release, flags: [], ...(namespace && { namespace }), ...more });
  const at = { flags: [{ name: '--revision', value: cell, enabled: true }] };
  const run = (verb, more) => runOnRow(res, of(verb, more));
  if (helm === 'charts') {
    const chart = (verb) => ({ verb: 'helm ' + verb, kind: cell, flags: [] });
    return [
      ['Its values', () => runOnRow(res, chart('show values'))],
      ['Readme', () => runOnRow(res, chart('show readme'))],
      ['Install…', () => startFromRow(res, chart('install'), fName)],
    ];
  }
  if (helm === 'revisions') {
    return [
      ['Values', () => run('get values', at)],
      ['Manifest', () => run('get manifest', at)],
      ['Roll back to this…', () => run('rollback', { kind: cell })],
    ];
  }
  return [
    ['Status', () => run('status')],
    ['History', () => run('history')],
    ['Values', () => run('get values')],
    ['Manifest', () => run('get manifest')],
    ['Compare with the cluster', async () => {
      const diff = await lineFor({ verb: 'diff', flags: [{ name: '-f', value: '-', enabled: true }], ...(namespace && { namespace }) });
      if (diff !== null) runOnRow(res, of('get manifest'), ' | ' + diff);
    }],
    ['Upgrade…', () => startFromRow(res, of('upgrade'), fKind)],
    ['Uninstall…', () => run('uninstall'), 'rm'],
  ];
}

/** An object's name, and what can be done to it. */
function rowName(res, cell, namespace) {
  if (res.shape.helm) {
    const named = el('button', 'rowname', cell);
    named.setAttribute('aria-haspopup', 'menu');
    named.addEventListener('click', (e) => { e.stopPropagation(); openMenu(named, helmMenu(res, cell, namespace)); });
    return named;
  }
  const slash = cell.indexOf('/');
  const kind = slash === -1 ? res.shape.kind : cell.slice(0, slash);
  const name = cell.slice(slash + 1);
  const button = el('button', 'rowname', cell);
  if (!kind) { button.disabled = true; return button; }
  const act = (verb, flags, rest) => runOnRow(res, { verb, kind, name, namespace, flags: flags || [] }, rest);
  button.setAttribute('aria-haspopup', 'menu');
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(button, [
      ['Describe', () => act('describe')],
      ...(HAS_PODS.test(kind) ? [
        ['Logs', () => act('logs')],
        ['Shell', () => act('exec', ['-i', '-t'].map((flag) => ({ name: flag, enabled: true })), ' -- sh')],
      ] : []),
      ['YAML', () => act('get', [{ name: '-o', value: 'yaml', enabled: true }])],
      ['Edit', () => act('edit')],
      ['Clean copy', () => copyRow(res, kind, name, namespace)],
      ['Delete…', () => act('delete'), 'rm'],
    ]);
  });
  return button;
}

/** These fields as a command line, or null after saying why not. */
async function lineFor(structured) {
  const r = await api('POST', '/v1/command', { structured });
  if (r.status === 200) return r.body.text;
  announce('err', 'that command could not be built', whyFailed(r));
  return null;
}

/** Put the command for one row in the bar, on the cluster the row came from, and send it. */
export async function runOnRow(res, structured, rest = '') {
  const text = await lineFor(structured);
  if (text === null) return;
  openTab({ text: text + rest, targetId: res.targetId });
  send();
}

/** The same for one that still needs something, which is typed in this field. */
async function startFromRow(res, structured, field) {
  const text = await lineFor(structured);
  if (text === null) return;
  openTab({ text, targetId: res.targetId });
  await settle();
  field.focus();
}

/** One object into the editor, cleaned the way an ingest cleans it. In no file until it is saved. */
async function copyRow(res, kind, name, namespace) {
  if (res.targetId !== state.targetId) selectTarget(res.targetId);
  if (!typeNamed(kind)) await askCapabilities('');
  const type = typeNamed(kind);
  if (!type) { announce('err', name + ' could not be opened', targetName(res.targetId) + ' did not say what ' + kind + ' is'); return; }
  const r = await api('POST', '/v1/targets/' + encodeURIComponent(res.targetId) + '/ingest', {
    objects: [{ resource: type.name, group: type.group, name, ...(namespace && { namespace }) }],
  });
  const item = r.status === 200 ? r.body.items[0] : undefined;
  if (!item) {
    announce('err', name + ' could not be opened', r.status === 200 ? r.body.notes.join('\n') : whyFailed(r));
    return;
  }
  openManifest(item);
}
