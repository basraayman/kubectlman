/*
  What the cluster offers.

  Working backward: the verbs in the dropdown are the ones this cluster serves on the selected
  resource and this user is permitted to use, rather than a list kept in this page. Three rules
  this file keeps, each one of the design's anti-goals turned into code:

    1. Nothing is offered that cannot be run. A verb RBAC refuses is DISABLED and says why --
       not hidden, because "why can't I delete this" is the question the feature exists to
       answer, and not selectable either.
    2. A destructive verb never renders like a read. The marker beside it is the GATE'S own
       verdict, carried on the capability; this page does not decide what is destructive.
    3. An admin is not shown four hundred rows. A wildcard reports as `unrestricted` and the
       line simply says RBAC is not narrowing anything.
*/

import { api } from './api.js';
import { clusterUrl } from './browse.js';
import { targetName } from './clusters.js';
import { fKind, fNamespace, fVerb, isHelm, literal, quietly, readNow, settle } from './command-bar.js';
import { $, clear, el } from './dom.js';
import { valueNow } from './environments.js';
import { jot } from './log.js';
import { heardOfSignIn, signInNeeded } from './signin.js';
import { state } from './state.js';

export const capsBox = $('caps'), capWhat = $('capWhat'), capWhy = $('capWhy');

/** One line under the bar. Both halves are text nodes; neither is ever markup. */
function setCaps(what, why, kind) {
  capsBox.hidden = !state.structured || (what === '' && why === '');
  capsBox.className = 'caps' + (kind ? ' ' + kind : '');
  capWhat.textContent = what;
  capWhy.textContent = why;
}

/** A namespace Kubernetes would accept, which is what the two cluster questions may carry. */
const NS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const ONE_VARIABLE = /^\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}$/;

/**
 * The namespace to ASK this cluster about, which is not always the one in the field.
 *
 * A saved request carries `{{ns}}`, and a template is not a namespace: sent as one it is a 400
 * that reads "namespace must be a DNS label" over a request that is perfectly good. So a field
 * holding one variable is read as the value that has now, and anything still not a DNS
 * label sends no namespace at all, which the engine answers for the target's own.
 *
 * This resolves for a QUESTION and never for a command. What a run interpolates is the engine's
 * own `interpolate`, and nothing here touches it: both routes this feeds revalidate the
 * namespace, and every command either of them builds goes through the gate like any other.
 */
export function namespaceToAsk() {
  const raw = fNamespace.value.trim();
  if (NS_LABEL.test(raw)) return raw;
  const named = ONE_VARIABLE.exec(raw);
  const value = named === null ? undefined : valueNow(named[1]);
  return value !== undefined && NS_LABEL.test(value) ? value : '';
}

// Keyed by what is ASKED, not by what is typed: with an environment selected, `{{ns}}` and the
// namespace it resolves to are one question and must not be cached as two.
export const capsKey = (kind) => [state.targetId, namespaceToAsk(), kind].join('\u0000');

/**
 * Ask the engine what is possible here. `type` empty asks only for the catalogue, which is what
 * fills the resource suggestions; with a type it also returns that type's capabilities.
 *
 * Everything in the answer is output from a server: it reaches the DOM through textContent and
 * an option's text, like command output, and nothing of it is ever a URL or an attribute.
 */
export async function askCapabilities(kind, refresh = false) {
  // Asking a cluster that cannot be signed in to is three failures that all say the same thing,
  // and the notice above the results already says it better.
  if (state.targetId === null || signInNeeded(state.targetId)) { setCaps('', ''); return null; }
  const key = capsKey(kind);
  if (!refresh && state.caps[key] !== undefined) return state.caps[key];
  const ns = namespaceToAsk();
  const body = { ...(ns ? { namespace: ns } : {}), ...(kind ? { type: kind } : {}), refresh };
  const asked = state.targetId;
  // A command that changes something replaces these, and an answer from before that is not one after it.
  const { caps } = state;
  const r = await api('POST', `/v1/targets/${encodeURIComponent(asked)}/capabilities`, body);
  if (r.status === 200) heardOfSignIn(asked, r.body);
  // Another cluster was picked meanwhile, and this says nothing about that one.
  if (asked !== state.targetId) return null;
  if (r.status !== 200) {
    // A reason, never a blank. 503 is the ordinary "no kubectl yet" case and says so.
    const why = (r.body && r.body.reason) || 'the service answered ' + r.status;
    // NOT cached. A failure is a moment, not an answer: 503 "no kubectl" stops being true the
    // moment one is installed, and a cached null would keep the bar empty until the page was
    // reloaded. The next look asks again.
    setCaps('what you can do here could not be worked out', why, 'warn');
    return null;
  }
  // An answer that names no types is a cluster that could not be asked, not one with nothing on
  // it. The engine does not keep those either: see `keepSnapshot`.
  if ((r.body.types || []).length > 0) { caps[key] = r.body; state.types = r.body.types; }
  return r.body;
}

