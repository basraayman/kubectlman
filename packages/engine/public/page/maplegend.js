/*
  What stands for what: the symbols, the colours, the lines and the pods of the drawing above it, and
  only those that are in it. Somebody who sees a map for the first time starts here.
*/

import { $, clear, el } from './dom.js';
import { DASH, factsOf, shape, square, stopSign, symbolOf, text, widthOf } from './mapdraw.js';

/** What to call a kind, and what it does, for somebody who never heard of it. */
const KINDS = {
  Outside: ['Outside', 'Everybody and everything outside the cluster'],
  Door: ['Front door', 'Where it comes in: an address, a load balancer, or a port on every node'],
  Ingress: ['Ingress', 'Says which path of which address goes where'],
  HTTPRoute: ['HTTPRoute', 'Says which path of which address goes where'],
  Service: ['Service', 'One name and one address for a group of pods'],
  Deployment: ['Deployment', 'Keeps a number of the same pods running'],
  StatefulSet: ['StatefulSet', 'Pods that keep their name and their disk'],
  DaemonSet: ['DaemonSet', 'One pod on every node'],
  ReplicaSet: ['ReplicaSet', 'Keeps a number of the same pods running'],
  CronJob: ['CronJob', 'Starts something at set times'],
  Job: ['Job', "Runs until it's done"],
  Pod: ['Pod', 'One or more containers that run together'],
  ConfigMap: ['ConfigMap', 'Settings'],
  Secret: ['Secret', 'Passwords, keys and certificates'],
  PersistentVolumeClaim: ['PersistentVolumeClaim', 'A disk'],
  ServiceAccount: ['ServiceAccount', 'Who its pods are for the cluster'],
  NetworkPolicy: ['NetworkPolicy', 'A rule for who may talk to whom'],
  HorizontalPodAutoscaler: ['HorizontalPodAutoscaler', "More pods when it's busy, fewer when it isn't"],
  PodDisruptionBudget: ['PodDisruptionBudget', 'How many have to stay up when a node is emptied'],
};
const ORDER = Object.keys(KINDS);

/** A sign with the words for it: `draw(x, y)` makes it on 14 high, `wide` says how much room that takes. */
const line = (stroke, dash, isBlocked) => ({
  wide: isBlocked ? 42 : 32,
  draw: (x, y) => [shape('path', { d: `M${x + 1} ${y + 7}h${isBlocked ? 40 : 30}`, stroke, 'stroke-width': 2, 'stroke-dasharray': dash, 'stroke-linecap': 'round' }),
    isBlocked && shape('g', { transform: `translate(${x + 21} ${y + 7}) scale(.75)` }, stopSign(0, 0))],
});
const pod = (state, colour) => ({ wide: 12, draw: (x, y) => square(x, y + 1, state, colour) });
const written = (words) => ({ wide: widthOf(words, { size: 11, weight: 600 }), draw: (x, y) => text(x, y + 11, words, { size: 11, bold: true, fill: 'var(--dim)' }) });

const REST = 'var(--map-rest)', BAD = 'var(--bad)';
/** How a line can look, and what that means. */
const LINES = {
  way: [line(REST), 'the way in'],
  call: [line(REST, DASH.calls), 'named in its settings'],
  blocked: [line(BAD, DASH.blocked, true), 'named, but a rule blocks it'],
  nobody: [line(BAD, DASH.calls), 'named, but nobody answers'],
  uses: [line(REST), "goes to what it uses, or to what it's for"],
};
const PODS = { ready: 'ready', starting: 'on its way', stuck: "doesn't get ready", done: 'done' };

/**
 * Every group of the legend: what it's called, and `{ sign, words, more }` for each thing in it.
 * @returns {[string, { sign: { wide: number, draw: (x: number, y: number) => any }, words: string, more?: string }[]][]}
 */
export function legendOf(index, svg) {
  const facts = [...svg.querySelectorAll('[data-id], [data-from]')].map(factsOf), things = facts.filter(({ id }) => id).map(({ id }) => index.thing(id));
  const kinds = [...new Set(things.map((t) => t.kind))], place = (kind) => (ORDER.indexOf(kind) + 1) || 99;
  const looks = new Set(facts.map(({ look }) => look)), speaks = facts.map(({ about }) => about?.over?.at(-1)).find(Boolean);
  const runs = [...new Set(things.map((t) => index.behind(t.id)).filter(Boolean))], states = new Set(runs.flatMap((r) => r.pods.map((p) => p.state)));
  const coloured = runs.filter((r) => index.colours.has(r.id)).sort((a, b) => index.colours.get(a.id) - index.colours.get(b.id));
  const known = (kind) => KINDS[kind] ?? [kind, 'Something that makes pods'];
  /** @type {[string, any[]][]} */
  const groups = [
    ['Objects', kinds.sort((a, b) => place(a) - place(b)).map((kind) => ({ sign: { wide: 14, draw: (x, y) => symbolOf(kind, x, y, { stroke: 'var(--dim)' }) }, words: known(kind)[0], more: known(kind)[1] }))],
    ['Pods', Object.entries(PODS).filter(([state]) => states.has(state)).map(([state, words]) => ({ sign: pod(state, REST), words }))],
    ['Colours', coloured.map((r) => ({ sign: pod('ready', index.colourOf(r.id)), words: r.name }))
      .concat(coloured.length > 0 && coloured.length < runs.length ? [{ sign: pod('ready', REST), words: 'all the others' }] : [])],
    ['Lines', Object.entries(LINES).filter(([look]) => looks.has(look)).map(([, [sign, words]]) => ({ sign, words })).concat(speaks ? [{ sign: written(speaks), words: 'protocol and port' }] : [])],
  ];
  return groups.filter(([, items]) => items.length > 0);
}

/** What a map can't know, in a few words. Kubernetes writes down who may talk to whom, and not who does. */
export const honest = (index, svg) => "Drawn from what's set up. Nobody measured the traffic"
  + (svg.querySelector('.stop') || index.things.some((t) => t.kind === 'NetworkPolicy') ? ", and a rule only counts if the cluster's network keeps to it." : '.');

/** Under the drawing. */
export function paintLegend(index, svg) {
  const box = $('mapLegend');
  clear(box);
  for (const [title, items] of legendOf(index, svg)) {
    const group = el('dl');
    group.append(el('dt', null, title));
    for (const { sign, words, more } of items) {
      const item = el('dd');
      if (more) item.title = more;
      item.append(shape('svg', { viewBox: `0 0 ${sign.wide} 14`, width: sign.wide, height: 14, 'aria-hidden': 'true' }, sign.draw(0, 0)), el('span', null, words));
      group.append(item);
    }
    box.append(group);
  }
  box.append(el('p', null, honest(index, svg)));
}
