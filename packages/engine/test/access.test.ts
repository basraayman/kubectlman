import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import type { Access, Cell, End } from '../src/map/access.js';
import { mapOf, type MapAnswer } from '../src/map/map.js';
import { NOW, cronJob, deployment, from, ingress, letsIn, plain, podSpec, podsOf, policy, service, shop, space, workload, written, type Json } from './shop.js';

const NAME = 'kubernetes.io/metadata.name';
const like = (labels: Json): Json => ({ podSelector: { matchLabels: labels } });
const namespace = (name: string, labels: Json = {}): Json => ({ apiVersion: 'v1', kind: 'Namespace', metadata: { name, labels: { [NAME]: name, ...labels } } });

const map = (objects: Json[], more: Partial<Parameters<typeof mapOf>[1]> = {}): MapAnswer => mapOf(objects, { namespace: 'shop', live: true, now: NOW, read: ['Service', 'Pod', 'NetworkPolicy'], ...more });
const access = (objects: Json[], more = {}): Access => map(objects, more).access!;
/** One that runs, with a Service in front of it. */
const up = (name: string, made: Parameters<typeof deployment>[1] = {}): Json[] => { const d = deployment(name, { port: 8080, ...made }); return [d, ...podsOf(d, ['worker-1']), service(name, 80, 8080)]; };
const cell = (a: Access, who: string, whom: string): Cell | null => a.cells[a.from.findIndex((e) => e.name === who)]![a.to.findIndex((e) => e.name === whom)]!;
/** Everything that isn't shut, as `web>cart needed 8080`. */
const open = (a: Access): string[] => a.from.flatMap((f, i) => a.to.flatMap((t, j) => { const c = a.cells[i]![j]; return c && c.is !== 'shut' ? [`${f.name}>${t.name} ${c.is} ${c.over.join(', ')}`] : []; }));
/** What is open and nothing seems to need. */
const odd = (m: MapAnswer) => m.notes.filter((n) => n.is === 'open for nothing');

describe('who may get to whom', () => {
  const a = access(shop);

  it('has a row for everybody who could call, and a column for everybody who could be called', () => {
    expect(a.from.map((e) => [e.id, e.name])).toEqual([
      ['Outside', 'outside'], ['Space/ingress-nginx', 'ingress-nginx'], ['Space/monitoring', 'monitoring'],
      ['Deployment/web', 'web'], ['Deployment/checkout', 'checkout'], ['Deployment/cart', 'cart'], ['Deployment/search', 'search'], ['Deployment/redis', 'redis'],
      ['StatefulSet/postgres', 'postgres'], ['Deployment/egress-proxy', 'egress-proxy'], ['CronJob/report', 'report'],
    ]);
    // Nobody can call what doesn't listen.
    expect(a.to.map((e) => e.name)).toEqual(['web', 'checkout', 'cart', 'search', 'redis', 'postgres', 'egress-proxy', 'outside']);
  });

  it('says what is allowed, on which port, and whether something needs it', () => {
    expect(open(a)).toEqual([
      'ingress-nginx>web needed TCP 8080', 'ingress-nginx>checkout needed TCP 8080',
      ...['web', 'checkout', 'cart', 'search', 'redis', 'postgres', 'egress-proxy'].map((to) => `monitoring>${to} needed TCP 9090`),
      'web>cart needed TCP 8080', 'web>search needed TCP 8080', 'web>redis open TCP 6379', 'checkout>postgres needed TCP 5432', 'checkout>egress-proxy needed TCP 3128',
      'cart>redis needed TCP 6379', 'cart>postgres blocked TCP 5432', 'egress-proxy>outside needed TCP 443', 'report>postgres needed TCP 5432',
    ]);
    // There is nothing to say about somebody and itself, or about two that are both somewhere else.
    expect([cell(a, 'cart', 'cart'), cell(a, 'monitoring', 'outside'), cell(a, 'outside', 'outside')]).toEqual([null, null, null]);
  });

  it('says it in a sentence, with the setting that needs it and the rule that decides', () => {
    expect([['cart', 'redis'], ['cart', 'postgres'], ['web', 'redis'], ['monitoring', 'web'], ['redis', 'cart'], ['outside', 'web'], ['egress-proxy', 'outside']].map(([f, t]) => cell(a, f!, t!)!.says)).toEqual([
      'cart is set up to call redis, on TCP port 6379: REDIS_URL in its settings names it. The rule redis-in allows it.',
      'cart needs postgres, on TCP port 5432: DB_HOST in its settings names it. But the rule postgres-in only lets checkout, report and postgres in.',
      'web may get to redis, on TCP port 6379, but nothing in its settings names it. The rule redis-in allows it.',
      'The namespace monitoring may get to web, on TCP port 9090. The rule metrics allows it.',
      "redis can't get to cart, and nothing in its settings names it.",
      'Nobody outside gets straight to web. What comes in for shop.example.com/ goes by way of the Ingress shop.',
      'egress-proxy goes outside, to api.payments.example on TCP port 443: UPSTREAM in its settings names it. The rule proxy-to-outside allows it.',
    ]);
  });

  it('says nothing about the port for names, except for who listens on it', () => {
    const names = [{ port: 53, protocol: 'UDP' }, { port: 53, protocol: 'TCP' }], dns = deployment('dns', { ports: [{ containerPort: 53, protocol: 'UDP' }] });
    const m = map([...up('web', { env: { API: 'http://api' } }), ...up('api'), dns, ...podsOf(dns, ['n']), policy('only-names', undefined, { policyTypes: ['Egress'], egress: [{ ports: names }] }), policy('web-out', 'web', { policyTypes: ['Egress'], egress: [{ to: from('api'), ports: [{ port: 8080 }] }] })]);
    const a = m.access!, row = (who: string): string[] => open(a).filter((o) => o.startsWith(`${who}>`));
    expect(row('web')).toEqual(['web>api needed TCP 8080', 'web>dns open UDP 53, TCP 53', 'web>outside open UDP 53, TCP 53']);
    expect(row('api')).toEqual(['api>dns open UDP 53, TCP 53', 'api>outside open UDP 53, TCP 53']);
    expect(cell(a, 'api', 'web')).toMatchObject({ is: 'shut', says: "api can't get to web, and nothing in its settings names it." });
    expect(a.from.find((e) => e.name === 'web')!.says).toBe('web may get to api on TCP port 8080, and to dns on UDP port 53 and TCP port 53. It may go outside on UDP port 53 and TCP port 53.');
    // A container doesn't have to say which ports it has, and a rule for it can.
    const quiet = [...up('web'), ...up('dns'), policy('dns-in', 'dns', { policyTypes: ['Ingress'], ingress: [{ from: from('web'), ports: names }] })];
    expect(cell(access(quiet), 'web', 'dns')).toMatchObject({ is: 'open', over: ['UDP 53', 'TCP 53'] });
  });

  it('has a sentence for a row and one for a column', () => {
    const says = (list: Access['from'], name: string): string => list.find((e) => e.name === name)!.says;
    expect(['web', 'cart', 'search', 'outside', 'monitoring', 'egress-proxy'].map((name) => says(a.from, name))).toEqual([
      'web may get to cart and search on TCP port 8080, and to redis on 6379.',
      "cart may get to redis on TCP port 6379. It needs postgres too, but can't get there.",
      'search may get to nothing here.',
      'Nobody outside gets straight to anything here. What comes in goes by way of the Ingress shop.',
      'The namespace monitoring may get to web, checkout, cart, search, redis, postgres and egress-proxy on TCP port 9090.',
      'egress-proxy may get to nothing here. It may go outside on TCP port 443.',
    ]);
    expect(['cart', 'redis', 'postgres', 'outside'].map((name) => says(a.to, name))).toEqual([
      // Who is in here comes first, and then who is somewhere else.
      'web may get to cart on TCP port 8080, and the namespace monitoring on 9090.',
      'web and cart may get to redis on TCP port 6379, and the namespace monitoring on 9090.',
      "checkout and report may get to postgres on TCP port 5432, and the namespace monitoring on 9090. cart can't, but needs to.",
      'egress-proxy may go outside on TCP port 443.',
    ]);
    // Of who is in here, the most of them come first.
    const lets = (who: string[], port: number): Json => ({ from: from(...who), ports: [{ port }] });
    expect(says(access([...['a', 'b', 'c', 'db'].flatMap((name) => up(name)), policy('db-in', 'db', { ingress: [lets(['a'], 1), lets(['b', 'c'], 2)] })]).to, 'db')).toBe('b and c may get to db on TCP port 2, and a on 1.');
  });

  it('points at what is open for nothing, when a rule was made for it', () => {
    const m = map(shop);
    expect(odd(m)).toEqual([{ id: 'Deployment/web>Deployment/redis', is: 'open for nothing', words: 'web may reach redis, and nothing seems to need that', bad: false }]);
    expect(cell(m.access!, 'web', 'redis')!.notes).toEqual(['Deployment/web>Deployment/redis']);
    expect(cell(m.access!, 'cart', 'postgres')!.notes).toEqual(['Deployment/cart>Service/postgres']);
    // Who has a Secret can have the address in there, and nobody reads those.
    const secret = map([...up('api', { secrets: { DB_URL: ['login', 'url'] } }), ...up('db'), letsIn('db-in', 'db', from('api'), 8080)]);
    expect(odd(secret)).toEqual([]);
    expect(cell(secret.access!, 'api', 'db')!.says).toBe('api may get to db, on TCP port 8080, but nothing in its settings names it. It can be in the Secret login, and this map reads no Secrets. The rule db-in allows it.');
  });
});

