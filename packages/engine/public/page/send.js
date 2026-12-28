/** Sending a command and stopping it, and the line that says how it goes. */

import { api } from './api.js';
import { refreshCapabilities } from './capabilities.js';
import { targetName } from './clusters.js';
import { checkUnstored, literal, settle } from './command-bar.js';
import { openConfirm } from './confirm.js';
import { $, clear, el } from './dom.js';
import { openEditor } from './editor.js';
import { loadHistory } from './history.js';
import { takeKept, varsOf } from './kept.js';
import { openLive } from './manifest.js';
import { fact, showReceipt } from './receipt.js';
import { blank, changedOn, onScreen, paint, show } from './result.js';
import { askSignIn, heardOfSignIn, signInNeeded } from './signin.js';
import { state } from './state.js';
import { startFollow } from './streams.js';
import { isRunning } from './tabs.js';
import { addTests } from './tests.js';
import { notThere, notUndone } from './words.js';

/**
 * A command has gone out: take the last result away, name this one, and start the clock.
 *
 * The old output used to stay until the new arrived, so for as long as a slow command ran the
 * page showed one command's result under another's name.
 */
export function beginRun(doing, sent) {
  const { tab, body } = sent;
  const res = blank(body.text, body.targetId ?? null, tab);
  res.sent = sent;
  const since = performance.now();
  // `note` is said instead of `doing` until this moment.
  const run = { since, id: null, doing, note: '', until: 0 };
  run.say = () => {
    const now = performance.now();
    const s = Math.floor((now - since) / 1000);
    setStatus((now < run.until ? run.note : run.doing) + (s > 0 ? ' ' + s + ' s' : '…'), null, res);
  };
  run.tick = setInterval(run.say, 1000);
  res.running = run;
  run.say();
  show(res);
  // Not for the first moment: most commands are back before anyone could have pressed it, and a
  // button that flashes past on every Send is worse than none.
  setTimeout(() => { if (onScreen(res)) paintStatus(); }, 400);
  return res;
}

export function endRun(res) {
  if (!res.running) return;
  clearInterval(res.running.tick);
  res.running = null;
  res.ended = Date.now();
  res.live = null;
  $('stopFollow').disabled = false;
  paint(res);
}

export const originOf = (tab) => ({ collectionId: tab.request.collectionId, requestId: tab.request.requestId });

/** A tab does one thing at a time, and says so. */
function stillBusy(tab) {
  const running = tab.result && tab.result.running;
  if (!running) return false;
  Object.assign(running, { note: 'still running: stop it first, or wait.', until: performance.now() + 4000 });
  running.say();
  return true;
}

export const send = async () => {
  const { tab } = state;
  await settle();
  if (tab !== state.tab) return;
  if (stillBusy(tab)) return;
  if (literal.value.trim() === '') { literal.focus(); return; }
  // A browser has six connections for one address. Each of these holds one, and so does `listen`.
  const busy = state.tabs.filter(isRunning).length;
  if (busy >= 4 && !/ Electron\//.test(navigator.userAgent)) {
    setStatus(busy + ' commands are running, and a browser has no room for more. Stop one first.', false);
    return;
  }
  if (checkUnstored()) return;
  if (state.targetId === null && state.targets.length > 0) {
    setStatus('pick a cluster to send this to', false);
    $('targetPick').focus();
    return;
  }
  let manifest = null;
  if (state.manifest) {
    await openEditor();
    if (tab !== state.tab || !tab.model) return;
    manifest = tab.model.getValue();
  }
  const body = { text: literal.value, vars: varsOf(tab) };
  if (state.targetId !== null) body.targetId = state.targetId;
  // The environment's ID, never its values: the engine merges them under `vars` just before
  // interpolation, which is the one place a variable is checked for what it may become.
  if (state.environmentId !== null) body.environment = state.environmentId;
  // Which saved request this is, so the run is findable from the collection. Nothing of the run
  // is written back into the collection file.
  if (tab.request !== null) body.origin = originOf(tab);
  if (manifest !== null) body.manifest = manifest;
  const { streams, terminal, endless, dispatched } = state;
  return go({ tab, body, streams, terminal, endless, dispatched });
};

/**
 * Send what `send` found on the screen. After a question it goes out again from here with the yes, as it
 * was: by then, somebody can have picked another cluster or typed on.
 *
 * `reveal` after a yes to showing it: the question was about what would be hidden here.
 */
