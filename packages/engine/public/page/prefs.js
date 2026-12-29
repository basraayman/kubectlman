/*
  The preferences.

  A dialog in this page, not a second native window: the desktop shell has no preload by design,
  so there is no bridge a native window could use to tell the page to open a panel. One
  implementation, both front ends, and that property kept.

  Every string that reaches the DOM here goes through textContent or an input's value, exactly
  as command output does -- a kubectl path and a cluster context name are no more trustworthy
  than a log line.
*/

import { api, whyFailed } from './api.js';
import { showPicked } from './browse.js';
import { readTargets } from './clusters.js';
import { endOf, otherFolder } from './collections.js';
import { $, $$, clear, copies, el } from './dom.js';
import { ed, monacoTheme } from './editor.js';
import { loadHistory } from './history.js';
import { renderKeys } from './keys.js';
import { announce } from './log.js';
import { applyWrap } from './result.js';
import { renderSignInPane } from './signin.js';
import { state } from './state.js';
import { terminalTheme } from './terminal.js';
import { followUpdate } from './updates.js';
import { loadBinaries, renderHelmPane, renderKubectlPane } from './versions.js';

export const prefsDialog = $('prefsDialog');
const media = window.matchMedia('(prefers-color-scheme: light)');

/** The stored document, plus what the engine says is installed and available. */
export const pstate = { prefs: null, releases: null, binaries: null, storage: null, verdicts: {} };

/**
  `data-theme` always holds a CONCRETE light or dark. The stored preference may be `system`,
  which is resolved here and re-resolved when the OS flips, so the light palette lives in one
  CSS block instead of being duplicated inside a prefers-color-scheme query.
*/
function applyTheme(appearance) {
  const resolved = appearance === 'system' ? (media.matches ? 'light' : 'dark') : appearance;
  document.documentElement.setAttribute('data-theme', resolved);
  // Monaco carries its own theme and does not read `data-theme`, so a page that re-themed
  // around a dark editor would be two half-themes rather than one.
  if (ed.editor) window.monaco.editor.setTheme(monacoTheme());
  for (const tab of state.tabs) if (tab.result && tab.result.term) tab.result.term.xterm.options.theme = terminalTheme();
}
media.addEventListener('change', () => {
  if (pstate.prefs && pstate.prefs.appearance === 'system') applyTheme('system');
});

let gone;
/** What came of the last thing you did. `ms` is for what does not have to stay. */
export function prefsStatus(text, bad, ms) {
  clearTimeout(gone);
  if (ms) gone = setTimeout(prefsStatus, ms);
  const n = $('prefsStatus');
  n.textContent = text || '';
  n.classList.toggle('bad', !!bad);
}

/** What came of something you did here. In the Log too: this window may be shut before it is over. */
export function prefsSaid(kind, words, said) {
  prefsStatus(said ? words + ': ' + said : words, kind === 'err');
  announce(kind, words, said);
}

/** @type {Promise<unknown>} */
let before = Promise.resolve();
/**
 * One at a time. What starts from a document that is still being saved puts back what it said before.
 * @template T @param {() => Promise<T>} job
 */
function inTurn(job) {
  const mine = before.then(job, job);
  before = mine;
  return mine;
}

/** Change some of it: `change` has what is new, or makes that from what there is. */
export function savePrefs(change) {
  return inTurn(() => put({ ...pstate.prefs, ...(typeof change === 'function' ? change(pstate.prefs) : change) }));
}
/** What the app remembers by itself, like the size of a panel. Nobody pressed Save, so it only speaks up when it fails. */
export const remember = (change) => inTurn(() => put({ ...pstate.prefs, ...change }, true));

/** Replace the whole document. The engine answers with what it actually stored; that wins. */
async function put(next, quiet = false) {
  if (!quiet) prefsStatus('saving…');
  const r = await api('PUT', '/v1/prefs', next);
  if (r.status !== 200) {
    prefsSaid('err', 'your preferences could not be saved', whyFailed(r));
    return false;
  }
  pstate.prefs = r.body;
  applyTheme(r.body.appearance);
  // The readout beside Ingest derives from the stored prefs, and a write can change it.
  showPicked();
  if (!quiet) prefsStatus('saved', false, 1500);
  return true;
}

export function loadPrefs() { return inTurn(read); }

async function read() {
  const r = await api('GET', '/v1/prefs');
  if (r.status === 200) {
    pstate.prefs = r.body;
    applyTheme(r.body.appearance);
    $('wrapLogs').checked = r.body.wrapLogs !== false;
    applyWrap();
    $('legendFold').setAttribute('aria-expanded', String(r.body.mapLegend !== false));
    // The same readout at boot and every time the dialog opens: it must not wait for a tick.
    showPicked();
  } else {
    // No preferences on this service: the page still works, on the dark default.
    applyTheme('dark');
  }
}

export const prow = (label, sub) => {
  const row = el('div', 'prow');
  const grow = el('span', 'grow', label);
  if (sub !== undefined) grow.append(el('span', 'sub', sub));
  row.append(grow);
  return row;
};