describe('open for nothing', () => {
  const oddIn = (objects: Json[]): string[] => odd(map(objects)).map((n) => n.id);
  const both = [...up('api'), ...up('db')];

  it('is only about a rule that was made for these two', () => {
    expect(oddIn([...both, letsIn('db-in', 'db', from('api'), 8080)])).toEqual(['Deployment/api>Deployment/db']);
    // For everybody here, or to everything here.
    expect(oddIn([...both, letsIn('db-in', 'db', [{ podSelector: {} }], 8080)])).toEqual([]);
    expect(oddIn([...both, letsIn('all-in', undefined, from('api'), 8080)])).toEqual([]);
    // By a label that several have.
    expect(oddIn([...['a', 'b', 'c'].flatMap((name) => up(name, { labels: { app: name, team: 'pay' } })), letsIn('c-in', 'c', [like({ team: 'pay' })], 8080)])).toEqual([]);
  });

  it('is not about a rule that names somebody else, or something else', () => {
    expect(oddIn([...both, letsIn('db-in', 'db', [{ ...space('other'), ...like({ app: 'api' }) }, { podSelector: {} }], 8080)])).toEqual([]);
    expect(oddIn([...both, ...up('web'), letsIn('db-in', 'db', [{ podSelector: {} }], 8080), letsIn('web-in', 'web', from('api'), 8080)])).toEqual(['Deployment/api>Deployment/web']);
    // What a Secret is for that its image comes with is known, and that isn't an address.
    expect(oddIn([...up('api', { pod: { imagePullSecrets: [{ name: 'registry' }] } }), ...up('db'), letsIn('db-in', 'db', from('api'), 8080)])).toEqual(['Deployment/api>Deployment/db']);
    // This one lets itself in, and that has nothing to do with going outside.
    expect(oddIn([...up('db'), policy('db', 'db', { policyTypes: ['Ingress', 'Egress'], ingress: [{ from: from('db') }], egress: [{ to: [{ ipBlock: { cidr: '0.0.0.0/0' } }] }] })])).toEqual([]);
  });
});

describe('which port', () => {
  it('can be a range, or any of one protocol', () => {
    const a = access([...up('api'), ...up('db'), policy('db-in', 'db', { ingress: [{ from: [{ podSelector: {} }], ports: [{ protocol: 'TCP', port: 8000, endPort: 8100 }, { protocol: 'UDP' }] }] })]);
    expect(cell(a, 'api', 'db')).toMatchObject({ is: 'open', over: ['TCP 8000 to 8100', 'any UDP port'], says: 'api may get to db, on TCP ports 8000 to 8100 and any UDP port, but nothing in its settings names it. The rule db-in allows it.' });
  });

  it('counts for each by itself, and what is said is about the one that is shut', () => {
    const ports = [5432, 9999].map((port) => ({ port, targetPort: port }));
    const a = access([...up('api', { env: { DB: 'http://db:5432', STATS: 'http://db:9999' } }), deployment('db', { port: 5432 }), service('db', 0, 0, { ports }), letsIn('db-in', 'db', from('api'), 5432)]);
    expect(cell(a, 'api', 'db')).toMatchObject({ is: 'blocked', over: ['TCP 9999'], says: 'api needs db over HTTP, on port 9999: STATS in its settings names it. But the rule db-in only lets it through on TCP port 5432.' });
    expect(cell(a, 'api', 'db')!.fix).toMatchObject([{ where: 'db-in, under ingress' }]);
  });

  it('can be one that no pod has by that name, and then who calls it still needs to get there', () => {
    const says = cell(access([...up('a', { env: { B_URL: 'http://b' } }), ...up('b').slice(0, 2), service('b', 80, 'web')]), 'a', 'b')!;
    expect(says).toMatchObject({ is: 'needed', says: "a is set up to call b over HTTP, on port 80: B_URL in its settings names it. But nobody answers. The Service b hands requests on port 80 to a port called web, and its pod doesn't have one by that name." });
  });

  it('is one of the pod when the Service has no address of its own, or one that the Service does not have', () => {
    const headless = (port: number): Cell | null => cell(access([...up('api', { env: { DB: 'db:5432' } }), deployment('db', { port: 5432 }), service('db', 0, 0, { clusterIP: 'None', ports: [] }), letsIn('db-in', 'db', from('api'), port)]), 'api', 'db');
    expect(headless(5432)).toMatchObject({ is: 'needed', over: ['TCP 5432'] });
    expect(headless(5433)).toMatchObject({ is: 'blocked', over: ['TCP 5432'] });
    expect(cell(access([...up('api', { env: { DB: 'http://db:9999' } }), ...up('db')]), 'api', 'db')).toMatchObject({ is: 'needed', over: ['any port'], says: 'api is set up to call db over HTTP, on port 9999: DB in its settings names it. But the Service db only has port 80.' });
  });

  it('is nothing to name a rule for when that one is for everything here', () => {
    const a = access([...up('api', { env: { DB: 'http://db' } }), ...up('db'), policy('here', undefined, { ingress: [{ from: [{ podSelector: {} }] }] })]);
    expect(cell(a, 'api', 'db')!.says).toBe('api is set up to call db over HTTP, on port 80: DB in its settings names it.');
  });
});

