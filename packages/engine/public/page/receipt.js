/** The Receipt tab: what ran, how it ended, and what was kept back. */

import { $, el } from './dom.js';
import { blank, show } from './result.js';
import { HIDDEN, WITHHELD } from './state.js';
import { ENDED, howItEnded, testsSaid, took, wentInto } from './words.js';

export function showReceipt(receipt, res = blank('', null)) {
  res.receipt = receipt;
  res.command = receipt.display ? receipt.display.command : receipt.command;
  res.targetId = receipt.target.id;
  res.at = receipt.at || null;
  res.ended = res.ended || (res.at ? null : Date.now());
  res.shape = receipt.shape || null;
  res.tests = receipt.tests || null;
  const after = took(receipt.durationMs);
  const tested = testsSaid(receipt);
  const kept = Object.entries(receipt.kept || {}).filter(([, value]) => value !== null).map(([name]) => '{{' + name + '}}').join(', ');
  res.status = howItEnded(receipt) === 'stopped' ? { text: 'stopped after ' + after, ok: null }
    : receipt.timedOut ? { text: 'gave up after ' + after + ': no answer from the cluster', ok: false }
      : {
          text: 'exit ' + String(receipt.exitCode) + ' · ' + after + (receipt.truncated ? ' · output cut short' : '')
            + (receipt.nothingArrived ? ' · nothing copied' : '')
            + (tested ? ' · ' + tested : '') + (kept ? ' · set ' + kept : ''),
          ok: howItEnded(receipt) === '' ? true : receipt.stream && receipt.stream.reason !== 'completed' ? null : false,
        };
  res.facts = () => renderReceipt(receipt);
  show(res);
}

/**
 * The Receipt tab for a stream. The facts this page actually holds, and a line saying where the
 * rest is: the receipt itself is in run history, because nothing of a stream is sent back here
 * a second time.
 */
export function showStreamReceipt(started, ended) {
  const argv = $('rArgv');
  argv.append(el('span', 'word binaryname', 'kubectl'));
  for (const w of (started && started.argv) || []) argv.append(el('span', 'word', w));
  const inTerminal = Boolean(started && started.terminal);
  fact($('rFacts'), 'transport', inTerminal ? 'a terminal' : 'streamed, one line at a time', 'plain');
  fact($('rFacts'), 'ended', ENDED[ended.reason] || ended.reason, ended.reason === 'completed' ? 'plain' : 'warn');
  fact($('rFacts'), 'exit code', String(ended.exitCode), ended.exitCode === 0 ? 'good' : 'bad');
  if (ended.signal) fact($('rFacts'), 'signal', String(ended.signal), 'warn');
  fact($('rFacts'), 'duration', ended.durationMs + ' ms', 'plain');
  if (!inTerminal) fact($('rFacts'), 'lines', String(ended.lines), 'plain');
  // The same fact the ending line carries, and only when the frame carried one: the Receipt
  // tab claims no port kubectl never printed.
  if ((ended.forwards || []).length > 0) {
    fact($('rFacts'), 'forwarded', ended.forwards.map((f) => f.local + ' -> ' + f.remote).join(', '), 'plain');
  }
  fact($('rFacts'), 'stdout', ended.stdoutBytes + ' bytes', 'plain');
  fact($('rFacts'), 'stderr', ended.stderrBytes + ' bytes', 'plain');
  if (started && started.pid) fact($('rFacts'), 'pid', String(started.pid), 'plain');
  if (inTerminal) fact($('rRedaction'), 'terminal', 'what you typed and what was on it: not stored', 'plain');
  else for (const name of ['stdout', 'stderr']) {
    const removed = (ended.redacted && ended.redacted[name]) || [];
    fact($('rRedaction'), name,
      removed.length === 0
        ? 'nothing that looks like a credential'
        : 'shown on your screen, not stored: ' + removed.join(', '),
      removed.length === 0 ? 'plain' : 'warn');
  }
  fact($('rProvenance'), 'the full receipt', 'in run history: no output, the counts, and why it ended', 'plain');
}

