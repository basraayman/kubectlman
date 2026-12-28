/** The command bar: the row of fields, the command line under it, and what keeps the two the same. */

import { api } from './api.js';
import {
  capsBox, capsKey, commandNamed, describeSelectedVerb, offerNames, refreshCapabilities, setVerbOptions,
} from './capabilities.js';
import { renderTree } from './clusters.js';
import { $, clear, el } from './dom.js';
import { dressEditor } from './editor.js';
import { renderVars } from './environments.js';
import { send } from './send.js';
import { OUTPUTS, state } from './state.js';
import { renderTabs, showTab } from './tabs.js';

export const fVerb = $('fVerb'), fKind = $('fKind'), fName = $('fName');
export const fNamespace = $('fNamespace'), fOutput = $('fOutput');
export const literal = $('literal'), sync = $('sync'), syncText = $('syncText');
const fieldsRow = $('fieldsRow'), extraFlags = $('extraFlags');

for (const [v, label] of OUTPUTS) fOutput.append(new Option(label, v));

const FIELDS = [fVerb, fKind, fName, fNamespace, fOutput];
/** True while one side of the binding is writing the other, so the write does not echo back. */
let binding = false;
/** Fill in the fields, or the line, without that being somebody who types in them. */
export function quietly(write) {
  binding = true;
  write();
  binding = false;
}

const isOutputFlag = (f) => f.name === '-o' || f.name === '--output';

function currentStructured() {
  const s = { verb: fVerb.value, flags: state.flags.filter((f) => !isOutputFlag(f)) };
  const kind = fKind.value.trim(), name = fName.value.trim(), ns = fNamespace.value.trim();
  if (kind) s.kind = kind;
  if (name) s.name = name;
  if (ns) s.namespace = ns;
  if (fOutput.value) s.flags = s.flags.concat([{ name: '-o', value: fOutput.value, enabled: true }]);
  return s;
}

/**
 * Show an output format the dropdown does not list (`-o jsonpath=…`, `-o custom-columns=…`)
 * rather than losing it: a select cannot hold a value it has no option for, and the next render
 * from the fields would quietly drop the flag.
 */
function setOutput(value) {
  const known = Array.from(fOutput.options).some((o) => o.value === value);
  if (!known) {
    let custom = fOutput.querySelector('option[data-custom]');
    if (!custom) {
      custom = new Option('', '');
      custom.dataset.custom = '1';
      fOutput.append(custom);
    }
    custom.value = value;
    custom.text = '-o ' + value;
  }
  fOutput.value = value;
}

export function setSync(kind, text) {
  sync.dataset.state = kind;
  sync.className = 'sync' + (kind === 'ok' ? '' : ' ' + kind) + (text === '' ? ' quiet' : '');
  syncText.textContent = text;
}

export const isHelm = (word) => word.startsWith('helm ');

/** The fields for what the command takes: a resource and a name, or for Helm a release and a chart. */
function dressFields(word) {
  const helm = isHelm(word);
  if (helm !== state.helm) fVerb.after(helm ? fName : fKind);
  state.helm = helm;
  const { takes = ['release', 'chart'], output } = commandNamed(word) || { output: true };
  const other = takes.find((t) => t !== 'release');
  fName.hidden = helm && !takes.includes('release');
  fKind.hidden = helm && other === undefined;
  fOutput.hidden = !output;
  fName.placeholder = fName.title = helm ? 'release' : 'name';
  fKind.placeholder = fKind.title = helm ? other || '' : 'resource';
  fName.setAttribute('list', helm ? '' : 'names');
  fKind.setAttribute('list', helm ? '' : 'kinds');
  for (const o of fOutput.options) o.hidden = helm && ['wide', 'name'].includes(o.value);
}

/** Another command takes other things, so what is in the fields goes, but for what both are about. */
function emptyFields(verb) {
  const both = state.helm && isHelm(verb) && !fName.hidden;
  if (!both) fName.value = '';
  fKind.value = '';
  fOutput.value = '';
  state.flags = [];
}