describe('who has a column', () => {
  it('is what has a port, a Service, or somebody that calls it', () => {
    const a = access([deployment('open', { port: 80 }), deployment('served'), service('served', 80), deployment('meant'), service('meant', 80, 80, { selector: { app: 'other' } }), deployment('caller', { env: { URL: 'http://meant' } })]);
    expect(a.to.map((e) => e.name)).toEqual(['open', 'served', 'meant', 'outside']);
  });

  it('has a sentence that knows a rule for who goes out from one for who comes in', () => {
    const a = access([...up('api'), policy('api-out', 'api', { policyTypes: ['Egress'] })]);
    expect(a.to[0]!.says).toBe('No rule says who may get to api, so everything in the cluster may.');
  });
});

describe('what would let it in', () => {
  const fixOf = (objects: Json[], who: string, whom: string): Cell['fix'] => cell(access(objects), who, whom)!.fix;
  const block = policy('nobody', undefined, { policyTypes: ['Ingress'] });

  it('is one more in the list of the rule that keeps it out', () => {
    expect(fixOf(shop, 'cart', 'postgres')).toEqual([{ rule: 'NetworkPolicy/postgres-in', where: 'postgres-in, under ingress › from', yaml: '- podSelector:\n    matchLabels:\n      app: cart' }]);
  });

  it('is an entry of its own when that rule is about another port', () => {
    const [fix] = fixOf([...up('api', { env: { DB: 'http://db' } }), ...up('db'), letsIn('db-in', 'db', from('other'), 9000)], 'api', 'db')!;
    expect(fix).toMatchObject({ rule: 'NetworkPolicy/db-in', where: 'db-in, under ingress' });
    expect(parse(fix!.yaml)).toEqual([{ from: [{ podSelector: { matchLabels: { app: 'api' } } }], ports: [{ port: 8080 }] }]);
  });

  it('is a rule of its own when only one for everything is in the way', () => {
    const objects = [...up('api', { env: { DB: 'http://db' } }), ...up('db'), block];
    const [fix, ...more] = fixOf(objects, 'api', 'db')!;
    expect(more).toEqual([]);
    expect(fix!.rule).toBeUndefined();
    expect([fix!.where, fix!.name]).toEqual(['a new NetworkPolicy', 'db-from-api']);
    expect(parse(fix!.yaml)).toEqual({
      apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'db-from-api', namespace: 'shop' },
      spec: { podSelector: { matchLabels: { app: 'db' } }, policyTypes: ['Ingress'], ingress: [{ from: [{ podSelector: { matchLabels: { app: 'api' } } }], ports: [{ port: 8080 }] }] },
    });
    // Whoever applies it never replaces another one by that name.
    expect(fixOf([...objects, letsIn('db-from-api', 'api', from('db'), 1)], 'api', 'db')![0]!.name).toBe('db-from-api-2');
  });

  it('takes two when it may not leave and may not get in either, and really works', () => {
    const objects = [...up('api', { env: { DB: 'http://db' } }), ...up('db'), policy('nobody', undefined, { policyTypes: ['Ingress', 'Egress'] })];
    const fixes = fixOf(objects, 'api', 'db')!;
    expect(fixes.map((f) => f.name)).toEqual(['api-to-db', 'db-from-api']);
    expect(cell(access([...objects, ...fixes.map((f) => parse(f.yaml) as Json)]), 'api', 'db')).toMatchObject({ is: 'needed', over: ['TCP 8080'] });
  });

  it('goes by the port of the pods, and in another namespace nobody here knows which one that is', () => {
    const out = (ports: Json[]): Json => policy('api-out', 'api', { policyTypes: ['Egress'], egress: [{ to: [space('platform')], ports }] }), api = up('api', { env: { AUTH: 'http://auth.platform.svc:80' } });
    const m = map([...api, out([{ port: 8080 }])]), says = 'api is set up to call auth in the namespace platform over HTTP, on port 80: AUTH in its settings names it.', when = ' The rule api-out allows it, if its pods listen on TCP port 8080.';
    expect(cell(m.access!, 'api', 'platform')).toEqual({ is: 'needed', over: ['TCP 8080'], says: `${says} Whether platform lets it in isn't on this map.${when}`, notes: ['Deployment/api>Service/auth.platform'] });
    expect(m.lines.find((l) => l.how === 'call')).toMatchObject({ says: says + when });
    expect(m.lines.find((l) => l.how === 'call')!.is).toBeUndefined();
    // The one for names doesn't count, and is no reason to leave out the lines that are missing.
    const shut = [...api, out([{ port: 53, protocol: 'UDP' }])];
    expect(cell(access(shut), 'api', 'platform')).toMatchObject({ is: 'blocked', over: [], fix: [{ where: 'api-out, under egress' }] });
    expect(cell(access([...api, out([{ port: 53, protocol: 'UDP' }, { port: 8080 }])]), 'api', 'platform')).toEqual(cell(m.access!, 'api', 'platform'));
    // For a question for a name everybody knows the port.
    const asks = cell(access([...up('api', { env: { DNS: 'resolver.platform.svc:53' } }), out([{ port: 53, protocol: 'UDP' }, { port: 8080 }])]), 'api', 'platform')!;
    expect([asks.is, asks.says.split('. ').at(-1)]).toEqual(['needed', 'The rule api-out allows it.']);
  });

  it('has all the ports in it when several are shut, and is said once', () => {
    const ports = [{ name: 'a', port: 80, targetPort: 8080, protocol: 'TCP' }, { name: 'b', port: 443, targetPort: 8443, protocol: 'TCP' }, { name: 'c', port: 443, targetPort: 8443, protocol: 'UDP' }];
    const web = deployment('web'), objects = [web, ...podsOf(web, ['n']), service('web', 0, 0, { type: 'LoadBalancer', ports })];
    const shut = cell(access([...objects, block]), 'outside', 'web')!, says = (c: Cell): number => c.says.match(/load balancer/g)!.length;
    expect(shut).toMatchObject({ is: 'blocked', over: ['TCP 8080', 'TCP 8443', 'UDP 8443'] });
    expect(shut.fix!.map((f) => (parse(f.yaml) as { spec: Json }).spec.ingress)).toEqual([[{ from: [{ ipBlock: { cidr: '0.0.0.0/0' } }], ports: [{ port: 8080 }, { port: 8443 }, { protocol: 'UDP', port: 8443 }] }]]);
    const open = cell(access([...objects, block, ...shut.fix!.map((f) => parse(f.yaml) as Json)]), 'outside', 'web')!;
    expect(open).toMatchObject({ is: 'needed', over: shut.over });
    expect([says(shut), says(open), shut.notes, open.notes]).toEqual([1, 1, ['Door/Service/web>Service/web'], ['Door/Service/web>Service/web']]);
  });

  it('only has the ports that are shut, and goes in a list that is for all of those', () => {
    const calls = [...up('api', { env: { ONE: 'http://db', TWO: 'tcp://db:9000' } }), deployment('db'), service('db', 0, 0, { ports: [{ name: 'a', port: 80, targetPort: 8080 }, { name: 'b', port: 9000, targetPort: 9000 }] })];
    const portsOf = (rule: Json): unknown => (parse(fixOf([...calls, rule], 'api', 'db')![0]!.yaml) as Json[])[0]!.ports;
    // It gets in on one of the two.
    expect(portsOf(letsIn('db-in', 'db', from('api'), 8080))).toEqual([{ port: 9000 }]);
    // Another one gets in on one of the two, so that list isn't enough.
    expect(portsOf(letsIn('db-in', 'db', from('other'), 8080))).toEqual([{ port: 8080 }, { port: 9000 }]);
    const both = policy('db-in', 'db', { policyTypes: ['Ingress'], ingress: [{ from: from('other'), ports: [{ port: 8080 }, { port: 9000 }] }] });
    expect(fixOf([...calls, both], 'api', 'db')).toMatchObject([{ where: 'db-in, under ingress › from' }]);
  });

  it('is only for the way that is shut, and never in a rule about the other way', () => {
    const [fix, ...more] = fixOf([...up('api', { env: { DB: 'http://db' } }), ...up('db'), policy('stay', undefined, { policyTypes: ['Egress'] }), letsIn('api-in', 'api', from('db'), 8080)], 'api', 'db')!;
    expect(more).toEqual([]);
    expect(fix!.where).toBe('a new NetworkPolicy');
    expect(parse(fix!.yaml)).toMatchObject({ spec: { podSelector: { matchLabels: { app: 'api' } }, policyTypes: ['Egress'], egress: [{ to: [{ podSelector: { matchLabels: { app: 'db' } } }], ports: [{ port: 8080 }] }] } });
  });

  it('names no port when nobody knows which one it is on a pod', () => {
    const shut = policy('nobody', undefined, { policyTypes: ['Egress'] });
    const headless = [...up('api', { env: { DB_HOST: 'db' } }), deployment('db'), service('db', 0, 0, { clusterIP: 'None', ports: [] }), shut];
    expect(parse(fixOf(headless, 'api', 'db')![0]!.yaml)).toMatchObject({ spec: { egress: [{ to: [{ podSelector: { matchLabels: { app: 'db' } } }] }] } });
    for (const fixes of [fixOf(headless, 'api', 'db')!, fixOf([...up('api', { env: { AUTH: 'http://auth.platform.svc:9000' } }), shut], 'api', 'platform')!]) expect(fixes.map((f) => f.yaml).join()).not.toContain('port');
  });

  it('names the protocol when it is another one, and the namespace when there is one', () => {
    const dns = [...up('api', { env: { DNS_HOST: 'dns' } }), deployment('dns'), service('dns', 53, 5353, { ports: [{ port: 53, targetPort: 5353, protocol: 'UDP' }] }), block];
    const read = (objects: Json[], more = {}): Json => parse(cell(access(objects, more), 'api', 'dns')!.fix![0]!.yaml) as Json;
    expect(read(dns)).toMatchObject({ metadata: { namespace: 'shop' }, spec: { ingress: [{ ports: [{ protocol: 'UDP', port: 5353 }] }] } });
    // A file doesn't have to say it, and then this doesn't either.
    const written = dns.map((o) => ({ ...o, metadata: { ...o.metadata as Json, namespace: undefined } }));
    expect(read(written, { namespace: '', live: false }).metadata).toEqual({ name: 'dns-from-api' });
  });

  it('picks pods by the labels that stay the same', () => {
    const added = { 'controller-uid': 'x', 'batch.kubernetes.io/controller-uid': 'x', 'job-name': 'migrate' };
    const env = { DB: 'http://db' }, shaped = (labels: Json, asked: Json): Json => ({ selector: { matchLabels: asked }, template: { metadata: { labels }, spec: podSpec('x', { env }) } });
    const picks = (who: Json, name: string): unknown => (parse(fixOf([who, ...up('db'), block], name, 'db')![0]!.yaml) as { spec: { ingress: { from: { podSelector: { matchLabels: Json } }[] }[] } }).spec.ingress[0]!.from[0]!.podSelector.matchLabels;
    expect(picks(workload('Deployment', 'api', { spec: shaped({ app: 'api', version: '3' }, { app: 'api' }) }), 'api')).toEqual({ app: 'api' });
    expect(picks(workload('Job', 'migrate', { spec: shaped({ ...added, app: 'migrate' }, { 'batch.kubernetes.io/controller-uid': 'x' }) }), 'migrate')).toEqual({ app: 'migrate' });
    expect(picks(cronJob('report', '@daily', { env }), 'report')).toEqual({ app: 'report' });
  });

  it('is nothing for pods without a label to pick them by', () => {
    const nameless = [deployment('api', { env: { DB: 'http://db' }, labels: {} }), ...up('db')];
    expect(fixOf([...nameless, block], 'api', 'db')).toBeUndefined();
    expect(fixOf([...nameless, policy('stay', undefined, { policyTypes: ['Egress'] })], 'api', 'db')).toBeUndefined();
  });

  it('is every address for who comes from outside', () => {
    expect(fixOf([deployment('web', { port: 8080 }), service('web', 443, 8080, { type: 'LoadBalancer' }), letsIn('web-in', 'web', from('api'), 8080)], 'outside', 'web')).toEqual([{ rule: 'NetworkPolicy/web-in', where: 'web-in, under ingress › from', yaml: '- ipBlock:\n    cidr: 0.0.0.0/0' }]);
  });
});