/**
 * The ingest-limit row of the Storage pane. Built here rather than shipped in the HTML because
 * it reads `pstate.prefs`, which arrives after the dialog opens -- the kubectl pane rebuilds
 * the same way. A service with no prefs leaves `pstate.prefs` null, and the control then shows
 * the default: 'all' checked, the number input disabled, there being no document to read.
 */
let ingestRow = null;
function ingestLimitRow() {
  if (ingestRow) return ingestRow;
  const head = el('h3', undefined, 'Ingest limit');
  const row = prow('How many objects one ingest pulls',
    "'all' means every object, up to the ceiling of 2000.");
  const box = el('label');
  const all = el('input');
  all.type = 'checkbox';
  all.id = 'prefIngestAll';
  box.append(all, el('span', undefined, ' all'));
  const num = el('input');
  num.type = 'number';
  num.id = 'prefIngestLimit';
  num.min = '1';
  num.step = '1';
  const save = async () => {
    num.disabled = all.checked;
    if (all.checked) {
      if (await savePrefs({ ingestLimit: 'all' })) await refreshPrefsPanes();
      return;
    }
    const n = Number(num.value);
    if (!Number.isInteger(n) || n < 1) {
      return prefsStatus('the ingest limit must be a whole number of at least 1', true);
    }
    if (await savePrefs({ ingestLimit: n })) await refreshPrefsPanes();
  };
  all.addEventListener('change', save);
  num.addEventListener('change', save);
  row.append(box, num);
  $('prefPaths').after(head, row);
  ingestRow = { all, num };
  return ingestRow;
}

function renderStoragePane() {
  const st = pstate.storage;
  const paths = $('prefPaths');
  clear(paths);
  const { all, num } = ingestLimitRow();
  const limit = pstate.prefs ? pstate.prefs.ingestLimit : 'all';
  all.checked = limit === 'all';
  num.disabled = all.checked;
  if (typeof limit === 'number') num.value = String(limit);
  if (st === null) {
    paths.append(el('p', 'hint', 'Loading…'));
    return;
  }
  renderFolder(st.collections);
  for (const [label, value] of [['Application data', st.dataDir], ['Run history', st.historyDir],
    ['Environments', st.environmentsDir || 'not enabled on this service'],
    ['Downloaded kubectl', st.binariesDir]]) {
    paths.append(prow(label, value));
  }
  $('prefKeep').max = String(st.maxKeep);
  $('prefKeep').value = String(st.keep);
  $('prefRunCount').textContent = st.historyConfigured
    ? (st.runs === 0 ? 'Nothing stored.' : st.runs + ' run(s) stored on this machine.')
    : 'History is not enabled on this service.';
  $('prefClear').disabled = !st.historyConfigured || st.runs === 0;
}

/** Which folder the collections are in, and what is still in the app's own when that is another one. */
function renderFolder(it) {
  const box = $('prefCollections');
  clear(box);
  if (it === null) { box.append(prow('Collections', 'not enabled on this service')); return; }
  const some = (n) => n + (n === 1 ? ' collection' : ' collections');
  const OWN = 'kubectlman\u2019s own folder';
  const button = (words, title, click) => {
    const b = el('button', 'mini', words);
    b.title = title;
    b.addEventListener('click', click);
    return b;
  };
  const at = prow(!it.chosen ? OWN : it.folder ? endOf(it.folder) : 'Another folder', it.folder || undefined);
  at.firstChild.append(el('span', 'sub' + (it.problem ? ' bad' : ''), it.problem || some(it.collections)));
  if (it.chosen) at.append(button('Stop using it', 'Go back to ' + OWN + '. The files in this one stay.', () => changeFolder('', { folder: null })));
  box.append(at);
  if (it.left) {
    const left = prow(some(it.left.collections) + (it.left.collections === 1 ? ' is' : ' are') + ' still in ' + OWN, it.left.folder);
    left.append(button('Copy them here', 'They stay there too, and nothing in this folder is overwritten.', () => changeFolder('/copy', {})));
    box.append(left);
  }
  $('chooseFolder').hidden = !it.canChoose;
}

export async function refreshPrefsPanes() {
  const [b, s, h] = await Promise.all([api('GET', '/v1/binaries'), api('GET', '/v1/storage'), api('GET', '/v1/helm')]);
  pstate.helm = h.status === 200 ? h.body.installed : null;
  pstate.binaries = b.status === 200 ? b.body : { binaries: [] };
  pstate.storage = s.status === 200 ? s.body : null;
  renderKubectlPane();
  renderHelmPane();
  renderSignInPane();
  renderStoragePane();
  renderKubeconfigs();
  // The header line names the binary a run would use, which an install or a pin just changed.
  loadBinaries();
}