export function fact(into, key, value, cls) {
  into.append(el('div', 'k', key));
  into.append(el('div', 'v' + (cls ? ' ' + cls : ''), value));
}

function renderReceipt(r) {
  const argv = $('rArgv');
  argv.append(el('span', 'word binaryname', r.binary ? r.binary.path : 'kubectl'));
  for (const w of r.argv || []) {
    // The app's own spliced flags are marked, so "what ran" is not confused with "what I typed".
    const own = w.startsWith('--request-timeout=') || w.startsWith('--kuberc=');
    argv.append(el('span', 'word' + (own ? ' app' : ''), w));
  }

  const f = $('rFacts');
  fact(f, 'command', r.command);
  fact(f, 'exit code', String(r.exitCode), r.exitCode === 0 ? 'good' : 'bad');
  for (const p of r.pipe && r.pipe.length > 1 ? r.pipe : []) fact(f, p.name, p.signal ? 'ended by ' + p.signal : 'exit ' + String(p.exitCode), 'plain');
  if (r.wrote) fact(f, 'file', wentInto(r.wrote), 'plain');
  fact(f, 'duration', r.durationMs + ' ms');
  if (r.signal) fact(f, 'signal', String(r.signal), 'bad');
  if (r.timedOut) fact(f, 'timed out', 'the deadline stopped it', 'bad');
  if (r.truncated) fact(f, 'truncated', 'the output outgrew the buffer', 'warn');
  fact(f, 'cluster', r.target.context + ' · ' + r.target.namespace);
  fact(f, 'server', r.target.server);
  fact(f, 'binary', (r.binary ? r.binary.path + ' (' + r.binary.version + ')' : '—'));
  fact(f, 'PATH source', String(r.pathSource) + ' · ' + (r.path || []).length + ' entries');
  if (r.pid !== undefined) fact(f, 'pid', String(r.pid));

  const red = $('rRedaction');
  for (const name of ['stdout', 'stderr']) {
    const s = (r.redaction && r.redaction[name]) || { redacted: [] };
    const words = s.withheld
      ? 'not stored: ' + (WITHHELD[s.withheld] || s.withheld)
      : ((s.redacted || []).length > 0
          ? 'stored, without ' + s.redacted.map((what) => HIDDEN[what] || what).join(', ')
          : 'stored in full');
    fact(red, name, words, s.withheld ? 'warn' : 'plain');
  }

  const p = $('rProvenance');
  if (r.provenance) {
    fact(p, 'source', r.provenance.source, r.provenance.source === 'managed' ? 'good' : 'warn');
    fact(p, 'digest', r.provenance.digest, r.provenance.digest === 'rechecked' ? 'good' : 'warn');
    fact(p, 'signature', r.provenance.signature,
      r.provenance.signature === 'ok' ? 'good' : 'warn');
    fact(p, 'in words', r.provenance.summary, 'plain');
  }

  const calls = $('rCalls');
  const list = r.calls || [];
  if (list.length === 0) {
    calls.append(el('div', 'hint', 'This command made no call through the capture proxy.'));
  }
  for (const c of list) {
    const row = el('div', 'call');
    row.append(el('span', 'st' + (c.status >= 400 || c.status === 0 ? ' bad' : ''), String(c.status)));
    row.append(el('span', 'p', c.verb + ' ' + c.path));
    row.append(el('span', 'ms', c.ms + ' ms'));
    calls.append(row);
    /*
      The API server's own Warning headers for this call. This is how it reports a deprecated
      API, and how Pod Security, validating webhooks and field validation report back — so it is
      the one place a receipt can say that a command touched something on its way out.

      Text the SERVER chose, so it goes in through textContent like every other untrusted byte.
      It is already redacted engine-side; nothing here re-scrubs it and nothing renders markup.
    */
    for (const w of c.warnings || []) {
      const note = el('div', 'call-warn');
      note.append(el('span', 'wtag', 'warning'));
      note.append(el('span', 'wtext', w));
      calls.append(note);
    }
  }
}