describe('in a list that several read', () => {
  const urls = (...apps: string[]): Json => plain('ConfigMap', 'urls', { data: Object.fromEntries(apps.map((app) => [`${app.toUpperCase()}_URL`, `http://${app}`])) });
  const readers = (...apps: string[]): Json[] => apps.flatMap((app) => up(app, { from: ['urls'] }));

  it('is not what each of them needs', () => {
    const a = access([...readers('a', 'b'), ...up('pg'), urls('pg'), letsIn('pg-in', 'pg', from('a'), 8080)]);
    expect(cell(a, 'a', 'pg')).toMatchObject({ is: 'needed' });
    expect(cell(a, 'b', 'pg')).toEqual({ is: 'shut', over: [], says: "b can't get to pg, and may not need to: PG_URL in the ConfigMap urls names it, but 2 read that." });
    expect(cell(access([...readers('a', 'b', 'c'), urls('a', 'b', 'c')]), 'a', 'b')).toEqual({
      is: 'open', over: ['any port'], says: 'a may get to b on any port, because no rule is about that. It may not need to: B_URL in the ConfigMap urls names it, but 3 read that.',
    });
  });

  it('keeps those who read it apart from the others when there are many', () => {
    const [some, others] = [['a', 'b', 'c', 'd'], Array.from({ length: 16 }, (_, i) => `job-${i}`)], a = access([...readers(...some), ...others.map((name) => deployment(name)), urls(...some)]);
    expect(a.from.map((e) => e.name)).toEqual(['outside', 'other namespaces', 'a, b, c and d', 'job-0, job-1, job-2 and 13 more']);
    expect(['a, b, c and d', 'job-0, job-1, job-2 and 13 more'].map((who) => a.cells[a.from.findIndex((e) => e.name === who)]!.find((c) => c !== null)!.says)).toEqual([
      expect.stringMatching(/^a, b, c and d may get to .* They may not need to: /), expect.stringMatching(/ Nothing in their settings names it\.$/),
    ]);
  });

  it('is needed when a rule was made for it', () => {
    const m = map([...readers('a', 'b', 'c'), urls('a', 'b', 'c'), letsIn('b-in', 'b', from('a'), 8080)]);
    expect(cell(m.access!, 'a', 'b')).toMatchObject({ is: 'needed', over: ['TCP 8080'], says: 'a is set up to call b over HTTP, on port 80: B_URL in the ConfigMap urls names it. The rule b-in allows it.' });
    expect(cell(m.access!, 'c', 'b')).toMatchObject({ is: 'shut' });
    expect(m.lines.filter((l) => l.how === 'call').map((l) => `${l.from} ${l.to}`)).toEqual(['Deployment/a Service/b']);
  });
});

