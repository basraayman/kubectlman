/*
  What every view of a map looks up in it: what runs, which Services are only for one of them, and which
  colour it has. The map itself is what the engine answered: things, and lines between them.
*/

import { groupBy } from './maplayout.js';

/** How many get a colour of their own. More than this can't be told apart, so the rest is grey. */
const COLOURS = 6;

/** `a, b and c`, and for a long list `a, b, c and 12 more`. */
export function names(list, max = 4) {
  const all = list.length > max + 1 ? [...list.slice(0, max), (list.length - max) + ' more'] : list;
  return all.length < 2 ? all.join('') : all.slice(0, -1).join(', ') + ' and ' + all.at(-1);
}

/** What is written on a line, `TCP 80, TCP 443`, with a protocol once and a number for the ones after the first few. */
export function brief(label, max = 2) {
  const all = label.split(', '), protocolOf = (one) => one.slice(0, one.indexOf(' ') + 1);
  return names(all.map((one, i) => (i > 0 && protocolOf(one) === protocolOf(all[i - 1]) ? one.slice(protocolOf(one).length) : one)), max);
}
/** The ports of a Service in a few words. Some have none, because they're only a name. */
export const sayPorts = ({ ports = [] }) => (ports.length === 0 ? 'no ports' : (ports.join(', ').includes(', ') ? 'ports ' : 'port ') + ports.join(', '));

const HOW_IT_IS = { ready: 'is ready', starting: "isn't ready yet", stuck: "isn't ready", done: 'is done' };
const podOf = (p, of) => ({
  id: 'Pod/' + p.name, kind: 'Pod', name: p.name, more: p.node ? 'on ' + p.node : 'on no node yet', pods: [p], of,
  says: `${p.name} ${HOW_IT_IS[p.state]}${p.words ? ': ' + p.words : p.node ? ', on ' + p.node : ''}.`,
});

export function indexOf(answer) {
  const byId = new Map(answer.things.map((t) => [t.id, t]));
  // You can look at one pod of something too. It has the lines of what it is `of`.
  for (const { id, kind, pods } of answer.things) if (kind !== 'Pod') for (const p of pods || []) byId.set('Pod/' + p.name, podOf(p, id));
  // The rules can be about somebody who isn't in the map: another namespace, or several that are one there.
  for (const { id, name, of } of answer.access ? [...answer.access.from, ...answer.access.to] : []) if (!byId.has(id)) byId.set(id, { id, kind: of ? 'Several' : id === 'Outside' ? id : 'Namespace', name });
  // And at a node, with a line to everything that runs on it.
  const lines = [...answer.lines, ...(answer.placement?.nodes || []).flatMap(({ id, name, zone, says, on }) => {
    byId.set(id, { id, kind: 'Node', name, more: zone && 'zone ' + zone, says });
    return on.map(({ id: to, pods }) => ({ from: id, to, how: 'runs', as: pods.length === 1 ? pods[0] : pods.length + ' pods', says: `${names(pods)} ${pods.length === 1 ? 'runs' : 'run'} on ${name}.` }));
  })];
  const from = groupBy(lines, (l) => l.from), to = groupBy(lines, (l) => l.to);
  /** The lines that start at this one, and the ones that end there. */
  const out = (id, ...how) => (from.get(id) || []).filter((l) => how.includes(l.how));
  const into = (id, ...how) => (to.get(id) || []).filter((l) => how.includes(l.how));
  const runs = answer.things.filter((t) => t.pods);
  const services = answer.things.filter((t) => t.kind === 'Service');
  const index = {
    ...answer, thing: (id) => byId.get(id), out, into, runs, services,
    /** The Services that are for this one and for nothing else. */
    own: (id) => into(id, 'serves').map((l) => byId.get(l.from)).filter((s) => out(s.id, 'serves').length === 1),
    /** The Services that were probably meant for it, and don't find it. */
    lost: (id) => services.filter((s) => s.lost && s.lost.meant === id),
    /**
     * What stands for an object of the cluster. One that a Deployment or a CronJob made isn't here by itself, and
     * neither are the addresses of a Service. The disks of a StatefulSet are here as one.
     */
    find({ kind, name }) {
      const all = name.replace(/-[^-]+$/, ''), or = { ReplicaSet: 'Deployment/' + all, Job: 'CronJob/' + all, PersistentVolumeClaim: kind + '/' + all, Endpoints: 'Service/' + name };
      return byId.get(kind + '/' + name) || byId.get(or[kind]);
    },
    /** What runs behind this, if that is one thing. */
    behind(id) {
      const t = byId.get(id), all = t?.pods ? [t.of || id] : out(id, 'serves').map((l) => l.to);
      return all.length === 1 ? byId.get(all[0]) : undefined;
    },
    /** @type {Map<string, number>} */
    colours: new Map(),
    colourOf: (id) => {
      const nr = index.colours.get(index.behind(id)?.id);
      return nr === undefined ? 'var(--map-rest)' : `var(--map-${nr})`;
    },
  };
  return index;
}

/**
 * Give the ones with the most lines a colour, in this order. One that had a colour the last time keeps it:
 * somebody has just learned what it stands for.
 */
export function giveColours(index, order, before = new Map()) {
  // What comes in counts twice, because those lines have the colour of where they go.
  const busy = (id) => [id, ...index.own(id).map((s) => s.id)]
    .reduce((n, one) => n + index.out(one, 'call', 'uses').length + index.into(one, 'comes', 'route', 'call').length * 2, 0);
  for (const [id, nr] of before) if (order.includes(id)) index.colours.set(id, nr);
  const taken = new Set(index.colours.values());
  const free = Array.from({ length: COLOURS }, (_, i) => i + 1).filter((nr) => !taken.has(nr));
  const most = order.filter((id) => !index.colours.has(id)).sort((a, b) => busy(b) - busy(a)).slice(0, free.length);
  for (const id of order.filter((one) => most.includes(one))) index.colours.set(id, free.shift());
}
