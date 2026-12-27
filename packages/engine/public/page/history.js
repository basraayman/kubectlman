/**
 * The runs in the rail.
 *
 * Every field of an entry is untrusted (it is command text from a file on disk): it reaches the
 * DOM through textContent and `title` only. Clicking loads the stored command into the bar; it
 * does not run it.
 */

import { api } from './api.js';
import { targetName } from './clusters.js';
import { $, clear, el, marked, searches } from './dom.js';
import { showReceipt } from './receipt.js';
import { blank } from './result.js';
import { showFailure } from './send.js';
import { state } from './state.js';
import { openTab } from './tabs.js';
import { foundNothing, howItEnded, testsSaid, when } from './words.js';

/** Show the "this request only" box when a saved request is in the bar, and reload the list. */
export function renderRequestScope() {
  const scope = $('historyScope');
  scope.hidden = state.tab.request === null;
  if (state.tab.request === null) $('historyThisRequest').checked = false;
  if (!$('history').hidden) loadHistory();
}

$('historyThisRequest').addEventListener('change', () => loadHistory());
searches($('findRun'), $('historyList'), () => loadHistory());

/** The list as it was last answered, to tell whether there is anything new in it. */
let historyShown = '';
/** The answers that were asked for, and the last one that is on screen: they may come in another order. */
let asked = 0;
let drawn = 0;
/** How many rows there are, until somebody wants to see the rest. */
let most = 100;

export async function loadHistory(onlyIfNew) {
  const box = $('historyList');
  const only = state.tab.request !== null && $('historyThisRequest').checked;
  const typed = $('findRun').value.trim();
  const mine = ++asked;
  // One more than there is room for says that there are more.
  const url = '/v1/runs?limit=' + (most + 1) + (typed === '' ? '' : '&q=' + encodeURIComponent(typed)) + (only
    ? '&collection=' + encodeURIComponent(state.tab.request.collectionId)
      + '&request=' + encodeURIComponent(state.tab.request.requestId)
    : '');
  const r = await api('GET', url);
  const answer = JSON.stringify(r.body);
  if (mine < drawn || (onlyIfNew && answer === historyShown)) return;
  drawn = mine;
  historyShown = answer;
  clear(box);
  if (r.status !== 200) {
    box.append(el('p', 'hint', r.status === 503 ? 'History is not enabled on this service.' : 'History: the service answered ' + r.status));
    return;
  }
  const runs = r.body.runs || [];
  const words = r.body.words || [];
  $('findRun').hidden = runs.length === 0 && typed === '';
  if (runs.length === 0) {
    box.append(el('p', 'hint', words.length > 0 ? foundNothing('Nothing you ran', words) : only
      ? 'This request has not been run yet.'
      : 'Nothing yet. Send a command and it appears here.'));
  }
  for (const run of runs.slice(0, most)) {
    const b = el('button', 'node hist');
    const how = howItEnded(run);
    const mark = how === '' ? ['hist-ok', '●'] : how === 'failed' ? ['hist-bad', '✕'] : ['hist-off', '■'];
    b.append(el('span', mark[0], mark[1]));
    const command = el('span', 'hist-cmd');
    command.append(...marked(run.command.replace(/^kubectl\s+/, ''), words));
    b.append(command);
    // The port a forward bound, out of the listing's own summary: the stream block travels in
    // it, so the row still says it a day later. No line, no field, and no claim.
    const forwards = (run.stream && run.stream.forwards) || [];
    const about = el('span', 'hist-meta');
    about.append(...marked(targetName(run.targetId), words), ...[
      when(run.at), how === 'failed' ? 'exit ' + String(run.exitCode) : how,
      testsSaid(run),
      forwards.length > 0 ? 'forwarded ' + forwards.map((f) => f.local + ' -> ' + f.remote).join(', ') : '',
      run.origin && run.origin.requestId ? 'saved' : '',
      run.origin && run.origin.assistant ? 'by an assistant' : '',
    ].filter(Boolean).map((part) => ' · ' + part));
    b.append(about);
    b.title = run.command + '\n' + run.targetId + ' · exit ' + String(run.exitCode) + ' · ' + run.durationMs + ' ms · ' + run.at
      + (run.origin && run.origin.environmentId ? '\nenvironment ' + run.origin.environmentId : '');
    b.addEventListener('click', () => openRun(run));
    box.append(b);
  }
  if (runs.length > most) {
    const more = el('button', 'ghost', 'Show older ones');
    // More than are ever kept.
    more.addEventListener('click', () => { most = 9999; loadHistory(); });
    box.append(more);
  }
}

/** One run as it was: its command back in the bar, and what it printed below. Runs nothing. */
async function openRun(run) {
  // With its cluster, or the same words would run somewhere else than the row says.
  const known = state.targets.some((t) => t.id === run.targetId);
  const tab = openTab({ text: run.command, ...(known && { targetId: run.targetId }) });
  const res = blank(run.command, run.targetId, tab);
  const r = await api('GET', '/v1/runs/' + encodeURIComponent(run.id));
  if (r.status !== 200) { showFailure(r, res); return; }
  if (!known) res.note = ['warn', 'This ran somewhere else', run.targetId + ' is not in your kubeconfig now'];
  showReceipt({ ...r.body, at: run.at }, res);
}
