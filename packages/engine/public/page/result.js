/** The result on screen: whose it is, and whichever way its output is best read. */

import { api, whyFailed } from './api.js';
import { targetName } from './clusters.js';
import { checkUnstored, fromLiteral, literal } from './command-bar.js';
import { $, banner, clear, copies, el } from './dom.js';
import { loadMonaco, monacoTheme } from './editor.js';
import { keepPointed } from './kept.js';
import { announce } from './log.js';
import { isLog, startLog } from './loglines.js';
import { paintMapButton } from './maprows.js';
import { pstate, remember } from './prefs.js';
import { go, paintStatus, send } from './send.js';
import { HIDDEN, state, WITHHELD } from './state.js';
import { paintTable, tableOf, textIn } from './table.js';
import { openTab, renderTabs, showTab } from './tabs.js';
import { paintTerminal, screenOf, shutTerminal } from './terminal.js';
import { paintTestAnswers } from './tests.js';
import { getHelm } from './versions.js';
import { askWhy } from './why.js';
import { programOf, wentInto, when } from './words.js';

/**
 * One command and what came of it. A run writes into the one it started, and `paint` puts the
 * one being looked at on the screen, so output can never land under another command's name.
 *
 *   stdout, stderr   what a stream has printed so far; a finished run's text is in `receipt`
 *   raw              show the receipt's own bytes where something in them was hidden
 *   facts            fills the Receipt tab
 *   note             a line of our own above the output: `[kind, head, detail]`
 *   running          while kubectl is: `{ since, tick, say, note, id }`. `id` stops a run
 *   live             while it streams: `{ id }`, which stops a stream
 *   forwards         the ports on this computer that it forwards while it does
 *   tests, tested    how its tests went, from the engine, and the tests that were sent
 *   term             the terminal it runs in, for a command that asked for one: see `openTerminal`
 *   table, why       its rows, see `tableOf`, and by their names what those that aren't ready wait for
 *   sent, ended      what to send to have it again, but for a change, and when it was over
 *   sorted           by which column each of its tables is in order: `{ name, down }`
 *   watch            while its table goes on, and after that: see `startWatch`
 *   tab, filter      the tab it belongs to, and what its filter box holds
 *   only             of a log, the level and the pod or container somebody chose to see
 */
export const blank = (command, targetId, tab = state.tab) => ({
  tab, filter: '', command, targetId, at: null, stdout: '', stderr: '', raw: false, sent: null, ended: null, receipt: null, facts: null, note: null,
  shape: null, status: { text: '', ok: null }, running: null, live: null, forwards: [], term: null, table: null, why: null,
  sorted: [], only: { level: '', pod: '' }, watch: null, tests: null, tested: [],
});

/** Name the command the pane is showing, or about to show. */
export function paintHead(res) {
  $('resultHead').hidden = false;
  const line = $('ranLine');
  clear(line);
  line.append(el('span', 'rancmd', res.command));
  const read = res.at ? 'from History, ' + when(res.at) : res.ended ? when(res.ended) : '';
  const where = [res.targetId ? 'on ' + targetName(res.targetId) : '', read].filter(Boolean).join(' · ');
  if (where) line.append(' ', el('span', 'ranon', where));
  if (res.sent && res.ended < state.changedAt.get(res.targetId)) line.append(' ', el('span', 'ranon stale', '· something changed on this cluster since'));
  $('again').hidden = !res.sent || res.running !== null;
}

/** Something was changed on this cluster from here. What was read before that can be out of date. */
export function changedOn(targetId) {
  state.changedAt.set(targetId, Date.now());
  if (state.tab.result) paintHead(state.tab.result);
}

$('again').addEventListener('click', () => go(state.tab.result.sent));

/** What one stream of this result says, or '' when it was kept back. */
function textOf(res, name) {
  const r = res.receipt;
  if (!r) return res[name];
  if (res.raw && r.display) return r.display[name];
  return hiddenIn(r, name).withheld ? '' : r[name];
}

export const hiddenIn = (receipt, name) => (receipt.redaction && receipt.redaction[name]) || { redacted: [] };

/**
 * The line above one stream when something in it looked like a credential. The bytes are one
 * press away and are not a mode: the next result starts hidden again.
 */
