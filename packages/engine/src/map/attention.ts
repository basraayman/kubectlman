/**
 * What somebody should look at, in a namespace or in a whole cluster: what is stuck or on its way, and what works
 * now and won't when something happens to it. The reasons come from `why.ts`, and who needs what from the map.
 *
 * It only says what it can know. What nothing uses can still be read by a program that asks the cluster for it,
 * and one copy is only a risk when somebody is known to need it.
 */

import { at, isString, recordIn, recordsIn, textAt } from '../json.js';
import type { Why } from '../why.js';
import { mapFrom, type MapAnswer } from './map.js';
import { names } from './words.js';
import { createWorld, makesPods, type Obj, type Runner, type World } from './world.js';

/** What helps with it. The page knows how each of these is done. */
export type Help = 'map' | 'logs' | 'describe' | 'edit' | 'scale' | 'yaml' | 'delete';
export type Sort = 'gone' | 'copy' | 'probe' | 'limit' | 'unused';
export type Row = {
  state: 'Stuck' | 'Failed' | 'Broken' | 'Waiting' | 'Starting' | 'Risk' | 'Unused';
  kind: string; name: string;
  /** Left out for what is in none. */
  namespace?: string;
  /** `0 of 1 ready`. */
  ready?: string;
  /** Which sort of risk it is. Many can have the same one. */
  sort?: Sort;
  says: string;
  /** Since when, and who needs it. */
  more?: string;
  /** The pod that has the trouble, when it is about something that has several. */
  pod?: string;
  /** What it comes from, when that can undo a change by hand. */
  made?: string;
  helps: Help[];
};
export type Attention = {
  now: Row[]; risks: Row[];
  /** How many objects it looked at. */
  count: number;
  /** The namespaces of Kubernetes itself. What could go wrong there is up to who made them. */
  quiet: string[];
};
export type Asked = {
  /** Not there for all of the cluster. */
  namespace?: string | undefined;
  now: number;
  /** The kinds of which everything is here. */
  read: readonly string[];
};

