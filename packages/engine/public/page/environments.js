/** The environments in the rail, and the `{{variables}}` of a command that they fill. */

import { api, whyFailed } from './api.js';
import { refreshCapabilities } from './capabilities.js';
import { targetName } from './clusters.js';
import { $, banner, clear, commitOn, el } from './dom.js';
import { forgetKept, foundBy } from './kept.js';
import { announce } from './log.js';
import { pstate, savePrefs } from './prefs.js';
import { state } from './state.js';

/**
 * One input per `{{name}}` in the command.
 *
 * A name that was kept from a result, or that the active environment supplies, shows that value as the
 * PLACEHOLDER and leaves the box empty: an empty box means "use that", and a filled one overrides it
 * for this run. The environment's values are filled in by `POST /v1/run` and not here: the page sends
 * its id and what goes before it, never a merged set, so what the receipt says the run used cannot
 * drift from what filled it.
 */
export function renderVars(names) {
  state.variables = names;
  const row = $('varsRow');
  clear(row);
  row.hidden = names.length === 0;
  for (const name of names) {
    const wrap = el('span', 'var');
    wrap.append(el('label', null, '{{' + name + '}}'));
    const input = el('input');
    input.dataset.name = name;
    input.value = state.tab.vars[name] || '';
    input.spellcheck = false;
    input.addEventListener('input', () => {
      // An emptied box is not an empty value: it is "no override", so the stored one applies.
      if (input.value === '') delete state.tab.vars[name];
      else state.tab.vars[name] = input.value;
    });
    wrap.append(input, el('span', 'varfrom'));
    row.append(wrap);
  }
  dressVars();
}

/** Say at each box what is used while it is empty, and where that is from. */
export function dressVars() {
  for (const { children: [, input, from] } of $('varsRow').children) {
    const { name } = input.dataset;
    const kept = state.kept.get(name);
    const stored = !kept && Object.hasOwn(state.envValues, name);
    input.placeholder = kept ? kept.value ?? 'not in the last result'
      : stored ? state.envValues[name] : state.environmentId !== null ? 'not in ' + activeEnvironmentName() : '';
    const where = kept ? foundBy(kept) : 'the ' + activeEnvironmentName() + ' environment';
    input.title = kept || stored ? 'from ' + where + '; type to override it for this run' : '';
    from.textContent = !kept || kept.value === null ? '' : kept.targetId === state.targetId ? 'from a result' : 'from a result on ' + targetName(kept.targetId);
  }
}

/** The value `{{name}}` has right now, or undefined. */
export function valueNow(name) {
  const kept = state.kept.get(name);
  return state.tab.vars[name] || (kept ? kept.value ?? undefined : state.envValues[name]);
}

const activeEnvironmentName = () => {
  const found = (state.environments || []).find((e) => e.id === state.environmentId);
  return found ? found.name : 'the selected';
};

const envUrl = (id) => '/v1/environments/' + encodeURIComponent(id);

export async function loadEnvironments() {
  // Which one was selected last time, from preferences. Read before the list so that a reload
  // comes back to the environment the user was working in rather than to none.
  if (state.environmentId === null && pstate.prefs && typeof pstate.prefs.environment === 'string') {
    state.environmentId = pstate.prefs.environment;
  }
  const r = await api('GET', '/v1/environments?limit=200');
  if (r.status === 503) { state.environments = null; renderEnvironments(); renderEnvPicker(); return; }
  if (r.status !== 200) {
    banner($('environmentNote'), 'err', 'the environments could not be read', whyFailed(r));
    announce('err', 'the environments could not be read', whyFailed(r));
    return;
  }
  state.environments = r.body.environments || [];
  // The picker needs every environment, not a page of them, so this asks for the engine's whole
  // ceiling in one go and says plainly when there are more files than that. A dropdown missing
  // the environment somebody wants is not a dropdown.
  if (r.body.total > state.environments.length) {
    banner($('environmentNote'), '', r.body.total + ' environment file(s) are on disk',
      'this list and the picker read ' + state.environments.length + ' of them');
  } else {
    $('environmentNote').hidden = true;
  }
  // An environment deleted under the page must not stay selected: the run would 404.
  if (state.environmentId !== null && !state.environments.some((e) => e.id === state.environmentId)) {
    state.environmentId = null;
    // And forget it, so the next reload does not come back to a file that is gone.
    if (pstate.prefs && pstate.prefs.environment !== null) {
      await savePrefs({ environment: null });
    }
  }
  renderEnvironments();
  renderEnvPicker();
  await loadActiveEnvironment();
}

