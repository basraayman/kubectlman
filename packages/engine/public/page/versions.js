/** Which kubectl and which Helm: the line at the top of the page, and their panes in the preferences. */

import { api, whyFailed } from './api.js';
import { targetName } from './clusters.js';
import { $, clear, el } from './dom.js';
import { prefsSaid, prefsStatus, prow, pstate, refreshPrefsPanes, savePrefs } from './prefs.js';
import { state } from './state.js';

export async function loadBinaries() {
  const line = $('binaryLine');
  const r = await api('GET', '/v1/binaries');
  clear(line);
  line.title = 'Open the kubectl preferences';
  if (r.status !== 200) {
    line.append(el('span', 'flag', 'binaries: the service answered ' + r.status));
    return;
  }
  const list = r.body.binaries || [];
  const chosen = list.find((b) => b.path === r.body.selected) || list[0];
  if (!chosen) {
    line.append(el('span', 'flag', 'no kubectl found on ' + (r.body.resolved.path || []).length + ' PATH entries'));
    return;
  }
  const bits = ['kubectl ' + chosen.version, chosen.path,
    chosen.managed ? 'managed · signature ' + (chosen.signature || 'not-recorded') : 'found on PATH, never verified',
    'PATH from ' + r.body.resolved.source];
  if (list.length > 1) bits.push('+' + (list.length - 1) + ' more');
  line.textContent = 'kubectl ' + chosen.version;
  line.title = bits.slice(1).join('\n');
}

/** Build the kubectl pane: a choice per target, what is installed, what can be installed. */
export function renderKubectlPane() {
  const prefs = pstate.prefs || { kubectl: {} };
  const list = (pstate.binaries && pstate.binaries.binaries) || [];
  const installed = list.filter((b) => b.managed);

  const targets = $('prefTargets');
  clear(targets);
  if (state.targets.length === 0) targets.append(el('p', 'hint', 'No clusters yet. Add a kubeconfig under Clusters.'));
  for (const t of state.targets) {
    const choice = prefs.kubectl[t.id] || { kind: 'latest' };
    const row = prow(targetName(t.id), t.namespace + ' · ' + t.server);
    const sel = el('select');
    sel.append(new Option('latest (newest installed)', 'latest'));
    for (const b of installed) sel.append(new Option('pin ' + b.version, 'version:' + b.version));
    for (const b of list.filter((x) => !x.managed)) {
      sel.append(new Option('pin ' + b.version + ' — ' + b.path, 'path:' + b.path));
    }
    const current = choice.kind === 'latest' ? 'latest'
      : choice.kind === 'version' ? 'version:' + choice.version : 'path:' + choice.path;
    // A pin to something no longer present must still be visible as the pin it is, not silently
    // snap to 'latest' -- that would be the page telling the user their choice had changed.
    if (!Array.from(sel.options).some((o) => o.value === current)) {
      const missing = new Option(
        (choice.kind === 'version' ? choice.version : choice.path) + ' — not installed', current);
      sel.append(missing);
    }
    sel.value = current;
    sel.addEventListener('change', async () => {
      const v = sel.value;
      const next = v === 'latest' ? { kind: 'latest' }
        : v.startsWith('version:') ? { kind: 'version', version: v.slice(8) }
        : { kind: 'path', path: v.slice(5) };
      // The preferences as they are now: this list was drawn before whatever was changed since.
      const now = pstate.prefs;
      if (await savePrefs({ ...now, kubectl: { ...now.kubectl, [t.id]: next } })) await refreshPrefsPanes();
    });
    row.append(sel);
    const check = el('button', 'mini', 'Check versions');
    check.addEventListener('click', () => checkSkew(t.id, check));
    row.append(check);
    targets.append(row);
    const v = pstate.verdicts[t.id];
    if (v !== undefined) {
      const note = el('div', 'verdict' + (v.ok === false ? ' bad' : v.ok === true ? ' good' : ''), v.text);
      targets.append(note);
      if (v.fix) {
        const fixRow = el('div', 'prow');
        fixRow.append(el('span', 'grow', 'Install the latest ' + v.fix + ' to fix it'));
        const go = el('button', 'mini go', 'Install ' + v.fix);
        go.addEventListener('click', () => installVersion(v.fixVersion, go));
        fixRow.append(go);
        targets.append(fixRow);
      }
    }
  }

  const inst = $('prefInstalled');
  clear(inst);
  if (installed.length === 0) {
    inst.append(el('p', 'hint', 'Nothing installed yet. This app has not downloaded a kubectl.'));
  }
  for (const b of installed) {
    const row = prow(b.version, b.path + ' · signature ' + (b.signature || 'not-recorded'));
    const rm = el('button', 'mini rm', 'Remove');
    rm.addEventListener('click', () => removeVersion(b.version, rm));
    row.append(rm);
    inst.append(row);
  }

  const rel = $('prefReleases');
  clear(rel);
  const releases = pstate.releases;
  if (releases === null) {
    rel.append(el('p', 'hint', 'Loading…'));
    return;
  }
  if (releases.error) {
    rel.append(el('p', 'hint', 'Could not reach the release server: ' + releases.error));
    return;
  }
  $('prefVerification').textContent = releases.verification ? releases.verification.summary : '';
  for (const c of releases.channels || []) {
    const have = installed.some((b) => b.version === c.version);
    const row = prow(c.version, c.version === releases.stable ? 'latest stable' : 'newest ' + c.minor);
    const go = el('button', 'mini' + (have ? '' : ' go'), have ? 'Installed' : 'Install');
    go.disabled = have;
    if (!have) go.addEventListener('click', () => installVersion(c.version, go));
    row.append(go);
    rel.append(row);
  }
}

