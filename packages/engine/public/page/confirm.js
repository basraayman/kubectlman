/** The question before a command that changes something. */

import { api, token, whyFailed } from './api.js';
import { targetName } from './clusters.js';
import { $, clear, el } from './dom.js';
import { loadMonaco, monacoTheme } from './editor.js';
import { applyManifest, dryRun } from './manifest.js';
import { fact } from './receipt.js';
import { go, setStatus } from './send.js';
import { state } from './state.js';
import { activate } from './tabs.js';

const closed = (dialog) => new Promise((resolve) => { dialog.addEventListener('close', resolve, { once: true }); });

/**
 * Ask about the command in this tab, and answer with the approval for exactly what is shown, or
 * null for a no. Escape is a no.
 *
 * A `warning` is there only when the engine's 409 carried one, and the engine's words are used
 * verbatim. A server dry-run's warning is the whole reason this dialog is the point of use: it
 * is shown every time, because the approval is per command and per launch and there is no
 * preference anywhere that remembers the answer.
 */
export async function askApproval(body, kind, tab, sent) {
  const dialog = $('confirmDialog');
  // A collection that is running can come with a question while another is being answered.
  while (dialog.open) await closed(dialog);
  if (!state.tabs.includes(tab)) return null;
  activate(tab);
  const argv = body.argv || [];
  $('confirmReason').textContent = body.reason || 'this command needs confirmation';
  const warn = $('confirmWarning');
  clear(warn);
  const caution = body.warning;
  warn.hidden = !caution;
  if (caution) {
    warn.append(el('li', 'whead', caution.head));
    for (const point of caution.points || []) warn.append(el('li', null, point));
  }
  const box = $('confirmArgv');
  clear(box);
  // A line with a pipe in it reads as a line. Its words have marks in them for the approval.
  if (body.command) box.append(el('span', 'word', body.command));
  else for (const w of ['kubectl', ...argv]) box.append(el('span', 'word' + (box.firstChild ? '' : ' binaryname'), w));
  const [title, yes, rehearsed] = ASKED[body.act] || ASKED[kind];
  $('confirmPreview').hidden = !rehearsed || !sent;
  $('confirmPreview').onclick = () => showChanges(sent);
  $('confirmTitle').textContent = title;
  $('confirmRun').textContent = yes;
  // Red is for what cannot be taken back.
  $('confirmRun').className = ['delete', 'uninstall'].includes(body.act) ? 'danger' : 'send';
  renderWhere(body.where);
  dialog.returnValue = '';
  dialog.showModal();
  await closed(dialog);
  hideChanges();
  return dialog.returnValue === 'run' ? approvalFor(body.approve) : null;
}

/** The changes under the question that is open, while there are any. */
const changes = { of: null, editor: null, models: null };

function hideChanges() {
  changes.of = null;
  if (changes.models) {
    changes.editor.setModel(null);
    for (const model of Object.values(changes.models)) model.dispose();
    changes.models = null;
  }
  $('confirmDialog').classList.remove('wide');
  $('previewPart').hidden = true;
  $('previewHost').hidden = true;
}