/** The active environment's values, for the placeholders. Never merged into what is sent. */
async function loadActiveEnvironment() {
  state.envValues = {};
  if (state.environmentId !== null) {
    const r = await api('GET', envUrl(state.environmentId));
    if (r.status === 200) state.envValues = r.body.environment.values || {};
  }
  renderVars(state.variables);
}

function renderEnvPicker() {
  const pick = $('envPick');
  clear(pick);
  pick.append(new Option('no environment', ''));
  for (const e of state.environments || []) pick.append(new Option(e.name, e.id));
  pick.value = state.environmentId === null ? '' : state.environmentId;
  pick.disabled = state.environments === null;
}

$('envPick').addEventListener('change', async (e) => {
  state.environmentId = e.target.value === '' ? null : e.target.value;
  if (pstate.prefs) await savePrefs({ environment: state.environmentId });
  await loadActiveEnvironment();
  // Somebody who picks one wants what it says, and not what was kept under the same name before that.
  forgetKept(Object.keys(state.envValues));
  // A different environment can mean a different namespace, and what this cluster lets you do
  // is answered per namespace, so the question is asked again rather than answered from before.
  refreshCapabilities();
});

function renderEnvironments() {
  const box = $('environmentTree');
  clear(box);
  if (state.environments === null) {
    box.append(el('p', 'hint', 'This service was started without an environment directory.'));
    return;
  }
  if (state.environments.length === 0) {
    box.append(el('p', 'hint', 'No environments yet. One holds the values the {{name}} in a request resolve to.'));
  }
  for (const e of state.environments) box.append(environmentGroup(e));
}

function environmentGroup(summary) {
  const group = el('div', 'group');
  const row = el('div', 'row collhead');
  const open = state.envExpanded.has(summary.id);
  const arrow = el('button', 'icon', open ? '▾' : '▸');
  arrow.title = summary.variables.length + ' variable(s): ' + (summary.variables.join(', ') || 'none');
  arrow.addEventListener('click', () => toggleEnvironment(summary.id));
  const name = el('input', 'collname');
  name.value = summary.name;
  name.spellcheck = false;
  commitOn(name, async (value) => {
    const file = await openEnvironmentFile(summary.id);
    if (file && value !== '') await saveEnvironment(summary.id, { ...file.environment, name: value }, 'the new name');
  });
  const del = el('button', 'icon rm', '×');
  del.title = 'Delete this environment file';
  del.addEventListener('click', () => removeEnvironment(summary));
  row.append(arrow, name, del);
  group.append(row);
  if (open) group.append(valuesOf(summary.id));
  return group;
}

async function openEnvironmentFile(id, force) {
  if (state.envOpen[id] && !force) return state.envOpen[id];
  const r = await api('GET', envUrl(id));
  if (r.status !== 200) {
    announce('err', 'the environment ' + id + ' could not be read', whyFailed(r));
    return null;
  }
  state.envOpen[id] = { rev: r.body.rev, environment: r.body.environment };
  return state.envOpen[id];
}

/**
 * The variable rows.
 *
 * Edited as a LIST of pairs rather than an object, so a half-typed name does not collide with
 * another and a blank row can exist while it is being filled. The list becomes an object on
 * save, and a row with no name is dropped there rather than sent as an empty one.
 *
 * What was typed is kept outside this list, because the list is made again for every other reason: a
 * new name, a refresh, another environment. It remembers which version of the file it started from,
 * so that saving it does not write over what somebody else saved.
 */