describe('without a rule', () => {
  it('everything here may get to everything, and so may the rest of the cluster', () => {
    const a = access([...up('api', { env: { DB: 'http://db' } }), ...up('db')]);
    expect(open(a)).toEqual(['other namespaces>api open any port', 'other namespaces>db open any port', 'api>db needed TCP 8080', 'api>outside open any port', 'db>api open any port', 'db>outside open any port']);
    expect([['db', 'api'], ['other namespaces', 'db'], ['outside', 'db'], ['api', 'outside']].map(([f, t]) => cell(a, f!, t!)!.says)).toEqual([
      'db may get to api on any port, because no rule is about that. Nothing in its settings names it.',
      'Pods in other namespaces may get to db on any port, because no rule is about that.',
      "Nobody outside gets straight to db. No rule is against it, but it has no address there.",
      'api may go outside on any port, because no rule is about that. Nothing in its settings names anything there.',
    ]);
    expect(a.to.map((e) => e.says)).toEqual(['No rule says who may get to api, so everything in the cluster may.', 'No rule says who may get to db, so everything in the cluster may.', 'api and db may go outside on any port.']);
  });

  it('that stands out, once for each that anybody may get to', () => {
    const m = map([...up('api'), ...up('db'), ...up('web'), letsIn('db-in', 'db', from('web'), 8080), policy('web-out', 'web', { policyTypes: ['Egress'] })]);
    expect(m.notes.filter((n) => n.is === 'no rule guards it')).toEqual(['api', 'web'].map((name) => ({ id: `Deployment/${name}`, is: 'no rule guards it', words: `no rule guards ${name}`, bad: false })));
    expect(m.access!.to.map((e) => e.notes)).toEqual([['Deployment/api'], undefined, ['Deployment/web'], undefined]);
    expect(map(shop).notes.filter((n) => n.is === 'no rule guards it')).toEqual([]);
  });

  it('for one of them, that one is open to the others in the cluster', () => {
    const a = access([...up('api'), ...up('db'), letsIn('db-in', 'db', from('api'), 8080)]);
    expect(open(a)).toEqual(['other namespaces>api open any port', 'api>db open TCP 8080', 'api>outside open any port', 'db>api open any port', 'db>outside open any port']);
  });
});