function paintHidden(res, name) {
  const node = $(name + 'Note');
  node.hidden = true;
  if (name === 'stdout' && res.note) banner(node, ...res.note);
  if (name === 'stdout' && res.noHelm) {
    const get = el('button', 'send', 'Download Helm');
    get.addEventListener('click', async () => {
      if (!(await getHelm(get, (why) => { res.note = ['err', 'Helm could not be downloaded', why]; if (onScreen(res)) paint(res); }))) return;
      if (onScreen(res) && literal.value === res.command) send();
    });
    node.append(get);
  }
  if (name === 'stdout' && res.live && res.forwards.length > 0) {
    banner(node, '', 'Reachable on this computer until you stop it');
    for (const port of res.forwards) node.append(opensPort(res.live.id, port));
  }
  if (!res.receipt || (res.receipt.stream && name === 'stdout')) return;
  const { withheld, redacted = [] } = hiddenIn(res.receipt, name);
  if (!withheld && redacted.length === 0) return;
  const shown = res.receipt.display;
  if (res.raw) banner(node, '', 'Showing hidden values', 'on your screen only, not stored');
  else {
    banner(node, '', withheld ? 'This output is hidden' : 'Values are hidden here',
      (withheld ? WITHHELD[withheld] || withheld : redacted.map((what) => HIDDEN[what] || what).join(', ')) + (shown ? '' : '; it was not kept'));
  }
  if (!shown) return;
  const b = el('button', 'ghost', res.raw ? 'Hide' : 'Show');
  b.addEventListener('click', () => { res.raw = !res.raw; paint(res); });
  node.append(b);
}

function opensPort(id, port) {
  const open = el('button', 'ghost', 'Open localhost:' + port);
  open.addEventListener('click', async () => {
    const r = await api('POST', '/v1/streams/' + id + '/open', { port });
    if (r.status !== 204) announce('err', 'the browser would not open', whyFailed(r));
  });
  return open;
}

export const onScreen = (res) => res.tab === state.tab && res === state.tab.result;

/** The tab that has come to the front, whether or not anything has been run in it. */
export function paintTab() {
  const res = state.tab.result;
  const atEnd = Boolean(res && res.running && !res.watch);
  $('filter').value = res ? res.filter : '';
  if (res) paint(res);
  else {
    clear($('ways'));
    for (const id of ['resultHead', 'rows', 'viewer', 'stdout', 'terminal', 'stderrPart', 'stdoutNote', 'stderrNote', 'onePod']) $(id).hidden = true;
    $('nothing').hidden = false;
    $('nothing').textContent = 'Send a command, and what kubectl answers appears here.';
    $('pane-response').classList.remove('running');
    clearReceipt();
    paintStatus('', null);
    paintTestAnswers();
    checkUnstored();
  }
  for (const id of ['rows', 'stdout']) $(id).scrollTop = atEnd ? $(id).scrollHeight : 0;
}

function clearReceipt() {
  for (const id of ['rArgv', 'rFacts', 'rRedaction', 'rProvenance', 'rCalls']) clear($(id));
}

export function paint(res) {
  renderTabs();
  if (!onScreen(res)) return;
  paintHead(res);
  paintStatus();
  $('pane-response').classList.toggle('running', Boolean(res.running));
  paintHidden(res, 'stdout');
  paintHidden(res, 'stderr');
  paintOutput(res);
  paintTestAnswers();
  clearReceipt();
  if (res.facts) res.facts();
  checkUnstored();
}

/** The output itself, as whichever of the four it is best read as. */
export function paintOutput(res) {
  const text = res.watch ? '' : textOf(res, 'stdout');
  const err = textOf(res, 'stderr');
  const want = $('filter').value.toLowerCase();
  const matching = (all) => (want === '' ? all : all.split('\n').filter((l) => l.toLowerCase().includes(want)).join('\n'));
  const table = tableOf(res, text);
  const document_ = !res.running && text !== '' && res.shape && ['json', 'yaml'].includes(res.shape.format);

  const asLog = isLog(res);
  $('stdout').textContent = asLog ? '' : matching(text);
  startLog(asLog ? text : null, res.only);
  paintOnePod(res);
  $('stdout').classList.toggle('log', asLog);
  $('wrapChoice').hidden = !asLog || text === '';
  $('stderr').textContent = err;
  $('rows').hidden = !table;
  $('viewer').hidden = true;
  $('stdout').hidden = text === '' || Boolean(table);
  paintTerminal(res);
  if (table) paintTable(res, want); else clear($('rows'));
  $('ways').replaceChildren(...(table ? [table.ways] : []));
  // Not for one from History: that is about then, and the cluster only knows about now.
  if (table && !res.watch && res.why === null && res.at === null) askWhy(res);
  if (document_) showDocument(res, text); else if (viewer !== null) viewer.getModel().setValue('');
  $('filter').hidden = Boolean(document_) || res.term !== null;
  $('findIn').hidden = true;
  $('watchIt').hidden = !table || !res.shape.watch;
  paintMapButton(res, table !== null || text !== '');
  if (!table && !asLog) {
    const lines = text === '' ? 0 : text.replace(/\n$/, '').split('\n').length;
    $('filterCount').textContent = want === '' ? '' : matching(text.replace(/\n$/, '')).split('\n').filter(Boolean).length + ' of ' + lines;
  }
  $('stderrPart').hidden = err === '' && $('stderrNote').hidden;
  $('stderrPart').classList.toggle('alone', text === '' && !table);

  const nothing = $('nothing');
  nothing.hidden = res.term !== null || text !== '' || table !== null || !$('stderrPart').hidden || !$('stdoutNote').hidden;
  const streamed = res.receipt && res.receipt.stream;
  nothing.textContent = res.running ? (res.watch ? 'None so far. A new one appears here by itself.' : 'Waiting for output…')
    : streamed ? 'This output was shown as it arrived and not kept: ' + streamed.lines + (streamed.lines === 1 ? ' line.' : ' lines.')
      : res.receipt && res.receipt.wrote ? wentInto(res.receipt.wrote) + '.'
      : res.receipt && res.receipt.nothingArrived ? 'kubectl reported no error, but nothing arrived. Is the file there in the container?'
      : res.receipt && res.receipt.exitCode === 0 && /\bkubectl\s+diff\b[^|]*$/.test(res.command) ? 'There are no differences.'
      : res.receipt && (res.receipt.pipe || []).length > 1 ? 'There was no output.'
      : res.receipt || res.facts ? programOf(res.receipt) + ' printed nothing.' : 'Nothing has run.';
}

