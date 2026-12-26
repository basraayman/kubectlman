/*
  Signing in.

  A cloud cluster's kubeconfig names a program that fetches a credential. The engine runs none
  of them until it is allowed, and until then every command against that cluster fails with a
  message about an allowlist that nobody here has heard of. So: say it before the first command,
  in the words of the decision, and put the decision one click away.
*/

import { api, eachFrame, token, whyFailed } from './api.js';
import { browseCluster, renderInventory } from './browse.js';
import { askCapabilities, refreshCapabilities } from './capabilities.js';
import { targetName } from './clusters.js';
import { fKind } from './command-bar.js';
import { $, clear, el } from './dom.js';
import { prow } from './prefs.js';
import { setStatus } from './send.js';
import { state } from './state.js';
import { newTerminal, sendTyped } from './terminal.js';

/** The program this target needs and does not have permission to run yet, or undefined. */
export const signInNeeded = (id) =>
  state.plugins.plugins.find((p) => !p.granted && p.contexts.includes(id));

$('signInAgain').addEventListener('click', async () => {
  state.notSignedIn.delete(state.targetId);
  renderSignIn();
  await askCapabilities(fKind.value.trim(), true);
  refreshCapabilities();
});

export async function loadPlugins() {
  const r = await api('GET', '/v1/plugins');
  if (r.status === 200) state.plugins = r.body;
  renderSignIn();
}

/**
 * What an answer says about signing in: the program for it failed, the cluster refused it, or let
 * it in. One from the engine's memory says nothing, because the token can have run out since.
 */
export function heardOfSignIn(id, body) {
  const said = body.signInFailure || (body.display && body.display.signInFailure);
  if (body.signInRefused || said) state.notSignedIn.set(id, said || '');
  else if (body.cached === false || body.exitCode === 0
    || (Array.isArray(body.calls) && body.calls.some((c) => c.status >= 200 && c.status < 500))) state.notSignedIn.delete(id);
  renderSignIn();
}

/** What the engine has to tell without being asked, for as long as this page is open. */
export async function listen() {
  for (;;) {
    try {
      const answer = await fetch('/v1/events', { headers: { Authorization: 'Bearer ' + token } });
      if (answer.status === 200) await eachFrame(answer, heard);
    } catch { /* The engine is gone, and `api` says that. */ }
    // What is still going on is told again at the start of the next answer.
    state.signingIn = [];
    renderSignIn();
    await new Promise((r) => { setTimeout(r, 1000); });
  }
}

function heard(frame) {
  if (frame.type === 'sign-in') state.signingIn.push(frame.signIn);
  if (frame.type === 'sign-in-ended') {
    state.signingIn = state.signingIn.filter((s) => s.id !== frame.id);
    if (frame.failure) state.notSignedIn.set(frame.targetId, frame.failure); else state.notSignedIn.delete(frame.targetId);
  }
  if (frame.type === 'sign-in-said') {
    const s = state.signingIn.find((one) => one.id === frame.id);
    Object.assign(s, { said: s.said + frame.text, links: frame.links });
    if (asking && asking.id === s.id) asking.xterm.write(frame.text);
  }
  renderSignIn();
}

/** The screen of the program that is being shown: `{ id, xterm, fit, host }`. */
let asking = null;

/** Its question, for as long as it has one. */
async function paintAsking(s) {
  const box = $('signInTerminal');
  box.hidden = !s || (s.said === '' && !s.terminal);
  if (asking && (!s || asking.id !== s.id)) {
    asking.xterm.dispose();
    asking.host.remove();
    asking = null;
  }
  if (box.hidden || asking) return;
  /** @type {any} */
  const mine = asking = { id: s.id, xterm: { dispose() {}, write() {} }, host: el('div') };
  Object.assign(mine, await newTerminal({ disableStdin: !s.terminal, convertEol: true }));
  // It can be over by the time there is something to draw it with.
  if (asking !== mine) { mine.xterm.dispose(); return; }
  box.append(mine.host);
  mine.xterm.open(mine.host);
  mine.xterm.write(s.said);
  const at = signInAt(s);
  mine.typed = '';
  mine.xterm.onData((data) => { mine.typed += data; sendTyped(mine, at, () => asking === mine); });
  mine.xterm.onResize((size) => api('POST', at + '/size', size));
  mine.fit.fit();
  // Not out from under somebody's fingers: what they type may go on after the question comes.
  if (s.terminal && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) mine.xterm.focus();
}

const signInAt = (s) => '/v1/sign-ins/' + encodeURIComponent(s.id);
$('signInStop').addEventListener('click', () => api('POST', signInAt(state.signingIn[0]) + '/stop'));

function renderSigningIn(s) {
  const text = $('signInText');
  clear(text);
  text.append(el('b', null, s.program + ' is signing you in to ' + targetName(s.targetId)));
  text.append(document.createTextNode((s.assistant ? ', for a command of your assistant' : '')
    + (s.terminal ? '. Answer it here.' : s.said ? '. This is what it says.' : '. It may have opened a window for you.')));
  for (const link of s.links.slice(0, 3)) {
    const open = el('button', null, 'Open ' + new URL(link).host);
    open.title = link;
    open.addEventListener('click', async () => {
      const r = await api('POST', signInAt(s) + '/open', { link });
      if (r.status !== 204) setStatus('the browser would not open: ' + whyFailed(r), false);
    });
    $('signInLinks').append(open);
  }
}

