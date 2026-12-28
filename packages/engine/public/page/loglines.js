/** A log in entries, each in the colour of how bad it is. */

import { $, el } from './dom.js';

/* What a line of a log starts with when it goes on with the entry above it: a stack trace, or
   JSON over several lines. One space is not enough, because that is how ` INFO` lines up. */
const GOES_ON = /^(?:\t| {2}|[}\]]|\r?\n)/;

/** A log in entries, each with the line endings it came with. */
function entriesIn(text) {
  const entries = [];
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) || []) {
    if (entries.length > 0 && GOES_ON.test(line)) entries[entries.length - 1] += line;
    else entries.push(line);
  }
  return entries;
}

/*
  Where programs write how bad it is: a field in JSON, klog's letter (`E1217 02:54:35.5`), a field
  as `level=error`, a word in capitals before the message, or one in brackets or with a colon. The
  first that is there decides, so an error a message only talks about marks nothing.
*/
const BEFORE_LEVEL = '^\\s*(?:(?:\\[[^\\]]*\\]|[^\\s\\d]*\\d\\S*)\\s+){0,6}';
const LEVEL_WORDS = 'ERR|ERROR|FATAL|CRIT|CRITICAL|PANIC|SEVERE|ALERT|EMERG|WARN|WARNING';
const LEVEL_AT = [
  /"(?:level|lvl|severity)"\s*:\s*"?(\w+)/i,
  /(?:^|\s)([IWEF])\d{4} \d\d:\d\d:\d\d\./,
  /(?:^|\s)(?:level|lvl|severity)="?(\w+)/i,
  new RegExp(BEFORE_LEVEL + '(' + LEVEL_WORDS + ')(?![\\w-])'),
  new RegExp(BEFORE_LEVEL + '(?:[[<(](' + LEVEL_WORDS + ')[\\]>)]|(' + LEVEL_WORDS + '):)', 'i'),
];
function levelOf(entry) {
  for (const at of LEVEL_AT) {
    const m = at.exec(entry);
    if (!m) continue;
    const word = m[1] || m[2];
    // 40, 50 and 60 are what pino and bunyan write.
    return /^(?:w|warn|warning|40)$/i.test(word) ? 'warn'
      : /^(?:e|f|err|error|fatal|crit|critical|panic|severe|alert|emerg|50|60)$/i.test(word) ? 'bad' : '';
  }
  return '';
}

/** The log on the screen: its last entry, shown or not, how many it has, and how many the filter lets by. */
export let log = null;

/** How many entries go in one part. With all of them in one, the browser goes past every entry again for each line that comes. */
const PART = 500;

/**
 * Put more of a log on the screen, and touch only its end. What arrives stops anywhere, so the
 * last entry is taken off and read again with the new text behind it.
 */
export function addToLog(text) {
  const want = $('filter').value.toLowerCase();
  const wanted = (entry) => entry.toLowerCase().includes(want);
  const box = $('stdout').firstElementChild;
  if (log.last !== '') {
    log.all -= 1;
    if (wanted(log.last)) { log.found -= 1; box.lastElementChild.lastElementChild.remove(); }
  }
  const entries = entriesIn(log.last + text);
  const found = entries.filter(wanted);
  for (const entry of found) {
    if (!box.lastElementChild || box.lastElementChild.childElementCount >= PART) box.append(el('div'));
    box.lastElementChild.append(el('div', ('entry ' + levelOf(entry)).trim(), entry));
  }
  log = { last: entries.at(-1) || '', all: log.all + entries.length, found: log.found + found.length };
  $('filterCount').textContent = want === '' ? '' : log.found + ' of ' + log.all;
}

/** Begin with this log, or with none: `null` for output that isn't one. */
export function startLog(text) {
  log = text === null ? null : { last: '', all: 0, found: 0 };
  if (log === null) return;
  $('stdout').append(el('div', 'entries'));
  addToLog(text);
}

export const isLog = (res) => res.shape !== null && res.shape.format === 'log';
