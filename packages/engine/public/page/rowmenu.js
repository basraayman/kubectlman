/** What you can do with a row of a table: the menu under its name. */

import { api, whyFailed } from './api.js';
import { askCapabilities, typeNamed } from './capabilities.js';
import { selectTarget, targetName } from './clusters.js';
import { fKind, fName, literal, settle } from './command-bar.js';
import { el } from './dom.js';
import { openManifest } from './editor.js';
import { askToKeep } from './kept.js';
import { announce } from './log.js';
import { openMenu } from './menu.js';
import { send } from './send.js';
import { state } from './state.js';
import { openTab } from './tabs.js';

/** What kubectl can do with the types that every cluster has, besides what it can do with all of them. */
const CAN = {
  pods: ['logs', 'before', 'forward'],
  deployments: ['pods', 'logs', 'forward', 'scale', 'restart'],
  statefulsets: ['pods', 'logs', 'forward', 'scale', 'restart'],
  daemonsets: ['pods', 'logs', 'forward', 'restart'],
  replicasets: ['pods', 'logs', 'forward', 'scale'],
  replicationcontrollers: ['pods', 'logs', 'forward', 'scale'],
  jobs: ['pods', 'logs'],
  services: ['pods', 'forward'],
  nodes: ['pods'],
  namespaces: ['pods'],
};
const SHORT = {
  po: 'pods', deploy: 'deployments', sts: 'statefulsets', ds: 'daemonsets', rs: 'replicasets', rc: 'replicationcontrollers',
  svc: 'services', no: 'nodes', ns: 'namespaces',
};

/** Which of those it is, in every spelling, so that takes no answer from a cluster. A Service of Knative is none of them. */
function builtIn(kind) {
  const [, word] = /^([a-z]+)(?:\.(?:v\w+\.)?(?:apps|batch))?$/.exec(kind.toLowerCase()) || [];
  return word === undefined || CAN[word] ? word : SHORT[word] || word + 's';
}

/** What one of these is called. Somebody sees it before it is used, so without the cluster's own word a guess will do. */
const oneOf = (kind) => (typeNamed(kind) || {}).singular || builtIn(kind).replace(/s$/, '');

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

/** What can be done with an object. `under` says what its row has under a heading, or nothing. */
export function objectMenu(res, object, under, button) {
  const { resource: kind, name, namespace } = object;
  const can = CAN[builtIn(kind)] || [];
  const only = (what, ...item) => (can.includes(what) ? [item] : []);
  const of = (verb, flags = []) => ({ verb, kind, name, namespace, flags });
  const act = (verb, flags, rest) => runOnRow(res, of(verb, flags), rest);
  const wanted = under('READY').split('/')[1] || under('DESIRED') || '1';
  return [
    ['Describe', () => act('describe')],
    ['YAML', () => act('get', [flag('-o', 'yaml')])],
    ...only('pods', 'Its pods', () => podsOf(res, object, button)),
    null,
    ...only('logs', 'Logs', () => act('logs')),
    ...(parseInt(under('RESTARTS'), 10) > 0 ? only('before', 'Logs before the restart', async () => {
      const it = await lookBehind(res, object, button);
      if (it) act('logs', [flag('--previous'), ...(it.restarted ? [flag('-c', it.restarted)] : [])]);
    }) : []),
    ...only('logs', 'Shell', () => act('exec', [flag('-i'), flag('-t')], ' -- sh')),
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

async function podsOf(res, object, button) {
  const { resource: kind, name, namespace } = object;
  const get = (where, ...flags) => runOnRow(res, { verb: 'get', kind: 'pods', ...(where && { namespace: where }), flags });
  if (builtIn(kind) === 'namespaces') { get(name); return; }
  if (builtIn(kind) === 'nodes') { get('', flag('-A'), flag('--field-selector', 'spec.nodeName=' + name)); return; }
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

/** Put the command for one row in the bar, on the cluster the row came from. */
async function place(res, structured, rest) {
  const text = await lineFor(structured);
  if (text !== null) openTab({ text: text + rest, targetId: res.targetId });
  return text !== null;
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