export async function go(sent, approval, reveal = false) {
  const { tab, endless } = sent;
  if (stillBusy(tab)) return;
  // Which transport, from the engine's own answer about this text. Decided here, once, so that
  // everything below it is about one route or the other and never about both.
  if (sent.streams || sent.terminal) return startFollow(sent, approval);
  const res = beginRun('running', sent);
  const mayChange = approval !== undefined && !endless;
  const body = { ...sent.body, runId: crypto.randomUUID(), ...(approval && { approval }) };
  res.running.id = body.runId;
  if (mayChange && !reveal) res.sent = null;
  addTests(body, res);
  const r = await api('POST', sent.dispatched === 'edit' ? '/v1/edit' : '/v1/run', body);
  if (res.sent === null && r.status === 200) changedOn(res.targetId);
  endRun(res);

  if (r.status === 200) {
    if (r.body.unreachable) res.note = notThere(targetName(res.targetId), r.body.unreachable);
    if (r.body.cancelled && mayChange) res.note = notUndone(r.body);
    res.raw = reveal;
    showReceipt(r.body, res);
    takeKept(r.body.kept, body.text, res.targetId);
    heardOfSignIn(res.targetId, r.body);
    if (r.body.editing) openLive(r.body);
    loadHistory();
    const need = tab === state.tab && signInNeeded(res.targetId);
    if (r.body.exitCode !== 0 && need && need.resolved !== undefined) askSignIn(need, () => send());
    /*
     * A command that ran may have changed what the cluster serves or what this user may do --
     * a CRD applied, a RoleBinding bound. The ENGINE already drops its own cached answer for
     * anything the gate did not call a plain read; this drops the page's copy of it, which is
     * only a debounce cache, so the next look asks again. Dropped unconditionally here rather
     * than mirroring the gate's decision in this file: there must not be a second opinion
     * about what counts as a read, and re-asking costs four requests the engine may well
     * answer from its own cache.
     */
    state.caps = {};
    refreshCapabilities();
    return;
  }
  if (r.status === 409) { openConfirm(r.body, 'run', sent); return; }
  showFailure(r, res);
}
$('send').addEventListener('click', () => send());

/** One line about a result, or about the page when there is none to be about. */
export function setStatus(text, ok, res) {
  const at = res || state.tab.result;
  if (at) at.status = { text, ok };
  if (!at || onScreen(at)) paintStatus(text, ok);
}

export function paintStatus(text, ok) {
  const res = state.tab.result;
  const say = res ? res.status : { text, ok };
  const s = $('runStatus');
  clear(s);
  s.append(el('span', say.ok === null ? '' : say.ok ? 'good' : 'bad', say.text));
  $('stopFollow').hidden = !(res && res.running && performance.now() - res.running.since >= 400);
}

export function showFailure(r, into) {
  const res = into || blank(literal.value, state.targetId);
  const b = r.body || {};
  const reason = b.reason || b.error || ('the service answered ' + r.status);
  res.note = ['err', labelFor(r.status, b.error), reason];
  res.noHelm = b.error === 'no-helm';
  if (res.noHelm) res.note = ['', labelFor(r.status, b.error), 'the app can get it from get.helm.sh'];
  res.status = {
    text: b.error === 'cancelled' ? 'stopped before it started'
      : b.error === 'unfilled' ? 'fill in ' + b.names.map((n) => '{{' + n + '}}').join(', ') : 'not run',
    ok: false,
  };
  // The reason is a line above the output, except for a test that is not finished: see `paintTestAnswers`.
  res.tab.pane = b.error === 'bad-test' ? 'tests' : 'response';
  res.facts = () => {
    for (const w of b.argv || []) $('rArgv').append(el('span', 'word', w));
    fact($('rFacts'), 'status', String(r.status), 'plain');
    fact($('rFacts'), 'error', String(b.error || '—'), 'bad');
    fact($('rFacts'), 'reason', reason, 'plain');
  };
  show(res);
  if (b.error === 'unfilled' && onScreen(res)) {
    const box = Array.from($('varsRow').querySelectorAll('input')).find((i) => i.dataset.name === b.names[0]);
    if (box) box.focus();
  }
}

function labelFor(status, error) {
  if (status === 403 && error === 'interpolation') return 'refused: a variable landed in a verb or flag name';
  if (error === 'cancelled') return 'stopped';
  if (error === 'no-helm') return 'Helm is not here yet';
  if (status === 403) return 'not allowed here';
  if (error === 'unfilled') return 'a value is missing';
  if (error === 'bad-test') return 'a test is not finished';
  if (status === 400) return 'this could not be run';
  if (status === 404) return 'no such cluster';
  if (status === 503) return 'this service was started without the ability to run commands';
  if (status === 0) return 'the service did not answer';
  return 'the run did not happen';
}

$('stopFollow').addEventListener('click', () => stopRun(state.tab.result));

export async function stopRun(res) {
  const run = res && res.running;
  if (!run) return;
  // When a stream is about to start, this is too late for the one way and too early for the other.
  run.stopping = true;
  if (res.live && !res.live.id) return;
  if (onScreen(res)) $('stopFollow').disabled = true;
  if (!res.live) {
    run.doing = 'stopping';
    run.say();
    // The run's own request answers with the receipt. A 404 means it finished first, and that
    // request is about to say so.
    await api('POST', '/v1/run/' + run.id + '/cancel');
    return;
  }
  // By id, through the engine, so the stream ends the way every other stop does: the child is
  // signalled, the receipt is written, and the body finishes. Aborting the fetch from here would
  // end it too, as `disconnected`, which is a worse thing to read in history a day later.
  const r = await api('POST', '/v1/streams/' + encodeURIComponent(res.live.id) + '/stop');
  $('stopFollow').disabled = false;
  if (r.status !== 200) setStatus('the stream would not stop: ' + (r.body.reason || r.status), false, res);
}
