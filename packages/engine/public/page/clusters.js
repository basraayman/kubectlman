/** The clusters and their namespaces, at the top of the rail. */

import { api, complaint, whyFailed } from './api.js';
import { lookIn, openNeeds } from './attention.js';
import { fNamespace, fromFields, setSync } from './command-bar.js';
import { compareFrom, openCompare } from './compare.js';
import { $, clear, el, oneTurn, refreshes, symbol } from './dom.js';
import { dressVars } from './environments.js';
import { announce, jot } from './log.js';
import { openMap, showNamespace } from './map.js';
import { overflow } from './menu.js';
import { openPrefs, pstate, remember, showPane } from './prefs.js';
import { runOnRow } from './rowmenu.js';
import { heardOfSignIn, loadPlugins, readClusterAnew, renderSignIn, signInNeeded } from './signin.js';
import { state } from './state.js';

/** The files that give no clusters, and why. */
let unreadable = [];

/** With what it takes to sign in to them: a cluster that is known without that gets questions it cannot answer yet. */
export async function loadTargets() {
  const [r] = await Promise.all([api('GET', '/v1/targets'), loadPlugins()]);
  if (r.status !== 200) { announce('err', 'your clusters could not be read', whyFailed(r)); return; }
  state.targets = r.body.targets || [];
  state.targetsKnown = true;
  state.names = r.body.names || {};
  state.files = r.body.files || {};
  state.current = r.body.current || null;
  if (!state.targets.some((t) => t.id === state.targetId)) state.targetId = targetToStartOn();
  unreadable = r.body.fileErrors || [];
  renderTree();
  renderTargetPicker();
  for (const f of unreadable) jot(f.file + ' could not be used', f.reason, 'err');
  for (const w of r.body.warnings || []) {
    jot(state.targets.some((t) => t.context === w.context) ? 'about ' + w.context : w.context + ' is not in the list of clusters', w.detail);
  }
}

/** The list again, after something may have changed it. The cluster in use may be gone from it. */
export async function readTargets() {
  const was = state.targetId;
  await loadTargets();
  if (state.targetId !== was) readClusterAnew();
}

/**
 * The one picked last, else the one kubectl itself would use, else the only one there is.
 *
 * Never "the first in the file": a kubeconfig is in no particular order, and the first of
 * several is as likely as any to be the one nobody meant. With nothing to go on it is null, and
 * the picker asks.
 */
function targetToStartOn() {
  const usable = (id) => state.targets.some((t) => t.id === id);
  if (pstate.prefs && usable(pstate.prefs.target)) return pstate.prefs.target;
  if (usable(state.current)) return state.current;
  return state.targets.length === 1 ? state.targets[0].id : null;
}

export const targetName = (id) => state.names[id] || id;

/** The clusters whose namespaces are being asked for. */
const askingNamespaces = new Set();

/** The namespace of this cluster that the command or the map is about. There is none for all of them at once, or when a manifest says it. */
function namespaceOn(t) {
  if (t.id !== state.targetId) return null;
  if (state.tab.map) return state.tab.map.collectionId === undefined ? state.tab.map.namespace : null;
  if (state.tab.needs) return state.tab.needs.namespace;
  if (state.tab.compare) return state.tab.compare.left.namespace;
  if (!state.where) return null;
  if (state.where.kind === 'named') return state.where.name;
  return state.where.kind === 'unset' ? t.namespace : null;
}

