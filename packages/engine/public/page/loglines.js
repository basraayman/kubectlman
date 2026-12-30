/*
  A log in entries, each in the colour of how bad it is.

  With more in it than text it becomes columns: when, whose, how bad, and what it says. kubectl writes whose with
  `--prefix` and `--all-pods` and when with `--timestamps`, and many programs write their lines in JSON. kubectl
  prints one pod after the other, so those are put in order of time. `As printed` is the way back.
*/

import { $, clear, el } from './dom.js';

/* What a line of a log starts with when it goes on with the entry above it: a stack trace, or
   JSON over several lines. One space is not enough, because that is how ` INFO` lines up. */
const GOES_ON = /^(?:\t| {2}|[}\]]|\r?\n)/;
/** `[pod/web-589f44dc88-b9d9z/nginx] ` and `2026-12-29T10:41:07.112000004Z `, as kubectl writes them. */
const WHOSE = /^\[pod\/([^/\]\s]+)\/([^\]\s]+)\] /;
const STAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d) /;

/*
  Where programs write how bad it is: a field in JSON, klog's letter (`E1217 02:54:35.5`), a field
  as `level=error`, a word in capitals before the message, or one in brackets or with a colon. The
  first that is there decides, so an error a message only talks about marks nothing.
*/
const BEFORE_LEVEL = '^\\s*(?:(?:\\[[^\\]]*\\]|[^\\s\\d]*\\d\\S*)\\s+){0,6}';
const LEVEL_WORDS = 'ERR|ERROR|FATAL|CRIT|CRITICAL|PANIC|SEVERE|ALERT|EMERG|WARN|WARNING';
const LEVEL_AT = [
  /"(?:level|lvl|severity|log\.level)"\s*:\s*"?(\w+)/i,
  /(?:^|\s)([IWEF])\d{4} \d\d:\d\d:\d\d\./,
  /(?:^|\s)(?:level|lvl|severity)="?(\w+)/i,
  new RegExp(BEFORE_LEVEL + '(' + LEVEL_WORDS + ')(?![\\w-])'),
  new RegExp(BEFORE_LEVEL + '(?:[[<(](' + LEVEL_WORDS + ')[\\]>)]|(' + LEVEL_WORDS + '):)', 'i'),
];
/** `[how bad, as a word]`. */
function levelOf(text) {
  for (const at of LEVEL_AT) {
    const m = at.exec(text);
    if (!m) continue;
    const word = (m[1] || m[2]).toLowerCase();
    // 40, 50 and 60 are what pino and bunyan write.
    if (/^(?:w|warn|warning|40)$/.test(word)) return ['warn', 'WARN'];
    if (/^(?:e|err|error|50)$/.test(word)) return ['bad', 'ERROR'];
    if (/^(?:f|fatal|crit|critical|panic|severe|alert|emerg|60)$/.test(word)) return ['bad', word.length > 2 ? word.toUpperCase() : 'FATAL'];
    return ['', { 10: 'TRACE', 20: 'DEBUG', 30: 'INFO', i: 'INFO', information: 'INFO' }[word] || word.toUpperCase()];
  }
  return ['', ''];
}

/* ------------------------------------------------------------------ what an entry says */

const MESSAGE = ['msg', 'message', 'log', 'text', 'event'], TROUBLE = ['error', 'err', 'exception'], LEVEL = ['level', 'lvl', 'severity', 'log.level'], TIME = ['time', 'ts', 'timestamp', '@timestamp'];
const said = (value) => (typeof value === 'string' ? value : JSON.stringify(value));

