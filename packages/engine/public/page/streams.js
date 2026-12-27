/*
  Streams: a log followed, a port forwarded.

  A command whose output arrives over time runs at `POST /v1/stream`, which answers a chunked
  NDJSON body: one JSON frame per line, read here with `fetch` and `response.body.getReader()`.
  The `ended` frame carries the receipt's end facts -- why it ended, the counts, what the
  redactors removed, and the port a forward bound -- so the page can say so without the
  receipt, which stays in run history.

  Three things about this that are not accidents.

    1. It is `fetch`, so the bearer travels in the `Authorization` header exactly as it does for
       every other request in this page. `EventSource` cannot set a header, which would have put
       the token in a query string -- the one place this app deliberately never puts it, because
       a query string reaches access logs and the launch fragment does not.
    2. Output reaches the DOM through `textContent`, appended. It is a command's output and
       nothing in it is markup, which is the same rule the finished-run view keeps.
    3. Closing this page closes the socket, and the engine reads that as the stream ending. So
       there is nothing to clean up on unload: the one mechanism covers a closed tab, a reload
       and a browser that quit, none of which run code here.
*/

import { eachFrame, token } from './api.js';
import { literal } from './command-bar.js';
import { openConfirm } from './confirm.js';
import { $ } from './dom.js';
import { loadHistory } from './history.js';
import { takeKept, varsOf } from './kept.js';
import { addToLog, log } from './loglines.js';
import { showStreamReceipt } from './receipt.js';
import { onScreen, paint, paintHead, paintOutput } from './result.js';
import { beginRun, endRun, originOf, setStatus, showFailure, stopRun } from './send.js';
import { heardOfSignIn } from './signin.js';
import { state } from './state.js';
import { connectTerminal, disconnectTerminal, openTerminal, screenOf, shutTerminal } from './terminal.js';
import { addTests } from './tests.js';
import { addLines, startWatch } from './watch.js';
import { ENDED, howItEnded, missingProgram, notUndone, testsSaid, took } from './words.js';

