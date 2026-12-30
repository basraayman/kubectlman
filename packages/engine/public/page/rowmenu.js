/** What you can do with a row of a table: the menu under its name. */

import { api, whyFailed } from './api.js';
import { askCapabilities, typeNamed } from './capabilities.js';
import { selectTarget, targetName } from './clusters.js';
import { fKind, fName, literal, settle } from './command-bar.js';
import { el } from './dom.js';
import { openManifest } from './editor.js';
import { askToKeep } from './kept.js';
import { kindOf } from './kinds.js';
import { announce } from './log.js';
import { mapItem } from './maprows.js';
import { openMenu } from './menu.js';
import { send } from './send.js';
import { state } from './state.js';
import { activate, isRunning, openTab } from './tabs.js';

/** What kubectl can do with the types that every cluster has, besides what it can do with all of them. */
const CAN = {
  Pod: ['logs', 'before', 'forward'],
  Deployment: ['pods', 'logs', 'forward', 'scale', 'restart'],
  StatefulSet: ['pods', 'logs', 'forward', 'scale', 'restart'],
  DaemonSet: ['pods', 'logs', 'forward', 'restart'],
  ReplicaSet: ['pods', 'logs', 'forward', 'scale'],
  ReplicationController: ['pods', 'logs', 'forward', 'scale'],
  Job: ['pods', 'logs'],
  Service: ['pods', 'forward'],
  Node: ['pods'],
  Namespace: ['pods'],
};

/** What one of these is called. Somebody sees it before it is used, so without the cluster's own word a guess will do. */
const oneOf = (resource) => (typeNamed(resource) || {}).singular || (kindOf(resource) || resource.split('.')[0].replace(/s$/, '')).toLowerCase();

/** What can be done with a release, with one of its revisions, or with a chart. */
function helmMenu(res, cell, namespace) {
  const { helm } = res.shape;
  const release = helm === 'releases' ? cell : res.shape.release;
  const of = (verb, more) => ({ verb: 'helm ' + verb, name: release, flags: [], ...(namespace && { namespace }), ...more });
  const at = { flags: [{ name: '--revision', value: cell, enabled: true }] };
  const run = (verb, more) => runOnRow(res, of(verb, more));
  if (helm === 'charts') {
    const chart = (verb) => ({ verb: 'helm ' + verb, kind: cell, flags: [] });
    return [
      ['Its values', () => runOnRow(res, chart('show values'))],
      ['Readme', () => runOnRow(res, chart('show readme'))],
      ['Install…', () => startFromRow(res, chart('install'), fName)],
    ];
  }
  if (helm === 'revisions') {
    return [
      ['Values', () => run('get values', at)],
      ['Manifest', () => run('get manifest', at)],
      ['Roll back to this…', () => run('rollback', { kind: cell })],
    ];
  }
  return [
    ['Status', () => run('status')],
    ['History', () => run('history')],
    ['Values', () => run('get values')],
    ['Manifest', () => run('get manifest')],
    ['Compare with the cluster', async () => {
      const diff = await lineFor({ verb: 'diff', flags: [{ name: '-f', value: '-', enabled: true }], ...(namespace && { namespace }) });
      if (diff !== null) runOnRow(res, of('get manifest'), ' | ' + diff);
    }],
    ['Set name as variable…', () => askToKeep({ value: release, name: 'release' }, res)],
    ['Upgrade…', () => startFromRow(res, of('upgrade'), fKind)],
    ['Uninstall…', () => run('uninstall'), 'rm'],
  ];
}

const flag = (name, value) => ({ name, value, enabled: true });
/** For what has more than one pod. The end of each, because all of all of them is a lot: see `everyPod` in the engine. */
const TOGETHER = [flag('--all-pods'), flag('--timestamps'), flag('--tail', '1000')];

/** What can be done with an object. `under` says what its row has under a heading, or nothing. */
export function objectMenu(res, object, under, button) {
  const { resource: kind, name, namespace } = object;
  const can = CAN[kindOf(kind)] || [];
  const only = (what, ...item) => (can.includes(what) ? [item] : []);
  const of = (verb, flags = []) => ({ verb, kind, name, namespace, flags });
  const act = (verb, flags, rest) => runOnRow(res, of(verb, flags), rest);
  const wanted = under('READY').split('/')[1] || under('DESIRED') || '1';
  return [
    ['Describe', () => act('describe')],
    ['YAML', () => act('get', [flag('-o', 'yaml')])],
    ...only('pods', 'Its pods', () => podsOf(res, object, button)),
    // One on a map has this menu too, and is there already.
    ...(res.table ? mapItem(res, object, button) : []),
    null,
    ...only('logs', 'Logs', () => inContainer(res, object, button, (it) => it.is !== 'waiting', (flags) => act('logs', [...flags, ...(can.includes('pods') ? TOGETHER : [])]), true)),
    ...(parseInt(under('RESTARTS'), 10) > 0 ? only('before', 'Logs before the restart', async () => {
      const it = await lookBehind(res, object, button);
      if (it) act('logs', [flag('--previous'), ...(it.restarted ? [flag('-c', it.restarted)] : [])]);
    }) : []),
    ...only('logs', 'Shell', () => inContainer(res, object, button, (it) => !it.is || it.is === 'running', (flags) => act('exec', [...flags, flag('-i'), flag('-t')], ' -- sh'))),
    ...only('forward', 'Port forward…', async () => {
      const it = await lookBehind(res, object, button);
      if (it && it.ports.length > 0) act('port-forward', [], ' ' + it.ports.map((p) => (p.local || '') + ':' + p.port).join(' '));
      else if (it) startFromRow(res, of('port-forward'), 0, ' ');
    }),
    null,
    ['Edit', () => act('edit')],
    ...only('scale', 'Scale…', () => startFromRow(res, of('scale', [flag('--replicas', wanted)]), wanted.length)),
    ...only('restart', 'Restart…', () => act('rollout restart')),
    ['Clean copy', () => copyRow(res, kind, name, namespace)],
    ['Set name as variable…', () => askToKeep({ value: name, name: oneOf(kind) }, res)],
    null,
    ['Delete…', () => act('delete'), 'rm'],
  ];
}