export function renderSignIn() {
  const [now] = state.signingIn;
  const need = signInNeeded(state.targetId);
  // What the program said, or nothing at all when it was the cluster that said no.
  const said = need === undefined && !now ? state.notSignedIn.get(state.targetId) : undefined;
  $('signIn').hidden = !now && need === undefined && said === undefined;
  $('signInSaid').hidden = !said;
  $('signInSaid').textContent = said || '';
  $('signInStop').hidden = !now;
  $('signInAgain').hidden = now !== undefined || need !== undefined;
  clear($('signInLinks'));
  paintAsking(now);
  if ($('signIn').hidden) return;
  if (now) {
    $('signInAllow').hidden = true;
    renderSigningIn(now);
    return;
  }
  const text = $('signInText');
  clear(text);
  if (said) {
    const program = state.plugins.plugins.find((p) => p.contexts.includes(state.targetId));
    text.append(el('b', null, (program ? program.command : 'Your sign-in program') + ' could not sign you in to ' + targetName(state.targetId)));
    $('signInAllow').hidden = true;
    return;
  }
  if (need === undefined) {
    const file = state.files[state.targetId];
    text.append(el('b', null, targetName(state.targetId) + ' does not accept your sign-in'));
    text.append(document.createTextNode('. It has expired or is wrong. '
      + (file ? 'Put a new version of ' + file + ' in its place' : 'Sign in again the way you usually do') + ', then try again.'));
    $('signInAllow').hidden = true;
    return;
  }
  text.append(el('b', null, targetName(state.targetId) + ' signs in with ' + need.command));
  text.append(document.createTextNode(need.resolved === undefined
    ? ', which is in none of the folders on your PATH. Install it, then refresh the clusters. If you have it already, add its folder to your PATH and start kubectlman again.'
    : '. It needs your permission to run before anything can reach this cluster.'));
  $('signInAllow').hidden = need.resolved === undefined;
}

/** What to do once a sign-in is allowed: null, or a function that repeats what needed it. */
let afterSignIn = null;

/** Ask. The sentences are the engine's: what allowing this does is not this page's to phrase. */
export function askSignIn(plugin, then) {
  afterSignIn = then || null;
  $('signInTitle').textContent = 'Allow ' + plugin.command + ' to sign you in?';
  const list = $('signInConsent');
  clear(list);
  for (const line of plugin.consent || []) list.append(el('li', null, line));
  $('signInConfirm').dataset.command = plugin.resolved;
  $('signInDialog').showModal();
}

$('signInAllow').addEventListener('click', () => {
  const need = signInNeeded(state.targetId);
  if (need) askSignIn(need);
});
$('signInCancel').addEventListener('click', () => $('signInDialog').close());
$('signInConfirm').addEventListener('click', async () => {
  const then = afterSignIn;
  $('signInDialog').close();
  await changeSignIn('grant', $('signInConfirm').dataset.command);
  if (then) then();
});

/** Allow or revoke one, then ask everything that depended on the answer again. */
async function changeSignIn(act, command) {
  const r = await api('POST', '/v1/plugins/' + act, { command });
  if (r.status !== 200) {
    setStatus('that could not be changed: ' + whyFailed(r), false);
    return;
  }
  await loadPlugins();
  renderSignInPane();
  readClusterAnew();
}

/** Forget everything the last cluster answered, or this one before it could, and ask again. */
export function readClusterAnew() {
  state.caps = {};
  state.types = [];
  state.verbs = null;
  // Above all not what was ticked: ingesting it would ask this cluster for the other one's objects.
  state.inventory = null;
  state.picked = new Map();
  $('clusterNote').hidden = true;
  renderInventory();
  if (!$('cluster').hidden && state.targetId !== null) browseCluster();
  refreshCapabilities();
}

export function renderSignInPane() {
  const box = $('prefPlugins');
  clear(box);
  const { plugins, unusedGrants } = state.plugins;
  if (plugins.length === 0 && unusedGrants.length === 0) {
    box.append(el('p', 'hint', 'No context in your kubeconfig signs in with one.'));
  }
  const revoke = (command) => {
    const b = el('button', 'mini rm', 'Revoke');
    b.addEventListener('click', () => changeSignIn('revoke', command));
    return b;
  };
  for (const p of plugins) {
    const row = prow(p.command + ' · ' + (p.granted ? 'allowed' : 'not allowed'),
      (p.resolved || 'not found on this machine') + ' · for ' + p.contexts.map(targetName).join(', '));
    if (p.granted) row.append(revoke(p.resolved));
    else if (p.resolved !== undefined) {
      const b = el('button', 'mini go', 'Allow…');
      b.addEventListener('click', () => askSignIn(p));
      row.append(b);
    }
    box.append(row);
  }
  // Still in force although nothing names it, so it is listed: a permission nobody can see is
  // one nobody can take back.
  for (const command of unusedGrants) {
    const row = prow(command + ' · allowed', 'no context in your kubeconfig uses it any more');
    row.append(revoke(command));
    box.append(row);
  }
}
