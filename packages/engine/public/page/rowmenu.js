/** What you can do with a row of a table: the menu under its name. */

import { api, whyFailed } from './api.js';
import { askCapabilities, typeNamed } from './capabilities.js';
import { selectTarget, targetName } from './clusters.js';
import { fKind, fName, settle } from './command-bar.js';
import { el } from './dom.js';
import { openManifest } from './editor.js';
import { announce } from './log.js';
import { openMenu } from './menu.js';
import { send } from './send.js';
import { state } from './state.js';
import { openTab } from './tabs.js';

/** The kinds `kubectl logs` and `kubectl exec` can find a pod for, in every spelling, so it needs no answer from a cluster. */
const HAS_PODS = /^(po|pods?|deploy|deployments?|sts|statefulsets?|ds|daemonsets?|rs|replicasets?|jobs?)(\.|$)/;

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
    ['Upgrade…', () => startFromRow(res, of('upgrade'), fKind)],
    ['Uninstall…', () => run('uninstall'), 'rm'],
  ];
}

/** What can be done with an object. */
function objectMenu(res, { resource: kind, name, namespace }) {
  const act = (verb, flags, rest) => runOnRow(res, { verb, kind, name, namespace, flags: flags || [] }, rest);
  return [
    ['Describe', () => act('describe')],
    ...(HAS_PODS.test(kind) ? [
      ['Logs', () => act('logs')],
      ['Shell', () => act('exec', ['-i', '-t'].map((flag) => ({ name: flag, enabled: true })), ' -- sh')],
    ] : []),
    ['YAML', () => act('get', [{ name: '-o', value: 'yaml', enabled: true }])],
    ['Edit', () => act('edit')],
    ['Clean copy', () => copyRow(res, kind, name, namespace)],
    ['Delete…', () => act('delete'), 'rm'],
  ];
}

/** The name in a row, with the menu of what can be done with that. Without an `object` it is Helm's, or nobody's. */
export function rowName(res, cell, namespace, object) {
  const button = el('button', 'rowname', cell);
  if (!object && !res.shape.helm) { button.disabled = true; return button; }
  button.setAttribute('aria-haspopup', 'menu');
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(button, object ? objectMenu(res, object) : helmMenu(res, cell, namespace));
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

/** Put the command for one row in the bar, on the cluster the row came from, and send it. */
export async function runOnRow(res, structured, rest = '') {
  const text = await lineFor(structured);
  if (text === null) return;
  openTab({ text: text + rest, targetId: res.targetId });
  send();
}

/** The same for one that still needs something, which is typed in this field. */
async function startFromRow(res, structured, field) {
  const text = await lineFor(structured);
  if (text === null) return;
  openTab({ text, targetId: res.targetId });
  await settle();
  field.focus();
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