describe('somebody somewhere else', () => {
  it('is who a rule names: a namespace, some of its pods, or namespaces with a label', () => {
    const peers = [space('monitoring'), { ...space('monitoring'), podSelector: { matchLabels: { app: 'prometheus' } } }, { namespaceSelector: { matchLabels: { team: 'pay' } } }, { namespaceSelector: {}, podSelector: { matchExpressions: [{ key: 'scrapes', operator: 'Exists' }] } }];
    const a = access([{ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'monitoring', labels: { 'kubernetes.io/metadata.name': 'monitoring' } } }, ...up('api'), ...peers.map((peer, i) => letsIn(`in-${i}`, 'api', [peer], 9000 + i))]);
    expect(a.from.slice(0, -1).map((e) => [e.name, e.more])).toEqual([['outside', undefined], ['monitoring', undefined], ['monitoring', 'app=prometheus'], ['any namespace', 'scrapes'], ['namespaces with team=pay', undefined]]);
    // One of those pods is also one of that namespace.
    expect(a.cells.slice(1, -1).map(([c]) => c!.over)).toEqual([['TCP 9000'], ['TCP 9000', 'TCP 9001'], ['TCP 9003'], ['TCP 9002']]);
    expect(a.cells[2]![0]!.says).toBe('Pods with app=prometheus in the namespace monitoring may get to api, on TCP ports 9000 and 9001. The rules in-0 and in-1 allow it.');
    expect(cell(a, 'namespaces with team=pay', 'api')!.says).toBe('Pods in namespaces with team=pay may get to api, on TCP port 9002. The rule in-2 allows it.');
    const shut = access([...up('api'), ...up('db'), policy('nobody', undefined, { policyTypes: ['Ingress'] }), letsIn('api-in', 'api', [peers[2]!], 8080)]);
    expect(cell(shut, 'namespaces with team=pay', 'db')!.says).toBe("Pods in namespaces with team=pay can't get to db: no rule lets them in.");
  });

  it('is called a namespace in a sentence, because it can have any name', () => {
    const guests = ['web', 'cart', 'a', 'b', 'c', 'd', 'e', 'f'], says = (list: Access['from'], name: string): string => list.find((e) => e.name === name)!.says;
    const to = (who: string[]): Access => access([...guests.flatMap((name) => up(name)), ...up('api', { env: { AUTH_URL: 'http://auth.default.svc' } }), policy('nobody', undefined, { policyTypes: ['Ingress'] }), letsIn('api-in', 'api', [...from(...who), space('default'), space('ops')], 8080)]);
    const a = to(['web', 'cart']);
    expect(says(a.to, 'api')).toBe('web, cart and the namespaces default and ops may get to api on TCP port 8080.');
    expect(says(to([]).to, 'api')).toBe('The namespaces default and ops may get to api on TCP port 8080.');
    // With many of them it's still clear which ones are namespaces.
    expect(says(to(guests).to, 'api')).toBe('web, cart, a, b, c, d and 2 more, and the namespaces default and ops may get to api on TCP port 8080.');
    expect(says(a.from, 'default')).toBe('The namespace default may get to api on TCP port 8080.');
    expect([cell(a, 'default', 'web')!.says, cell(a, 'web', 'default')!.says]).toEqual([
      "The namespace default can't get to web: no rule lets it in.", 'web may get to the namespace default on any port, because no rule is about that. Nothing in its settings names it.',
    ]);
    expect(says(a.from, 'web')).toBe('web may get to api on TCP port 8080, and to the namespace default on any port. It may go outside on any port.');
  });

  it('is each of the namespaces a rule names, and never this one', () => {
    const named: Json = { namespaceSelector: { matchExpressions: [{ key: NAME, operator: 'In', values: ['shop', 'ops', 'web'] }] } };
    const m = map([namespace('ops', { team: 'pay' }), namespace('web'), ...up('api'), ...up('db'), letsIn('api-in', 'api', [named], 9000), letsIn('more', 'api', [{ namespaceSelector: { matchLabels: { team: 'pay' } } }, space('shop')], 9001)]);
    const a = m.access!;
    expect(a.from.map((e) => e.name)).toEqual(['outside', 'ops', 'web', 'namespaces with team=pay', 'all the others', 'api', 'db']);
    // What there is to know about those counts as well: ops has that label, and web doesn't.
    expect(['ops', 'web', 'namespaces with team=pay', 'all the others'].map((name) => cell(a, name, 'api')!.over)).toEqual([['TCP 9000', 'TCP 9001'], ['TCP 9000'], ['TCP 9001'], []]);
    expect(cell(a, 'all the others', 'db')).toMatchObject({ is: 'open' });
    expect(m.lines.find((l) => l.from === 'NetworkPolicy/api-in')!.says).toBe('The rule api-in only lets the namespaces shop, ops and web in to api, on TCP port 9000.');
  });

  it('is not called by its name when there is more to it', () => {
    const peers = [{ matchLabels: { [NAME]: 'ops', team: 'pay' } }, { matchExpressions: [{ key: NAME, operator: 'NotIn', values: ['ops'] }] }];
    expect(peers.map((namespaceSelector) => access([...up('api'), letsIn('api-in', 'api', [{ namespaceSelector }], 9000)]).from[1]!.name)).toEqual([`namespaces with ${NAME}=ops and team=pay`, `namespaces with ${NAME} not in (ops)`]);
  });

  it('is some of the pods there, by more than one label', () => {
    const peer = { namespaceSelector: { matchLabels: { team: 'pay' }, matchExpressions: [{ key: 'env', operator: 'In', values: ['live', 'test'] }] }, podSelector: { matchLabels: { app: 'x' } } };
    const a = access([...up('api'), letsIn('api-in', 'api', [peer], 9000)]);
    expect(a.from[1]).toMatchObject({ name: 'namespaces with team=pay and env in (live, test)', more: 'app=x' });
    expect(a.cells[1]![0]).toMatchObject({ is: 'needed', over: ['TCP 9000'] });
  });

  it('is everybody when a rule lets everybody in', () => {
    const a = access([...up('api'), letsIn('open', 'api', [{ namespaceSelector: {} }], 8080)]);
    expect(open(a)).toEqual(['other namespaces>api needed TCP 8080', 'api>outside open any port']);
  });

  it('is only said to need it when a rule was made for a namespace', () => {
    const ports = [{ port: 8080 }], made = (...ingress: Json[]): Access => access([...up('api'), policy('open', 'api', { ingress })]);
    const shown = (...ingress: Json[]): string[] => open(made(...ingress)).filter((one) => one.includes('>api '));
    // Lets everybody in, and says nothing about who that would be.
    expect(shown({ ports })).toEqual(['other namespaces>api open TCP 8080']);
    expect(cell(made({ ports }), 'other namespaces', 'api')!.says).toBe('Pods in other namespaces may get to api, on TCP port 8080. The rule open allows it.');
    // Every address is in this one, and it's about those outside.
    expect(shown({ from: [{ ipBlock: { cidr: '0.0.0.0/0' } }], ports })).toEqual(['other namespaces>api open TCP 8080']);
    // What it says about one of them isn't about the rest.
    expect(shown({ ports }, { from: [space('monitoring')], ports: [{ port: 9090 }] })).toEqual(['monitoring>api needed TCP 8080, TCP 9090', 'all the others>api open TCP 8080']);
    expect(shown({ from: [space('monitoring'), { ipBlock: { cidr: '0.0.0.0/0' } }], ports })).toEqual(['monitoring>api needed TCP 8080', 'all the others>api open TCP 8080']);
    expect(shown({ from: [{ ipBlock: { cidr: '10.0.0.0/8' } }, { namespaceSelector: {} }], ports })).toEqual(['other namespaces>api needed TCP 8080']);
    // And neither is one that names them for a port that isn't there.
    expect(shown({ ports }, { from: [{ namespaceSelector: {} }], ports: [{ port: 'metrics' }] })).toEqual(['other namespaces>api open TCP 8080']);
  });

  it('is a namespace that something here calls, for as far as it may leave', () => {
    const api = up('api', { env: { AUTH: 'http://auth.platform.svc' } });
    expect(cell(access(api), 'api', 'platform')).toMatchObject({ is: 'needed', over: ['any port'], says: "api is set up to call auth in the namespace platform over HTTP: AUTH in its settings names it. Whether platform lets it in isn't on this map." });
    const m = map([...api, policy('stay', undefined, { policyTypes: ['Egress'], egress: [{ to: [{ podSelector: {} }] }] })]);
    expect(cell(m.access!, 'api', 'platform')).toMatchObject({ is: 'blocked', says: "api needs auth in the namespace platform over HTTP: AUTH in its settings names it. But the rule stay doesn't let it out there." });
    // The way it gets nowhere is the same in Traffic.
    expect(m.lines.find((l) => l.to === 'Service/auth.platform')).toMatchObject({ is: 'a rule blocks it' });
    expect(m.notes.filter((n) => n.bad)).toMatchObject([{ id: 'Deployment/api>Service/auth.platform', words: "api can't reach auth in platform" }]);
    expect(parse(cell(m.access!, 'api', 'platform')!.fix![0]!.yaml)).toMatchObject({ metadata: { name: 'api-to-platform' }, spec: { policyTypes: ['Egress'], egress: [{ to: [{ namespaceSelector: { matchLabels: { [NAME]: 'platform' } } }] }] } });
  });
});

describe('a call to some of the pods of another namespace', () => {
  it('may leave, because nobody here can read what those pods are', () => {
    const m = map([...up('api', { env: { AUTH: 'http://auth.platform.svc' } }), policy('out', 'api', { policyTypes: ['Egress'], egress: [{ to: [{ ...space('platform'), ...like({ app: 'auth' }) }] }] })]);
    expect(cell(m.access!, 'api', 'platform')).toMatchObject({ is: 'needed' });
    expect(m.lines.find((l) => l.to === 'Service/auth.platform')!.is).toBeUndefined();
    expect(m.notes.filter((n) => n.bad)).toEqual([]);
  });
});