/** kubectl takes one pod of a workload for its log, and says so where few people look. */
export function paintOnePod(res) {
  const node = $('onePod'), [, count, pod] = (res.shape && res.shape.more && /^Found (\d+) pods, using pod\/(\S+)$/m.exec(textOf(res, 'stderr'))) || [];
  node.hidden = !pod;
  if (!pod) return;
  banner(node, '', `This is only ${pod}, one of ${count} pods.`);
  const all = el('button', 'ghost', 'All of them together');
  all.addEventListener('click', () => sendWith(res, ' ' + res.shape.more));
  node.append(all);
}

/** The same with more behind it, in a tab of its own when this one is busy or has something else on the line by now. */
function sendWith({ command, targetId, running }, more) {
  const text = command + more;
  if (!running && literal.value === command && state.targetId === targetId) { literal.value = text; fromLiteral(); }
  else openTab({ text, targetId });
  send();
}

/** The read-only Monaco a document is shown in, made when the first one arrives. */
let viewer = null;

/** JSON or YAML in colour. The text is already up as it is, and stays up if this fails. */
async function showDocument(res, text) {
  try { await loadMonaco(); } catch { return; }
  if (!onScreen(res) || textOf(res, 'stdout') !== text) return;
  $('viewer').hidden = false;
  $('stdout').hidden = true;
  $('findIn').hidden = false;
  if (viewer === null) {
    viewer = window.monaco.editor.create($('viewer'), {
      readOnly: true, language: 'yaml', theme: monacoTheme(), automaticLayout: true, minimap: { enabled: false },
      scrollBeyondLastLine: false, fontSize: 12.5, links: false, wordBasedSuggestions: 'off',
    });
    viewer.addAction({ id: 'keep', label: 'Set as variable…', contextMenuGroupId: 'navigation', run: keepPointed });
  }
  viewer.getModel().setValue(text);
}

$('filter').addEventListener('input', () => {
  const res = state.tab.result;
  if (!res) return;
  res.filter = $('filter').value;
  paintOutput(res);
});
$('findIn').addEventListener('click', () => { viewer.focus(); viewer.getAction('actions.find').run(); });
$('watchIt').addEventListener('click', () => sendWith(state.tab.result, ' -w'));
for (const [id, what] of [['logLevel', 'level'], ['logPod', 'pod']]) {
  $(id).addEventListener('change', () => { const res = state.tab.result; res.only = { ...res.only, [what]: $(id).value }; paintOutput(res); });
}
$('asPrinted').addEventListener('change', () => paintOutput(state.tab.result));
document.addEventListener('keydown', (e) => {
  if (e.key !== 'f' || !(e.metaKey || e.ctrlKey) || $('pane-response').hidden || !state.tab.result) return;
  if (e.target instanceof Element && e.target.closest('.monaco-editor')) return; // it has its own
  e.preventDefault();
  if ($('filter').hidden) $('findIn').click();
  else { $('filter').focus(); $('filter').select(); }
});

export const applyWrap = () => $('stdout').classList.toggle('oneline', !$('wrapLogs').checked);
$('wrapLogs').addEventListener('change', () => {
  applyWrap();
  if (pstate.prefs) remember({ wrapLogs: $('wrapLogs').checked });
});

copies($('copyOut'), () => {
  const { result } = state.tab;
  return result.term ? screenOf(result.term) : result.watch && result.table ? textIn(result.table)
    : textOf(result, 'stdout') || textOf(result, 'stderr');
});

/** Make this its tab's result, and turn that tab to it. */
export function show(res) {
  const before = res.tab.result;
  if (before !== res) shutTerminal(before);
  const same = (command) => command.replace(/ -w$/, '');
  if (before && same(before.command) === same(res.command)) Object.assign(res, { sorted: before.sorted, filter: before.filter, only: before.only });
  res.tab.result = res;
  // Somebody who sent it from its tests is waiting for what they say.
  if (res.tab.pane !== 'tests') res.tab.pane = 'response';
  if (res.tab === state.tab) { showTab(res.tab.pane); paintTab(); }
  renderTabs();
}