/** Apply one `/v1/command` answer to the page. `fields` false when the fields caused it. */
function applyView(view, fields) {
  const before = state.structured + ' ' + fKind.value + ' ' + fNamespace.value;
  // The dispatched word of a rollout is the first of its two.
  dressFields(view.parsed.kind === 'structured' ? view.parsed.value.verb : view.dispatched.kind === 'name' ? view.dispatched.word : '');
  state.structured = view.parsed.kind === 'structured';
  fieldsRow.classList.toggle('off', !state.structured);
  for (const f of FIELDS) f.disabled = f !== fVerb && !state.structured;
  state.manifest = view.manifest === true;
  const marked = JSON.stringify(state.where);
  state.where = view.namespace;
  if (JSON.stringify(state.where) !== marked) renderTree();

  if (state.structured) {
    const s = view.parsed.value;
    state.flags = s.flags || [];
    if (fields) quietly(() => {
      setVerbOptions(s.verb);
      fKind.value = s.kind || '';
      fName.value = s.name || '';
      fNamespace.value = s.namespace || '';
      const out = state.flags.find(isOutputFlag);
      setOutput(out && out.value ? out.value : '');
    });
    clear(extraFlags);
    for (const f of state.flags) {
      if (isOutputFlag(f)) continue;
      extraFlags.append(el('span', 'chip', f.name + (f.value !== undefined ? '=' + f.value : '')));
    }
    if (literal.value.trim() === '') setSync('ok', 'type a command, or fill in the fields');
    else if (view.needs) setSync('warn', 'needs ' + view.needs);
    else setSync('ok', '');
  } else {
    clear(extraFlags);
    const word = view.dispatched.kind === 'name' ? view.dispatched.word : '';
    if (word !== '') quietly(() => setVerbOptions(word));
    const known = commandNamed(word);
    let why = 'the fields cannot show this one, because ' + view.parsed.reason + '. It runs as typed.';
    // Where the word that looks like the command is not the one kubectl takes.
    if (view.dispatched.kind === 'name' && view.verb.kind === 'verb' && view.verb.word !== view.dispatched.word) {
      why += ' kubectl reads it as "' + view.dispatched.word + '".';
    } else if (view.verb.kind === 'ambiguous') {
      why += ' The command could be any of ' + view.verb.candidates.join(', ') + '.';
    }
    if (view.freezeError) setSync('bad', 'not a command line: ' + view.freezeError);
    else if (view.manifest) setSync('ok', 'sends what is in the Editor tab');
    else if (known && !known.fields) setSync('ok', view.argv.length > 1 ? '' : 'for example: ' + known.example);
    else setSync('warn', why);
  }
  // The line under the bar is about the resource in the fields, so typing another one has to ask
  // again just as picking one does, and with no fields there is nothing for it to be about.
  if (!state.structured || state.helm) capsBox.hidden = true;
  if (state.helm && state.verbs !== null) {
    state.verbs = null;
    setVerbOptions(view.dispatched.word);
  }
  if (!state.structured || state.helm) { /* nothing to ask a cluster about */ } else if (fields && before !== state.structured + ' ' + fKind.value + ' ' + fNamespace.value) {
    refreshCapabilities();
  } else if (fields) describeSelectedVerb(state.caps[capsKey(fKind.value.trim())] || null);
  renderVars(view.variables);
  state.rest = view.rest || '';
  state.streams = view.streams === true;
  state.endless = view.endless === true;
  state.terminal = view.terminal === true;
  // The dispatched word, for the Send button's one verb question. The transport answer above
  // is the engine's; this is the word cobra dispatches on, out of the same view.
  state.dispatched = view.dispatched.kind === 'name' ? view.dispatched.word : null;
  setSendMode();
  dressEditor();
}

/**
 * What the Send button says. A command whose output arrives over time is a different act from
 * one that finishes: it runs until you stop it, and the button should say so before it is
 * pressed rather than after. A forward is a different act from a follow, and the verb word
 * decides which of the two it wears -- from the engine's view, as the transport is.
 */
function setSendMode() {
  const button = $('send');
  const endless = state.endless && (state.dispatched === 'port-forward' ? 'Forward' : 'Follow');
  button.textContent = state.terminal ? 'Connect' : endless || 'Send';
  button.title = state.terminal ? 'Open a terminal on this'
    : endless ? 'Run this and show its output as it arrives, until you stop it' : '';
}

/** What waits for a pause in the typing, in a field or on the line. */
let fieldTimer = 0;
let literalTimer = 0;
let touched = 0;
/**
 * Something is done in the fields or on the line. The last of that counts, wherever it was: what
 * still waited is off, and an answer about anything before it comes too late.
 */
function touch() {
  clearTimeout(fieldTimer);
  clearTimeout(literalTimer);
  fieldTimer = literalTimer = 0;
  return ++touched;
}

