/**
 * A namespace as things with lines between them, which is what a map is drawn from: what runs, how a request
 * gets there, who calls whom, what each one is made with and which rules there are for it. Every thing and
 * every line has a sentence that says what it is.
 *
 * A setting can have a password in it, and a ConfigMap can have anything. None of that leaves here: only the
 * names of settings, and of what they point at.
 */

import { isIPv4 } from 'node:net';
import { isString, recordIn, textAt } from '../json.js';
import { accessOf, type Access, type Need } from './access.js';
import { placesIn, settingsOf, type Place, type Setting } from './mentions.js';
import { placementOf, type Placement } from './placement.js';
import { addressesFor, besidesNames, isOpenFor, type Reach } from './reach.js';
import { sayAllowed, sayBlocked, sayRule } from './rules.js';
import { withoutGuesses, type Call } from './shared.js';
import { asks, names, whenOf } from './words.js';
import { createWorld, type Entry, type Obj, type Pod, type Port, type Route, type Runner, type Service, type Use, type Where, type World } from './world.js';

/** What can stand out, in the words to pick it by. */
export type Is = 'finds no pods' | 'no Service finds it' | 'a rule blocks it' | "isn't there" | "a port isn't there" | "a pod isn't ready" | 'no address'
  | 'nothing uses it' | 'used by several' | 'shares a list of addresses' | 'is for nobody' | 'open for nothing' | 'no rule guards it'
  | 'a pod waits' | 'rather elsewhere' | 'all on one node' | 'a node has trouble' | 'a node takes no new pods';
export type Thing = {
  /** `Kind/name`. An address that something comes in on is a `Door`, and one that something here goes to is a `Host`. */
  id: string; kind: string; name: string;
  /** What it is, in a few words next to its name. */
  more?: string;
  says: string;
  is?: Is[];
  /** Of what runs: the pods it has now, and how many it asks for. */
  pods?: Pod[]; wants?: number;
  /** Of a Service: `80`, or `80 → 8080`. */
  ports?: string[];
  /** Of a Service that finds no pods: the labels it asks for in vain, who it was probably meant for, and what those have. */
  lost?: { asks: string; have?: string; meant?: string };
  /** What it takes before a change to it is used. */
  means?: string[];
  /** What it comes from, when that can put it back the way it was. */
  made?: string;
  /** Of a ConfigMap with the addresses of those who read it: that it doesn't say who calls whom. */
  list?: string;
  away?: 'outside' | 'namespace' | 'node';
  /** Something here names it, and it isn't there. */
  gone?: true;
  /** It's where names are looked up, so anything in the cluster can need it. */
  dns?: true;
  /** A rule for everything there is. */
  all?: true;
  /** In a collection: which of its files this is in. */
  item?: string;
};
export type Line = {
  from: string; to: string;
  /** An arrow goes the way a request goes, from who uses something to what it uses, and from a rule to who it is for. */
  how: 'comes' | 'route' | 'serves' | 'call' | 'uses' | 'rule';
  /** What goes over it: `HTTP 80`. */
  label?: string;
  /** The path, the setting or the folder that it is about. */
  as?: string; host?: string; by?: Use['by'] | 'certificate';
  is?: Is;
  says: string;
};
export type Note = { id: string; is: Is; words: string; bad: boolean };
export type MapAnswer = {
  namespace: string; live: boolean; count: number; things: Thing[]; lines: Line[]; notes: Note[];
  /** Who may get to whom. Not there when nobody could read the rules. */
  access?: Access;
  /** Where it runs, when somebody asked for that. */
  placement?: Placement;
};

const SPEAKS: Record<string, string> = { http: 'HTTP', https: 'HTTPS', grpc: 'gRPC', grpcs: 'gRPC', ws: 'WebSocket', wss: 'WebSocket', 'kubernetes.io/h2c': 'HTTP', 'kubernetes.io/ws': 'WebSocket', 'kubernetes.io/wss': 'WebSocket' };
const USUAL: Record<string, number> = { http: 80, ws: 80, https: 443, wss: 443 };
const WORDS: Partial<Record<string, string>> = { PersistentVolumeClaim: 'claim' };

const kindWord = (kind: string): string => WORDS[kind] ?? kind;
const many = (n: number, one: string, more = `${one}s`): string => `${String(n)} ${n === 1 ? one : more}`;
const isAre = (n: number): string => (n === 1 ? 'is' : 'are');
const stop = (words: string): string => (/[.!?…]$/.test(words) ? words : `${words}.`);
const unique = <T>(list: readonly T[]): T[] => [...new Set(list)];
/** `over HTTP, on port 80`, and `on TCP port 5432` for what nobody said more about. */
const over = (speaks: string, port: number | undefined): string => (/^(TCP|UDP|SCTP)$/.test(speaks)
  ? port === undefined ? '' : `, on ${speaks} port ${String(port)}` : ` over ${speaks}${port === undefined ? '' : `, on port ${String(port)}`}`);
const sayPorts = (ports: readonly (number | string)[]): string => `${ports.length === 1 ? 'port' : 'ports'} ${names(ports.map(String))}`;
/** `80, 443 → 8080`: ports that go to the same place are said together. */
function showPorts(ports: readonly Port[]): string[] {
  const by = new Map<string, Port[]>();
  for (const p of ports) { const key = `${p.protocol} ${String(p.target)}`; by.set(key, [...by.get(key) ?? [], p]); }
  return [...by.values()].map((same) => {
    const [{ protocol, target }] = same as [Port], all = same.map((p) => String(p.port)).join(', ');
    return `${protocol === 'TCP' ? '' : `${protocol} `}${all}${all === String(target) ? '' : ` → ${String(target)}`}`;
  });
}

export const mapOf = (objects: readonly unknown[], where: Where): MapAnswer => mapFrom(createWorld(objects, where));

