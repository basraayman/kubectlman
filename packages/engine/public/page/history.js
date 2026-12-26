/**
 * The runs in the rail.
 *
 * Every field of an entry is untrusted (it is command text from a file on disk): it reaches the
 * DOM through textContent and `title` only. Clicking loads the stored command into the bar; it
 * does not run it.
 */

import { api } from './api.js';
import { targetName } from './clusters.js';
import { $, clear, el } from './dom.js';
import { showReceipt } from './receipt.js';
import { blank } from './result.js';
import { showFailure } from './send.js';
import { state } from './state.js';
import { openTab } from './tabs.js';
import { howItEnded, testsSaid, when } from './words.js';

/** Show the "this request only" box when a saved request is in the bar, and reload the list. */
export function renderRequestScope() {
  const scope = $('historyScope');
  scope.hidden = state.tab.request === null;
  if (state.tab.request === null) $('historyThisRequest').checked = false;
  if (!$('history').hidden) loadHistory();
}

$('historyThisRequest').addEventListener('change', () => loadHistory());

/** The list as it was last answered, to tell whether there is anything new in it. */
let historyShown = '';

export async function loadHistory(onlyIfNew) {
  const box = $('historyList');
  const only = state.tab.request !== null && $('historyThisRequest').checked;
  const url = '/v1/runs?limit=100' + (only
    ? '&collection=' + encodeURIComponent(state.tab.request.collectionId)
      + '&request=' + encodeURIComponent(state.tab.request.requestId)
    : '');
  const r = await api('GET', url);
  const answer = JSON.stringify(r.body);
  if (onlyIfNew && answer === historyShown) return;
  historyShown = answer;
  clear(box);
  if (r.status !== 200) {
    box.append(el('p', 'hint', r.status === 503 ? 'History is not enabled on this service.' : 'History: the service answered ' + r.status));
    return;
  }
  const runs = r.body.runs || [];
  if (runs.length === 0) {
    box.append(el('p', 'hint', only
      ? 'This request has not been run yet.'
      : 'Nothing yet. Send a command and it appears here.'));
  }
  for (const run of runs) {
    const b = el('button', 'node hist');
    const how = howItEnded(run);
    const mark = how === '' ? ['hist-ok', '●'] : how === 'failed' ? ['hist-bad', '✕'] : ['hist-off', '■'];
    b.append(el('span', mark[0], mark[1]));
    b.append(el('span', 'hist-cmd', run.command.replace(/^kubectl\s+/, '')));
    // The port a forward bound, out of the listing's own summary: the stream block travels in
    // it, so the row still says it a day later. No line, no field, and no claim.
    const forwards = (run.stream && run.stream.forwards) || [];
    b.append(el('span', 'hist-meta', [
      targetName(run.targetId), when(run.at), how === 'failed' ? 'exit ' + String(run.exitCode) : how,
      testsSaid(run),
      forwards.length > 0 ? 'forwarded ' + forwards.map((f) => f.local + ' -> ' + f.remote).join(', ') : '',
      run.origin && run.origin.requestId ? 'saved' : '',
      run.origin && run.origin.assistant ? 'by an assistant' : '',
    ].filter(Boolean).join(' · ')));
    b.title = run.command + '\n' + run.targetId + ' · exit ' + String(run.exitCode) + ' · ' + run.durationMs + ' ms · ' + run.at
      + (run.origin && run.origin.environmentId ? '\nenvironment ' + run.origin.environmentId : '');
    b.addEventListener('click', () => openRun(run));
    box.append(b);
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