/** The writing of the fields on the line that is under way, if one is. */
let writing = null;
export function fromFields() {
  if (!binding) writing = writeFields();
  return writing;
}

async function writeFields() {
  const mine = touch();
  const r = await api('POST', '/v1/command', { structured: currentStructured(), rest: state.rest });
  if (mine !== touched) return;
  if (r.status !== 200) {
    setSync('bad', (r.body && r.body.reason) || 'the fields cannot be rendered');
    return;
  }
  quietly(() => { literal.value = r.body.text; });
  renderTabs();
  applyView(r.body, false);
}

/**
 * The engine's own marker for a value it did not keep (trace.ts WITHHELD). History stores
 * commands with credential values replaced by it; sending one back would transmit the word
 * itself, silently creating something other than what the user meant to repeat. Detected by
 * the marker, not by guessing which flags carry credentials, so a new credential flag is
 * covered without a change here. Checked on every change to the line, so retyping the value
 * lifts the block, and again in send() as the last word.
 */
const MARKER = '[redacted]';
export function checkUnstored() {
  const hit = literal.value.includes(MARKER);
  literal.classList.toggle('unstored-field', hit);
  $('send').disabled = hit || Boolean(state.tab.result && state.tab.result.running);
  const n = $('unstored');
  n.hidden = !hit;
  n.textContent = hit
    ? 'This command contains ' + MARKER + ': a value that was deliberately not stored in history. '
      + 'Replace it with the real value before sending; Send is blocked until you do.'
    : '';
  return hit;
}
literal.addEventListener('input', checkUnstored);

export function fromLiteral() {
  if (binding) return;
  touch();
  renderTabs();
  literalTimer = setTimeout(readNow, 130);
}

/** What an empty line is: fields to fill in, and nothing to run. */
const EMPTY_VIEW = {
  parsed: { kind: 'structured', value: { verb: 'get', flags: [] } }, dispatched: { kind: 'none' }, variables: [], namespace: { kind: 'unset' },
};

/** The reading under way, if one is. */
let reading = null;
export function readNow() {
  reading = readLiteral();
  return reading;
}

async function readLiteral() {
  const mine = touch();
  const text = literal.value;
  if (text.trim() === '') { applyView(EMPTY_VIEW, true); return; }
  const r = await api('POST', '/v1/command', { text });
  if (mine !== touched) return;
  if (r.status !== 200) {
    setSync('bad', (r.body && r.body.reason) || 'the command line could not be read');
    return;
  }
  applyView(r.body, true);
}

/** Typing in a field re-renders the line, but not once per keystroke. */
function fromFieldsSoon() {
  touch();
  fieldTimer = setTimeout(fromFields, 130);
}

/**
 * Finish what the pauses above were waiting for, and what is under way. Which route a command takes
 * is the engine's answer about the text, and Enter comes faster than that: `logs -f` went out as a
 * command that would end.
 */
export async function settle() {
  if (fieldTimer) fromFields();
  await writing;
  if (literalTimer) readNow();
  await reading;
}

for (const f of FIELDS) if (f !== fVerb) f.addEventListener('change', fromFields);
/** The rest of a command that has no fields is typed, so its first words go on the line. */
fVerb.addEventListener('change', async () => {
  const picked = commandNamed(fVerb.value);
  if (state.helm || isHelm(fVerb.value)) emptyFields(fVerb.value);
  if (!picked || picked.fields) { await fromFields(); return; }
  literal.value = picked.manifest ? picked.example : (isHelm(picked.verb) ? '' : 'kubectl ') + picked.verb + ' ';
  renderTabs();
  await readNow();
  if (picked.manifest) showTab('editor');
  else literal.focus();
});
for (const f of [fKind, fName, fNamespace]) f.addEventListener('input', fromFieldsSoon);
literal.addEventListener('input', fromLiteral);
// The resource and the namespace both change the answer -- `auth can-i --list` is per namespace.
// Debounced in `refreshCapabilities`, and the engine caches the cluster reads behind it.
for (const f of [fKind, fNamespace]) f.addEventListener('input', refreshCapabilities);
for (const f of [fKind, fNamespace]) f.addEventListener('change', refreshCapabilities);
fVerb.addEventListener('change', () => describeSelectedVerb(state.caps[capsKey(fKind.value.trim())] || null));
for (const box of [fKind, fName, fNamespace, $('varsRow')]) {
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); send(); } });
}
literal.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !e.shiftKey)) { e.preventDefault(); send(); }
});

fName.addEventListener('focus', offerNames);