/** What only the object itself says: see `behind.ts`. Null after saying why not, or when nobody looks at this table any more. */
async function lookBehind(res, object, button) {
  button.setAttribute('aria-busy', 'true');
  const r = await api('POST', '/v1/targets/' + encodeURIComponent(res.targetId) + '/behind', object);
  button.removeAttribute('aria-busy');
  if (!button.isConnected) return null;
  if (r.status === 200) return r.body;
  announce('err', object.name + ' could not be read', whyFailed(r));
  return null;
}

/**
 * Which container it's for, when there is something to choose. kubectl takes the first one otherwise, also
 * when that is still waiting for another. What can't be read is for the command itself to say.
 */
async function inContainer(res, object, button, fits, then, orAll) {
  button.setAttribute('aria-busy', 'true');
  const r = await api('POST', '/v1/targets/' + encodeURIComponent(res.targetId) + '/behind', object);
  button.removeAttribute('aria-busy');
  if (!button.isConnected) return;
  const all = (r.status === 200 && r.body.containers) || [], some = all.filter(fits);
  const of = ({ name }) => then([flag('-c', name)]);
  if (all.length === 0 || some.length === 0) then([]);
  else if (some.length === 1) of(some[0]);
  else {
    openMenu(button, [
      ...some.map((it) => {
        const how = [it.init && 'init', it.is === 'ended' && 'ended'].filter(Boolean).join(', ');
        return [it.name + (how && ' (' + how + ')'), () => of(it)];
      }),
      ...(orAll ? [null, ['All of them', () => then([flag('--all-containers'), flag('--prefix'), ...(CAN[kindOf(object.resource)].includes('pods') ? [] : [flag('--timestamps')])])]] : []),
    ]);
  }
}

async function podsOf(res, object, button) {
  const { resource: kind, name, namespace } = object;
  const get = (where, ...flags) => runOnRow(res, { verb: 'get', kind: 'pods', ...(where && { namespace: where }), flags });
  if (kindOf(kind) === 'Namespace') { get(name); return; }
  if (kindOf(kind) === 'Node') { get('', flag('-A'), flag('--field-selector', 'spec.nodeName=' + name)); return; }
  const it = await lookBehind(res, object, button);
  if (it && it.selector) get(namespace, flag('-l', it.selector));
  else if (it) announce('err', name + ' does not say which pods are its own', 'it has no selector');
}

/** The name in a row, with the menu of what can be done with that. Without an `object` it is Helm's, or nobody's. */
export function rowName(res, cell, namespace, object, under) {
  const button = el('button', 'rowname', cell);
  if (!object && !res.shape.helm) { button.disabled = true; return button; }
  button.setAttribute('aria-haspopup', 'menu');
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(button, object ? objectMenu(res, object, under, button) : helmMenu(res, cell, namespace));
  });
  return button;
}

/** These fields as a command line, or null after saying why not. */
async function lineFor(structured) {
  const r = await api('POST', '/v1/command', { structured });
  if (r.status === 200) return r.body.text;
  announce('err', 'that command could not be built', whyFailed(r));
  return null;
}

/** Put the command for one row in the bar, on the cluster the row came from: in the tab that has it already, or else in one of its own. */
async function place(res, structured, rest) {
  const line = await lineFor(structured);
  if (line === null) return false;
  const text = line + rest;
  const has = state.tabs.find((tab) => tab !== state.tab && tab.text === text && tab.targetId === res.targetId && !tab.map && !tab.needs && !tab.runner && !(isRunning(tab) && tab.result.term));
  if (has) activate(has); else openTab({ text, targetId: res.targetId });
  return true;
}

/** And send it. */
export async function runOnRow(res, structured, rest = '') {
  if (await place(res, structured, rest)) send();
}

/** The same for one that still needs something: in this field, or in the line, instead of its last so many characters. */
async function startFromRow(res, structured, at, rest = '') {
  if (!await place(res, structured, rest)) return;
  await settle();
  if (typeof at !== 'number') { at.focus(); return; }
  literal.focus();
  literal.setSelectionRange(literal.value.length - at, literal.value.length);
}

/** One object into the editor, cleaned the way an ingest cleans it. In no file until it is saved. */
async function copyRow(res, kind, name, namespace) {
  if (res.targetId !== state.targetId) selectTarget(res.targetId);
  if (!typeNamed(kind)) await askCapabilities('');
  const type = typeNamed(kind);
  if (!type) { announce('err', name + ' could not be opened', targetName(res.targetId) + ' did not say what ' + kind + ' is'); return; }
  const r = await api('POST', '/v1/targets/' + encodeURIComponent(res.targetId) + '/ingest', {
    objects: [{ resource: type.name, group: type.group, name, ...(namespace && { namespace }) }],
  });
  const item = r.status === 200 ? r.body.items[0] : undefined;
  if (!item) {
    announce('err', name + ' could not be opened', r.status === 200 ? r.body.notes.join('\n') : whyFailed(r));
    return;
  }
  openManifest(item);
}