export async function openPrefs() {
  prefsStatus('');
  pstate.releases = null;
  prefsDialog.showModal();
  await loadPrefs();
  for (const r of $('prefTheme').querySelectorAll('input')) {
    r.checked = r.value === (pstate.prefs ? pstate.prefs.appearance : 'dark');
  }
  $('checkUpdates').checked = Boolean(pstate.prefs && pstate.prefs.checkUpdates);
  renderKeys();
  await refreshPrefsPanes();
  const own = await api('GET', '/v1/version');
  if (own.status === 200) $('appVersion').textContent = 'kubectlman ' + own.body.version;
  followUpdate();
  const add = await api('GET', '/v1/assistant');
  if (add.status === 200) {
    $('assistantClaude').value = add.body.claudeCode;
    $('assistantConfig').value = add.body.config;
  }
  // Last, and separately: this is the one call here that leaves the machine, so the rest of the
  // window is usable while it is in flight or if it never answers.
  const rel = await api('GET', '/v1/releases');
  pstate.releases = rel.status === 200
    ? rel.body
    : { error: (rel.body && rel.body.reason) || ('the service answered ' + rel.status) };
  renderKubectlPane();
}

for (const id of ['updateUrl', 'assistantClaude', 'assistantConfig']) $(id).addEventListener('focus', () => $(id).select());
copies($('copyAssistantClaude'), () => $('assistantClaude').value);
copies($('copyAssistantConfig'), () => $('assistantConfig').value);

/** Which kubeconfig files there are, and what is wrong with one that gives no clusters. */
async function renderKubeconfigs() {
  const r = await api('GET', '/v1/kubeconfigs');
  if (r.status !== 200) return;
  const box = $('prefKubeconfigs');
  clear(box);
  const row = ({ file, clusters, problem }, own) => {
    const it = prow(file.replace(/^.*[\\/]/, ''), file);
    it.firstChild.append(el('span', 'sub' + (problem && own ? ' bad' : ''),
      (problem || clusters + (clusters === 1 ? ' cluster' : ' clusters')) + (own ? '' : ' · what kubectl itself uses')));
    return it;
  };
  for (const f of r.body.usual) box.append(row(f, false));
  for (const f of r.body.added) {
    const it = row(f, true);
    const out = el('button', 'mini rm', 'Remove');
    out.title = 'Stop using this file. The file itself stays.';
    out.addEventListener('click', () => changeKubeconfigs('/remove', { file: f.file }));
    it.append(out);
    box.append(it);
  }
  $('chooseKubeconfig').hidden = !r.body.canChoose;
}

/** Change where something comes from, and read again what depends on it. Whether it was changed. */
async function change(url, body, reread) {
  prefsStatus('');
  const r = await api('POST', url, body);
  if (r.status !== 200) { prefsStatus(whyFailed(r), true); return false; }
  if (r.body.cancelled) return false;
  await reread();
  await refreshPrefsPanes();
  return true;
}
const changeKubeconfigs = (what, body) => change('/v1/kubeconfigs' + what, body, readTargets);
const changeFolder = (what, body) => change('/v1/collections-folder' + what, body, otherFolder);

/** A field for a path, with a button beside it. What was typed stays when it is no good. */
function typedPath(field, button, use) {
  const go = async () => { if (await use(field.value)) field.value = ''; };
  button.addEventListener('click', go);
  field.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
}
typedPath($('kubeconfigPath'), $('addKubeconfig'), (file) => changeKubeconfigs('', { file }));
typedPath($('collectionsFolder'), $('useFolder'), (folder) => changeFolder('', { folder }));
$('chooseKubeconfig').addEventListener('click', () => changeKubeconfigs('/choose', {}));
$('chooseFolder').addEventListener('click', () => changeFolder('/choose', {}));

$('openPrefs').addEventListener('click', openPrefs);
$('binaryLine').addEventListener('click', openPrefs);
$('prefsClose').addEventListener('click', () => prefsDialog.close());
document.addEventListener('keydown', (e) => {
  if (e.key === ',' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    if (!prefsDialog.open) openPrefs();
  }
});
export function showPane(name) {
  for (const t of $$('.ptab')) {
    t.classList.toggle('on', t.dataset.ptab === name);
    $('ppane-' + t.dataset.ptab).hidden = t.dataset.ptab !== name;
  }
}
for (const t of $$('.ptab')) t.addEventListener('click', () => showPane(t.dataset.ptab));
for (const r of $('prefTheme').querySelectorAll('input')) {
  r.addEventListener('change', () => {
    if (r.checked) savePrefs({ appearance: r.value });
  });
}
$('prefKeepSave').addEventListener('click', async () => {
  const n = Number($('prefKeep').value);
  if (!Number.isFinite(n) || n < 1) return prefsStatus('runs kept must be at least 1', true);
  if (await savePrefs({ keep: n })) await refreshPrefsPanes();
});
$('prefClear').addEventListener('click', async () => {
  $('prefClear').disabled = true;
  const r = await api('POST', '/v1/runs/clear', {});
  if (r.status !== 200) {
    prefsSaid('err', 'History could not be cleared', whyFailed(r));
    $('prefClear').disabled = false;
    return;
  }
  prefsStatus('cleared ' + r.body.cleared + ' run(s)');
  await refreshPrefsPanes();
  loadHistory();
});
