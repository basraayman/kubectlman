/*
  Running a collection.

  Each command is a run like any other, with its own question when it changes something and its
  own line in History. It has a tab, so that the list is still there after looking at one of them.

  `tab.runner` is `{ collectionId, name, targetId, rows, busy, stopping }`, and a row is
  `{ item, how, said, receipt, runId }`. `how` is '' until it has had its turn.
*/

import { api, complaint, whyFailed } from './api.js';
import { refreshCapabilities } from './capabilities.js';
import { displayOrder, openCollectionFile } from './collections.js';
import { askApproval } from './confirm.js';
import { $, banner, clear, el } from './dom.js';
import { loadHistory } from './history.js';
import { takeKept } from './kept.js';
import { showReceipt } from './receipt.js';
import { blank } from './result.js';
import { loadRequest } from './saving.js';
import { state } from './state.js';
import { activate, isRunning, openTab, renderTabs } from './tabs.js';
import { setsVariable, testsIn } from './tests.js';
import { took } from './words.js';

const rowsFor = (collection) => displayOrder(collection).filter((item) => item.type === 'request')
  .map((item) => ({ item, how: '', said: [], receipt: null, runId: null }));

export async function openRunner({ id }) {
  const there = state.tabs.find((t) => t.runner && t.runner.collectionId === id);
  if (there) { activate(there); if (there.runner.busy) return; }
  const file = await openCollectionFile(id, true);
  if (!file) return;
  const runner = { collectionId: id, name: file.collection.name, targetId: null, rows: rowsFor(file.collection), busy: false, stopping: false };
  if (there) { there.runner = runner; paintRunner(there); } else openTab({ runner, pane: 'runner' });
}

async function runCollection(tab) {
  const run = tab.runner;
  $('runnerNote').hidden = true;
  if (state.targetId === null && state.targets.length > 0) {
    banner($('runnerNote'), 'err', 'Pick a cluster to run this on');
    $('targetPick').focus();
    return;
  }
  const file = await openCollectionFile(run.collectionId, true);
  if (!file || run.busy) return;
  Object.assign(run, {
    name: file.collection.name, rows: rowsFor(file.collection), targetId: state.targetId, busy: true, stopping: false,
  });
  const environment = state.environmentId;
  // What one command of this run found for the next, and nothing from before it: the same as `kubectlman test`.
  const kept = {};
  for (const row of run.rows) {
    if (run.stopping) break;
    row.how = 'running';
    paintRunner(tab);
    await runRow(tab, row, environment, kept);
    loadHistory();
  }
  run.busy = false;
  paintRunner(tab);
  state.caps = {};
  refreshCapabilities();
}

async function runRow(tab, row, environment, kept) {
  const run = tab.runner;
  const end = (how, ...said) => Object.assign(row, { how, said });
  const tests = testsIn(row.item.tests);
  const vars = { ...kept };
  // What this one is to find has no value until it has.
  for (const test of tests.filter(setsVariable)) kept[test.value] = null;
  const { body: view } = await api('POST', '/v1/command', { text: row.item.text });
  if (view.terminal) return end('skipped', 'it needs a terminal');
  if (view.endless) return end('skipped', 'it runs until somebody stops it');
  if (run.stopping) return end('');
  row.runId = crypto.randomUUID();
  const body = {
    text: row.item.text, vars, runId: row.runId, tests,
    origin: { collectionId: run.collectionId, requestId: row.item.id },
    ...(run.targetId !== null && { targetId: run.targetId }), ...(environment !== null && { environment }),
  };
  let r = await api('POST', '/v1/run', body);
  if (r.status === 409) {
    const approval = await askApproval(r.body, 'run', tab, body);
    if (!approval) return end('failed', 'not run: you said no');
    r = await api('POST', '/v1/run', { ...body, approval });
  }
  if (r.status !== 200) return end('failed', 'not run: ' + whyFailed(r));
  row.receipt = r.body;
  Object.assign(kept, r.body.kept);
  takeKept(r.body.kept, row.item.text, run.targetId);
  if (r.body.cancelled) return end('stopped', 'stopped');
  const wrong = r.body.tests.filter((t) => !t.ok);
  if (wrong.length === 0) return end('passed');
  const errors = r.body.exitCode === 0 ? [] : complaint(r.body.stderr).slice(0, 3);
  return end('failed', ...wrong.map((t) => t.name + ': ' + t.why), ...errors);
}

export function stopRunner(run) {
  run.stopping = true;
  const now = run.rows.find((row) => row.how === 'running');
  if (now && now.runId) api('POST', '/v1/run/' + now.runId + '/cancel');
}

$('runnerGo').addEventListener('click', () => {
  const { tab } = state;
  if (tab.runner.busy) stopRunner(tab.runner); else runCollection(tab);
});

const RUN_MARKS = { passed: ['hist-ok', '●'], failed: ['hist-bad', '✕'], running: ['hist-off', '…'], stopped: ['hist-off', '■'], skipped: ['hist-off', '–'] };

export function paintRunner(tab) {
  renderTabs();
  if (tab !== state.tab) return;
  const run = tab.runner;
  const { rows } = run;
  $('runnerTitle').textContent = run.name + ' · ' + rows.length + (rows.length === 1 ? ' command' : ' commands');
  $('runnerCount').textContent = ['passed', 'failed', 'skipped'].map((how) => [rows.filter((row) => row.how === how).length, how])
    .filter(([n]) => n > 0).map((part) => part.join(' ')).join(' · ');
  $('runnerGo').textContent = run.busy ? 'Stop' : 'Run';
  const box = $('runnerList');
  clear(box);
  for (const row of rows) {
    const { item, how, said, receipt } = row;
    const line = el('div', 'runrow');
    const [cls, mark] = RUN_MARKS[how] || ['', ''];
    const name = el('button', 'rowname', (item.folder ? item.folder + '/' : '') + item.name);
    name.title = receipt ? 'See what it said' : 'Open this command';
    name.addEventListener('click', () => openRunRow(run, row));
    line.append(el('span', 'testmark ' + cls, mark), name, el('span', 'runcmd mono', item.text));
    if (receipt) line.append(el('span', 'runtook', took(receipt.durationMs)));
    for (const why of said) line.append(el('div', 'why' + (how === 'failed' ? '' : ' plain'), why));
    box.append(line);
  }
}

/** One of them in a tab of its own, with what came of it. */
function openRunRow(run, { item, receipt }) {
  loadRequest(run.collectionId, item, run.targetId === null ? undefined : run.targetId);
  if (!receipt || isRunning(state.tab)) return;
  showReceipt(receipt, { ...blank(item.text, run.targetId), tested: testsIn(item.tests) });
}