export async function startFollow(approval, manifest) {
  const { tab } = state;
  // Before the request and not after it answers: in between, a second click would start a second
  // stream against the same page.
  const res = beginRun(!state.endless ? 'running' : { 'port-forward': 'forwarding', get: 'watching' }[state.dispatched] || 'following');
  res.running.id = crypto.randomUUID();
  const mayChange = approval !== undefined && !state.endless;
  // As kubectl wrote it: this is the user's own screen, and nothing of a stream is stored. It
  // has to be asked for, because the route answers a caller that says nothing with a redacted one.
  const body = { text: literal.value, vars: varsOf(tab), output: 'verbatim', changes: true, runId: res.running.id };
  if (state.targetId !== null) body.targetId = state.targetId;
  if (state.environmentId !== null) body.environment = state.environmentId;
  if (tab.request !== null) body.origin = originOf(tab);
  addTests(body, res);
  if (manifest !== null) body.manifest = manifest;
  if (approval) body.approval = approval;

  let answer;
  try {
    if (state.terminal) body.terminal = await openTerminal(res);
    answer = await fetch('/v1/stream', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    endRun(res);
    shutTerminal(res);
    showFailure({ status: 0, body: { error: 'unreachable', reason: String(e && e.message) } }, res);
    return;
  }
  if (answer.status !== 200) {
    // Every refusal arrives before the first frame, as an ordinary JSON body.
    let parsed = {};
    try { parsed = await answer.json(); } catch { /* not JSON: the status is the whole answer */ }
    endRun(res);
    shutTerminal(res);
    paint(res);
    if (answer.status === 409) openConfirm(parsed, 'run', tab);
    else showFailure({ status: answer.status, body: parsed }, res);
    return;
  }

  res.live = { id: null };
  const ended = await readFrames(answer, res);
  if (mayChange && ended && ended.reason !== 'completed') { res.note = notUndone(null); paint(res); }
}

/** Put what a stream sends into its result, until it ends; answers the `ended` frame. */
async function readFrames(answer, res) {
  let started = null;
  let ended = null;
  try {
    await eachFrame(answer, async (frame) => {
      if (frame.type === 'started') {
        started = frame;
        res.live.id = frame.id;
        res.command = frame.command;
        // Only these: of another table nobody says what happened to its rows, so that is text.
        if (frame.shape && (frame.shape.format === 'log' || frame.shape.changes)) res.shape = frame.shape;
        if (frame.shape && frame.shape.changes) startWatch(res);
        if (onScreen(res)) { paintHead(res); if (res.watch) paintOutput(res); }
        if (res.term) connectTerminal(res);
        if (res.running.stopping) stopRun(res);
      } else if (frame.type === 'forward') {
        res.forwards.push(frame.local);
        paint(res);
      } else if (frame.type === 'out' && res.term) {
        // Not before it is on the screen: a page that reads ahead of itself has nowhere to put it.
        await new Promise((done) => { res.term.xterm.write(frame.text, done); });
      } else if (frame.type === 'out') {
        res[frame.stream] += frame.text;
        if (res.watch && frame.stream === 'stdout') addLines(res, frame.text);
        else if (onScreen(res)) showFrame(res, frame);
      } else if (frame.type === 'ended') {
        ended = frame;
        endFollow(started, frame, res);
        endRun(res);
        heardOfSignIn(res.targetId, frame);
      }
    });
  } catch (e) {
    // The body stopped arriving: the engine went away, or this page aborted it. Either way the
    // stream is over and the controls have to come back.
    setStatus('the stream stopped: ' + String(e && e.message), false, res);
  } finally {
    endRun(res);
    if (res.term) disconnectTerminal(res);
    if (!state.tabs.includes(res.tab)) shutTerminal(res);
    loadHistory();
  }
  return ended;
}

/**
 * One frame onto the screen. Appended where it can be, because repainting the whole of a long
 * log for every line of it is what makes a page stop answering.
 */
function showFrame(res, frame) {
  const pane = $(frame.stream);
  const atEnd = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 40;
  if (frame.stream === 'stdout' && log && !pane.hidden) addToLog(frame.text);
  else if (!pane.hasChildNodes() || pane.hidden || $('filter').value !== '') paintOutput(res);
  else pane.append(frame.text);
  // Only for somebody reading the end: a line they scrolled up to must stay under their eyes.
  if (atEnd) pane.scrollTop = pane.scrollHeight;
}

/**
 * Only a stream that ended BY ITSELF is judged by its exit code. Measured against kubectl
 * v1.36.1: a `logs -f` that is sent SIGTERM handles the signal and exits 1, so a follow the user
 * stopped on purpose was being reported in red as a failure. The code is still shown, because it
 * is a fact about the run; what the colour says is whether the command went wrong, and a stop, a
 * closed page, a stopped engine and the ceiling are none of them that.
 */
function endFollow(started, ended, res) {
  const inTerminal = Boolean(started && started.terminal);
  // A shell leaves with the code of the last thing typed in it, which says nothing about the shell.
  const ok = ended.reason !== 'completed' || (inTerminal && ended.exitCode !== 0) ? null : howItEnded({ ...ended, stream: ended }) === '';
  // The port a forward bound, when kubectl printed its line: the frame's fact, on the line the
  // stream ends with. No line, no field, and no claim -- a stream that printed nothing says
  // nothing about a port.
  const ports = (ended.forwards || []).map((f) => f.local + ' -> ' + f.remote).join(', ');
  const after = took(ended.durationMs);
  res.tests = ended.tests || null;
  takeKept(ended.kept, res.command, res.targetId);
  const tested = testsSaid(ended);
  setStatus((ended.reason === 'completed' ? 'exit ' + String(ended.exitCode) + ' · ' + after
    : (ENDED[ended.reason] || ended.reason) + ' after ' + after)
    + (inTerminal || res.watch ? '' : ' · ' + ended.lines + (ended.lines === 1 ? ' line' : ' lines'))
    + (ports ? ' · forwarded ' + ports : '') + (tested ? ' · ' + tested : ''), ok, res);
  if (inTerminal && ended.exitCode !== 0) res.note = missingProgram(screenOf(res.term));
  res.facts = () => showStreamReceipt(started, ended);
}
