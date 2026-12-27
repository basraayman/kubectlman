/*
  What stands for what: the symbols, the colours, the lines and the pods of the drawing above it, and
  only those that are in it. Somebody who sees a map for the first time starts here.
*/

import { $, clear, el } from './dom.js';
import { boxFor } from './mapaccess.js';
import { box as frame, DASH, factsOf, shape, square, stopSign, symbolOf, text, widthOf } from './mapdraw.js';
import { markOf, share, stripes } from './mapplacement.js';
import { PODS } from './maptraffic.js';

/** What to call a kind, and what it does, for somebody who never heard of it. */
const KINDS = {
  Outside: ['Outside', 'Everybody and everything outside the cluster'],
  Namespace: ['Namespace', 'A part of the cluster with names of its own'],
  Node: ['Node', 'A computer that pods run on'],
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
  Several: ['Several', 'The rules say the same about all of these'],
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
  runs: [line(REST), 'runs on it'],
  refuses: [line(BAD, DASH.blocked), "doesn't take it"],
};
/** And how a box in a grid can. */
const BOXES = { needed: ['allowed and needed'], open: ['allowed, but nothing seems to need it'], blocked: ['needed, but blocked'], shut: ['closed', "No rule allows it, or there is no way there"] };
/**
 * How a node looks, and what is on it: how wide, `draw(x, y, stroke)` with the colour that has in the drawing, and the words.
 * @type {Record<string, [number, (x: number, y: number, stroke?: string) => any, string]>}
 */
const LOOKS = {
  share: [30, (x, y) => share(x, y + 3, 30, 0.6, 8), 'how much of it is asked for'],
  only: [24, (x, y) => [frame(x + 1, y + 1, 22, 12, { r: 4 }), stripes(x + 2, y + 2, 20, 10, 6)], 'only for some pods'],
  way: [24, (x, y, stroke) => frame(x + 1, y + 1, 22, 12, { r: 4, stroke }), 'in the way'],
  waits: [24, (x, y, stroke) => frame(x + 1, y + 1, 22, 12, { r: 4, stroke, dash: '4 3' }), 'waits for a node'],
};
const RULES = { kept: 'holds', rather: 'would rather be elsewhere', broken: 'keeps a pod waiting' };
const sample = (is) => ({ wide: 24, draw: (x, y) => [boxFor(is, x + 1, y + 1, 22, 12), is === 'blocked' && symbolOf('no', x + 7.5, y + 2.5, { stroke: BAD, size: 9 })] });

/**
 * Every group of the legend: what it's called, and `{ sign, words, more }` for each thing in it.
 * @returns {[string, { sign: { wide: number, draw: (x: number, y: number) => any }, words: string, more?: string }[]][]}
 */
export function legendOf(index, svg) {
  const all = (selector) => [...svg.querySelectorAll(selector)], facts = all('[data-from]').map(factsOf), things = all('[data-id]').map((n) => index.thing(n.dataset.id));
  const kinds = [...new Set(all('[data-kind]').map((n) => n.dataset.kind))], place = (kind) => (ORDER.indexOf(kind) + 1) || 99;
  const looks = new Set(facts.map(({ look }) => look)), isBox = ({ look }) => Boolean(look?.startsWith('box '));
  const speaks = facts.filter((f) => !isBox(f)).map(({ about }) => about?.over?.at(-1)).find(Boolean), port = facts.filter(isBox).flatMap(({ about }) => about.over).find((words) => /^TCP \d+$/.test(words));
  const runs = [...new Set(things.map((t) => index.behind(t.id)).filter(Boolean))], states = new Set(all('[data-pod]').map((n) => n.dataset.pod));
  const marks = new Map(all('[data-look]').map((n) => [n.dataset.look, n]));
  const coloured = runs.filter((r) => index.colours.has(r.id)).sort((a, b) => index.colours.get(a.id) - index.colours.get(b.id));
  const known = (kind) => KINDS[kind] ?? [kind, 'Something that makes pods'];
  /** @type {[string, any[]][]} */
  const groups = [
    ['Objects', kinds.sort((a, b) => place(a) - place(b)).map((kind) => ({ sign: { wide: 14, draw: (x, y) => symbolOf(kind, x, y, { stroke: 'var(--dim)' }) }, words: known(kind)[0], more: known(kind)[1] }))],
    ['Pods', Object.entries(PODS).filter(([state]) => states.has(state)).map(([state, words]) => ({ sign: pod(state, REST), words }))],
    ['Colours', coloured.map((r) => ({ sign: pod('ready', index.colourOf(r.id)), words: r.name }))
      .concat(coloured.length > 0 && coloured.length < runs.length ? [{ sign: pod('ready', REST), words: 'all the others' }] : [])],
    ['Lines', Object.entries(LINES).filter(([look]) => looks.has(look)).map(([, [sign, words]]) => ({ sign, words })).concat(speaks ? [{ sign: written(speaks), words: 'protocol and port' }] : [])],
    ['Boxes', [...Object.entries(BOXES).filter(([is]) => looks.has('box ' + is)).map(([is, [words, more]]) => ({ sign: sample(is), words, more })), ...(port ? [{ sign: written(port.slice(4)), words: 'the TCP port' }] : []),
      ...Object.entries(LOOKS).filter(([look]) => marks.has(look)).map(([look, [wide, draw, words]]) => ({ sign: { wide, draw: (x, y) => draw(x, y, marks.get(look).getAttribute('stroke')) }, words }))]],
    ['Rules', Object.entries(RULES).filter(([look]) => marks.has(look)).map(([look, words]) => ({ sign: { wide: 16, draw: (x, y) => markOf(look, x + 1, y) }, words }))],
  ];
  return groups.filter(([, items]) => items.length > 0);
}

/** What a map can't know, in a few words. Kubernetes writes down who may talk to whom, and not who does. */
export const honest = (index, svg) => (svg.querySelector('[data-kind="Node"]') ? svg.querySelector('[data-look="share"]') ? "How full a node is goes by what pods ask for, because that's what Kubernetes goes by. Nobody measured what they use." : 'This is where everything runs now.' : "Drawn from what's set up. Nobody measured the traffic"
  + (svg.querySelector('.stop') || index.things.some((t) => t.kind === 'NetworkPolicy') ? ", and a rule only counts if the cluster's network keeps to it." : '.'));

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