function fieldsIn(text) {
  if (!text.startsWith('{')) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** The sentence in a line of JSON, and the fields that aren't in it. */
function readJson(json) {
  const first = (keys, fits) => keys.find((key) => json[key] !== undefined && fits(json[key])), isText = (value) => typeof value === 'string' && value !== '';
  const message = first(MESSAGE, isText), trouble = first(TROUBLE, (value) => isText(value) || (value && isText(value.message)));
  const shown = [message, first(LEVEL, () => true), first(TIME, () => true)];
  const why = trouble === undefined ? '' : isText(json[trouble]) ? json[trouble] : json[trouble].message;
  if (message !== undefined && trouble !== undefined && isText(json[trouble])) shown.push(trouble);
  const fields = Object.entries(json).filter(([key]) => !shown.includes(key)).map(([key, value]) => [key, said(value)]);
  const says = message === undefined ? fields.map(([key, value]) => key + '=' + value).join(' ') : json[message] + (why && !json[message].includes(why) ? ': ' + why : '');
  return { says, fields };
}

/** When a program says it was, in milliseconds. Some count in seconds. */
function timeIn(json) {
  const value = TIME.map((key) => json[key]).find((v) => v !== undefined), at = typeof value === 'number' ? (value < 1e11 ? value * 1000 : value) : Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

/** Everything about an entry that follows from its text. That grows, when a stack trace comes in. */
function read(entry) {
  [entry.level, entry.word] = levelOf(entry.text);
  const json = log.isPrinted ? null : fieldsIn(entry.text);
  entry.json = json && readJson(json);
  if (json && entry.time === undefined) { entry.time = timeIn(json); entry.stamp = said(TIME.map((key) => json[key]).find((v) => v !== undefined)); }
}

const two = (n) => String(n).padStart(2, '0');
/** On this computer's clock, and with the day when that isn't today. */
function clock(time) {
  const d = new Date(time), day = d.toDateString() === new Date().toDateString() ? '' : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ';
  return `${day}${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

/** Without the part that all pods of a Deployment have. Kubernetes writes no vowels in it, so a name somebody chose stays whole. */
const shortly = (pod) => pod.replace(/-[bcdfghjklmnpqrstvwxz2456789]{6,10}-(?=[bcdfghjklmnpqrstvwxz2456789]{5}$)/, '-');

/* ------------------------------------------------------------------ on the screen */

/**
 * The log on the screen. `entries` are in the order they are shown, and `last` has the last one of each container.
 * `tail` is a line that hasn't all arrived yet: it is shown, and taken back when there is more. `only` is
 * what somebody chose to see of this result.
 */
export let log = null;

/** How many entries go in one part. With all of them in one, the browser goes past every entry again for each line that comes. */
const PART = 500;

const wanted = ({ raw, level, pod, container }) => raw.toLowerCase().includes(log.want) && (log.only.level === '' || level === 'bad' || level === log.only.level)
  && (log.only.pod === '' || log.isPrinted || [pod, container].includes(log.only.pod));

function fieldList({ json }) {
  const list = el('dl');
  for (const [key, value] of json.fields) list.append(el('dt', null, key), el('dd', null, value));
  return list;
}

function draw(entry) {
  const { raw, text, level, word, time, stamp, pod, container, json } = entry, row = el('div', ('entry ' + level).trim(), log.isRich ? undefined : raw);
  if (!log.isRich) return row;
  const cell = (cls, words) => { const node = el('span', cls, words); row.append(node); return node; };
  if (json && json.fields.length > 0) {
    const button = el('button', 'opens', '▸');
    const show = () => { button.setAttribute('aria-expanded', String(entry.isOpen)); if (entry.isOpen) row.append(fieldList(entry)); else row.querySelector('dl')?.remove(); };
    button.setAttribute('aria-label', 'All fields of this line');
    button.addEventListener('click', () => { entry.isOpen = !entry.isOpen; show(); });
    row.append(button);
    cell('time'); cell('who'); cell('level'); cell('says');
    show();
  } else for (const cls of ['opens', 'time', 'who', 'level', 'says']) cell(cls);
  const at = (cls) => row.querySelector('.' + cls);
  if (time !== undefined) { at('time').textContent = clock(time); at('time').title = stamp; }
  if (pod !== undefined) {
    at('who').classList.add('of' + Math.min(log.pods.indexOf(log.pods.length > 1 ? pod : container), 6));
    at('who').title = pod + ', container ' + container;
    at('who').append(el('span', 'pod', shortly(pod)), el('span', 'slash', '/'), el('span', 'container', container));
  }
  at('level').textContent = json ? word : '';
  at('says').textContent = json ? json.says : text.replace(/\n$/, '');
  return row;
}

/** Show an entry, or show it again. Only what comes after it is looked at, and that is nothing for one at the end. */
function put(entry, index) {
  const was = entry.node, node = wanted(entry) ? draw(entry) : null;
  log.found += Number(node !== null) - Number(was !== null);
  entry.node = node;
  if (was && node) { was.replaceWith(node); return; }
  if (was) was.remove();
  if (node === null) return;
  const box = $('stdout').firstElementChild;
  let next = index + 1;
  while (next < log.entries.length && log.entries[next].node === null) next++;
  if (next < log.entries.length) { log.entries[next].node.before(node); return; }
  if (!box.lastElementChild || box.lastElementChild.childElementCount >= PART) box.append(el('div'));
  box.lastElementChild.append(node);
}

const again = () => log.entries.forEach((entry, i) => { if (entry.node) put(entry, i); });

/** Somebody new in it, or the first with more than text: how wide the columns are, and what there is to choose from. */
function widen({ time, pod, container, json, word }) {
  const box = $('stdout').firstElementChild, wide = log.wide, before = JSON.stringify(wide);
  if (pod !== undefined && !log.whose.has(pod + '/' + container)) {
    log.whose.set(pod + '/' + container, { pod, container });
    const [pods, containers] = ['pod', 'container'].map((what) => [...new Set([...log.whose.values()].map((one) => one[what]))]);
    const isMany = pods.length > 1, was = log.pods;
    log.pods = isMany ? pods : containers;
    box.classList.toggle('onepod', !isMany);
    box.classList.toggle('onecontainer', containers.length === 1);
    wide.who = Math.max(...[...log.whose.values()].map((one) => (isMany ? shortly(one.pod).length : 0) + (containers.length > 1 ? one.container.length : 0) + (isMany && containers.length > 1 ? 1 : 0)));
    // A colour goes with a pod, and with a container for as long as there is one pod.
    if (was.length > 0 && was[0] !== log.pods[0]) again();
    const pick = $('logPod'), kind = isMany ? 'pods' : 'containers';
    clear(pick);
    pick.append(new Option((log.pods.length === 2 ? 'Both ' : `All ${log.pods.length} `) + kind, ''), ...log.pods.map((name) => new Option(isMany ? shortly(name) : name, name)));
    pick.value = log.only.pod;
    pick.hidden = log.pods.length < 2;
  }
  if (time !== undefined) wide.time = Math.max(wide.time, clock(time).length);
  if (json) wide.level = Math.max(wide.level, word.length);
  if (JSON.stringify(wide) !== before) for (const [name, n] of Object.entries(wide)) box.style.setProperty('--' + name, n === 0 ? '0px' : n + 2 + 'ch');
  if (word !== '') $('logLevel').hidden = false;
}

/** One line. Answers how to take it back. */
function take(line) {
  const whose = log.isPrinted ? null : WHOSE.exec(line), rest = whose ? line.slice(whose[0].length) : line, stamp = log.isPrinted ? null : STAMP.exec(rest);
  const text = stamp ? rest.slice(stamp[0].length) : rest, source = whose ? whose[1] + '/' + whose[2] : '', last = log.last.get(source);
  if (last && GOES_ON.test(text)) {
    const was = { raw: last.raw, text: last.text }, index = log.entries.lastIndexOf(last);
    const change = (to) => { Object.assign(last, to); read(last); put(last, index); };
    change({ raw: last.raw + line, text: last.text + text });
    return () => change(was);
  }
  const entry = {
    raw: line, text, node: null, isOpen: false, at: 0, level: '', word: '', json: null, pod: whose?.[1], container: whose?.[2],
    time: stamp ? Date.parse(stamp[1] + stamp[3]) + Number(stamp[2] || 0) * 1000 : undefined, stamp: stamp ? stamp[0].trim() : '',
  };
  read(entry);
  // Never before what the same container said earlier: a program writes in the order things happen. One that
  // doesn't say when comes last.
  if (whose) entry.at = Math.max(entry.time ?? log.entries.at(-1)?.at ?? 0, last?.at ?? 0);
  let from = 0, to = log.entries.length;
  while (from < to) { const half = (from + to) >> 1; if (log.entries[half].at <= entry.at) from = half + 1; else to = half; }
  log.entries.splice(from, 0, entry);
  log.last.set(source, entry);
  if (!log.isRich && (whose || stamp || entry.json)) {
    log.isRich = true;
    $('stdout').firstElementChild.classList.add('rich');
    $('printedChoice').hidden = false;
    again();
  }
  widen(entry);
  put(entry, from);
  return () => {
    log.entries.splice(log.entries.lastIndexOf(entry), 1);
    if (entry.node) { entry.node.remove(); log.found -= 1; }
    if (last) log.last.set(source, last); else log.last.delete(source);
  };
}

/** Put more of a log on the screen, and touch only what is new. What arrives stops anywhere, also halfway through a line. */
export function addToLog(text) {
  if (log.takeBack) log.takeBack();
  const lines = (log.tail + text).match(/[^\n]*\n|[^\n]+$/g) || [], isWhole = lines.length === 0 || lines.at(-1).endsWith('\n');
  log.tail = isWhole ? '' : lines.at(-1);
  log.takeBack = null;
  for (const line of lines) { const back = take(line); if (!line.endsWith('\n')) log.takeBack = back; }
  $('filterCount').textContent = log.want === '' && log.only.level === '' && (log.only.pod === '' || log.isPrinted) ? '' : log.found + ' of ' + log.entries.length;
}

/** Begin with this log, or with none: `null` for output that isn't one. `only` is what somebody chose to see of it. */
export function startLog(text, only) {
  for (const id of ['logPod', 'logLevel', 'printedChoice']) $(id).hidden = true;
  log = text === null ? null : {
    entries: [], last: new Map(), whose: new Map(), pods: [], wide: { time: 0, who: 0, level: 0 }, found: 0, tail: '', takeBack: null,
    only, want: $('filter').value.toLowerCase(), isPrinted: $('asPrinted').checked, isRich: false,
  };
  if (log === null) return;
  $('logLevel').value = only.level;
  $('printedChoice').hidden = !log.isPrinted;
  $('stdout').append(el('div', 'entries'));
  addToLog(text);
}

export const isLog = (res) => res.shape !== null && res.shape.format === 'log';