export function mapFrom(world: World): MapAnswer {
  const { runners, services, entries, rules, of, knowsPods, where } = world;
  const { namespace, live, read } = where;
  const things = new Map<string, Thing>();
  const lines: Line[] = [];
  const notes: Note[] = [];
  const needs: Need[] = [];
  const put = (thing: Thing): void => { if (!things.has(thing.id)) things.set(thing.id, thing); };
  const note = (id: string, is: Is, words: string, bad = true): void => { notes.push({ id, is, words, bad }); };
  const serviceBy = new Map(services.map((s) => [s.name, s]));
  const hasNobody = (s: Service): boolean => s.externalName === '' && s.runners.length === 0 && Object.keys(s.selector).length > 0;
  const isLost = (s: Service): boolean => knowsPods && hasNobody(s);

  /* ---------------------------------------------------------------- Services */

  /** Who a Service that finds nobody was probably meant for. */
  const meantFor = new Map<string, Runner>();
  for (const s of services.filter(isLost)) {
    const alone = runners.filter((r) => !services.some((other) => other.runners.includes(r)));
    const close = alone.filter((r) => Object.entries(s.selector).some(([key, value]) => r.side.labels[key] === value));
    const runner = alone.find((r) => r.name === s.name) ?? (close.length === 1 ? close[0] : undefined);
    if (runner !== undefined) meantFor.set(s.name, runner);
  }
  const isElsewhere = (host: string): string | undefined => /^[^.]+\.([^.]+)\.svc(\.|$)/.exec(host)?.[1];

  /** Whether names are looked up there. A pod does that by itself, so there is no setting that says so. */
  const isDns = (s: Service): boolean => s.ports.some((p) => p.port === 53);
  const answersNames = (r: Runner): boolean => (r.side.ports ?? []).some((p) => p.containerPort === 53)
    || services.some((s) => isDns(s) && (s.runners.includes(r) || meantFor.get(s.name) === r));
  const sayAsked = (who: string): string => `Anything in the cluster can ask ${who} for names (DNS), and no setting says who does.`;

  function lostOf({ name, selector }: Service): NonNullable<Thing['lost']> {
    const meant = meantFor.get(name);
    const wrong = Object.keys(selector).filter((key) => meant?.side.labels[key] !== selector[key]);
    const have = wrong.map((key) => (meant?.side.labels[key] === undefined ? `no label ${key}` : `${key}=${meant.side.labels[key]}`));
    return { asks: names(wrong.map((key) => `${key}=${selector[key]!}`)), ...(meant !== undefined && { have: names(have), meant: meant.id }) };
  }
  function sayLost(s: Service): string {
    const { have } = lostOf(s);
    return `The Service ${s.name} looks for pods with ${asks({ matchLabels: s.selector })}, and there are none.${have === undefined ? '' : ` Those of ${meantFor.get(s.name)!.name} have ${have}.`}`;
  }

  function sayService(s: Service, lost = s.ports.find((p) => isString(p.target))): string {
    const { name, ports, runners: behind, externalName } = s;
    if (externalName !== '') {
      const space = isElsewhere(externalName);
      return `The Service ${name} is another name for ${externalName}, ${space === undefined ? 'outside the cluster' : `in the namespace ${space}`}.`;
    }
    if (isLost(s)) return sayLost(s);
    if (hasNobody(s)) return `The Service ${name} looks for pods with ${asks({ matchLabels: s.selector })}. This map can't tell whose those are.`;
    if (behind.length === 0) return `The Service ${name} has no pods of its own: somebody wrote down where it goes.`;
    const pods = behind.reduce((n, r) => n + r.pods.length, 0);
    const own = behind.length > 1 ? `the pods of ${names(behind.map((r) => r.name))}` : pods === 1 ? 'its pod' : pods === 0 ? 'its pods' : `its ${String(pods)} pods`;
    const on = `${ports.length === 1 && ports[0]!.protocol !== 'TCP' ? `${ports[0]!.protocol} ` : ''}${sayPorts([...new Set(ports.map((p) => p.port))])}`, asked = isDns(s) ? ` ${sayAsked('it')}` : '';
    if (ports.length === 0) return `The Service ${name} is only a name for ${own}. It has no ports of its own.`;
    if (s.headless) return `The Service ${name} leads straight to ${own}, on ${on}.${asked}`;
    if (lost !== undefined) return `The Service ${name} hands requests on port ${String(lost.port)} to a port called ${String(lost.target)}, and ${own} ${pods === 1 ? "doesn't" : "don't"} have one by that name.`;
    const to = ports.length === 1 && ports[0]!.target !== ports[0]!.port ? `port ${String(ports[0]!.target)} of ${own}` : own;
    return `The Service ${name} takes requests on ${on} and hands them to ${to}.${asked}`;
  }

  /* ---------------------------------------------------------------- what comes in */

  const placeOf = ({ host, path }: Route): string => (host === '' ? path === '/' ? 'any host' : `${path} on any host` : host + path);
  function routeLine(entry: Entry, route: Route): Line {
    const to = `Service/${route.service}${route.namespace === undefined ? '' : `.${route.namespace}`}`;
    const service = route.namespace === undefined ? serviceBy.get(route.service) : undefined;
    const port = service?.ports.find((p) => p.port === route.port || (isString(route.port) && p.name === route.port));
    const number = port?.port ?? route.port;
    const line = { from: entry.id, to, how: 'route' as const, ...(number !== undefined && { label: `HTTP ${String(number)}` }), ...(route.host !== '' && { host: route.host }), as: route.path };
    const goes = `What comes in for ${placeOf(route)} goes to`;
    if (route.namespace !== undefined) return { ...line, says: `${goes} ${route.service} in the namespace ${route.namespace}${number === undefined ? '' : `, on port ${String(number)}`}.` };
    if (service === undefined) return { ...line, ...(read.includes('Service') && { is: "isn't there" }), says: `${goes} the Service ${route.service}${read.includes('Service') ? `, and there is none by that name${live ? '' : ' in here'}` : ''}.` };
    if (port === undefined && route.port !== undefined && service.ports.length > 0) {
      return { ...line, is: "a port isn't there", says: `${goes} port ${String(route.port)} of the Service ${service.name}, and that only has ${sayPorts(service.ports.map((p) => p.port))}.` };
    }
    if (isLost(service)) return { ...line, is: 'finds no pods', says: `${goes} ${service.name}, and nobody answers there. ${sayLost(service)}` };
    return { ...line, says: `${goes} ${service.name}${number === undefined ? '' : `, on port ${String(number)}`}.` };
  }

  function comes(to: string, label: string | undefined, says: string, from = 'Outside', is?: Is): void {
    lines.push({ from, to, how: 'comes', ...(label !== undefined && { label }), ...(is !== undefined && { is }), says });
  }

  /** Where a Service hands it to, when that's another port than its own. */
  function sayHands(ports: readonly Port[]): string {
    const others = unique(ports.filter((p) => typeof p.target === 'number' && p.target !== p.port).map((p) => p.target));
    return others.length === 0 ? '' : ` The Service hands it to ${sayPorts(others)} of a pod.`;
  }

  /** The way in that a Service has by itself: a load balancer, or a port of every node. */
  function wayInOf(s: Service): void {
    const id = `Door/${s.id}`, about = `${id}>${s.id}`, isBalancer = s.type === 'LoadBalancer', [address = ''] = s.addresses;
    const trouble = live && isBalancer ? world.whyOf(s.object) : undefined;
    const numberOf = (p: Port): number | undefined => (isBalancer ? p.port : p.node);
    const on = (ports: readonly Port[]): string => { const all = ports.map(numberOf).filter((n) => n !== undefined); return all.length === 0 ? '' : sayPorts(all); };
    const says = (ports: readonly Port[]): string => {
      const which = on(ports);
      if (!isBalancer) return `Whoever can reach a node gets to ${s.name}${which && `, on ${which} of any of them`}.`;
      if (address !== '') return `Whoever can reach ${address} gets to ${s.name}${which && `, on ${which}`}.`;
      return trouble === undefined ? `The cluster makes a load balancer for ${s.name}${which && `, and that listens on ${which}`}.` : `${s.name} waits for a load balancer: ${stop(trouble.words)}`;
    };
    const more = !isBalancer ? on(s.ports) : address !== '' || trouble !== undefined ? 'load balancer' : '';
    put({
      id, kind: 'Door', name: !isBalancer ? 'every node' : address || (trouble === undefined ? 'load balancer' : 'no address yet'),
      ...(more !== '' && { more }), ...(trouble !== undefined && { is: ['no address'] }), says: says(s.ports),
    });
    if (trouble !== undefined) note(id, 'no address', `the load balancer of ${s.name} has no address`, trouble.state === 'stuck');
    comes(id, unique(s.ports.filter((p) => numberOf(p) !== undefined).map((p) => `${SPEAKS[p.speaks] ?? p.protocol} ${String(numberOf(p))}`)).join(', ') || undefined, says(s.ports));

    const isOpen = (r: Runner, { protocol, target: port }: Port): boolean => isOpenFor(world.reach(undefined, r.side).ports, { protocol, port });
    // One of several ports can be shut on purpose. A rule is only in the way when nobody gets in at all.
    const shut = s.runners.length === 0 ? [] : s.ports.filter((p) => !s.runners.some((r) => isOpen(r, p)));
    const isBlocked = shut.length > 0 && shut.length === s.ports.length;
    const works = isBlocked || shut.length === 0 ? says(s.ports) : `${says(s.ports.filter((p) => !shut.includes(p)))} A rule keeps ${sayPorts(shut.map((p) => numberOf(p) ?? p.port))} shut.`;
    const gets = `Whoever comes from outside gets to ${isBalancer ? 'the load balancer' : 'the node port'} of ${s.name}.`, hands = sayHands(s.ports);
    const meant = isLost(s) ? meantFor.get(s.name) : undefined;
    for (const r of meant ? [meant] : s.runners) {
      const open = s.ports.filter((p) => isOpen(r, p));
      for (const p of open.length > 0 ? open : s.ports) needs.push({ from: 'Outside', to: r.id, protocol: p.protocol, port: p.target, works: meant ? `${gets} But nobody answers. ${sayLost(s)}` : works, fails: gets, hands, note: about });
    }
    // Which addresses may get in goes without saying when it's all of them.
    const [some = ''] = s.runners.flatMap((r) => s.ports.map(({ protocol, target: port }) => { const may = world.reach(undefined, r.side); return addressesFor(may.ports, { protocol, port }) && sayAllowed(world, may, { protocol, port }); })).filter(Boolean);
    comes(s.id, undefined, isBlocked ? `${gets}${sayBlocked(world, world.reach(undefined, s.runners[0]!.side), hands)}` : works + some, id, isBlocked ? 'a rule blocks it' : undefined);
    if (isBlocked) note(about, 'a rule blocks it', `nobody outside can reach ${s.name}`);
  }

  /** Everything on a map that comes in from outside, starting there. */
  function comingIn(): void {
    const inOver = (speaks: readonly string[], address: string): string => {
      const [kinds, ports] = [0, 1].map((i) => speaks.map((s) => s.split(' ')[i] ?? ''));
      return `Whoever comes from outside the cluster gets in over ${names(kinds!)}, on ${sayPorts(ports!)}${address === '' ? '' : ` of ${address}`}.`;
    };
    const doors = new Map<string, Entry[]>();
    for (const entry of entries) {
      if (!live) { comes(entry.id, entry.speaks?.join(', '), inOver(entry.speaks ?? [], '').replace(' over , on ports ', ' here').replace(' here.', '.')); continue; }
      const id = `Door/${entry.addresses[0] ?? (entry.by || entry.kind)}`;
      doors.set(id, [...doors.get(id) ?? [], entry]);
    }
    for (const [id, all] of doors) {
      const [{ addresses, by, kind }] = all as [Entry];
      const [address = ''] = addresses;
      const speaks = unique(all.flatMap((e) => e.speaks ?? [])).sort();
      const list = `the ${kind}${all.length > 1 ? kind.endsWith('s') ? 'es' : 's' : ''} ${names(all.map((e) => e.name))}`;
      const isWaiting = kind === 'Ingress' && address === '';
      const what = by === '' ? 'Ingresses' : `Ingresses of the class ${by}`;
      put({
        id, kind: 'Door', name: address || (isWaiting ? 'no address yet' : by || kind), ...(by !== '' && address !== '' || isWaiting && by !== '' ? { more: by } : kind === 'Ingress' ? {} : { more: 'Gateway' }),
        ...(isWaiting && { is: ['no address'] }),
        says: isWaiting ? `T${list.slice(1)} ${all.length > 1 ? 'have' : 'has'} no address yet. Whatever handles ${what} hasn't said where it listens, or there is nothing that handles them.`
          : `What comes in on ${address || `the Gateway ${by}`} goes by the rules of ${list}.`,
      });
      if (isWaiting) note(id, 'no address', `${list} ${all.length > 1 ? 'have' : 'has'} no address`, false);
      comes(id, speaks.length > 0 ? speaks.join(', ') : undefined, speaks.length > 0 ? inOver(speaks, address) : `Whoever comes from outside the cluster gets in by way of the Gateway ${by}.`);
      for (const e of all) {
        const on = address === '' ? '' : ` on ${address}`;
        comes(e.id, undefined, `What comes in${on}${e.hosts.length > 0 ? ` for ${names(e.hosts)}` : ''} is passed on by the rules of the ${e.kind} ${e.name}.`, id);
      }
    }
    for (const s of services) if (s.type === 'LoadBalancer' || s.type === 'NodePort') wayInOf(s);
    if (lines.length > 0) put({ id: 'Outside', kind: 'Outside', name: 'outside', says: 'Everybody and everything outside the cluster.' });
    for (const entry of entries) {
      const routes = entry.routes.map((route) => routeLine(entry, route));
      const goes = entry.routes.map((route) => `${placeOf(route)} goes to ${route.service}`);
      const certificates = entry.certificates.map(({ secret }) => secret);
      put({
        id: entry.id, kind: entry.kind, name: entry.name, more: names(entry.hosts, 2) || 'every host',
        says: `${goes.length === 0 ? `The ${entry.kind} ${entry.name} sends nothing anywhere.` : `${goes.length === 2 ? goes.join(', and ') : names(goes)}.`}${certificates.length === 0 ? '' : ` The ${certificates.length === 1 ? 'certificate comes from the Secret' : 'certificates come from the Secrets'} ${names(certificates)}.`}`,
      });
      lines.push(...routes);
      for (const l of routes) if (l.is !== undefined && l.is !== 'finds no pods') note(`${l.from}>${l.to}`, l.is, `${l.host ?? ''}${l.as ?? ''} goes to ${l.is === "isn't there" ? l.to.slice(8) : `a port of ${l.to.slice(8)}`}, and that isn't there`, live);
      for (const { secret, hosts } of entry.certificates) {
        lines.push({ from: entry.id, to: `Secret/${secret}`, how: 'uses', by: 'certificate', says: `The certificate for ${names(hosts.length > 0 ? hosts : entry.hosts) || 'every host'} comes from the Secret ${secret}.` });
      }
    }
  }

  /* ---------------------------------------------------------------- who calls whom */

  const maps = new Map(of('ConfigMap').map(({ name, raw }) => [name, Object.fromEntries(Object.entries(recordIn(raw.data)).filter((e): e is [string, string] => isString(e[1])))]));
  const here = { namespace, services: new Set(serviceBy.keys()), spaces: new Set(of('Namespace').map(({ name }) => name)) };
  const ownHosts = new Set(entries.flatMap((e) => e.hosts));
  /** Many can have the same setting, or the same file. */
  const known = new Map<string | undefined, Map<string, Place[]>>();
  function placesOf({ text, as, file }: Setting): Place[] {
    const name = file ? undefined : as;
    const texts = known.get(name) ?? new Map<string, Place[]>();
    const places = texts.get(text) ?? placesIn(text, here, name);
    known.set(name, texts.set(text, places));
    return places;
  }

  /** `DB_HOST in its settings and nginx.conf in the ConfigMap nginx name it`. */
  function sayWhere(settings: readonly Setting[]): string {
    const by = new Map<string, string[]>();
    for (const { as, map } of settings) {
      const place = map !== undefined ? `in the ConfigMap ${map}` : as === '' || as.startsWith('-') ? 'in its command' : 'in its settings';
      by.set(place, unique([...by.get(place) ?? [], as]).filter(Boolean));
    }
    const said = [...by].map(([place, list]) => (list.length === 0 ? 'its command' : `${names(list, 3)} ${place}`));
    return `${names(said)} ${[...by.values()].flat().length < 2 ? 'names' : 'name'} it`;
  }

  function callLine(from: Runner, to: string, place: Place, settings: readonly Setting[]): Line {
    const service = 'service' in place && place.namespace === namespace ? serviceBy.get(place.service) : undefined;
    const usual = USUAL[place.scheme ?? ''];
    const port = service?.ports.find((p) => p.port === (place.port ?? usual)) ?? (place.port === undefined && service?.ports.length === 1 ? service.ports[0] : undefined);
    const outside = 'host' in place ? place.host : service?.externalName, address = outside !== undefined && isIPv4(outside) ? outside : undefined;
    const may: Reach | undefined = outside ? world.reach(from.side, address === undefined ? undefined : { address }) : undefined;
    const [one, ...more] = may === undefined || may.ports === 'all' ? [] : besidesNames(may.ports) as Exclude<Reach['ports'], 'all'>;
    const only = more.length === 0 && one?.protocol === 'TCP' && one.from === one.to ? one.from : undefined;
    const number = place.port ?? port?.port ?? (outside ? usual ?? only : undefined);
    const speaks = SPEAKS[place.scheme ?? ''] ?? SPEAKS[port?.speaks ?? ''] ?? port?.protocol ?? 'TCP';
    const isKnown = number !== undefined || speaks !== 'TCP';
    const [first] = settings;
    const line = { from: from.id, to, how: 'call' as const, ...(isKnown && { label: [speaks, number].filter((v) => v !== undefined).join(' ') }), ...(first?.as && { as: first.as }) };
    const why = `: ${sayWhere(settings)}.`;
    const wants = (verb: string, name: string): string => `${from.name} ${verb} ${name}${over(speaks, number)}${why}`;
    const need = (whom: string, more: Partial<Need> & { works: string }, name = service?.name ?? ''): void => { needs.push({ from: from.id, to: whom, protocol: 'TCP', fails: wants('needs', name), note: `${from.id}>${to}`, ...more }); };

    if (outside) {
      const goes = `${from.name} goes ${world.nodes.has(outside) ? 'to the node' : 'outside, to'} ${outside}${over(speaks, number).replace(/^, on/, ' on')}${why}`;
      const about = { protocol: 'TCP', port: number };
      need('Outside', { ...about, address, works: goes }, outside);
      return isOpenFor(may!.ports, about) ? { ...line, says: `${goes}${sayAllowed(world, may!, about)}` } : { ...line, is: 'a rule blocks it', says: `${from.name} needs ${outside}${over(speaks, number)}${why}${sayBlocked(world, may!)}` };
    }
    if ('service' in place && place.namespace !== namespace) {
      // What is in the way over there is up to that namespace, but whether it may leave is up to this one.
      const there = `${place.service} in the namespace ${place.namespace}`, works = wants('is set up to call', there);
      const leaves = world.reach(from.side, { namespace: place.namespace, labels: {}, isUnread: true });
      // A rule goes by the port of the pods. Which one that is over there is up to a Service that isn't here, except for names.
      const isNames = place.port === 53 || place.service.includes('dns'), about = isNames ? { protocol: 'UDP', port: 53 } : { protocol: 'TCP' };
      need(`Space/${place.namespace}`, { ...about, works: `${works} Whether ${place.namespace} lets it in isn't on this map.` }, there);
      return isOpenFor(leaves.ports, about) ? { ...line, says: `${works}${sayAllowed(world, leaves, about, !isNames)}` } : { ...line, is: 'a rule blocks it', says: `${wants('needs', there)}${sayBlocked(world, leaves)}` };
    }
    if (service === undefined) {
      const name = 'service' in place ? place.service : '';
      const isGone = read.includes('Service');
      return { ...line, ...(isGone && { is: "isn't there" }), says: `${wants('is set up to call', name)}${isGone ? ` But there is no Service by that name ${live ? 'here' : 'in here'}.` : ''}` };
    }
    const works = wants('is set up to call', service.name), at1 = { protocol: port?.protocol ?? 'TCP', port: port?.target };
    const nobody = (why: string): string => `${works} But nobody answers. ${why}`;
    if (isLost(service)) {
      const says = nobody(sayLost(service)), meant = meantFor.get(service.name);
      if (meant !== undefined && meant !== from) need(meant.id, { ...at1, works: says });
      return { ...line, is: 'finds no pods', says };
    }
    if (port === undefined && place.port !== undefined && !service.headless && service.ports.length > 0) {
      const says = `${works} But the Service ${service.name} only has ${sayPorts(service.ports.map((p) => p.port))}.`;
      for (const r of service.runners) need(r.id, { works: says });
      return { ...line, is: "a port isn't there", says };
    }
    if (isString(port?.target) && service.runners.length > 0) {
      const says = nobody(sayService(service, port));
      for (const r of service.runners) need(r.id, { works: says });
      return { ...line, ...(live && { is: "a port isn't there" }), says };
    }
    // One without an address of its own gives the address of a pod, and then any port is one of the pod.
    const target = port?.target ?? place.port, hands = port === undefined ? '' : sayHands([port]);
    for (const r of service.runners) need(r.id, { ...at1, port: target, works, hands });
    const tries = service.runners.map((r) => world.reach(from.side, r.side));
    const about = { protocol: at1.protocol, port: target }, open = tries.find(({ ports }) => isOpenFor(ports, about));
    if (open === undefined && tries.length > 0) return { ...line, is: 'a rule blocks it', says: `${wants('needs', service.name)}${sayBlocked(world, tries[0]!, hands)}` };
    return { ...line, says: `${works}${hands}${open === undefined ? '' : sayAllowed(world, open, about)}` };
  }

  /** The port a place says by itself, or by how it speaks when that is one the Service has. */
  function portOf(id: string, { port, scheme = '' }: Place): number | undefined {
    const service = serviceBy.get(id.slice(8));
    return port ?? (service === undefined || service.ports.some((p) => p.port === USUAL[scheme]) ? USUAL[scheme] : undefined);
  }

  /** What there is to say about two calls. When the same rule decides about both, it's named once. */
  function sayBoth(a: string, b: string): string {
    const rule = / (But the|The) rules? .*$/.exec(b)?.[0] ?? '';
    return `${a.endsWith(rule) ? a.slice(0, a.length - rule.length) : a} ${b}`;
  }

  const settingsBy = new Map(runners.map((r) => [r, settingsOf(r.spec, maps, namespace)]));
  function callsOf(from: Runner): Call[] {
    const found = new Map<string, { place: Place; settings: Setting[] }[]>();
    for (const setting of settingsBy.get(from)!) {
      for (const place of placesOf(setting)) {
        if ('host' in place && (ownHosts.has(place.host) || from.side.ips?.includes(place.host))) continue;
        const id = 'host' in place ? `Host/${place.host}` : `Service/${place.service}${place.namespace === namespace ? '' : `.${place.namespace}`}`;
        if (serviceBy.get(id.slice(8))?.runners.some((r) => r === from)) continue;
        const calls = found.get(id) ?? [], port = portOf(id, place), known = calls.find((call) => { const other = portOf(id, call.place); return other === undefined || port === undefined || other === port; });
        found.set(id, calls);
        // The first that says how, or on which port, is the one to go by.
        if (known === undefined) calls.push({ place, settings: [setting] });
        else { known.settings.push(setting); known.place = { ...place, ...known.place }; }
      }
    }
    // Two ports of the same Service are one line, that says both.
    return [...found].map(([id, calls]) => {
      const before = needs.length;
      const line = calls.map(({ place, settings }) => callLine(from, id, place, settings)).reduce((a, b) => {
        const is = a.is ?? b.is;
        return { ...a, ...(is !== undefined && { is }), label: unique([a.label, b.label].filter(isString)).join(', '), says: sayBoth(a.says, b.says) };
      });
      return { from, to: serviceBy.get(id.slice(8))?.runners ?? [], line, by: calls.flatMap(({ settings }) => settings), needs: needs.slice(before) };
    });
  }

  /* ---------------------------------------------------------------- what it is made with */

  const isJob = ({ kind }: Runner): boolean => kind === 'CronJob' || kind === 'Job';
  function sayUse(r: Runner, use: Use): string {
    const [who, what] = [r.name, `the ${kindWord(use.kind)} ${use.name}`];
    const again = r.kind === 'CronJob' ? ' After a change it has the new one the next time it runs.' : r.kind === 'Job' ? '' : ' After a change it needs a restart.';
    if (use.by === 'account') return `The pods of ${who} run as the ServiceAccount ${use.name}.`;
    if (use.by === 'image') return `${who} gets its image with ${what}.`;
    const at1 = use.as === '' ? '' : `, in ${use.as}`;
    if (use.each !== undefined && use.each.length !== 1) {
      const all = use.each.length === 0 ? '' : ` ${use.each.length < 4 ? names(use.each) : `${use.each[0]!} to ${use.each.at(-1)!}`}${at1 === '' ? '' : ','}`;
      return `Each pod of ${who} keeps its files on a disk of its own${all === '' ? at1 : `,${all}${at1.replace(/^,/, '')}`}.`;
    }
    if (use.by === 'disk') return `${who} keeps its files on ${use.each?.[0] ?? use.name}${at1}.`;
    if (use.by === 'env') return `${who} reads ${use.as === '' ? 'all of ' : ''}${what} when it starts${use.as === '' ? '' : `, as ${use.as}`}.${again}`;
    if (use.isCopy) return `${who} has ${what} as a file${use.as === '' ? '' : `, ${use.as}`}.${again}`;
    return `${who} has ${what} as files${use.as === '' ? '' : ` in ${use.as}`}.${isJob(r) ? again : ' A change gets there by itself after a minute or so.'}`;
  }

  type Used = { runner: Runner; uses: Use[] };
  const usedBy = new Map<string, Used[]>();
  function usesLines(r: Runner): Line[] {
    const by = new Map<string, Use[]>();
    for (const use of world.usesOf(r)) { const id = `${use.kind}/${use.name}`; by.set(id, [...by.get(id) ?? [], use]); }
    return [...by].map(([id, uses]) => {
      usedBy.set(id, [...usedBy.get(id) ?? [], { runner: r, uses }]);
      const [{ kind, name, by: how }] = uses as [Use];
      // Two settings out of one Secret are one line, with both of them in it.
      const merged = uses.filter((u) => u.by === how);
      const as = names(unique(merged.map((u) => u.as)).filter(Boolean), 3);
      const says = unique([{ ...merged[0]!, as }, ...uses.filter((u) => u.by !== how)].map((u) => sayUse(r, u))).join(' ');
      const isGone = live && read.includes(kind) && !uses.every((u) => u.optional) && uses[0]!.each === undefined && !of(kind).some((o) => o.name === name);
      return {
        from: r.id, to: id, how: 'uses', by: how, ...((as !== '' || how === 'env') && { as: as || 'all of it' }),
        ...(isGone ? { is: "isn't there" as const, says: `${r.name} needs the ${kindWord(kind)} ${name}, and there is none by that name.` } : { says }),
      };
    });
  }

  /** What there is to do before a change is used. */
  function means(id: string): string[] {
    const users = usedBy.get(id) ?? [];
    if (!/^(ConfigMap|Secret)\//.test(id)) return [];
    const [later, now] = [users.filter(({ runner }) => isJob(runner)), users.filter(({ runner }) => !isJob(runner))];
    const start = now.filter(({ uses }) => uses.some((u) => u.by === 'env' || u.isCopy));
    const files = now.filter((u) => !start.includes(u) && u.uses.some(({ by }) => by === 'file'));
    const who = (list: readonly Used[]): string => names(list.map(({ runner }) => runner.name));
    return [
      start.length > 0 ? `${who(start)} ${start.length > 1 ? 'read it when they start, so they need' : 'reads it when it starts, so it needs'} a restart.` : '',
      files.length > 0 ? `${who(files)} ${files.length > 1 ? 'have' : 'has'} it as files. That changes by itself after a minute or so.` : '',
      later.length > 0 ? `${who(later)} ${later.length > 1 ? 'read it the next time they run' : 'reads it the next time it runs'}.` : '',
    ].filter(Boolean);
  }

  const sizeOf = (claim: unknown): string => textAt(claim, 'spec', 'resources', 'requests', 'storage');
  /** `data-postgres-0, -1`: what they have in common once, and then which ones there are. */
  const short = (each: readonly string[], common: string): string => (each.length < 2 ? each[0] ?? common : `${each[0]!}${each.length === 2 ? ', ' : ' to '}${each.at(-1)!.slice(common.length)}`);

  function putUsed(): void {
    const taken = new Set([...usedBy.values()].flat().flatMap(({ uses }) => uses.flatMap((u) => u.each ?? [])));
    for (const [id, users] of usedBy) {
      const [{ runner, uses: [use] }] = users as [Used & { uses: [Use] }];
      const object = of(use.kind).find((o) => o.name === use.name);
      const line = lines.find((l) => l.to === id && l.is === "isn't there");
      const disk = use.each && (Array.isArray(runner.object?.spec.volumeClaimTemplates) ? runner.object.spec.volumeClaimTemplates : []).find((t) => `${textAt(t, 'metadata', 'name')}-${runner.name}` === use.name) as unknown;
      const size = sizeOf(use.each ? disk : object?.raw);
      const [who, effect] = [names(users.map((u) => u.runner.name)), means(id)], list = use.kind === 'ConfigMap' ? shared.lists.get(use.name) : undefined;
      put({
        id, kind: use.kind, name: use.each ? short(use.each, use.name) : use.name, ...(size !== '' && { more: use.each && use.each.length > 1 ? `${size} each` : size }),
        ...(line !== undefined ? { is: ["isn't there" as const], gone: true as const } : users.length > 1 && { is: ['used by several' as const] }),
        says: line !== undefined ? line.says : use.each || users.length === 1 && use.kind !== 'ConfigMap' && use.kind !== 'Secret' ? sayUse(runner, use) : `${who} ${users.length > 1 ? 'use' : 'uses'} it.${list === undefined ? '' : ` ${list}`}`,
        ...(effect.length > 0 && line === undefined && { means: effect }), ...(list !== undefined && { list }),
      });
      if (line !== undefined) note(id, "isn't there", `${who} ${users.length > 1 ? 'need' : 'needs'} the ${kindWord(use.kind)} ${use.name}, and that isn't there`);
      else if (users.length > 2) note(id, 'used by several', `${String(users.length)} share ${use.name}`, false);
    }
    const certificates = new Set(entries.flatMap((e) => e.certificates.map((c) => c.secret)));
    for (const secret of certificates) put({ id: `Secret/${secret}`, kind: 'Secret', name: secret, says: `The certificate for ${names(entries.filter((e) => e.certificates.some((c) => c.secret === secret)).map((e) => names(e.hosts) || e.name))} comes from it.` });
    // What Kubernetes has for itself is read by way of the cluster, so nobody has to look into that.
    const isOdd = !namespace.startsWith('kube-');
    for (const { kind, name, raw } of [...of('ConfigMap'), ...of('Secret'), ...of('PersistentVolumeClaim')]) {
      if (things.has(`${kind}/${name}`) || (kind === 'PersistentVolumeClaim' && taken.has(name))) continue;
      const size = kind === 'PersistentVolumeClaim' ? sizeOf(raw) : '';
      put({ id: `${kind}/${name}`, kind, name, ...(size !== '' && { more: size }), ...(isOdd && { is: ['nothing uses it'] }), says: `Nothing that runs here is set up with it.${kind === 'PersistentVolumeClaim' ? '' : ' Something may still read it by way of the cluster.'}` });
      if (isOdd) note(`${kind}/${name}`, 'nothing uses it', `nothing uses ${name}`, false);
    }
  }

  /* ---------------------------------------------------------------- the rules for it */

  function putRules(): void {
    const about = (kind: string, name: string, says: string, who: readonly Runner[], more: string | undefined, isForAll = false): void => {
      const id = `${kind}/${name}`;
      put({ id, kind, name, ...(more !== undefined && { more }), says, ...(isForAll && { all: true }), ...(!isForAll && who.length === 0 && { is: ['is for nobody'] }) });
      if (!isForAll) for (const r of who) lines.push({ from: id, to: r.id, how: 'rule', says });
    };
    for (const rule of rules) {
      about('NetworkPolicy', rule.name, sayRule(rule, world), rule.runners, undefined, rule.isForAll);
      if (!rule.isForAll && rule.runners.length === 0) note(rule.id, 'is for nobody', `the rule ${rule.name} is for nobody here`, false);
    }
    for (const { name, spec } of of('HorizontalPodAutoscaler')) {
      const [kind, target] = [textAt(spec, 'scaleTargetRef', 'kind'), textAt(spec, 'scaleTargetRef', 'name')];
      const [least, most] = [spec.minReplicas ?? 1, spec.maxReplicas].map(String);
      const who = runners.filter((r) => r.kind === kind && r.name === target);
      about('HorizontalPodAutoscaler', name, `${target} has between ${least!} and ${most!} pods, depending on how busy it is.${who.length === 0 ? ` But there is no ${kind || 'workload'} by that name here.` : ''}`, who, `${least!} to ${most!} pods`);
      if (who.length === 0) note(`HorizontalPodAutoscaler/${name}`, 'is for nobody', `${name} scales something that isn't there`, false);
    }
    for (const { name, spec } of of('PodDisruptionBudget')) {
      const who = runners.filter((r) => r.isPickedBy(spec.selector));
      const [up, down] = [spec.minAvailable, spec.maxUnavailable];
      const amount = (n: unknown): string => (isString(n) ? `${n} of the pods` : many(Number(n), 'pod'));
      const whose = who.length === 0 ? `pods with ${asks(spec.selector)}` : names(who.map((r) => r.name));
      const says = up !== undefined ? `When a node is emptied, at least ${amount(up)} of ${whose} ${up === 1 ? 'stays' : 'stay'} up.` : `When a node is emptied, at most ${amount(down ?? 1)} of ${whose} ${isAre(isString(down) ? 2 : Number(down ?? 1))} down at a time.`;
      about('PodDisruptionBudget', name, who.length === 0 ? `The rule ${name} is for ${whose}, and there are none here.` : says, who, up !== undefined ? `${String(up)} stay up` : `${String(down ?? 1)} down at most`);
      if (who.length === 0) note(`PodDisruptionBudget/${name}`, 'is for nobody', `the rule ${name} is for nobody here`, false);
    }
  }

  /* ---------------------------------------------------------------- what runs */

  function scheduleOf({ spec }: Obj): string {
    return spec.suspend === true ? 'on hold' : whenOf(textAt(spec, 'schedule'), textAt(spec, 'timeZone'));
  }
  function moreOf(r: Runner): string | undefined {
    if (r.kind === 'CronJob' && r.object !== undefined) return scheduleOf(r.object);
    if (r.kind === 'DaemonSet') return 'on every node that fits';
    return r.kind === 'Job' ? (r.isDone ? 'done' : 'runs once') : undefined;
  }

  function sayRunner(r: Runner): string {
    const { name } = r;
    const to = (l: Line): Service | undefined => serviceBy.get(l.to.slice(8));
    const lead = lines.filter((l) => l.to.startsWith('Service/') && to(l)?.runners.includes(r));
    const into = lead.filter((l) => l.how === 'route' && l.is === undefined).map((l) => placeOf({ host: l.host ?? '', path: l.as ?? '', service: '' }));
    const doors = lead.filter((l) => l.how === 'comes').map((l) => things.get(l.from)).filter((d) => d !== undefined);
    const calls = lead.filter((l) => l.how === 'call');
    const who = (list: readonly Line[]): string[] => unique(list.map((l) => l.from.split('/')[1]!));
    const [may, not] = [who(calls.filter((l) => l.is === undefined)), who(calls.filter((l) => l.is === 'a rule blocks it'))];
    const lost = services.find((s) => meantFor.get(s.name) === r);
    const mine = lines.filter((l) => l.from === r.id && l.how === 'call');
    const isOut = (l: Line): boolean => l.to.startsWith('Host/') || Boolean(to(l)?.externalName);
    const nameOf = (l: Line): string => to(l)?.externalName || l.to.slice(l.to.indexOf('/') + 1);
    const at1 = (list: readonly Line[]): string => names(list.map(nameOf));
    const isNode = (l: Line): boolean => world.nodes.has(nameOf(l));
    const [ok, out, near] = [mine.filter((l) => l.is === undefined && !isOut(l)), mine.filter((l) => l.is === undefined && isOut(l) && !isNode(l)), mine.filter((l) => l.is === undefined && isNode(l))];
    const [shut, dead] = [mine.filter((l) => l.is === 'a rule blocks it'), mine.filter((l) => l.is !== undefined && l.is !== 'a rule blocks it')];

    const said: string[] = [];
    if (r.kind === 'CronJob') said.push(r.object?.spec.suspend === true ? `${name} is on hold, so it doesn't start by itself.` : `${name} starts by itself, ${moreOf(r) ?? ''}.`);
    if (r.kind === 'Job') said.push(`${name} runs once${moreOf(r) === 'done' ? ', and is done' : ''}.`);
    if (into.length > 0) said.push(`${name} gets what comes in for ${names(into)}.`);
    for (const d of doors) said.push(`${name} gets what comes in on ${d.name === 'every node' ? `${d.more ?? 'a port'} of every node` : d.name === 'no address yet' || d.name === 'load balancer' ? 'its load balancer' : d.name}.`);
    if (may.length > 0) said.push(`${names(may)} ${isAre(may.length)} set up to call ${name}.`);
    if (lost === undefined && answersNames(r)) said.push(sayAsked(said.length > 0 ? 'it' : name));
    const isQuiet = said.length === 0 && not.length === 0 && lost === undefined;
    const hasName = !read.includes('Service') || services.some((s) => s.runners.includes(r));
    if (isQuiet && !hasName) said.push(`${name} has no Service, so nothing calls it by name.`);
    if (lost !== undefined) said.push(said.length === 0 && not.length === 0 ? `Nothing here gets to ${name}. ${sayLost(lost)}` : sayLost(lost));
    if (not.length > 0) said.push(`${names(not)} can't get in${may.length > 0 || said.length > 0 ? '' : ` to ${name}`}, but ${not.length > 1 ? 'need' : 'needs'} to.`);
    // After a sentence about somebody else, `it` could be either of them.
    let subject = said.length === 0 ? name : may.length > 0 || not.length > 0 ? `And ${name}` : 'It';
    const tell = (words: string): void => { said.push(`${subject} ${words}`); subject = 'It'; };
    if (ok.length > 0) tell(`is set up to call ${at1(ok)}.`);
    if (out.length > 0) tell(`goes outside${ok.length > 0 ? ' too' : ''}, to ${at1(out)}.`);
    if (near.length > 0) tell(`goes to the node${near.length === 1 ? '' : 's'} ${at1(near)}${ok.length > 0 || out.length > 0 ? ' too' : ''}.`);
    const too = ok.length > 0 || out.length > 0 || near.length > 0 ? ' too' : '';
    if (dead.length > 0) tell(`calls ${at1(dead)}${too}, but nobody answers there.`);
    if (shut.length > 0) tell(`needs ${at1(shut)}${too}, but a rule keeps it out.`);
    const { reads, isIn } = shared.about(r);
    // Many a program knows by itself who to call, so this isn't the same as nobody.
    if (isQuiet && hasName && !isIn) said.push(`No setting here names ${name}, so this map can't tell who calls it.`);
    said.push(...reads.map((map) => shared.lists.get(map)!));
    if (r.trouble !== undefined) said.push(r.kind === 'Pod' ? `It isn't ready: ${stop(r.trouble.words)}` : stop(r.trouble.words.replace(/^[a-z]/, (c) => c.toUpperCase())));
    return said.join(' ');
  }

  function putRunner(r: Runner): void {
    const { id, kind, name, pods, wants, trouble } = r;
    const [bad, soon] = [pods.filter((p) => p.state === 'stuck').length, pods.filter((p) => p.state === 'starting').length];
    const lost = services.find((s) => meantFor.get(s.name) === r);
    const isShort = trouble !== undefined && (bad > 0 || soon > 0 || (pods.length === 0 && kind !== 'CronJob'));
    const is: Is[] = [...(lost ? ['no Service finds it' as const] : []), ...(isShort || bad > 0 || soon > 0 ? ["a pod isn't ready" as const] : [])];
    const more = moreOf(r);
    put({ id, kind, name, ...(more !== undefined && { more }), ...(is.length > 0 && { is }), pods, ...(wants !== undefined && { wants }), ...(answersNames(r) && { dns: true }), says: sayRunner(r) });
    if (lost !== undefined) note(id, 'no Service finds it', `no Service finds ${name}`);
    if (bad > 0) note(id, "a pod isn't ready", `${bad === 1 ? 'a pod' : many(bad, 'pod')} of ${name} ${bad === 1 ? "isn't" : "aren't"} ready`);
    else if (soon > 0) note(id, "a pod isn't ready", soon === 1 ? `a pod of ${name} is on its way` : `${String(soon)} pods of ${name} are on their way`, false);
    else if (isShort) note(id, "a pod isn't ready", `${name} has no pods`, trouble.state === 'stuck' || trouble.state === 'failed');
  }

  /* ---------------------------------------------------------------- all of it */

  function putService(s: Service): void {
    const isGoingNowhere = s.runners.length > 0 && live && s.ports.some((p) => isString(p.target));
    const is: Is[] = isLost(s) ? ['finds no pods'] : isGoingNowhere ? ["a port isn't there"] : [];
    const away = s.externalName === '' ? undefined : isElsewhere(s.externalName) === undefined ? 'outside' as const : 'namespace' as const;
    put({ id: s.id, kind: 'Service', name: s.name, says: sayService(s), ...(is.length > 0 && { is }), ports: showPorts(s.ports), ...(isLost(s) && { lost: lostOf(s) }), ...(isDns(s) && { dns: true }), ...(away !== undefined && { away, more: s.externalName }) });
    // In files it can be that who it is for is somewhere else.
    if (isLost(s)) note(s.id, 'finds no pods', `the Service ${s.name} finds no pods`, live || meantFor.has(s.name));
    if (isGoingNowhere) note(s.id, "a port isn't there", `the Service ${s.name} hands requests to a port that isn't there`);
    for (const r of s.runners) lines.push({ from: s.id, to: r.id, how: 'serves', says: sayService(s) });
  }

  comingIn();
  for (const s of services) putService(s);
  const shared = withoutGuesses(world, settingsBy, runners.flatMap(callsOf), sayWhere), calls = shared.calls.map(({ line }) => line);
  lines.push(...calls);
  for (const map of shared.lists.keys()) note(`ConfigMap/${map}`, 'shares a list of addresses', `the list in ${map} doesn't say who calls whom`, false);
  for (const r of runners) putRunner(r);
  for (const { from, to, is, label, says } of [...lines.filter((l) => l.how === 'route'), ...calls]) {
    if (things.has(to)) {
      const [a, b] = [from.split('/')[1]!, to.split('/')[1]!];
      const { away, more = '' } = things.get(to)!;
      if (is === 'a rule blocks it') note(`${from}>${to}`, is, `${a} can't reach ${away === undefined || away === 'node' || more === '' ? b : more.startsWith('in ') ? `${things.get(to)!.name} ${more}` : more}`);
      // When it's a port of the pods that isn't there, that is said about the Service.
      const gone = is === "a port isn't there" && !/^(Ingress|HTTPRoute)\//.test(from) ? (label ?? '').match(/\d+/g)?.filter((n) => !serviceBy.get(b)!.ports.some((p) => String(p.port) === n)) ?? [] : [];
      if (gone.length > 0) note(`${from}>${to}`, is!, `${a} calls ${sayPorts(gone)} of ${b}, and ${gone.length === 1 ? "that isn't" : "those aren't"} there`);
      continue;
    }
    const [kind, name] = [to.slice(0, to.indexOf('/')), to.slice(to.indexOf('/') + 1)];
    const [service, space] = name.split('.');
    if (kind === 'Host') {
      put(world.nodes.has(name) ? { id: to, kind, name, away: 'node', more: 'a node of this cluster', says: `${name} is the address of a node of this cluster.` } : { id: to, kind, name, away: 'outside', says: `${name} is outside the cluster.` });
      if (is === 'a rule blocks it') note(`${from}>${to}`, is, `${from.split('/')[1]!} can't reach ${name}`);
    } else if (space !== undefined) {
      put({ id: to, kind, name: service!, more: `in ${space}`, away: 'namespace', says: `The Service ${service!} is in the namespace ${space}.` });
      if (is === 'a rule blocks it') note(`${from}>${to}`, is, `${from.split('/')[1]!} can't reach ${service!} in ${space}`);
    } else {
      put({ id: to, kind, name, ...(is !== undefined && { is: [is], gone: true }), says: is === undefined ? `Something here names the Service ${name}.` : `Something here names the Service ${name}, and there is none by that name${live ? '' : ' in here'}.` });
      if (is !== undefined && !/^(Ingress|HTTPRoute)\//.test(from)) note(`${from}>${to}`, is, `${from.split('/')[1]!} calls ${name}, and that isn't there`, live);
    }
    void says;
  }
  for (const r of runners) lines.push(...usesLines(r));
  putUsed();
  putRules();
  const grid = !live || read.includes('NetworkPolicy') ? accessOf(world, needs) : undefined;
  const placed = live && where.placement !== undefined ? placementOf(world, where.placement.asked) : undefined;
  notes.push(...grid?.notes ?? [], ...placed?.notes ?? []);

  const all = [...things.values()].map((t) => { const made = world.madeBy(t.id); return made === undefined ? t : { ...t, made }; });
  return { namespace, live, count: world.count, things: all, lines, notes: [...notes.filter((n) => n.bad), ...notes.filter((n) => !n.bad)], ...(grid && { access: grid.access }), ...(placed && { placement: placed.placement }) };
}