describe('from outside', () => {
  const open1 = (more: Json[] = []): MapAnswer => map([deployment('web', { port: 8080 }), { ...service('web', 443, 8080, { type: 'LoadBalancer' }), status: { loadBalancer: { ingress: [{ ip: '203.0.113.7' }] } } }, ...more]);

  it('gets in by a load balancer, unless a rule is in the way', () => {
    expect(cell(open1().access!, 'outside', 'web')).toMatchObject({ is: 'needed', over: ['TCP 8080'] });
    const m = open1([letsIn('web-in', 'web', from('api'), 8080)]);
    expect(cell(m.access!, 'outside', 'web')).toMatchObject({ is: 'blocked', over: ['TCP 8080'], says: 'Whoever comes from outside gets to the load balancer of web. But the rule web-in only lets pods with app=api in.' });
    // In Traffic it stops at the same place.
    expect(m.lines.find((l) => l.to === 'Service/web')).toMatchObject({ how: 'comes', is: 'a rule blocks it' });
    expect(m.notes.filter((n) => n.bad)).toMatchObject([{ is: 'a rule blocks it', words: 'nobody outside can reach web' }]);
    expect(cell(open1([letsIn('web-in', 'web', [{ ipBlock: { cidr: '0.0.0.0/0' } }], 8080)]).access!, 'outside', 'web')).toMatchObject({ is: 'needed' });
  });

  it('gets nowhere by a load balancer that finds no pods', () => {
    const m = map([deployment('web', { port: 8080 }), service('web', 443, 8080, { type: 'LoadBalancer', selector: { app: 'other' } })]);
    expect(m.lines.find((l) => l.to === 'Service/web')).toMatchObject({ how: 'comes' });
    expect(m.lines.find((l) => l.to === 'Service/web')!.is).toBeUndefined();
    expect(cell(m.access!, 'outside', 'web')).toMatchObject({ is: 'needed', says: 'Whoever comes from outside gets to the load balancer of web. But nobody answers. The Service web looks for pods with app=other, and there are none. Those of web have app=web.' });
  });

  it('has no way in that somebody else has, or that a rule shuts', () => {
    const elsewhere = { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'HTTPRoute', metadata: { name: 'there', namespace: 'shop' }, spec: { hostnames: ['x.example.com'], rules: [{ backendRefs: [{ name: 'api', namespace: 'other', port: 80 }] }] } };
    expect(cell(access([...up('api'), ...up('web'), ingress('shop', 'shop.example.com', [['/', 'web']]), elsewhere, letsIn('api-in', 'api', from('web'), 80)]), 'outside', 'api')!.says).toBe('Nobody outside gets straight to api.');
  });

  it('gets to the ports that lead there, and not to any port', () => {
    const says = (m: MapAnswer): string[] => [m.access!.from[0]!.says, m.access!.to[0]!.says];
    expect(says(open1())).toEqual(['Whoever comes from outside gets to web on TCP port 8080.', 'No rule says who may get to web, so everything in the cluster may. Everybody outside may too, on TCP port 8080.']);
    expect(says(open1([letsIn('web-in', 'web', [{ ipBlock: { cidr: '0.0.0.0/0' } }], 8080)]))).toEqual(['Whoever comes from outside gets to web on TCP port 8080.', 'Everybody outside and pods in other namespaces may get to web on TCP port 8080.']);
    expect(says(open1([letsIn('web-in', 'web', from('api'), 8080)]))).toEqual(['Nobody outside gets straight to anything here. They need web, but no rule lets them in.', "Nobody here may get to web. Everybody outside can't, but needs to."]);
  });
});

describe('a rule for some addresses', () => {
  const end = (ends: End[], name: string): End | undefined => ends.find((e) => e.name === name);
  const block = (cidr: string): Json => ({ ipBlock: { cidr } });
  const out = (...egress: Json[]): Json => policy('a-out', 'a', { policyTypes: ['Egress'], egress });

  it('is not said to be for all of them', () => {
    const usual = out({ to: [block('0.0.0.0/0')], ports: [{ port: 443 }] }, { to: [block('10.20.0.0/16')], ports: [{ port: 5432 }] });
    expect(end(access([...up('a'), usual]).from, 'a')!.says).toBe('a may go outside on TCP port 443, or on TCP port 5432 if the address is in 10.20.0.0/16.');
    expect(cell(access([...up('a'), out({ to: [block('10.20.0.0/16')] })]), 'a', 'outside')).toMatchObject({ is: 'open', over: ['any port'], says: 'a may go outside, on any port if the address is in 10.20.0.0/16, but nothing in its settings names anything there. The rule a-out allows it.' });
    const web = access([...up('web').slice(0, 2), service('web', 80, 8080, { type: 'LoadBalancer' }), letsIn('web-in', 'web', [block('203.0.113.0/24')], 8080)]), some = 'on TCP port 8080 if the address is in 203.0.113.0/24.';
    expect(end(web.to, 'web')!.says).toBe(`Everybody outside and pods in other namespaces may get to web ${some}`);
    expect(end(web.from, 'outside')!.says).toBe(`Whoever comes from outside gets to web ${some}`);
    expect(end(web.from, 'other namespaces')!.says).toBe(`Pods in other namespaces may get to web ${some}`);
    expect(cell(web, 'outside', 'web')!.says).toMatch(/ The rule web-in allows it if the address is in 203\.0\.113\.0\/24\.$/);
    // The same port, for others.
    const two = access([...up('web'), ...up('api'), letsIn('web-in', 'web', [block('203.0.113.0/24')], 8080), letsIn('api-in', 'api', [block('0.0.0.0/0')], 8080)]);
    expect(end(two.from, 'other namespaces')!.says).toBe('Pods in other namespaces may get to web on TCP port 8080 if the address is in 203.0.113.0/24, and to api on 8080.');
  });

  it('is in the way of any other, and each that is stopped has its own reason', () => {
    const objects = [...up('a', { env: { ONE: 'http://10.20.0.5', TWO: 'https://10.9.9.9', FINE: 'https://10.20.0.6' } }), out({ to: [block('10.20.0.0/16')], ports: [{ port: 443 }] })];
    const { is, over, says, fix } = cell(access(objects), 'a', 'outside')!;
    expect([is, over]).toEqual(['blocked', ['TCP 80', 'TCP 443']]);
    expect(says).toBe('a needs 10.20.0.5 over HTTP, on port 80: ONE in its settings names it. But the rule a-out only lets it through on TCP port 443. a needs 10.9.9.9 over HTTPS, on port 443: TWO in its settings names it. But the rule a-out doesn\'t let it out there.');
    expect(end(access(objects).from, 'a')!.says).toBe("a needs to go outside, but can't get there.");
    const far = [...up('a', { env: { TWO: 'https://10.9.9.9' } }), out({ to: [block('10.20.0.0/16')], ports: [{ port: 443 }] })];
    expect(cell(access(far), 'a', 'outside')).toMatchObject({ is: 'blocked', over: ['TCP 443'], fix: [{ where: 'a-out, under egress › to' }] });
    // What opens it is for these, and not for every address there is.
    expect(parse(fix![0]!.yaml)).toEqual([{ to: [block('10.20.0.5/32'), block('10.9.9.9/32')], ports: [{ port: 80 }, { port: 443 }] }]);
  });
});