/** Which question the name list answers, and when it was asked. */
let namesFor = { key: '', at: 0 };

/** The objects there are, for the name box: asked when somebody goes to type in it. */
export async function offerNames() {
  const kind = fKind.value.trim();
  const ns = namespaceToAsk();
  const key = [state.targetId, ns, kind].join('\u0000');
  if (state.targetId === null || signInNeeded(state.targetId) || state.notSignedIn.has(state.targetId) || !typeNamed(kind)) return;
  if (key === namesFor.key && Date.now() - namesFor.at < 30000) return;
  namesFor = { key, at: Date.now() };
  clear($('names'));
  const r = await api('POST', clusterUrl('inventory'), { types: [kind], ...(ns && { namespace: ns }) });
  if (r.status !== 200 || key !== namesFor.key) return;
  for (const o of r.body.objects.slice(0, 500)) $('names').append(new Option(o.name, o.name));
}

/** The resource suggestions, from the types this cluster actually serves. */
function renderKinds(types) {
  const list = $('kinds');
  clear(list);
  for (const t of types) {
    const o = new Option('', t.name);
    // The label carries the Kind and the group, which is what tells a reader that
    // `virtualmachines` is kubevirt.io's and not something they misremembered.
    o.label = t.kind + (t.group ? ' · ' + t.group : '') + (t.namespaced ? '' : ' · cluster-scoped');
    list.append(o);
  }
}

/** `delete…`, with the dots of anything that asks before it does something, and what RBAC says when that is not yes. */
function verbLabel(c) {
  const bits = [];
  if (c.permission === 'denied') bits.push('RBAC denies');
  else if (c.names.length > 0) bits.push('only ' + c.names.join(', '));
  if (c.effect === 'reject') bits.push('not supported here');
  if (c.existence === 'unconfirmed') bits.push('unconfirmed');
  return [c.verb + (c.effect === 'confirm' ? '…' : ''), ...bits].join(' · ');
}

/** Whether picking this verb could produce a command that runs at all. */
const runnable = (c) => c.effect !== 'reject' && c.permission !== 'denied';

/** One of the commands the engine lists, by its word or, for `rollout`, by the first of its two. */
export const commandNamed = (word) => state.commands.find((c) => c.verb === word)
  || (word !== '' && state.commands.find((c) => c.verb.startsWith(word + ' '))) || undefined;

export async function loadCommands() {
  const r = await api('GET', '/v1/commands');
  if (r.status !== 200) return;
  state.commands = r.body.commands;
  await settle();
  if (literal.value.trim() === '') setVerbOptions();
  else readNow();
}

/**
 * Replace the verb dropdown. `keep` is the verb to re-select if it is still on offer.
 *
 * Every command is in it, whatever is on the line. With a resource in the fields, the ones that
 * act on one are those the cluster offers there, and which ask or are not allowed is what the
 * cluster said. Without one, or with a cluster that cannot be asked, it is all of them.
 */