function valuesOf(id) {
  const box = el('div', 'objects');
  const file = state.envOpen[id];
  if (!file) { box.append(el('p', 'hint', 'Reading…')); return box; }
  const { rev, pairs: draft } = state.envDrafts[id] || { rev: file.rev, pairs: Object.entries(file.environment.values) };
  const rows = el('div');
  const save = el('button', null, 'Save');
  const changed = () => {
    const filled = draft.filter((pair) => pair.join('') !== '');
    if (JSON.stringify(filled) === JSON.stringify(Object.entries(file.environment.values))) delete state.envDrafts[id];
    else state.envDrafts[id] = { rev, pairs: draft };
    save.disabled = !state.envDrafts[id];
  };
  const paint = () => {
    clear(rows);
    draft.forEach((pair, i) => {
      const row = el('div', 'row varrow');
      const k = el('input', 'varname');
      k.value = pair[0];
      k.placeholder = 'name';
      k.spellcheck = false;
      k.addEventListener('input', () => { draft[i][0] = k.value.trim(); changed(); });
      const v = el('input', 'varvalue');
      v.value = pair[1];
      v.placeholder = 'value';
      v.spellcheck = false;
      v.addEventListener('input', () => { draft[i][1] = v.value; changed(); });
      const del = el('button', 'icon rm', '×');
      del.addEventListener('click', () => { draft.splice(i, 1); changed(); paint(); });
      row.append(k, v, del);
      rows.append(row);
    });
  };
  paint();
  changed();
  box.append(rows);
  const bar = el('div', 'row clusterbar');
  const add = el('button', null, 'Add a variable');
  add.addEventListener('click', () => { draft.push(['', '']); paint(); });
  save.addEventListener('click', async () => {
    const ok = await saveEnvironment(id, { ...file.environment, values: valuesIn(draft) }, 'the change', rev);
    if (ok && state.environmentId === id) await loadActiveEnvironment();
  });
  bar.append(add, save);
  box.append(bar);
  return box;
}

const valuesIn = (pairs) => Object.fromEntries(pairs.filter(([name]) => name !== ''));

/** `from` is the version that typed values started from. They are over once they are saved, or refused. */
async function saveEnvironment(id, environment, what, from) {
  const known = state.envOpen[id] || (state.environments || []).find((e) => e.id === id);
  const before = known ? known.rev : '';
  const r = await api('PUT', envUrl(id), { rev: from ?? before, environment });
  if (from !== undefined && (r.status === 200 || r.status === 409)) delete state.envDrafts[id];
  if (r.status === 409) {
    await openEnvironmentFile(id, true);
    await loadEnvironments();
    announce('err', what + ' was not saved', 'The file of ' + environment.name + ' was changed by something else, and has been read again. Make the change again.');
    return false;
  }
  if (r.status !== 200) {
    announce('err', what + ' was not saved', whyFailed(r));
    return false;
  }
  const now = await openEnvironmentFile(id, true);
  // Another name for it does not make what was typed in it an older version.
  const draft = state.envDrafts[id];
  if (draft && now && draft.rev === before) draft.rev = now.rev;
  await loadEnvironments();
  return true;
}

async function toggleEnvironment(id) {
  if (state.envExpanded.has(id)) state.envExpanded.delete(id);
  else if (await openEnvironmentFile(id)) state.envExpanded.add(id);
  renderEnvironments();
}

async function removeEnvironment(summary) {
  if (!confirm('Delete the environment "' + summary.name + '"? Its file is removed from disk.')) return;
  const r = await api('DELETE', envUrl(summary.id));
  if (r.status !== 200) {
    announce('err', 'the environment ' + summary.name + ' was not deleted', whyFailed(r));
    return;
  }
  delete state.envOpen[summary.id];
  delete state.envDrafts[summary.id];
  state.envExpanded.delete(summary.id);
  await loadEnvironments();
}

$('newEnvironment').addEventListener('click', async () => {
  const r = await api('POST', '/v1/environments', { name: 'Environment ' + new Date().toISOString().slice(0, 10) });
  if (r.status !== 201) {
    announce('err', 'the environment could not be created', whyFailed(r));
    return;
  }
  if (await openEnvironmentFile(r.body.id)) state.envExpanded.add(r.body.id);
  await loadEnvironments();
});
/**
 * Re-read every environment file, open rows included. As `reopenCollections` does it, and for the
 * same reason.
 */
export async function reopenEnvironments() {
  for (const id of Object.keys(state.envOpen)) if (!state.envExpanded.has(id)) delete state.envOpen[id];
  await loadEnvironments();
  for (const id of [...state.envExpanded]) await openEnvironmentFile(id, true);
  renderEnvironments();
}