describe('a big namespace', () => {
  const many = Array.from({ length: 30 }, (_, i) => up(`job-${i}`)).flat();

  it('has one row for all of whom the rules say the same, and who needs something stands by itself', () => {
    const a = access([...many, ...up('api', { env: { DB: 'http://db' } }), ...up('db')]);
    expect(a.from.map((e) => e.name)).toEqual(['outside', 'other namespaces', 'job-0, job-1, job-2 and 28 more', 'api']);
    expect(a.from[2]).toMatchObject({ id: 'Several/job-0, job-1, job-2 and 28 more' });
    expect(a.from[2]!.of).toHaveLength(31);
    expect(a.to.map((e) => e.name)).toEqual(['job-0, job-1, job-2 and 28 more', 'db', 'outside']);
    expect(cell(a, 'job-0, job-1, job-2 and 28 more', 'db')).toMatchObject({ is: 'open', says: 'job-0, job-1, job-2 and 28 more may get to db on any port, because no rule is about that. Nothing in their settings names it.' });
    // They may get to each other as well.
    expect(a.cells[2]![0]).toMatchObject({ is: 'open' });
    expect(a.to[0]!.says).toBe('No rule says who may get to job-0, job-1, job-2 and 28 more, so everything in the cluster may.');
    expect(a.left).toBeUndefined();
  });

  it('says that the address can be in one of the Secrets of so many', () => {
    const m = map([...Array.from({ length: 20 }, (_, i) => up(`job-${i}`, { labels: { app: `job-${i}`, group: 'jobs' }, secrets: { KEY: [`login-${i}`, 'key'] } })).flat(), ...up('db'), letsIn('db-in', 'db', [like({ group: 'jobs' })], 8080)]);
    expect(cell(m.access!, 'job-0, job-1, job-2 and 18 more', 'db')!.says).toBe('job-0, job-1, job-2 and 18 more may get to db, on TCP port 8080, but nothing in their settings names it. It can be in one of their Secrets, and this map reads no Secrets. The rule db-in allows it.');
    expect(odd(m)).toEqual([]);
  });

  it('says of each that no rule guards it, also when several are one', () => {
    const m = map([...up('db'), ...many]), bare = m.notes.filter((n) => n.is === 'no rule guards it');
    expect(bare.map((n) => n.words)).toEqual(['no rule guards db', ...Array.from({ length: 30 }, (_, i) => `no rule guards job-${String(i)}`)]);
    expect(m.access!.to.map((e) => e.notes?.length)).toEqual([31, undefined]);
  });

  it('still says what is open for nothing, once for all that a rule is about', () => {
    const said = (objects: Json[]): string[] => odd(map(objects)).map((n) => n.words);
    const dbs = Array.from({ length: 20 }, (_, i) => up(`db-${i}`, { labels: { app: `db-${i}`, group: 'dbs' } })).flat();
    const into = { ...policy('dbs-in', undefined, {}), spec: { podSelector: { matchLabels: { group: 'dbs' } }, ingress: [{ from: from('api') }] } };
    expect(said([...up('api'), ...dbs, into])).toEqual(['api may reach db-0, db-1, db-2 and 17 more, and nothing seems to need that']);
    // Both of these can do the same, apart from this, and that is no reason to say that a gets to itself.
    expect(said([...up('a'), ...up('x'), ...many, letsIn('a-in', 'a', from('x'), 8080)])).toEqual(['x may reach a, and nothing seems to need that']);
  });

  it('keeps apart what gets there by another rule or on another port, or gets somewhere else', () => {
    const team = (name: string): string => ({ b: '1', c: '1', d: '2', e: '2' })[name] ?? '0', of = (nr: string): Json => like({ team: nr });
    const rows = (...more: Json[]): string[] => access([...many, ...['a', 'b', 'c', 'd', 'e'].flatMap((name) => up(name, { labels: { app: name, team: team(name) } })), ...more]).from.slice(2).map((e) => e.name);
    const apart = ['job-0, job-1, job-2 and 28 more', 'b and c', 'd and e'];
    expect(rows(letsIn('one', 'a', [of('1')], 8080), letsIn('two', 'a', [of('2')], 8080))).toEqual(apart);
    expect(rows(policy('one', 'a', { ingress: [{ from: [of('1')], ports: [{ protocol: 'TCP', port: 1 }] }, { from: [of('2')], ports: [{ protocol: 'TCP', port: 2 }] }] }))).toEqual(apart);
    // There is nothing to say about a and itself. And d may get there, so it isn't one with a job, that may not.
    expect(access([...['a', 'd', 'e'].flatMap((name) => up(name, { labels: { app: name, team: team(name) } })), ...many, letsIn('one', 'a', [of('2')], 8080)]).from.slice(2).map((e) => e.name)).toEqual(['a, d and e', 'job-0, job-1, job-2 and 27 more']);
  });

  it('keeps apart what needs something, and what is needed', () => {
    const a = access([...many, ...['x', 'y'].flatMap((name) => up(name, { env: { A: 'http://a', B: 'http://b' } })), ...up('a'), ...up('b')]);
    expect(a.from.map((e) => e.name)).toEqual(['outside', 'other namespaces', 'job-0, job-1, job-2 and 29 more', 'x', 'y']);
    expect(a.to.map((e) => e.name)).toEqual(['job-0, job-1, job-2 and 29 more', 'a', 'b', 'outside']);
  });

  it('leaves out who has the least to say when there are still too many', () => {
    const each = Array.from({ length: 60 }, (_, i) => [...up(`w-${i}`), letsIn(`w-${i}-in`, `w-${i}`, [...from(`w-${i + 1}`), space('monitoring')], 8080)]).flat();
    const a = access([...each, ...up('api', { env: { DB: 'http://db' } }), ...up('db'), letsIn('db-in', 'db', from('w-3'), 8080)]);
    expect([a.from.length, a.to.length, a.left]).toEqual([40, 40, { from: 25, to: 23 }]);
    expect(a.from.map((e) => e.name)).toEqual(expect.arrayContaining(['outside', 'monitoring', 'api']));
    expect(cell(a, 'api', 'db')).toMatchObject({ is: 'blocked' });
  });

  it('is there in no time, with a rule for each', () => {
    const rules = many.filter((o) => o.kind === 'Deployment').map((o, i) => letsIn(`in-${i}`, (o.metadata as { name: string }).name, from(`job-${(i + 1) % 30}`), 8080));
    const lots = Array.from({ length: 300 }, (_, i) => { const d = deployment(`w-${i}`, { port: 8080, env: { NEXT: `http://w-${(i * 7) % 300}` } }); return [d, service(`w-${i}`, 80, 8080), letsIn(`w-${i}-in`, `w-${i}`, from(`w-${i + 1}`), 8080)]; }).flat();
    const start = performance.now();
    access([...many, ...rules]);
    access(lots);
    expect(performance.now() - start).toBeLessThan(2500);
  });
});

describe('what this can not know', () => {
  it('is left out: no grid when the rules could not be read', () => {
    expect(map(shop, { read: ['Service', 'Pod'] }).access).toBeUndefined();
    expect(map(written, { live: false, read: [] }).access!.from.map((e) => e.name)).toContain('monitoring');
  });

  it('makes no difference for one that uses the network of its node', () => {
    const a = access([...up('api'), ...up('agent', { pod: { hostNetwork: true } }), policy('nobody', undefined, {})]);
    expect(cell(a, 'api', 'agent')).toMatchObject({ is: 'open', says: "api may get to agent on any port, because agent uses the network of its node and these rules aren't about that. Nothing in its settings names it." });
  });

  it('is nothing when nothing runs here', () => {
    expect(access([plain('ConfigMap', 'x')])).toEqual({ from: [], to: [], cells: [] });
    expect(access([cronJob('r', '@daily')]).to.map((e) => e.name)).toEqual(['outside']);
    expect(access([workload('Deployment', 'w')]).to.map((e) => e.name)).toEqual(['outside']);
  });
});