export function setVerbOptions(keep) {
  const caps = state.verbs;
  const previous = fVerb.value;
  clear(fVerb);
  const type = caps !== null && caps.length > 0 ? caps[0].type : null;
  const group = (label, commands) => {
    const box = el('optgroup');
    box.label = label;
    for (const c of commands) {
      const here = type !== null && c.fields ? caps.find((x) => x.verb === c.verb) : undefined;
      if (type !== null && c.fields && !isHelm(c.verb) && !here && !(c.only || []).includes(type)) continue;
      const o = new Option(here ? verbLabel(here) : c.verb + (c.asks ? '…' : ''), c.verb);
      if (here) { o.disabled = !runnable(here); o.title = here.reason; }
      box.append(o);
    }
    if (box.children.length > 0) fVerb.append(box);
  };
  const kubectl = state.commands.filter((c) => !isHelm(c.verb));
  group('With a resource', kubectl.filter((c) => c.fields));
  group('With the manifest in the Editor', kubectl.filter((c) => c.manifest));
  group('Type the rest yourself', kubectl.filter((c) => !c.fields && !c.manifest));
  group('Helm', state.commands.filter((c) => isHelm(c.verb)));
  const wanted = keep !== undefined ? keep : previous;
  const options = Array.from(fVerb.options);
  const hit = options.find((o) => o.value === wanted);
  if (hit !== undefined) {
    fVerb.value = wanted;
  } else if (wanted) {
    // A verb the cluster does not offer still has to be shown, or the field would silently
    // disagree with the command line directly beneath it -- which is the one thing the two-way
    // binding exists to prevent.
    const o = new Option(wanted + (type !== null && state.structured ? ' · not offered on this resource' : ''), wanted);
    fVerb.append(o);
    fVerb.value = wanted;
  } else {
    fVerb.value = (options.find((o) => !o.disabled) || options[0] || {}).value || '';
  }
}

/** The sentence under the bar for the verb that is selected now. */
export function describeSelectedVerb(answer) {
  if (answer === null || state.helm) return;
  if ((answer.types || []).length === 0) {
    // Why is above the results already, when it is about signing in.
    if (state.notSignedIn.has(state.targetId)) setCaps('', '');
    else setCaps('this cluster could not be asked what it offers', (answer.notes || [])[0] || '', 'warn');
    return;
  }
  if (answer.type === null || answer.type === undefined) {
    const name = fKind.value.trim();
    // `all` is a category and `pods,svc` is two types. Neither is one the cluster fails to serve.
    const one = name !== 'all' && !name.includes(',');
    setCaps(name && one ? 'this cluster serves no resource called "' + name + '"' : '', '', 'warn');
    return;
  }
  const chosen = (state.verbs || []).find((c) => c.verb === fVerb.value);
  setCaps(answer.type.kind, chosen ? chosen.reason : '',
    chosen && !runnable(chosen) ? 'warn' : '');
}

/**
 * What the cluster did not say when it was asked what it offers. In the Log, and once: it is no news the
 * second time, and says nothing about the command being written. Nothing when nobody could sign in.
 */
export function jotGaps(notes, targetId) {
  if (state.notSignedIn.has(targetId)) return;
  for (const n of notes) jot('not everything about ' + targetName(targetId) + ' could be read', n);
}

/** Re-ask for the kind in the bar, then rebuild the dropdown around it. */
let capsTimer = 0;
export function refreshCapabilities() {
  clearTimeout(capsTimer);
  capsTimer = setTimeout(async () => {
    const about = () => (state.helm ? '' : fKind.value.trim());
    const kind = about();
    const asked = capsKey(kind);
    const { targetId } = state;
    const answer = await askCapabilities(kind);
    if (answer !== null) jotGaps(answer.notes, targetId);
    // Another resource, namespace or cluster by now: this is no answer to that.
    if (asked !== capsKey(about())) { refreshCapabilities(); return; }
    if (answer === null) { state.verbs = null; return; }
    renderKinds(answer.types || []);
    state.verbs = kind ? (answer.capabilities || []) : null;
    quietly(() => setVerbOptions(fVerb.value));
    describeSelectedVerb(answer);
  }, 200);
}

/** What the cluster calls this kind, whichever of its spellings was used. */
export function typeNamed(word) {
  const [name, group] = [word.split('.')[0], word.split('.').slice(1).join('.')];
  return state.types.find((t) => (group === '' || t.group === group)
    && (t.name === name || t.singular === name || t.kind.toLowerCase() === name || t.shortNames.includes(name)));
}