export function renderHelmPane() {
  const box = $('prefHelm');
  clear(box);
  const here = pstate.helm;
  const row = here ? prow(here.version, here.path + ' · signature ' + here.signature) : prow('Not here yet', 'A Helm command offers it too');
  const get = el('button', here ? 'mini' : 'mini go', here ? 'Get the newest' : 'Download');
  get.addEventListener('click', async () => {
    if (await getHelm(get, (why) => prefsSaid('err', 'Helm could not be downloaded', why))) prefsSaid('', 'Helm ' + pstate.helm.version + ' is here');
    renderHelmPane();
  });
  row.append(get);
  if (here) {
    const rm = el('button', 'mini rm', 'Remove');
    rm.addEventListener('click', async () => {
      const r = await api('POST', '/v1/helm/remove');
      if (r.status === 200) pstate.helm = r.body.installed;
      else prefsSaid('err', 'Helm could not be removed', whyFailed(r));
      renderHelmPane();
    });
    row.append(rm);
  }
  box.append(row);
}

/** Download Helm because somebody pressed this button. Answers whether it is here now. */
export async function getHelm(button, failed) {
  button.disabled = true;
  button.textContent = 'Downloading…';
  const r = await api('POST', '/v1/helm/install');
  if (r.status !== 200) { failed(whyFailed(r)); return false; }
  pstate.helm = r.body.installed;
  return true;
}

async function installVersion(version, button) {
  const was = button.textContent;
  button.disabled = true;
  button.textContent = 'Installing…';
  prefsStatus('downloading kubectl ' + version + '…');
  const r = await api('POST', '/v1/binaries/install', { version });
  button.textContent = was;
  if (r.status !== 200) {
    button.disabled = false;
    prefsSaid('err', 'kubectl ' + version + ' could not be installed', whyFailed(r));
    return;
  }
  // What was actually checked, in the engine's own words. Never "verified".
  prefsSaid('', 'kubectl ' + r.body.installed.version + ' is here', r.body.provenance.summary);
  await refreshPrefsPanes();
}

async function removeVersion(version, button) {
  button.disabled = true;
  const r = await api('POST', '/v1/binaries/remove', { version });
  if (r.status !== 200) {
    button.disabled = false;
    prefsSaid('err', 'kubectl ' + version + ' could not be removed', whyFailed(r));
    return;
  }
  prefsStatus(r.body.removed ? 'removed ' + version : version + ' was not installed');
  await refreshPrefsPanes();
}

async function checkSkew(targetId, button) {
  const was = button.textContent;
  button.disabled = true;
  button.textContent = 'Checking…';
  // No body and no content-type: the engine refuses an empty JSON body before the route runs.
  const r = await api('POST', '/v1/targets/' + encodeURIComponent(targetId) + '/skew');
  button.disabled = false;
  button.textContent = was;
  if (r.status !== 200) {
    pstate.verdicts[targetId] = { ok: false, text: (r.body && r.body.reason) || ('the service answered ' + r.status) };
  } else if (r.body.verdict === null) {
    pstate.verdicts[targetId] = { ok: null, text: r.body.reason || 'the server version could not be read' };
  } else {
    const v = r.body.verdict;
    pstate.verdicts[targetId] = {
      ok: v.supported,
      text: v.message,
      // Offered, never acted on: the owner's decision is warn, do not act.
      ...(v.fix ? { fix: v.fix.minor, fixVersion: fixVersionFor(v.fix.minor) } : {}),
    };
  }
  renderKubectlPane();
}

/** The release in the channel the verdict names, if the listing has it. */
function fixVersionFor(minor) {
  const c = ((pstate.releases && pstate.releases.channels) || []).find((x) => x.minor === minor);
  return c ? c.version : null;
}
