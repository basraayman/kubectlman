/**
 * The Log: what the engine did, which it tells in `GET /v1/events`, and what came of what somebody did
 * here. A list says itself why it is empty, and a command has its answer in the Response. What there is
 * to say about something that is over goes here, and not into the window beside it.
 */

import { api } from './api.js';
import { targetName } from './clusters.js';
import { $, clear, copies, el } from './dom.js';
import { choosePanel, openPanel } from './panel.js';
import { howItEnded, took } from './words.js';

/** As many as the engine keeps, and the same ones: see `log.ts`. */
const KEEP = 500;
/** How long the bar goes on about something that went well. */
const A_WHILE = 8000;

/**
 * Every line by its id, oldest first. The engine's are a `LogEntry`, and this page's own are
 * `{ id, at, kind, words, said }` with a `p` in front of their number.
 */
let lines = new Map();
let own = 0;
/** Those that went wrong while nobody was looking. */
const unseen = new Set();
/** What was written down once, and will not be again. */
const jotted = new Set();

/**
 * Say what came of something, in the bar and in the Log. `err` when it did not work: the bar goes on
 * about that until somebody looks. `busy` for something that is not over yet, and '' for the rest.
 */
export function announce(kind, words, said) {
  add({ id: 'p' + String(++own), at: new Date().toISOString(), kind, words, said });
}

/** The same for what comes by over and over: only the first time. Without a `kind` it is not in the bar. */
export function jot(words, said, kind = 'quiet') {
  const all = words + '\n' + said;
  if (jotted.has(all)) return;
  jotted.add(all);
  announce(kind, words, said);
}

/** A frame from the engine: all it has, or what is new and what has changed. */
export function heardLog({ entries, whole, about }) {
  if (!whole) { entries.forEach(add); return; }
  const before = lines;
  const mine = [...before.values()].filter((l) => l.id.startsWith('p'));
  lines = new Map([...mine, ...entries].sort((a, b) => (a.at < b.at ? -1 : 1)).map((l) => [l.id, l]));
  $('logAbout').textContent = about || '';
  for (const entry of entries) if (!before.has(entry.id)) notice(entry);
  if (openPanel() === 'log') paintLog();
}

/** One more line, or how one that is there went on. */
function add(line) {
  lines.set(line.id, line);
  notice(line);
  const all = [...lines.values()];
  const { id: oldest } = all.find((l) => l.by === 'app' && l.ended && l.ended.exitCode === 0) || all[0];
  if (lines.size > KEEP) lines.delete(oldest);
  if (openPanel() !== 'log') return;
  const box = $('log');
  const follows = box.scrollHeight - box.scrollTop - box.clientHeight < 20;
  const old = $('line-' + line.id);
  if (old) old.replaceWith(rowOf(line)); else $('logLines').append(rowOf(line));
  if (!lines.has(oldest)) $('line-' + oldest).remove();
  if (follows) box.scrollTop = box.scrollHeight;
}

/* ------------------------------------------------------------------ what a line says */

const REFUSED = { 'confirmation-required': 'asked first', cancelled: 'stopped before it started', rejected: 'not allowed', unverified: 'not allowed' };

/** How it went in a few words, and whether that is bad. */
function howItWent({ running, refused, broke, ended, command, kind }) {
  if (running) return ['running…', false];
  if (refused) return [REFUSED[refused], refused === 'rejected' || refused === 'unverified'];
  if (!ended) return [broke && command ? 'did not run' : '', Boolean(broke) || kind === 'err'];
  const how = howItEnded(ended);
  return [[how === 'failed' ? 'exit ' + String(ended.exitCode) : how, took(ended.durationMs)].filter(Boolean).join(' · '),
    how === 'failed' || ended.timedOut];
}

/** The same as the row, for on the clipboard. */
function asText(line) {
  const { at, by, command, words, targetId, said } = line;
  // The Swedes write a date the way everybody can sort it.
  return [new Date(at).toLocaleString('sv-SE'), by, command || words, targetId && targetName(targetId), howItWent(line)[0]].filter(Boolean).join('  ')
    + '\n' + (said ? said.replace(/^/gm, '    ') + '\n' : '');
}

function rowOf(line) {
  const { id, at, by, command, words, targetId, said } = line;
  const [how, bad] = howItWent(line);
  const node = el(said ? 'details' : 'div', 'logline' + (bad ? ' bad' : '') + (by === 'app' || line.kind === 'quiet' ? ' quiet' : ''));
  node.id = 'line-' + id;
  const row = el(said ? 'summary' : 'div', 'row');
  row.append(el('span', 'at', new Date(at).toLocaleTimeString('en-GB')), el('span', 'who', by || ''),
    el('span', 'what ' + (command ? 'mono' : 'words'), command || words));
  row.title = command || words;
  if (targetId) row.append(el('span', 'where', targetName(targetId)));
  if (how) row.append(el('span', 'how', how));
  node.append(row);
  if (said) {
    node.append(el('pre', null, said));
    // What did not work is what somebody is here for. The app tries more than it can have, though.
    node.open = by !== 'app' && (bad || !command);
  }
  node.hidden = !wanted(line);
  return node;
}

/** Whether somebody wants to see this line, by what they picked above the Log. What the app asks by itself is only news when it broke. */
function wanted(line) {
  const show = $('logShow').value;
  return !(show === 'yours' && line.by === 'app' && !line.broke && line.kind !== 'err') && !(show === 'bad' && !howItWent(line)[1])
    && asText(line).toLowerCase().includes($('logFilter').value.toLowerCase());
}

/* ------------------------------------------------------------------ on the screen */

/** All of it, from the end, which is what somebody who opens it came for. */
export function paintLog() {
  clear($('logLines'));
  $('logLines').append(...[...lines.values()].map(rowOf));
  $('log').scrollTop = $('log').scrollHeight;
  unseen.clear();
  paintUnseen();
  $('footSays').hidden = true;
}

function paintUnseen() {
  $('logUnseen').hidden = unseen.size === 0;
  $('logUnseen').textContent = String(unseen.size);
}

let hush = 0;
/** Say it in the bar, unless something else on the screen says it: a command has a Response. */
function notice(line) {
  const { broke, kind, words, command, said } = line;
  if (!broke && !['', 'busy', 'err'].includes(kind)) return;
  const bad = howItWent(line)[1];
  const looking = openPanel() === 'log';
  if (bad && !looking) { unseen.add(line.id); paintUnseen(); }
  const bar = $('footSays');
  bar.textContent = [command || words, said && said.split('\n')[0]].filter(Boolean).join(' — ');
  bar.className = bad ? 'bad' : '';
  bar.hidden = false;
  clearTimeout(hush);
  if (looking || !(bad || kind === 'busy')) hush = setTimeout(() => { bar.hidden = true; }, A_WHILE);
}

$('footSays').addEventListener('click', () => choosePanel('log'));
$('logShow').addEventListener('change', paintLog);
$('logFilter').addEventListener('input', paintLog);
copies($('logCopy'), () => $('logAbout').textContent + '\n' + [...lines.values()].filter(wanted).map(asText).join(''));
$('logClear').addEventListener('click', () => {
  for (const id of [...lines.keys()]) if (id.startsWith('p')) lines.delete(id);
  jotted.clear();
  // It answers with a frame of what is left, which is what still runs.
  api('POST', '/v1/log/clear');
});