/** Ask the engine what a Helm command would change, and show that under the question. */
async function showChanges(sent) {
  const button = $('confirmPreview');
  const list = $('previewList');
  const { text, vars, targetId, environment, manifest } = sent;
  changes.of = sent;
  button.disabled = true;
  clear(list);
  fact(list, 'changes', 'asking the cluster…', 'plain');
  $('previewPart').hidden = false;
  const r = await api('POST', '/v1/helm/preview', { text, vars, targetId, environment, manifest });
  button.disabled = false;
  if (changes.of !== sent) return;
  clear(list);
  if (r.status !== 200) { fact(list, 'not known', whyFailed(r), 'bad'); return; }
  button.hidden = true;
  const { objects } = r.body;
  for (const [what, label] of [['changed', 'changes'], ['added', 'adds'], ['removed', 'removes'], ['runs', 'runs']]) {
    const names = objects.filter((o) => o.what === what).map((o) => o.kind + ' ' + o.name);
    if (names.length > 0) fact(list, label, names.slice(0, 12).join(', ') + (names.length > 12 ? ' and ' + (names.length - 12) + ' more' : ''), what === 'removed' ? 'bad' : 'plain');
  }
  if (objects.length === 0) fact(list, 'changes', 'none of its objects', 'plain');
  if (objects.every((o) => o.what === 'runs')) return;
  try { await loadMonaco(); } catch { return; }
  if (changes.of !== sent) return;
  $('confirmDialog').classList.add('wide');
  $('previewHost').hidden = false;
  const m = window.monaco.editor;
  changes.editor = changes.editor || m.createDiffEditor($('previewHost'), {
    theme: monacoTheme(), automaticLayout: true, readOnly: true, originalEditable: false, renderSideBySide: false, renderOverviewRuler: false,
    minimap: { enabled: false }, scrollBeyondLastLine: false, fontSize: 12.5,
  });
  // With nothing on one side there is nothing to compare: the other one is shown as it is.
  const { before, after } = r.body;
  changes.models = { original: m.createModel(before || after, 'yaml'), modified: m.createModel(after || before, 'yaml') };
  changes.editor.updateOptions({ hideUnchangedRegions: { enabled: before !== '' && after !== '' } });
  changes.editor.setModel(changes.models);
}
$('confirmCancel').addEventListener('click', () => $('confirmDialog').close(''));
$('confirmRun').addEventListener('click', () => $('confirmDialog').close('run'));

/** What the dialog asks and what its button says: by what the engine says the command does, else by the route it goes to. */
const ASKED = {
  delete: ['Delete this?', 'Delete'],
  look: ['Show this?', 'Show it'],
  run: ['Run this command?', 'Run it'],
  'dry-run': ['Send this for a dry run?', 'Send it'],
  apply: ['Apply this to the cluster?', 'Apply'],
  replace: ['Save this to the cluster?', 'Save'],
  // Of these it can be shown first what they would change.
  install: ['Install this?', 'Install', true],
  upgrade: ['Upgrade this release?', 'Upgrade', true],
  rollback: ['Roll this release back?', 'Roll back', true],
  uninstall: ['Uninstall this release?', 'Uninstall', true],
};
/** How each is sent again with a yes: the same thing, and not what is on the screen by then. */
const AGAIN = {
  run: (sent, approval, act) => go(sent, approval, act === 'look'),
  'dry-run': dryRun,
  apply: applyManifest,
};

export async function openConfirm(body, kind, sent) {
  const { tab } = sent;
  if (tab === state.tab) setStatus('waiting for confirmation', null);
  const approval = await askApproval(body, kind, tab, sent.body);
  if (approval) AGAIN[kind](sent, approval, body.act);
  else setStatus('not run · confirmation declined', false);
}

/** The cluster, the namespace and the objects, out of the engine's answer. */
function renderWhere(where) {
  const box = $('confirmWhere');
  clear(box);
  box.hidden = !where;
  if (!where) return;
  fact(box, 'cluster', targetName(where.targetId) + ' · ' + where.server);
  fact(box, 'namespace', where.from === 'everywhere' ? 'every namespace' : where.namespaces.join(', ')
    + (where.from === 'context' ? ' — the command names none, so this context\'s own applies' : ''),
    where.from === 'everywhere' ? 'bad' : undefined);
  const objects = where.objects || [];
  if (objects.length > 0) {
    const shown = objects.slice(0, 12).map((o) => o.kind + ' ' + (o.name || '(unnamed)'));
    if (objects.length > shown.length) shown.push('and ' + (objects.length - shown.length) + ' more');
    fact(box, objects.length === 1 ? 'object' : 'objects', shown.join(', '));
  }
}

/**
 * The approval the engine asks for: HMAC-SHA256 over what it says that has to be about, which is the
 * cluster, what goes in and the command's words. Keyed by the launch token.
 * The page is a holder of that token, which is the whole design — the service never hands an
 * approval out. The encoding below MUST stay identical to `encodeArgv` in
 * packages/engine/src/gate.ts (context string, then one `\n<bytes>:<word>` per word). If it ever
 * drifts, the engine answers 409 again and nothing runs unapproved.
 */
async function approvalFor(asked) {
  const enc = new TextEncoder();
  let encoded = 'kubectlman/approval/v1';
  for (const word of asked) encoded += '\n' + enc.encode(word).length + ':' + word;
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(encoded));
  return Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