export function renderTree() {
  const tree = $('tree');
  // Drawn again while its namespaces are read, which must not take the keyboard away from it.
  const held = tree.contains(document.activeElement) ? document.activeElement.getAttribute('data-namespaces-of') : null;
  clear(tree);
  if (state.targets.length === 0) {
    if (!state.targetsKnown) return;
    tree.append(el('div', 'hint', 'No clusters yet.'));
    for (const { file, reason } of unreadable) {
      const n = el('div', 'note');
      n.append(el('b', null, file), ' — ' + reason);
      tree.append(n);
    }
    const add = el('button', 'ghost', 'Add a kubeconfig…');
    add.addEventListener('click', () => { showPane('clusters'); openPrefs(); });
    tree.append(add);
    return;
  }
  for (const t of state.targets) {
    const group = el('div', 'group');
    const isFolded = state.folded.has(t.id);
    group.classList.toggle('folded', isFolded);
    const fold = el('button', 'fold', isFolded ? '▸' : '▾');
    fold.setAttribute('aria-expanded', String(!isFolded));
    fold.setAttribute('aria-label', 'Namespaces of ' + targetName(t.id));
    fold.addEventListener('click', () => { if (isFolded) state.folded.delete(t.id); else state.folded.add(t.id); renderTree(); $('tree').querySelectorAll('.fold')[state.targets.indexOf(t)].focus(); });
    const ctx = el('button', 'node ctx' + (t.id === state.targetId ? ' on' : ''));
    ctx.title = t.context;
    ctx.append(el('span', 'ctxname', targetName(t.id)));
    ctx.addEventListener('click', () => selectTarget(t.id));
    const read = el('button', 'icon refresh nsread');
    read.append(symbol('refresh'));
    read.title = 'Refresh the namespaces of ' + targetName(t.id);
    read.setAttribute('aria-label', read.title);
    read.dataset.namespacesOf = t.id;
    read.setAttribute('aria-busy', String(askingNamespaces.has(t.id)));
    read.addEventListener('click', async () => {
      askingNamespaces.add(t.id);
      state.folded.delete(t.id);
      selectTarget(t.id);
      renderTree();
      try { await Promise.all([listNamespaces(t), oneTurn()]); } finally { askingNamespaces.delete(t.id); renderTree(); }
    });
    const row = el('div', 'ctxrow' + (t.id === state.targetId ? ' on' : ''));
    const list = (kind, flags = []) => () => runOnRow({ targetId: t.id }, { verb: 'get', kind, flags });
    row.append(fold, ctx, read, overflow('More for the cluster ' + targetName(t.id), [
      ['What needs attention', () => openNeeds({ targetId: t.id, namespace: null })],
      ['List its nodes', list('nodes')],
      ['List all pods', list('pods', [{ name: '-A', enabled: true }])],
    ]));
    group.append(row);
    group.append(el('div', 'server', t.server));
    const known = state.namespaces[t.id] || [t.namespace];
    const marked = namespaceOn(t);
    for (const ns of known) {
      const leaf = el('button', 'node child' + (ns === marked ? ' on' : ''));
      leaf.append(el('span', null, ns));
      if (ns === t.namespace) leaf.append(el('span', 'kind', 'default'));
      leaf.addEventListener('click', () => {
        if (state.tab.map) { showNamespace(t.id, ns); return; }
        if (state.tab.needs) { lookIn(t.id, ns); return; }
        if (state.tab.compare) { compareFrom(t.id, ns); return; }
        selectTarget(t.id);
        if (!fNamespace.disabled) { fNamespace.value = ns; fromFields(); }
        else { setSync('warn', 'the command line is not modelled by the fields; set -n there'); }
      });
      const row = el('div', 'nsrow');
      row.append(leaf, overflow('More for the namespace ' + ns, [
        ['What needs attention', () => openNeeds({ targetId: t.id, namespace: ns })],
        ['Show as a map', () => openMap({ targetId: t.id, namespace: ns })],
        ['Compare', () => openCompare({ targetId: t.id, namespace: ns })],
        ['List its pods', () => runOnRow({ targetId: t.id }, { verb: 'get', kind: 'pods', namespace: ns, flags: [] })],
      ]));
      group.append(row);
    }
    tree.append(group);
    if (held === t.id) read.focus();
  }
}

/**
 * The namespaces under a context, by running the command the user could have typed. The names
 * are filtered to the shape Kubernetes allows before they become option values — that is tidying,
 * not a defence: every one of them reaches the DOM as text, never as markup.
 */
export async function listNamespaces(t) {
  const r = await api('POST', '/v1/run', { text: 'kubectl get ns -o name', vars: {}, targetId: t.id });
  const cannot = (why) => announce('err', 'the namespaces of ' + targetName(t.id) + ' could not be listed', why);
  if (r.status !== 200) return cannot(whyFailed(r));
  heardOfSignIn(t.id, r.body);
  if (r.body.exitCode !== 0) {
    // What is wrong with the sign-in is told above the command already.
    if (!signInNeeded(t.id) && !state.notSignedIn.has(t.id)) {
      cannot(/\(Forbidden\)/.test(r.body.stderr) ? 'your account may not list the namespaces. Type the one you use after -n'
        : complaint(r.body.stderr)[0]);
    }
    return;
  }
  const names = String(r.body.stdout || '')
    .split('\n')
    .map((line) => line.trim().replace(/^namespace\//, ''))
    .filter((n) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(n));
  if (names.length > 0) state.namespaces[t.id] = names;
  renderTree();
  renderNamespaceList();
}

export function renderNamespaceList() {
  const list = $('namespaces');
  clear(list);
  const seen = new Set();
  for (const t of state.targets) {
    for (const ns of (state.namespaces[t.id] || [t.namespace])) {
      if (seen.has(ns)) continue;
      seen.add(ns);
      list.append(new Option(ns, ns));
    }
  }
}

/** `keep` false for a tab coming forward: that is not somebody choosing where to start next time. */
export function selectTarget(id, keep = true) {
  const changed = state.targetId !== id;
  state.targetId = id;
  renderTargetPicker();
  renderTree();
  renderSignIn();
  if (changed && keep && pstate.prefs) remember({ target: id });
  // A different cluster serves different types and answers can-i differently, so nothing the
  // page learned about the last one carries over. The engine's own cache is keyed by target
  // too; this clears the page's copy so it asks again.
  if (!changed) return;
  dressVars();
  readClusterAnew();
}

function renderTargetPicker() {
  const pick = $('targetPick');
  clear(pick);
  if (state.targetId === null && state.targets.length > 0) {
    const ask = new Option('pick a cluster…', '');
    ask.disabled = true;
    pick.append(ask);
  }
  for (const t of state.targets) {
    const o = new Option(targetName(t.id) + ' · ' + t.namespace, t.id);
    o.title = t.context;
    pick.append(o);
  }
  pick.value = state.targetId === null ? '' : state.targetId;
  const chosen = state.targets.find((t) => t.id === state.targetId);
  pick.title = chosen ? chosen.context + ' · ' + chosen.server : 'The cluster this command goes to';
}

$('targetPick').addEventListener('change', (e) => selectTarget(e.target.value));
refreshes($('refreshTargets'), async () => {
  await readTargets();
  renderSignIn();
});