const MINUTE = 60_000;
const STATES: Partial<Record<Why['state'], Row['state']>> = { stuck: 'Stuck', failed: 'Failed', waiting: 'Waiting', starting: 'Starting' };
const WORST: readonly Row['state'][] = ['Stuck', 'Failed', 'Broken', 'Waiting', 'Starting'];
/** What goes on for as long as nobody stops it, and is written down somewhere. */
const LASTING = ['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'ReplicationController'];
/** Without all of these, somebody can use a thing without anybody here knowing. */
const USERS = ['Pod', 'Deployment', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job'];
/** What the map has against something that nobody gets an answer from. */
const BROKEN = ['finds no pods', "isn't there", "a port isn't there", 'a rule blocks it'];

/** Without a capital for a name, because that is another name. */
const sentence = (words: string): string => (/^\S+ has to finish first/.test(words) ? words : words.replace(/^[a-z]/, (c) => c.toUpperCase())).replace(/([^.!?…])$/, '$1.');
const besides = (...words: (string | undefined)[]): { more?: string } => { const all = words.filter(Boolean); return all.length === 0 ? {} : { more: all.join(' · ') }; };

/** `4 minutes`, `1 hour`, `26 days`. */
function howLong(ms: number): string {
  const [amount, unit] = ms < 120 * MINUTE ? [ms / MINUTE, 'minute'] : ms < 48 * 60 * MINUTE ? [ms / (60 * MINUTE), 'hour'] : [ms / (24 * 60 * MINUTE), 'day'];
  const n = Math.floor(amount);
  return n < 1 ? 'less than a minute' : `${String(n)} ${unit}${n === 1 ? '' : 's'}`;
}
const since = (at1: string, now: number, words = ''): string => { const ms = now - Date.parse(at1); return Number.isNaN(ms) || /\d[smhd]\b/.test(words) ? '' : `for ${howLong(ms)}`; };
const conditionOf = (raw: unknown, ...types: string[]): Record<string, unknown> | undefined => recordsIn(at(raw, 'status', 'conditions')).find((c) => types.includes(String(c.type)));
const statusesIn = (pod: unknown): Record<string, unknown>[] => ['initContainerStatuses', 'containerStatuses'].flatMap((which) => recordsIn(at(pod, 'status', which)));

/** Every word in the settings and the arguments of what runs. A program that looks for something by name or by label has that in there. */
function wordsIn(objects: readonly unknown[]): Set<string> {
  const said = new Set<string>();
  const take = (text: unknown): void => { if (isString(text)) for (const cut of [/[\s=,:]+/, /[\s=,:/]+/]) for (const word of text.split(cut)) said.add(word); };
  for (const o of objects) {
    if (!makesPods(at(o, 'kind'))) continue;
    const spec = at(o, 'kind') === 'Pod' ? at(o, 'spec') : at(o, 'spec', 'template', 'spec') ?? at(o, 'spec', 'jobTemplate', 'spec', 'template', 'spec');
    for (const c of [...recordsIn(at(spec, 'initContainers')), ...recordsIn(at(spec, 'containers'))]) {
      for (const list of [c.command, c.args]) if (Array.isArray(list)) list.forEach(take);
      for (const { value } of recordsIn(c.env)) take(value);
    }
  }
  return said;
}

/** What there is to say about one namespace. */
function lookAt(world: World, map: MapAnswer, words: ReadonlySet<string>): { now: Row[]; risks: Row[][] } {
  const { where: { namespace, now, read }, runners } = world;
  const rows: Row[] = [];
  const gone: Row[] = [], single: Row[] = [], unready: Row[] = [], unlimited: Row[] = [], unused: Row[] = [];
  const about = (kind: string, name: string) => { const made = world.madeBy(`${kind}/${name}`); return { kind, name, namespace, ...(made !== undefined && { made }) }; };
  const pods = new Map(world.of('Pod').map((p) => [p.name, p.raw]));
  const byId = new Map(runners.map((r) => [r.id, r]));

  /** Who is known to need what this Service leads to. */
  const askers = (services: readonly string[]): string[] => {
    const lines = map.lines.filter((l) => services.includes(l.to));
    return [...new Set([...lines.filter((l) => l.how === 'call').map((l) => l.from.split('/')[1]!), ...(lines.some((l) => l.how === 'route' || l.how === 'comes') ? ['what comes in from outside'] : [])])];
  };
  const sayNeed = (who: readonly string[]): string => (who.length === 0 ? '' : `${names(who)} ${who.length === 1 ? 'needs' : 'need'} it`);
  const servicesOf = (r: Runner): string[] => world.services.filter((s) => s.runners.includes(r)).map((s) => s.id);

  /* -------------------------------------------------------------- now */

  function trouble(r: Runner, { state, words: said }: Why): void {
    const ill = r.pods.filter((p) => p.state === 'stuck' || p.state === 'starting'), worst = ill.find((p) => p.state === 'stuck') ?? ill[0];
    const statuses = statusesIn(worst && pods.get(worst.name)), isAgain = ill.some((p) => statusesIn(pods.get(p.name)).some((c) => Number(c.restartCount) > 0));
    const hasRun = statuses.some((c) => at(c, 'state', 'running') ?? at(c, 'state', 'terminated') ?? at(c, 'lastState', 'terminated'));
    const says = worst?.words ?? said, own = r.object?.raw;
    const began = worst === undefined ? textAt(conditionOf(own, 'ReplicaFailure', 'Failed', 'Progressing'), 'lastTransitionTime') || textAt(own, 'metadata', 'creationTimestamp')
      : ill.map(({ name }) => { const pod = pods.get(name); return textAt(conditionOf(pod, 'Ready'), 'lastTransitionTime') || textAt(pod, 'metadata', 'creationTimestamp'); }).sort()[0]!;
    const isOnce = r.kind === 'Job' || r.kind === 'CronJob', isSoon = state === 'starting' && worst?.state !== 'stuck';
    const helps: Help[] = isSoon ? [hasRun ? 'logs' : 'map'] : isOnce ? [...(hasRun ? ['logs' as const] : []), 'map'] : [hasRun ? 'logs' : 'map', 'edit'];
    rows.push({
      state: worst?.state === 'stuck' && state !== 'failed' ? 'Stuck' : STATES[state]!, ...about(r.kind, r.name),
      ...(!isOnce && r.wants !== undefined && { ready: `${String(r.pods.filter((p) => p.state === 'ready').length)} of ${String(r.wants)} ready` }),
      says: sentence(says), ...besides(isAgain ? '' : since(began, now, says), sayNeed(askers(servicesOf(r)))),
      ...(worst !== undefined && r.kind !== 'Pod' && { pod: worst.name }), helps,
    });
  }
  for (const r of runners) if (r.trouble !== undefined) trouble(r, r.trouble);

  /** What doesn't run can be waiting too. */
  function rest(o: Obj): void {
    const got = world.whyOf(o), state = got && STATES[got.state];
    // Whoever needs a disk says so itself, and else nothing uses it.
    if (got === undefined || state === undefined || (o.kind === 'PersistentVolumeClaim' && got.state === 'waiting')) return;
    const says = sentence(got.words), isNew = o.kind === 'PersistentVolumeClaim' || o.kind === 'Service';
    const row = { state, ...about(o.kind, o.name), says, ...besides(isNew ? since(textAt(o.raw, 'metadata', 'creationTimestamp'), now, says) : '', sayNeed(o.kind === 'Service' ? askers([`Service/${o.name}`]).filter((who) => !who.includes(' ')) : [])), helps: ['describe' as const] };
    rows.push(row);
  }
  for (const kind of new Set(world.kinds)) if (!makesPods(kind) && !['Event', 'Node', 'Namespace'].includes(kind)) world.of(kind).forEach(rest);

  for (const { id, is, bad } of map.notes) {
    if (!bad || !BROKEN.includes(is)) continue;
    const [from, to] = id.split('>') as [string, string?], lines = map.lines.filter((l) => (to === undefined ? l.to === id && l.is === is : l.from === from && l.to === to));
    if (to === undefined && !id.startsWith('Service/')) {
      // Something that is gone. Who is stuck on that has said so.
      for (const { from: user, says } of lines) {
        const r = byId.get(user);
        if (r === undefined || r.trouble !== undefined || r.wants === 0) continue;
        gone.push({ state: 'Risk', sort: 'gone', ...about(r.kind, r.name), says, ...besides(r.kind === 'CronJob' ? 'the next run will not start' : 'what runs has it already, and a new pod will not start'), helps: ['map', 'edit'] });
      }
      continue;
    }
    // The way in of a Service by itself is called after that Service.
    const [kind = '', ...name] = from.replace(/^Door\//, '').split('/'), says = to === undefined ? map.things.find((t) => t.id === id)?.says : lines.find((l) => l.is !== undefined)?.says;
    if (says === undefined) continue;
    rows.push({ state: 'Broken', ...about(kind, name.join('/')), says, ...besides(to === undefined ? sayNeed(askers([id])) : ''), helps: is === 'a rule blocks it' ? ['map'] : ['map', 'edit'] });
  }

  /* -------------------------------------------------------------- what could go wrong */

  function risks(r: Runner): void {
    const { kind, name, wants, object } = r, [pod] = r.pods, raw = pod && pods.get(pod.name);
    if (!LASTING.includes(kind) || object === undefined || wants === 0) return;
    const risk = { state: 'Risk' as const, ...about(kind, name) }, services = servicesOf(r), who = askers(services);
    if (wants === 1 && kind !== 'DaemonSet' && r.trouble === undefined && who.length > 0) {
      const isAlone = kind === 'Deployment' && !world.usesOf(r).some((use) => use.by === 'disk');
      single.push({ ...risk, sort: 'copy', says: `Has one copy. When its node goes away, so does ${name}.`, ...besides(sayNeed(who)), helps: [isAlone ? 'scale' : 'map'] });
    }
    // A namespace can give a pod what isn't in what somebody wrote, so the pod knows best.
    const spec = recordIn(at(raw, 'spec') ?? r.spec), all = recordsIn(spec.containers), stays = [...recordsIn(spec.initContainers).filter((c) => c.restartPolicy === 'Always'), ...all];
    const targets = world.services.filter((s) => s.runners.includes(r)).flatMap((s) => s.ports.map((p) => p.target));
    const getting = all.filter((c) => recordsIn(c.ports).some((p) => targets.includes(p.containerPort as number)));
    if (targets.length > 0 && spec.readinessGates === undefined && (getting.length > 0 ? getting : all).every((c) => c.readinessProbe === undefined)) {
      unready.push({ ...risk, sort: 'probe', says: 'Gets requests before it is ready: it has no readiness probe.', more: 'an update can drop some of them', helps: ['edit'] });
    }
    const hasLimit = (of: unknown): boolean => at(of, 'resources', 'limits', 'memory') !== undefined, without = stays.filter((c) => !hasLimit(c));
    if (without.length > 0 && !hasLimit(spec)) {
      const which = names(without.map((c) => String(c.name)));
      unlimited.push({ ...risk, sort: 'limit', says: `${without.length === stays.length ? 'Has' : `${which} ${without.length === 1 ? 'has' : 'have'}`} no memory limit, so a leak can take other pods on its node down with it.`, helps: ['edit'] });
    }
  }
  if (!isOfKubernetes(namespace)) {
    runners.forEach(risks);
    for (const { id, is } of map.notes) {
      const [kind = '', name = ''] = id.split('/'), raw = is === 'nothing uses it' ? world.of(kind).find((o) => o.name === name)?.raw : undefined;
      if (raw === undefined || !USERS.every((user) => read.includes(user)) || at(raw, 'metadata', 'deletionTimestamp') !== undefined) continue;
      // Whoever made it for something knows what for. And what is named by itself in a setting is read by that name.
      const isMeant = recordsIn(at(raw, 'metadata', 'ownerReferences')).length > 0 || [name, ...Object.keys(recordIn(at(raw, 'metadata', 'labels')))].some((word) => words.has(word));
      if (isMeant) continue;
      const age = now - Date.parse(textAt(raw, 'metadata', 'creationTimestamp')), isMap = kind === 'ConfigMap';
      unused.push({
        state: 'Unused', sort: 'unused', ...about(kind, name), says: 'Nothing that runs here uses it.',
        ...besides(isMap ? '' : textAt(raw, 'spec', 'resources', 'requests', 'storage'), Number.isNaN(age) ? '' : `made ${howLong(age)} ago`, isMap ? 'something may still read it by way of the cluster' : ''), helps: ['yaml', 'delete'],
      });
    }
  }
  return { now: rows, risks: [gone, single, unready, unlimited, unused] };
}

const isOfKubernetes = (namespace: string): boolean => namespace.startsWith('kube-');
const byName = (a: Row, b: Row): number => (a.namespace ?? '').localeCompare(b.namespace ?? '') || a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind);

export function attentionIn(objects: readonly unknown[], { namespace: only, now, read }: Asked): Attention {
  const spaces = new Map<string, unknown[]>(), apart: unknown[] = [];
  for (const o of objects) {
    const own = textAt(o, 'metadata', 'namespace');
    if (own === '') apart.push(o); else spaces.set(own, [...spaces.get(own) ?? [], o]);
  }
  const words = wordsIn(objects), rows: Row[] = [], risks: Row[][] = [];
  let count = 0;
  for (const [namespace, own] of spaces) {
    if (only !== undefined && namespace !== only) continue;
    const world = createWorld([...own, ...apart], { namespace, live: true, now, read }), got = lookAt(world, mapFrom(world), words);
    rows.push(...got.now);
    count += world.count;
    got.risks.forEach((some, i) => { risks[i] = [...risks[i] ?? [], ...some]; });
  }
  // These are of the cluster and not of a namespace, except for the one that somebody looks at.
  const cluster = createWorld(apart, { namespace: '', live: true, now, read });
  for (const o of [...cluster.of('Namespace').filter((o) => only === undefined || o.name === only), ...(only === undefined ? cluster.of('Node') : [])]) {
    const got = cluster.whyOf(o), state = got && STATES[got.state];
    if (got !== undefined && state !== undefined) rows.push({ state, kind: o.kind, name: o.name, says: sentence(got.words), helps: ['describe'] });
  }
  return {
    now: rows.sort((a, b) => WORST.indexOf(a.state) - WORST.indexOf(b.state) || byName(a, b)),
    risks: risks.flatMap((some) => some.sort(byName)), count, quiet: [...spaces.keys()].filter((name) => isOfKubernetes(name) && (only === undefined || name === only)).sort(),
  };
}
