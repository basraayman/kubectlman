import { describe, expect, it } from 'vitest';
import { mapOf, type MapAnswer } from '../src/map/map.js';
import {
  NOW, autoscaler, budget, claim, crashing, cronJob, deployment, from, ingress, letsIn, plain, podsOf, policy, service, shop, space, workload, written, type Json,
} from './shop.js';
import { work } from './work.js';

const map = (objects: Json[], more: Partial<Parameters<typeof mapOf>[1]> = {}): MapAnswer => mapOf(objects, { namespace: 'shop', live: true, now: NOW, read: ['Service', 'Pod'], ...more });
const files = (objects: Json[]): MapAnswer => map(objects, { live: false });
const thing = (m: MapAnswer, id: string) => m.things.find((t) => t.id === id);
const line = (m: MapAnswer, a: string, b: string) => m.lines.find((l) => l.from === a && l.to === b);
/** What stands out, apart from what goes for everything here as long as there are no rules. */
const stands = (m: MapAnswer) => m.notes.filter((n) => n.is !== 'no rule guards it').map((n) => [n.id, n.is]);
const run = (m: MapAnswer) => m.things.filter((t) => t.pods !== undefined).map((t) => t.id);
/** One that is running, with its Service. */
const up = (name: string, made: Parameters<typeof deployment>[1] = {}): Json[] => { const d = deployment(name, { port: 8080, ...made }); return [d, ...podsOf(d, ['worker-1']), service(name, 80, 8080)]; };

describe('what runs', () => {
  it('is what makes pods, with the pods it has now', () => {
    const m = map(shop);
    expect(run(m)).toEqual(['Deployment/web', 'Deployment/checkout', 'Deployment/cart', 'Deployment/search', 'Deployment/redis', 'StatefulSet/postgres', 'Deployment/egress-proxy', 'CronJob/report']);
    expect(thing(m, 'Deployment/cart')).toMatchObject({ kind: 'Deployment', name: 'cart', wants: 2, pods: [{ name: 'cart-6c8f9-a', state: 'ready', node: 'worker-1' }, { name: 'cart-6c8f9-b', state: 'ready', node: 'worker-3' }] });
    const waits = thing(m, 'Deployment/checkout')!.pods![4]!;
    expect(waits).toMatchObject({ name: 'checkout-6c8f9-e', state: 'stuck' });
    expect(waits.node).toBeUndefined();
    expect(waits.words).toMatch(/^no node can take it: 2 node\(s\) had untolerated taint/);
    expect(thing(m, 'CronJob/report')).toMatchObject({ more: 'every day at 3:00', pods: [] });
    expect(m).toMatchObject({ namespace: 'shop', live: true, count: shop.length - 2 });
  });

  it('is on its way, or does not get there, or is done', () => {
    const [a, b, c] = ['new', 'old', 'job'].map((name) => deployment(name));
    const young = { phase: 'Running', conditions: [{ type: 'PodScheduled', status: 'True', lastTransitionTime: '2026-12-27T11:59:30Z' }], containerStatuses: [{ name: 'it', ready: false, started: true, state: { running: { startedAt: '2026-12-27T11:59:40Z' } } }] };
    const m = map([a!, ...podsOf(a!, ['n'], young), b!, ...podsOf(b!, ['n'], crashing('no such table')), c!, ...podsOf(c!, ['n'], { phase: 'Succeeded' })]);
    expect(m.things.flatMap((t) => t.pods ?? []).map((p) => [p.state, p.words])).toEqual([
      ['starting', 'runs, and is not ready yet'], ['stuck', 'stops with exit code 1, and was restarted 12 times so far: no such table'], ['done', undefined],
    ]);
    expect(stands(m)).toEqual([['Deployment/old', "a pod isn't ready"], ['Deployment/new', "a pod isn't ready"]]);
    expect(m.notes.map((n) => [n.words, n.bad])).toEqual([["a pod of old isn't ready", true], ['a pod of new is on its way', false]]);
  });

  it('does not have the pods that failed, once a ReplicaSet made others', () => {
    const web = deployment('web'), evicted = { phase: 'Failed', reason: 'Evicted', message: 'The node was low on resource: memory.' };
    const pods = podsOf(web, ['n', 'n']), m = map([web, pods[0]!, { ...pods[1]!, status: evicted }]);
    expect(thing(m, 'Deployment/web')!.pods!.map((p) => p.name)).toEqual(['web-6c8f9-a']);
    expect(stands(m)).toEqual([]);
    // One of a Job isn't replaced by anybody, and neither is one that nobody made.
    const job = workload('Job', 'load');
    expect(thing(map([job, ...podsOf(job, ['n'], evicted)]), 'Job/load')!.pods).toMatchObject([{ state: 'stuck' }]);
  });

  it('is found by its pods when nobody has heard of the kind, and for a pod nobody made it is the pod', () => {
    const [pg] = podsOf(workload('Cluster', 'pg', { port: 5432 }), ['n']);
    const orphan = { ...podsOf(deployment('lone'), ['n'])[0]!, metadata: { name: 'lone', namespace: 'shop', labels: { app: 'lone' } } };
    const m = map([pg!, orphan, service('pg', 5432), service('lone', 80)]);
    expect(run(m)).toEqual(['Cluster/pg', 'Pod/lone']);
    expect(thing(m, 'Cluster/pg')!.pods).toHaveLength(1);
    expect(line(m, 'Service/pg', 'Cluster/pg')).toMatchObject({ how: 'serves' });
  });

  it('is a Deployment too when only its pods could be read', () => {
    expect(run(map(podsOf(deployment('web'), ['n'])))).toEqual(['Deployment/web']);
  });

  it('has the last run of a CronJob, and not everything it ever did', () => {
    const report = cronJob('report', '*/5 * * * *');
    const job = (name: string, at: string): Json => ({ ...workload('Job', name), metadata: { name, namespace: 'shop', creationTimestamp: at, ownerReferences: [{ kind: 'CronJob', name: 'report', controller: true }] } });
    const [older, last] = [job('report-1', '2026-12-27T11:50:00Z'), job('report-2', '2026-12-27T11:55:00Z')];
    const m = map([report, older, last, ...podsOf(older, ['n'], crashing('old')), ...podsOf(last, ['n'], { phase: 'Succeeded' })]);
    expect(run(m)).toEqual(['CronJob/report']);
    expect(thing(m, 'CronJob/report')).toMatchObject({ more: 'every 5 minutes', pods: [{ name: 'report-2-0', state: 'done' }] });
    expect(m.notes).toEqual([]);
  });

  it('is done when a Job says so, also when its pods are gone', () => {
    const job = { ...workload('Job', 'migrate'), status: { conditions: [{ type: 'Complete', status: 'True' }], succeeded: 1 } };
    expect(thing(map([job]), 'Job/migrate')).toMatchObject({ more: 'done', pods: [], says: 'migrate runs once, and is done.' });
    expect(map([job]).notes).toEqual([]);
    // One pod that is done can be the first of many.
    const many = workload('Job', 'many', { spec: { completions: 5 } });
    expect(thing(map([many, ...podsOf(many, ['n'], { phase: 'Succeeded' })]), 'Job/many')).toMatchObject({ more: 'runs once', pods: [{ state: 'done' }] });
  });

  it('says when a CronJob starts, as far as that can be said in words', () => {
    const at = (schedule: string, more: Json = {}): unknown => thing(files([cronJob('r', schedule, { spec: more })]), 'CronJob/r')!.more;
    expect(['* * * * *', '*/15 * * * *', '0 * * * *', '20 * * * *', '0 */6 * * *', '5 13 * * *', '30 2 * * 0', '0 9 * * 1-5', '0 4 1 * *', '@daily', '@hourly'].map((s) => at(s))).toEqual([
      'every minute', 'every 15 minutes', 'every hour', 'every hour, at 20 past', 'every 6 hours', 'every day at 13:05', 'every Sunday at 2:30', 'on weekdays at 9:00', 'on day 1 of the month at 4:00', 'every day at 0:00', 'every hour',
    ]);
    expect(at('0 3 2-9 */2 *')).toBe('on 0 3 2-9 */2 *');
    expect(at('0 3 * * *', { timeZone: 'Europe/Amsterdam' })).toBe('every day at 3:00, Europe/Amsterdam');
    expect(at('0 3 * * *', { suspend: true })).toBe('on hold');
  });
});

describe('a Service', () => {
  it('belongs to the pods it chooses', () => {
    const m = map(shop);
    expect(line(m, 'Service/cart', 'Deployment/cart')).toEqual({ from: 'Service/cart', to: 'Deployment/cart', how: 'serves', says: 'The Service cart takes requests on port 80 and hands them to port 8080 of its 2 pods.' });
    expect(thing(m, 'Service/cart')!.ports).toEqual(['80 → 8080']);
    expect(thing(m, 'Service/redis')).toMatchObject({ ports: ['6379'], says: 'The Service redis takes requests on port 6379 and hands them to its pod.' });
  });

  it('can have several behind it, and one can have several in front', () => {
    const both = service('all', 80, 8080, { selector: { part: 'shop' } });
    const labels = (app: string) => ({ labels: { app, part: 'shop' } });
    const m = map([...up('a', labels('a')), ...up('b', labels('b')), both]);
    expect(m.lines.filter((l) => l.how === 'serves').map((l) => `${l.from} ${l.to}`)).toEqual(['Service/a Deployment/a', 'Service/b Deployment/b', 'Service/all Deployment/a', 'Service/all Deployment/b']);
    expect(thing(m, 'Service/all')!.says).toBe('The Service all takes requests on port 80 and hands them to port 8080 of the pods of a and b.');
  });

  it('stands out when it finds nobody, with who it was probably meant for', () => {
    const m = map(shop);
    expect(thing(m, 'Service/search')).toMatchObject({ is: ['finds no pods'], says: 'The Service search looks for pods with app=search-api, and there are none. Those of search have app=search.' });
    expect(thing(m, 'Service/search')!.lost).toEqual({ asks: 'app=search-api', have: 'app=search', meant: 'Deployment/search' });
    expect(thing(m, 'Deployment/search')!.is).toEqual(['no Service finds it']);
    expect(m.notes.filter((n) => /search/.test(n.id)).map((n) => n.words)).toEqual(['the Service search finds no pods', 'no Service finds search']);
    expect(thing(map([service('gone', 80)]), 'Service/gone')).toMatchObject({ lost: { asks: 'app=gone' }, says: 'The Service gone looks for pods with app=gone, and there are none.' });
    // One that is scaled to nothing is still the one it is for.
    expect(map([deployment('off', { replicas: 0 }), service('off', 80)]).notes).toEqual([]);
  });

  it('goes by a name for the port that has to be there', () => {
    const named = (name: string) => map([...podsOf(deployment('a', { ports: [{ name: 'http', containerPort: 9000 }] }), ['n']), service('a', 80, name)]);
    expect(thing(named('http'), 'Service/a')!.ports).toEqual(['80 → 9000']);
    expect(thing(named('web'), 'Service/a')).toMatchObject({ ports: ['80 → web'], is: ["a port isn't there"], says: "The Service a hands requests on port 80 to a port called web, and its pod doesn't have one by that name." });
  });

  it('can be asked by anybody when it answers names, though no setting says so', () => {
    const ports = [{ port: 53, protocol: 'UDP' }, { port: 53, protocol: 'TCP' }, { port: 9153, protocol: 'TCP' }], coredns = deployment('coredns'), here = [coredns, ...podsOf(coredns, ['n', 'n'])];
    const m = map([...here, service('kube-dns', 0, 0, { ports, selector: { app: 'coredns' } }), ...up('web')]);
    expect(thing(m, 'Deployment/coredns')).toMatchObject({ dns: true, says: 'Anything in the cluster can ask coredns for names (DNS), and no setting says who does.' });
    expect(thing(m, 'Service/kube-dns')).toMatchObject({ dns: true, says: 'The Service kube-dns takes requests on ports 53 and 9153 and hands them to its 2 pods. Anything in the cluster can ask it for names (DNS), and no setting says who does.' });
    const log = deployment('syslog', { ports: [{ containerPort: 514, protocol: 'UDP' }] });
    expect([thing(m, 'Deployment/web')!.dns, thing(m, 'Service/web')!.dns, thing(map([log]), 'Deployment/syslog')!.dns]).toEqual([undefined, undefined, undefined]);
    // One on every node doesn't need a Service for it, and somebody can have written down where it is.
    const own = deployment('node-dns', { ports: [{ containerPort: 53, protocol: 'UDP' }] });
    expect(thing(map([own, ...podsOf(own, ['n'])]), 'Deployment/node-dns')!.says).toBe('Anything in the cluster can ask node-dns for names (DNS), and no setting says who does.');
    expect(thing(map([own, service('node-dns', 53), ...up('web', { env: { RESOLVER: 'udp://node-dns:53' } })]), 'Deployment/node-dns')!.says).toMatch(/^web is set up to call node-dns\. Anything in the cluster can ask it for names \(DNS\), and no setting says who does\./);
    // Not every load balancer can have both kinds of ports, so there can be a Service for each.
    expect(thing(map([...here, service('dns-tcp', 53, 53, { selector: { app: 'coredns' }, clusterIP: 'None' })]), 'Service/dns-tcp')!.says).toBe('The Service dns-tcp leads straight to its 2 pods, on port 53. Anything in the cluster can ask it for names (DNS), and no setting says who does.');
    // Nobody gets an answer when the Service finds no pods.
    const lost = map([...here, service('kube-dns', 0, 0, { ports, selector: { app: 'coredns', part: 'dns' } })]);
    expect(thing(lost, 'Deployment/coredns')).toMatchObject({ dns: true, says: expect.stringMatching(/^Nothing here gets to coredns\. The Service kube-dns looks for /) });
  });

  it('has the same port behind it when it does not say another one', () => {
    for (const target of [0, '', undefined]) {
      const m = map([...up('a').slice(0, 2), service('a', 80, 80, { ports: [{ port: 80, targetPort: target }] })]);
      expect([target, thing(m, 'Service/a')]).toMatchObject([target, { ports: ['80'], says: 'The Service a takes requests on port 80 and hands them to its pod.' }]);
    }
  });

  it('says ports that go to the same place together', () => {
    const ports = [{ port: 80, targetPort: 8080 }, { port: 443, targetPort: 8080 }, { port: 9090 }, { port: 514, protocol: 'UDP' }];
    expect(thing(map([...up('a').slice(0, 2), service('a', 0, 0, { ports })]), 'Service/a')).toMatchObject({
      ports: ['80, 443 → 8080', '9090', 'UDP 514'], says: 'The Service a takes requests on ports 80, 443, 9090 and 514 and hands them to its pod.',
    });
    // The same number is another place with another protocol.
    expect(thing(map([...up('a').slice(0, 2), service('a', 0, 0, { ports: [{ port: 53, protocol: 'UDP' }, { port: 53 }] })]), 'Service/a')!.ports).toEqual(['UDP 53', '53']);
  });

  it('leads straight to its pods when it has no address of its own, and then it can do without ports', () => {
    const m = map([...up('a', { env: { DB: 'http://db', NAME_URL: 'http://names:9000' } }), ...up('db').slice(0, 2), service('db', 80, 8080, { clusterIP: 'None' }), ...up('names').slice(0, 2), service('names', 0, 0, { clusterIP: 'None', ports: [] })]);
    // Nothing is between the two there, so nothing makes another port of it.
    expect(thing(m, 'Service/db')).toMatchObject({ ports: ['80'], says: 'The Service db leads straight to its pod, on port 80.' });
    expect(line(m, 'Deployment/a', 'Service/db')!.says).toBe('a is set up to call db over HTTP, on port 80: DB in its settings names it.');
    expect(thing(m, 'Service/names')).toMatchObject({ ports: [], says: 'The Service names is only a name for its pod. It has no ports of its own.' });
    expect(line(m, 'Service/names', 'Deployment/names')).toMatchObject({ says: 'The Service names is only a name for its pod. It has no ports of its own.' });
  });

  it('has nobody to look for when somebody wrote the addresses down, or when it is only another name', () => {
    const m = map([service('by-hand', 80, 80, { selector: null }), service('there', 443, 443, { selector: null, type: 'ExternalName', externalName: 'auth.identity.svc.cluster.local' }), ...shop]);
    expect(thing(m, 'Service/by-hand')).toMatchObject({ says: 'The Service by-hand has no pods of its own: somebody wrote down where it goes.' });
    expect(thing(m, 'Service/by-hand')!.is).toBeUndefined();
    expect(thing(m, 'Service/payments')).toMatchObject({ away: 'outside', more: 'api.payments.example', says: 'The Service payments is another name for api.payments.example, outside the cluster.' });
    expect(thing(m, 'Service/there')).toMatchObject({ away: 'namespace', more: 'auth.identity.svc.cluster.local' });
    expect(thing(map([service('kubernetes', 443, 443, { selector: null })]), 'Service/kubernetes')).toBeUndefined();
  });
});

describe('what comes in from outside', () => {
  it('goes by way of the address to the paths of an Ingress', () => {
    const m = map(shop);
    expect(m.lines.filter((l) => l.how === 'comes' || l.how === 'route')).toEqual([
      { from: 'Outside', to: 'Door/203.0.113.10', how: 'comes', label: 'HTTPS 443', says: 'Whoever comes from outside the cluster gets in over HTTPS, on port 443 of 203.0.113.10.' },
      { from: 'Door/203.0.113.10', to: 'Ingress/shop', how: 'comes', says: 'What comes in on 203.0.113.10 for shop.example.com is passed on by the rules of the Ingress shop.' },
      { from: 'Ingress/shop', to: 'Service/web', how: 'route', label: 'HTTP 80', host: 'shop.example.com', as: '/', says: 'What comes in for shop.example.com/ goes to web, on port 80.' },
      { from: 'Ingress/shop', to: 'Service/checkout', how: 'route', label: 'HTTP 80', host: 'shop.example.com', as: '/api/checkout', says: 'What comes in for shop.example.com/api/checkout goes to checkout, on port 80.' },
    ]);
    expect(thing(m, 'Door/203.0.113.10')).toMatchObject({ kind: 'Door', name: '203.0.113.10', more: 'nginx' });
    expect(thing(m, 'Ingress/shop')).toMatchObject({ more: 'shop.example.com', says: 'shop.example.com/ goes to web, and shop.example.com/api/checkout goes to checkout. The certificate comes from the Secret shop-tls.' });
    expect(line(m, 'Ingress/shop', 'Secret/shop-tls')).toMatchObject({ how: 'uses', by: 'certificate', says: 'The certificate for shop.example.com comes from the Secret shop-tls.' });
  });

  it('needs no door in files, and nothing is outside when nothing comes in', () => {
    const m = files(written);
    expect(m.lines.filter((l) => l.how === 'comes').map((l) => [l.from, l.to, l.label])).toEqual([['Outside', 'Ingress/shop', 'HTTPS 443']]);
    expect(thing(map(up('a')), 'Outside')).toBeUndefined();
  });

  it('is one door for everybody with the same address, and an Ingress without one says so', () => {
    const m = map([...up('a'), ...up('b'), ingress('one', 'a.example.com', [['/', 'a']]), ingress('two', undefined, [['/', 'b']]), ingress('three', 'c.example.com', [['/', 'b']], {}, '')]);
    expect(m.lines.filter((l) => l.how === 'comes').map((l) => [l.from, l.to, l.label])).toEqual([
      ['Outside', 'Door/203.0.113.10', 'HTTP 80'], ['Door/203.0.113.10', 'Ingress/one', undefined], ['Door/203.0.113.10', 'Ingress/two', undefined],
      ['Outside', 'Door/nginx', 'HTTP 80'], ['Door/nginx', 'Ingress/three', undefined],
    ]);
    expect(thing(m, 'Ingress/two')).toMatchObject({ more: 'every host' });
    expect(thing(m, 'Door/nginx')).toMatchObject({ name: 'no address yet', more: 'nginx', is: ['no address'], says: "The Ingress three has no address yet. Whatever handles Ingresses of the class nginx hasn't said where it listens, or there is nothing that handles them." });
    expect(m.notes.map((n) => [n.id, n.words, n.bad])).toEqual([['Door/nginx', 'the Ingress three has no address', false]]);
    const both = map([...up('a'), ingress('one', 'a.example.com', [['/', 'a']], { tls: [{ secretName: 'one', hosts: ['a.example.com'] }] }), ingress('two', undefined, [['/', 'a']])]);
    expect(line(both, 'Outside', 'Door/203.0.113.10')).toMatchObject({ label: 'HTTP 80, HTTPS 443', says: 'Whoever comes from outside the cluster gets in over HTTP and HTTPS, on ports 80 and 443 of 203.0.113.10.' });
  });

  it('stands out when it goes to something that is not there', () => {
    const m = map([...up('a'), ingress('i', 'x.example.com', [['/', 'a', 81], ['/b', 'b'], ['/c', 'a', 'web']])]);
    expect(m.lines.filter((l) => l.how === 'route').map((l) => [l.to, l.is, l.says])).toEqual([
      ['Service/a', "a port isn't there", 'What comes in for x.example.com/ goes to port 81 of the Service a, and that only has port 80.'],
      ['Service/b', "isn't there", "What comes in for x.example.com/b goes to the Service b, and there is none by that name."],
      ['Service/a', "a port isn't there", 'What comes in for x.example.com/c goes to port web of the Service a, and that only has port 80.'],
    ]);
    expect(thing(m, 'Service/b')).toMatchObject({ gone: true, is: ["isn't there"], says: 'Something here names the Service b, and there is none by that name.' });
  });

  it('comes in on a load balancer or on the nodes too', () => {
    const lb = { ...service('a', 443, 8080, { type: 'LoadBalancer' }), status: { loadBalancer: { ingress: [{ hostname: 'lb.example.net' }] } } };
    const m = map([...up('a').slice(0, 2), lb, ...up('b').slice(0, 2), service('b', 80, 8080, { type: 'NodePort', ports: [{ port: 80, targetPort: 8080, nodePort: 30080 }] })]);
    expect(m.lines.filter((l) => l.how === 'comes').map((l) => [l.from, l.to, l.label])).toEqual([
      ['Outside', 'Door/Service/a', 'TCP 443'], ['Door/Service/a', 'Service/a', undefined], ['Outside', 'Door/Service/b', 'TCP 30080'], ['Door/Service/b', 'Service/b', undefined],
    ]);
    expect(thing(m, 'Door/Service/a')).toMatchObject({ name: 'lb.example.net', more: 'load balancer', says: 'Whoever can reach lb.example.net gets to a, on port 443.' });
    expect(thing(m, 'Door/Service/b')).toMatchObject({ name: 'every node', more: 'port 30080', says: 'Whoever can reach a node gets to b, on port 30080 of any of them.' });
    const waits = map([...up('a').slice(0, 2), service('a', 80, 8080, { type: 'LoadBalancer' })]);
    expect(thing(waits, 'Door/Service/a')).toMatchObject({ name: 'no address yet', is: ['no address'] });
    expect(waits.notes[0]).toMatchObject({ bad: true, words: 'the load balancer of a has no address' });
  });

  it('comes in on every port there is, and says so', () => {
    const ports = [{ name: 'http', port: 80, targetPort: 8080, nodePort: 30080, appProtocol: 'http' }, { name: 'https', port: 443, targetPort: 8443, nodePort: 30443, appProtocol: 'https' }], a = up('a').slice(0, 2);
    const lb = { ...service('a', 0, 0, { type: 'LoadBalancer', ports }), status: { loadBalancer: { ingress: [{ ip: '203.0.113.7' }] } } };
    const m = map([...a, lb]);
    expect(line(m, 'Outside', 'Door/Service/a')).toMatchObject({ label: 'HTTP 80, HTTPS 443', says: 'Whoever can reach 203.0.113.7 gets to a, on ports 80 and 443.' });
    const nodes = map([...a, service('a', 0, 0, { type: 'NodePort', ports })]);
    expect(line(nodes, 'Outside', 'Door/Service/a')).toMatchObject({ label: 'HTTP 30080, HTTPS 30443', says: 'Whoever can reach a node gets to a, on ports 30080 and 30443 of any of them.' });
    expect(thing(nodes, 'Door/Service/a')!.more).toBe('ports 30080 and 30443');
    // A rule can let one of them in and not the other, and then it isn't shut.
    const read = ['Service', 'Pod', 'NetworkPolicy'], half = map([...a, lb, letsIn('a-in', 'a', [{ ipBlock: { cidr: '0.0.0.0/0' } }], 8443)], { read });
    expect(line(half, 'Door/Service/a', 'Service/a')).toMatchObject({ says: 'Whoever can reach 203.0.113.7 gets to a, on port 443. A rule keeps port 80 shut.' });
    expect(line(half, 'Door/Service/a', 'Service/a')!.is).toBeUndefined();
    expect(half.access!.cells[0]![0]).toMatchObject({ is: 'needed', over: ['TCP 8443'] });
    expect(line(map([...a, lb, letsIn('a-in', 'a', from('b'), 8443)]), 'Door/Service/a', 'Service/a')!.is).toBe('a rule blocks it');
    // With nobody behind it there's nothing for a rule to be in the way of. And in a file it can have no ports yet.
    expect(line(map([...up('b'), lb, letsIn('a-in', 'a', from('b'), 8443)], { read }), 'Door/Service/a', 'Service/a')!.says).toBe('Whoever can reach 203.0.113.7 gets to a, on ports 80 and 443.');
    expect(line(files([...a, service('a', 0, 0, { type: 'LoadBalancer', ports: [] })]), 'Door/Service/a', 'Service/a')).toMatchObject({ says: 'The cluster makes a load balancer for a.' });
    // In files nobody knows yet which port of the nodes it gets.
    const later = files([...a, service('a', 0, 0, { type: 'NodePort', ports: ports.map(({ nodePort: _, ...p }) => p) }), letsIn('a-in', 'a', [{ ipBlock: { cidr: '0.0.0.0/0' } }], 8443)]);
    expect(line(later, 'Outside', 'Door/Service/a')).toEqual({ from: 'Outside', to: 'Door/Service/a', how: 'comes', says: 'Whoever can reach a node gets to a.' });
    expect(line(later, 'Door/Service/a', 'Service/a')!.says).toBe('Whoever can reach a node gets to a. A rule keeps port 80 shut.');
  });

  it('follows an HTTPRoute the way it follows an Ingress', () => {
    const route: Json = { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'HTTPRoute', metadata: { name: 'r', namespace: 'shop' }, spec: {
      parentRefs: [{ name: 'edge' }], hostnames: ['a.example.com'], rules: [{ matches: [{ path: { type: 'PathPrefix', value: '/x' } }], backendRefs: [{ name: 'a', port: 80 }] }, { backendRefs: [{ name: 'far', namespace: 'other', port: 80 }] }],
    } };
    const gateway: Json = { apiVersion: 'gateway.networking.k8s.io/v1', kind: 'Gateway', metadata: { name: 'edge', namespace: 'shop' }, spec: { gatewayClassName: 'cloud', listeners: [{ protocol: 'HTTPS', port: 443 }] }, status: { addresses: [{ value: '203.0.113.9' }] } };
    const m = map([...up('a'), route, gateway]);
    expect(m.lines.filter((l) => l.how === 'comes' || l.how === 'route').map((l) => [l.from, l.to, l.label, l.as])).toEqual([
      ['Outside', 'Door/203.0.113.9', 'HTTPS 443', undefined], ['Door/203.0.113.9', 'HTTPRoute/r', undefined, undefined], ['HTTPRoute/r', 'Service/a', 'HTTP 80', '/x'], ['HTTPRoute/r', 'Service/far.other', 'HTTP 80', '/'],
    ]);
    // One in another namespace nobody can see into from here.
    expect(map([route]).lines.filter((l) => l.how === 'comes').map((l) => [l.from, l.to])).toEqual([['Outside', 'Door/edge'], ['Door/edge', 'HTTPRoute/r']]);
  });
});

describe('who calls whom', () => {
  const calls = (m: MapAnswer) => m.lines.filter((l) => l.how === 'call');
  it('is what their settings say, and what the rules make of it', () => {
    expect(calls(map(shop)).map((l) => [`${l.from.split('/')[1]} ${l.to.split('/')[1]}`, l.label, l.as, l.is, l.says])).toEqual([
      ['web cart', 'HTTP 80', 'CART_URL', undefined, 'web is set up to call cart over HTTP, on port 80: CART_URL in its settings names it. The Service hands it to port 8080 of a pod. The rule cart-in allows it.'],
      ['web search', 'HTTP 80', 'SEARCH_URL', 'finds no pods', 'web is set up to call search over HTTP, on port 80: SEARCH_URL in its settings names it. But nobody answers. The Service search looks for pods with app=search-api, and there are none. Those of search have app=search.'],
      ['checkout postgres', 'TCP 5432', 'DB_HOST', undefined, 'checkout is set up to call postgres, on TCP port 5432: DB_HOST in its settings names it. The rule postgres-in allows it.'],
      ['checkout egress-proxy', 'HTTP 3128', 'PAYMENTS_URL', undefined, 'checkout is set up to call egress-proxy over HTTP, on port 3128: PAYMENTS_URL in its settings names it. The rule egress-proxy-in allows it.'],
      ['cart redis', 'TCP 6379', 'REDIS_URL', undefined, 'cart is set up to call redis, on TCP port 6379: REDIS_URL in its settings names it. The rule redis-in allows it.'],
      ['cart postgres', 'TCP 5432', 'DB_HOST', 'a rule blocks it', 'cart needs postgres, on TCP port 5432: DB_HOST in its settings names it. But the rule postgres-in only lets checkout, report and postgres in.'],
      ['egress-proxy payments', 'TCP 443', 'UPSTREAM', undefined, 'egress-proxy goes outside, to api.payments.example on TCP port 443: UPSTREAM in its settings names it. The rule proxy-to-outside allows it.'],
      ['report postgres', 'TCP 5432', 'DB_HOST', undefined, 'report is set up to call postgres, on TCP port 5432: DB_HOST in its settings names it. The rule postgres-in allows it.'],
    ]);
  });

  it('is found when one setting is made out of others', () => {
    const m = map([...up('a', { env: { COLLECTOR_NAME: 'b', OTLP_ENDPOINT: 'http://$(COLLECTOR_NAME):80' } }), ...up('b')]);
    expect(calls(m)).toMatchObject([{ to: 'Service/b', label: 'HTTP 80', as: 'OTLP_ENDPOINT' }]);
  });

  it('is one line for two, however often it is named, and none to itself', () => {
    const maps = [plain('ConfigMap', 'urls', { data: { B_URL: 'http://b', OTHER: '1' } }), plain('ConfigMap', 'conf', { data: { 'a.conf': 'proxy_pass http://b:80;\nserver a:80;' } })];
    const m = map([...up('a', { env: { B: 'http://b', B_HOST: 'b', SELF: 'http://a' }, from: ['urls'], files: { '/etc/a': { configMap: 'conf' } }, args: ['--upstream=b:80', 'b:80'] }), ...up('b'), ...maps]);
    expect(calls(m)).toHaveLength(1);
    expect(calls(m)[0]).toMatchObject({ from: 'Deployment/a', to: 'Service/b', label: 'HTTP 80', as: 'B' });
    expect(calls(m)[0]!.says).toBe('a is set up to call b over HTTP, on port 80: B and B_HOST in its settings, B_URL in the ConfigMap urls, --upstream in its command and a.conf in the ConfigMap conf name it. The Service hands it to port 8080 of a pod.');
  });

  it('stands out when there is nothing at the other end', () => {
    const m = map([...up('a', { env: { X_URL: 'http://x', B_URL: 'http://b:81', B2: 'http://c', HEADLESS: 'http://d:9' } }), ...up('b'), ...up('d').slice(0, 2), service('d', 80, 80, { clusterIP: 'None' }), ...up('c').slice(0, 2), service('c', 8080)]);
    expect(calls(m).map((l) => [l.to, l.label, l.is])).toEqual([
      ['Service/x', 'HTTP', "isn't there"], ['Service/b', 'HTTP 81', "a port isn't there"],
      // Without a port in it there is no telling: the port can be a setting of its own. And one without an address of its own passes on any port.
      ['Service/c', 'HTTP 8080', undefined], ['Service/d', 'HTTP 9', undefined],
    ]);
    expect(calls(m).slice(0, 2).map((l) => l.says)).toEqual([
      'a is set up to call x over HTTP: X_URL in its settings names it. But there is no Service by that name here.',
      'a is set up to call b over HTTP, on port 81: B_URL in its settings names it. But the Service b only has port 80.',
    ]);
    expect(m.notes.map((n) => [n.id, n.words])).toEqual([['Deployment/a>Service/x', 'a calls x, and that isn\'t there'], ['Deployment/a>Service/b', 'a calls port 81 of b, and that isn\'t there']]);
  });

  it('goes outside, or to another namespace', () => {
    const m = map([...up('a', { env: { PAY_URL: 'https://api.stripe.com/v1', AUTH_URL: 'http://auth.identity.svc:8080', PUBLIC_URL: 'https://shop.example.com' } }), ingress('i', 'shop.example.com', [['/', 'a']])]);
    expect(calls(m).map((l) => [l.to, l.label, l.says])).toEqual([
      ['Host/api.stripe.com', 'HTTPS 443', 'a goes outside, to api.stripe.com over HTTPS, on port 443: PAY_URL in its settings names it.'],
      ['Service/auth.identity', 'HTTP 8080', 'a is set up to call auth in the namespace identity over HTTP, on port 8080: AUTH_URL in its settings names it.'],
    ]);
    expect(thing(m, 'Host/api.stripe.com')).toMatchObject({ away: 'outside', name: 'api.stripe.com' });
    expect(thing(m, 'Service/auth.identity')).toMatchObject({ away: 'namespace', name: 'auth', more: 'in identity' });
  });

  it('is not outside when it is its own address, or one of a node', () => {
    const on = (name: string, ip: string, PEERS = ''): Json[] => { const d = deployment(name, { env: { PEERS }, pod: { hostNetwork: true } }); return [d, ...podsOf(d, ['n'], { hostIP: ip, podIP: ip, podIPs: [{ ip }] })]; };
    const m = map([...on('one', '10.0.0.1', 'https://10.0.0.1:2380,https://10.0.0.2:2380,https://10.9.9.9:2380'), ...on('two', '10.0.0.2', 'https://10.0.0.1:2380')]);
    expect(calls(m).map((l) => [l.from, l.to, l.says])).toEqual([
      ['Deployment/one', 'Host/10.0.0.2', 'one goes to the node 10.0.0.2 over HTTPS, on port 2380: PEERS in its settings names it.'],
      ['Deployment/one', 'Host/10.9.9.9', 'one goes outside, to 10.9.9.9 over HTTPS, on port 2380: PEERS in its settings names it.'],
      ['Deployment/two', 'Host/10.0.0.1', 'two goes to the node 10.0.0.1 over HTTPS, on port 2380: PEERS in its settings names it.'],
    ]);
    expect(thing(m, 'Host/10.0.0.2')).toEqual({ id: 'Host/10.0.0.2', kind: 'Host', name: '10.0.0.2', away: 'node', more: 'a node of this cluster', says: '10.0.0.2 is the address of a node of this cluster.' });
    expect(thing(m, 'Host/10.9.9.9')).toMatchObject({ kind: 'Host', away: 'outside' });
    expect(thing(m, 'Deployment/one')!.says).toMatch(/ It goes outside, to 10\.9\.9\.9\. It goes to the node 10\.0\.0\.2 too\.$/);
    expect(thing(m, 'Deployment/two')!.says).toMatch(/ It goes to the node 10\.0\.0\.1\.$/);
    // And a rule can be in the way of that, or of something else.
    const only = (cidr: string): MapAnswer => map([...on('one', '10.0.0.1'), ...up('a', { env: { NODE: 'http://10.0.0.1:9100', FAR: 'http://10.9.9.9' } }), policy('a-out', 'a', { policyTypes: ['Egress'], egress: [{ to: [{ ipBlock: { cidr } }] }] })]);
    expect([thing(only('10.0.0.1/32'), 'Deployment/a')!.says, only('10.0.0.1/32').notes.filter((n) => n.bad).map((n) => n.words)]).toEqual([expect.stringMatching(/^a goes to the node 10\.0\.0\.1\. It needs 10\.9\.9\.9 too, but a rule keeps it out\./), ["a can't reach 10.9.9.9"]]);
    const both = map([...on('one', '10.0.0.1'), ...['a', 'c'].flatMap((name) => up(name, { env: { NODE: 'http://10.0.0.1:9100' } })), policy('stay', undefined, { policyTypes: ['Egress'] })]);
    expect(both.notes.filter((n) => n.bad).map((n) => n.words)).toEqual(["a can't reach 10.0.0.1", "c can't reach 10.0.0.1"]);
  });

  it('goes by the addresses a rule is for, and says which those are when nobody here knows the address', () => {
    const block = (cidr: string, except?: string[]): Json => ({ ipBlock: { cidr, ...(except && { except }) } });
    const says = (env: Record<string, string>, ...egress: Json[]) => calls(map([...up('a', { env }), policy('a-out', 'a', { policyTypes: ['Egress'], egress })])).map((l) => [l.to.split('/')[1], l.is, l.says.split(' names it. ')[1]]);
    const env = { DB_HOST: 'db.example.com', NEAR: 'http://10.20.0.5', FAR: 'http://10.9.9.9' }, shut = ['a rule blocks it', "But the rule a-out doesn't let it out there."];
    expect(says(env, { to: [block('10.20.0.0/16')] })).toEqual([
      ['db.example.com', undefined, 'The rule a-out allows it if the address is in 10.20.0.0/16.'], ['10.20.0.5', undefined, 'The rule a-out allows it.'], ['10.9.9.9', ...shut],
    ]);
    expect(says(env, { to: [block('0.0.0.0/0', ['10.0.0.0/8'])] })).toEqual([
      ['db.example.com', undefined, 'The rule a-out allows it if the address is outside 10.0.0.0/8.'], ['10.20.0.5', ...shut], ['10.9.9.9', ...shut],
    ]);
    // Everything over HTTPS, and one port for one network.
    const usual = [{ to: [block('0.0.0.0/0')], ports: [{ port: 443 }] }, { to: [block('10.20.0.0/16')], ports: [{ port: 5432 }] }];
    expect(says({ PAY: 'https://api.stripe.com', DB: 'tcp://db.example.com:5432', AUTH: 'tcp://auth.identity.svc:5432' }, ...usual)).toEqual([
      ['api.stripe.com', undefined, 'The rule a-out allows it.'], ['db.example.com', undefined, 'The rule a-out allows it if the address is in 10.20.0.0/16.'],
      ['auth.identity', undefined, 'The rule a-out allows it, if its pods listen on TCP port 443, or on TCP port 5432 if the address is in 10.20.0.0/16.'],
    ]);
    // Nobody knows which port this is, and one of the two is open for every address.
    expect(says({ DB_HOST: 'db.example.com' }, ...usual)).toEqual([['db.example.com', undefined, 'The rule a-out allows it.']]);
    expect(says({ AUTH: 'tcp://auth.identity.svc:5432' }, { to: [block('10.20.0.0/16')] })).toEqual([['auth.identity', undefined, 'The rule a-out allows it if the address is in 10.20.0.0/16.']]);
  });

  it('says who gets in from outside when a rule only does that for some addresses', () => {
    const lets = (cidr: string) => map([...up('web').slice(0, 2), service('web', 80, 8080, { type: 'LoadBalancer' }), letsIn('web-in', 'web', [{ ipBlock: { cidr } }], 8080)], { read: ['Service', 'Pod', 'NetworkPolicy'] });
    const says = (m: MapAnswer) => line(m, 'Door/Service/web', 'Service/web')!.says.split('. ').slice(1);
    expect(says(lets('203.0.113.0/24'))).toEqual(['The rule web-in allows it if the address is in 203.0.113.0/24.']);
    expect(says(lets('0.0.0.0/0'))).toEqual([]);
  });

  it('can be on two ports of the same Service, and then it is one line that says both', () => {
    const db = { ...service('db', 0, 0), spec: { selector: { app: 'db' }, ports: [{ name: 'http', port: 80, targetPort: 80 }, { name: 'stats', port: 9000, targetPort: 9000 }] } };
    const m = (more: Json[] = []): MapAnswer => map([...up('api', { env: { DB: 'http://db', STATS: 'tcp://db:9000', AGAIN: 'http://db:80' } }), deployment('db'), db, ...more]);
    expect(calls(m())).toMatchObject([{ to: 'Service/db', label: 'HTTP 80, TCP 9000', says: 'api is set up to call db over HTTP, on port 80: DB and AGAIN in its settings name it. api is set up to call db, on TCP port 9000: STATS in its settings names it.' }]);
    expect(calls(m([letsIn('db-in', 'db', from('api'), 80)]))).toMatchObject([{ is: 'a rule blocks it', says: 'api is set up to call db over HTTP, on port 80: DB and AGAIN in its settings name it. The rule db-in allows it. api needs db, on TCP port 9000: STATS in its settings names it. But the rule db-in only lets it through on TCP port 80.' }]);
    // The same rule for both is named once.
    const open = policy('db-in', 'db', { policyTypes: ['Ingress'], ingress: [{ from: from('api') }] }), first = 'api is set up to call db over HTTP, on port 80: DB and AGAIN in its settings name it.', second = 'api is set up to call db, on TCP port 9000: STATS in its settings names it.';
    expect(calls(m([open]))[0]!.says).toBe(`${first} ${second} The rule db-in allows it.`);
    expect(calls(m([policy('nobody', undefined, {})]))[0]!.says).toBe(`${first} ${second} But the rule nobody lets nobody in, and no other rule makes an exception.`.replaceAll('is set up to call', 'needs'));
  });

  it('is one port when a Service only has that one, however it is written', () => {
    expect(calls(map([...up('api', { env: { DB: 'http://db', AGAIN: 'db:8080' } }), deployment('db'), service('db', 8080)]))).toMatchObject([{ label: 'HTTP 8080', says: 'api is set up to call db over HTTP, on port 8080: DB and AGAIN in its settings name it.' }]);
    expect(calls(map(up('api', { env: { PLAIN: 'http://pay.example.com', SAFE: 'https://pay.example.com' } })))).toMatchObject([{ to: 'Host/pay.example.com', label: 'HTTP 80, HTTPS 443' }]);
  });

  it('is on no port that anybody has to guess, when the Service has several', () => {
    const ports = [{ name: 'spans', port: 6831, protocol: 'UDP' }, { name: 'grpc', port: 4317 }, { name: 'web', port: 80, targetPort: 8080 }];
    const call = (address: string) => calls(map([...up('a', { env: { B_HOST: address } }), ...up('b').slice(0, 2), service('b', 0, 0, { ports })]))[0]!;
    expect(call('b')).toEqual({ from: 'Deployment/a', to: 'Service/b', how: 'call', as: 'B_HOST', says: 'a is set up to call b: B_HOST in its settings names it.' });
    expect(call('grpc://b')).toMatchObject({ label: 'gRPC', says: 'a is set up to call b over gRPC: B_HOST in its settings names it.' });
    expect(['b:4317', 'http://b'].map((address) => call(address).label)).toEqual(['TCP 4317', 'HTTP 80']);
  });

  it('goes nowhere when the Service hands it to a port that no pod has', () => {
    const ports = [{ name: 'a', port: 80, targetPort: 'web' }, { name: 'b', port: 81, targetPort: 8080 }], b = deployment('b');
    const m = map([...up('a', { env: { B_URL: 'http://b' } }), ...up('c', { env: { B_URL: 'http://b:81' } }), b, ...podsOf(b, ['n']), service('b', 0, 0, { ports })]);
    expect(calls(m).map((l) => [l.from, l.is, l.says])).toEqual([
      ['Deployment/a', "a port isn't there", "a is set up to call b over HTTP, on port 80: B_URL in its settings names it. But nobody answers. The Service b hands requests on port 80 to a port called web, and its pod doesn't have one by that name."],
      ['Deployment/c', undefined, 'c is set up to call b over HTTP, on port 81: B_URL in its settings names it. The Service hands it to port 8080 of a pod.'],
    ]);
    // That is about the Service, so it isn't said again for everybody who calls it.
    expect(m.notes.map((n) => n.words)).toEqual(["the Service b hands requests to a port that isn't there"]);
    // It names the port of the call, and there can be more of these. Files don't have to be all there is.
    const two = [...up('a', { env: { B_URL: 'http://b:81' } }), b, ...podsOf(b, ['n']), service('b', 0, 0, { ports: [ports[0]!, { name: 'b', port: 81, targetPort: 'stats' }] })];
    for (const [made, is] of [[map(two), "a port isn't there"], [files(two), undefined]] as const) {
      expect(calls(made).map((l) => [l.is, l.says.split('. ').at(-1)])).toEqual([[is, expect.stringMatching(/^The Service b hands requests on port 81 to a port called stats, /)]]);
    }
  });

  it('names the port that is not there, also when it calls another one that is', () => {
    const m = map([...up('a', { env: { ONE: 'http://b:81', TWO: 'tcp://b:80', THREE: 'tcp://b:82' } }), ...up('b')]);
    expect(calls(m)[0]).toMatchObject({ label: 'HTTP 81, TCP 80, TCP 82', is: "a port isn't there" });
    expect(m.notes.map((n) => n.words)).toEqual(["a calls ports 81 and 82 of b, and those aren't there"]);
  });

  it('is blocked when the only thing that may leave is a question for a name', () => {
    const env = { AUTH: 'http://auth.identity.svc', DB_HOST: 'db.example.com', RESOLVER: 'kube-dns.kube-system.svc' }, names = [{ port: 53, protocol: 'UDP' }, { port: 53, protocol: 'TCP' }];
    const says = (ports: Json[]) => calls(map([...up('a', { env }), policy('out', undefined, { policyTypes: ['Egress'], egress: [{ ports }] })])).map((l) => [l.to, l.is, l.says.split(': ')[0]]);
    expect(says(names)).toEqual([
      ['Service/auth.identity', 'a rule blocks it', 'a needs auth in the namespace identity over HTTP'],
      ['Host/db.example.com', 'a rule blocks it', 'a needs db.example.com'],
      ['Service/kube-dns.kube-system', undefined, 'a is set up to call kube-dns in the namespace kube-system'],
    ]);
    // And with one more it's likely to be about that one.
    expect(says([...names, { port: 5432 }]).slice(0, 2)).toEqual([
      ['Service/auth.identity', undefined, 'a is set up to call auth in the namespace identity over HTTP'],
      ['Host/db.example.com', undefined, 'a goes outside, to db.example.com on TCP port 5432'],
    ]);
    // Who answers those questions can have any name.
    const to = (address: string, open: Json[]) => calls(map([...up('a', { env: { TO_HOST: address } }), policy('out', undefined, { policyTypes: ['Egress'], egress: [{ ports: open }] })])).map((l) => [l.is, l.label, l.says.split(': ')[0]]);
    expect(to('resolver.infra.svc:53', names)).toEqual([[undefined, 'TCP 53', 'a is set up to call resolver in the namespace infra, on TCP port 53']]);
    // A port of another protocol isn't the one this is about.
    expect(to('stats.example.com', [{ port: 8125, protocol: 'UDP' }])).toEqual([[undefined, undefined, 'a goes outside, to stats.example.com']]);
  });

  it('says which port a rule goes by when that is another one than in the address', () => {
    // The usual mistake: the port of the Service in the rule, and the pods listen on 8080.
    const db = up('db').slice(0, 2), m = map([...up('api', { env: { DB: 'http://db' } }), ...db, service('db', 80, 8080, { type: 'LoadBalancer' }), policy('db-in', 'db', { policyTypes: ['Ingress'], ingress: [{ ports: [{ port: 80 }] }] })], { read: ['Service', 'Pod', 'NetworkPolicy'] });
    const why = ' The Service hands it to port 8080 of a pod. But the rule db-in only lets it through on TCP port 80.';
    const [called, outside] = ['api needs db over HTTP, on port 80: DB in its settings names it.', 'Whoever comes from outside gets to the load balancer of db.'].map((says) => says + why);
    expect([calls(m)[0]!.says, m.lines.find((l) => l.from === 'Door/Service/db')!.says]).toEqual([called, outside]);
    const says = (from: string) => m.access!.cells[m.access!.from.findIndex((e) => e.id === from)]![m.access!.to.findIndex((e) => e.id === 'Deployment/db')]!.says;
    expect([says('Deployment/api'), says('Outside')]).toEqual([called, outside]);
  });

  it('is blocked on the way out as well', () => {
    const env = { PAY_URL: 'https://api.stripe.com', B_URL: 'http://b', FAR: 'http://auth.identity.svc' };
    const m = map([...up('a', { env }), ...up('b'), policy('a-out', 'a', { policyTypes: ['Egress'], egress: [{ to: [space('kube-system')] }] })]);
    expect(calls(m).map((l) => [l.to, l.is])).toEqual([['Host/api.stripe.com', 'a rule blocks it'], ['Service/b', 'a rule blocks it'], ['Service/auth.identity', 'a rule blocks it']]);
    expect(calls(m).map((l) => l.says.split('. ')[1])).toEqual(Array(3).fill("But the rule a-out doesn't let it out there."));
    const both = map([...['a', 'c'].flatMap((name) => up(name, { env: { FAR: 'http://auth.identity.svc' } })), policy('stay', undefined, { policyTypes: ['Egress'] })]);
    expect(both.notes.map((n) => n.words)).toEqual(["a can't reach auth in identity", "c can't reach auth in identity"]);
    const shut = map([...up('a', { env: { B_URL: 'http://b' } }), ...up('b'), policy('nobody', undefined, {})]);
    expect(calls(shut)[0]).toMatchObject({ is: 'a rule blocks it', says: 'a needs b over HTTP, on port 80: B_URL in its settings names it. But the rule nobody lets nobody in, and no other rule makes an exception.' });
  });
});

describe('who calls whom, in a ConfigMap that several read', () => {
  const urls = (...apps: string[]): Json => plain('ConfigMap', 'urls', { data: Object.fromEntries(apps.map((app) => [`${app.toUpperCase()}_URL`, `http://${app}`])) });
  const readers = (...apps: string[]): Json[] => apps.flatMap((app) => up(app, { from: ['urls'] }));
  const calls = (m: MapAnswer): string[] => m.lines.filter((l) => l.how === 'call').map((l) => `${l.from.split('/')[1]!} ${l.to.split('/')[1]!}${l.is === undefined ? '' : `: ${l.is}`}`);
  const list = (m: MapAnswer) => m.notes.filter((n) => n.is === 'shares a list of addresses');

  it('is everybody who reads it, for what is in there', () => {
    const m = map([...readers('a', 'b'), ...up('c'), urls('a', 'b', 'c')]);
    expect(calls(m)).toEqual(['a b', 'a c', 'b a', 'b c']);
    expect(list(m)).toEqual([]);
  });

  it('is not known when it has the addresses of three of them, or more', () => {
    const m = map([...readers('a', 'b', 'c', 'd'), ...up('e', { env: { A: 'http://a' } }), ...up('pg'), urls('a', 'b', 'c', 'pg')]);
    // Nobody who reads it is pg, so that can be for all of them.
    expect(calls(m)).toEqual(['a pg', 'b pg', 'c pg', 'd pg', 'e a']);
    expect(list(m)).toEqual([{ id: 'ConfigMap/urls', is: 'shares a list of addresses', words: "the list in urls doesn't say who calls whom", bad: false }]);
    expect(thing(m, 'ConfigMap/urls')).toMatchObject({
      list: "The ConfigMap urls has the addresses of 3 of the 4 that read it, so it doesn't say who calls whom.",
      says: "a, b, c and d use it. The ConfigMap urls has the addresses of 3 of the 4 that read it, so it doesn't say who calls whom.",
    });
    expect(thing(m, 'Deployment/b')!.says).toBe("b is set up to call pg. The ConfigMap urls has the addresses of 3 of the 4 that read it, so it doesn't say who calls whom.");
    expect(thing(m, 'Deployment/a')!.says).toMatch(/^e is set up to call a\. And a is set up to call pg\. The ConfigMap urls has /);
    expect(thing(map([...readers('a', 'b', 'c'), urls('a', 'b', 'c')]), 'Deployment/c')!.says).toBe("The ConfigMap urls has the addresses of all 3 that read it, so it doesn't say who calls whom.");
  });

  it('is what one of them says by itself as well, or takes out of it by name', () => {
    const own = map([...up('a', { from: ['urls'], env: { TO: 'http://b' } }), ...readers('b', 'c'), urls('a', 'b', 'c')]);
    expect(calls(own)).toEqual(['a b']);
    expect(own.lines.find((l) => l.how === 'call')!.says).toContain('TO in its settings and B_URL in the ConfigMap urls name it.');
    const named = map([...up('a', { settings: { TO: ['urls', 'B_URL'] } }), ...up('b', { settings: { TO: ['urls', 'C_URL'] } }), ...up('c', { settings: { TO: ['urls', 'A_URL'] } }), urls('a', 'b', 'c')]);
    expect(calls(named)).toEqual(['a b', 'b c', 'c a']);
    expect(list(named)).toEqual([]);
  });

  it('is what one of them has in a ConfigMap of its own as well', () => {
    const its = plain('ConfigMap', 'its', { data: { NEXT: 'http://b' } });
    expect(calls(map([...up('a', { from: ['urls', 'its'] }), ...readers('b', 'c'), urls('a', 'b', 'c'), its]))).toEqual(['a b']);
    // Or in one that isn't such a list, whoever else reads that.
    expect(calls(map([...['a', 'c'].flatMap((app) => up(app, { from: ['urls', 'its'] })), ...readers('b'), urls('a', 'b', 'c'), its]))).toEqual(['a b', 'c b']);
    // Also when a rule keeps that one out, and lets another one in.
    expect(calls(map([...up('a', { from: ['urls', 'its'] }), ...readers('c'), ...up('b'), urls('b'), its, letsIn('b-in', 'b', from('c'), 8080)]))).toEqual(['a b: a rule blocks it', 'c b']);
  });

  it('is the same in one that they have as files, and in more than one', () => {
    const mounted = ['a', 'b', 'c'].flatMap((app) => up(app, { files: { '/etc/urls': { configMap: 'urls' } } }));
    expect(calls(map([...mounted, urls('a', 'b', 'c')]))).toEqual([]);
    const more = plain('ConfigMap', 'more', { data: { NEXT_A: 'http://a', NEXT_B: 'http://b', NEXT_C: 'http://c' } }), m = map([...['a', 'b', 'c'].flatMap((app) => up(app, { from: ['urls', 'more'] })), urls('a', 'b', 'c'), more], { read: ['Service', 'Pod', 'NetworkPolicy'] });
    expect([calls(m), list(m).map((n) => n.id)]).toEqual([[], ['ConfigMap/urls', 'ConfigMap/more']]);
    expect(m.access!.cells[2]![1]!.says).toMatch(/ It may not need to: B_URL in the ConfigMaps? .*, but several read those\.$/);
  });

  it('is everybody who reads it for a Service that finds nobody, because that is none of them', () => {
    const m = map([...readers('a', 'b', 'c'), service('old', 80, 8080), urls('a', 'b', 'c', 'old')]);
    expect(calls(m)).toEqual(['a old: finds no pods', 'b old: finds no pods', 'c old: finds no pods']);
  });

  it('is only said of who reads it, and nobody says that no setting names what is in it', () => {
    const m = map([...readers('a', 'b', 'c', 'd'), ...up('e'), urls('a', 'b', 'c')]), sentence = " The ConfigMap urls has the addresses of 3 of the 4 that read it, so it doesn't say who calls whom.";
    expect(['a', 'd', 'e'].map((name) => thing(m, `Deployment/${name}`)!.says)).toEqual([
      sentence.trim(), `No setting here names d, so this map can't tell who calls it.${sentence}`, "No setting here names e, so this map can't tell who calls it.",
    ]);
  });

  it('is who a rule lets in, and nothing is wrong with the others', () => {
    const with1 = (who: string): MapAnswer => map([...readers('a', 'b'), ...up('pg'), urls('pg'), letsIn('pg-in', 'pg', from(who), 8080)]);
    expect(calls(with1('a'))).toEqual(['a pg']);
    expect(with1('a').notes.filter((n) => n.bad)).toEqual([]);
    // But when none of them gets in, something is.
    expect(calls(with1('c'))).toEqual(['a pg: a rule blocks it', 'b pg: a rule blocks it']);
    // Somebody who gets there because of a setting of its own says nothing about who the ConfigMap is for, and neither does who reads one line of it.
    const own = up('c', { env: { PG: 'http://pg' } }), one = up('c', { settings: { PG: ['urls', 'PG_URL'] } }), rule = letsIn('pg-in', 'pg', from('c'), 8080);
    expect(calls(map([...readers('a', 'b'), ...own, ...up('pg'), urls('pg'), rule]))).toEqual(['a pg: a rule blocks it', 'b pg: a rule blocks it', 'c pg']);
    expect(calls(map([...readers('a'), ...one, ...up('pg'), urls('pg'), rule]))).toEqual(['a pg: a rule blocks it', 'c pg']);
  });
});

describe('what it is made with', () => {
  const uses = (m: MapAnswer, who: string) => m.lines.filter((l) => l.how === 'uses' && l.from === who).map((l) => [l.to, l.by, l.as, l.says]);
  it('is what it reads when it starts, what it has as files, and its disks', () => {
    const m = map(shop);
    expect(uses(m, 'Deployment/checkout')).toEqual([
      ['Secret/db-login', 'env', 'DB_PASSWORD', 'checkout reads the Secret db-login when it starts, as DB_PASSWORD. After a change it needs a restart.'],
      ['ConfigMap/prices', 'file', '/etc/prices', 'checkout has the ConfigMap prices as files in /etc/prices. A change gets there by itself after a minute or so.'],
      ['Secret/payments-key', 'file', '/etc/payments', 'checkout has the Secret payments-key as files in /etc/payments. A change gets there by itself after a minute or so.'],
      ['ServiceAccount/checkout', 'account', undefined, 'The pods of checkout run as the ServiceAccount checkout.'],
    ]);
    expect(uses(m, 'Deployment/web')).toEqual([['ConfigMap/web-settings', 'env', 'all of it', 'web reads all of the ConfigMap web-settings when it starts. After a change it needs a restart.']]);
    expect(uses(m, 'Deployment/redis')).toEqual([['PersistentVolumeClaim/redis-data', 'disk', '/data', 'redis keeps its files on redis-data, in /data.']]);
    expect(uses(m, 'CronJob/report')[0]![3]).toBe('report reads the Secret db-login when it starts, as DB_PASSWORD. After a change it has the new one the next time it runs.');
    expect(thing(m, 'PersistentVolumeClaim/redis-data')).toMatchObject({ more: '2Gi' });
  });

  it('has a disk for every pod of a StatefulSet', () => {
    const m = map(shop);
    expect(uses(m, 'StatefulSet/postgres')[1]).toEqual(['PersistentVolumeClaim/data-postgres', 'disk', '/var/lib/postgresql', 'Each pod of postgres keeps its files on a disk of its own, data-postgres-0 and data-postgres-1, in /var/lib/postgresql.']);
    expect(thing(m, 'PersistentVolumeClaim/data-postgres')).toMatchObject({ name: 'data-postgres-0, -1', more: '50Gi each' });
    expect(thing(m, 'PersistentVolumeClaim/data-postgres-0')).toBeUndefined();
    // In files there is only the plan for them. One that is left from when there were more is of nobody.
    expect(thing(files(written), 'PersistentVolumeClaim/data-postgres')).toMatchObject({ name: 'data-postgres-0, -1' });
    expect(stands(map([...shop, claim('data-postgres-2', '50Gi')]))).toContainEqual(['PersistentVolumeClaim/data-postgres-2', 'nothing uses it']);
  });

  it('takes a restart for one file out of a ConfigMap', () => {
    const m = map([...up('a', { files: { '/etc/app.conf': { configMap: 'conf', subPath: 'app.conf' } } }), plain('ConfigMap', 'conf', { data: {} })]);
    expect(uses(m, 'Deployment/a')[0]![3]).toBe('a has the ConfigMap conf as a file, /etc/app.conf. After a change it needs a restart.');
  });

  it('says what a change to it takes, and who uses it', () => {
    const m = map(shop);
    expect(thing(m, 'Secret/db-login')).toMatchObject({ is: ['used by several'], says: 'checkout, cart, postgres and report use it.', means: ['checkout, cart and postgres read it when they start, so they need a restart.', 'report reads it the next time it runs.'] });
    expect(thing(m, 'ConfigMap/prices')!.means).toEqual(['checkout and cart have it as files. That changes by itself after a minute or so.']);
    expect(thing(m, 'ConfigMap/old-banner')).toMatchObject({ is: ['nothing uses it'], says: 'Nothing that runs here is set up with it. Something may still read it by way of the cluster.' });
    // What Kubernetes has for itself is read by way of the cluster, so that's nothing to look into.
    const own = map([plain('ConfigMap', 'kubeadm-config', { metadata: { name: 'kubeadm-config', namespace: 'kube-system' } })], { namespace: 'kube-system' });
    expect([own.notes, thing(own, 'ConfigMap/kubeadm-config')]).toEqual([[], { id: 'ConfigMap/kubeadm-config', kind: 'ConfigMap', name: 'kubeadm-config', says: 'Nothing that runs here is set up with it. Something may still read it by way of the cluster.' }]);
    expect(thing(m, 'ConfigMap/kube-root-ca.crt')).toBeUndefined();
    expect(thing(m, 'ServiceAccount/default')).toBeUndefined();
  });

  it('stands out when it is not there, in a cluster', () => {
    const made = { from: ['gone'], secrets: { P: ['hidden', 'x'] as [string, string] }, files: { '/d': { claim: 'lost' } } };
    const m = map([...up('a', made), plain('ConfigMap', 'here')], { read: ['ConfigMap', 'PersistentVolumeClaim'] });
    expect(stands(m)).toEqual([['ConfigMap/gone', "isn't there"], ['PersistentVolumeClaim/lost', "isn't there"], ['ConfigMap/here', 'nothing uses it']]);
    expect(thing(m, 'ConfigMap/gone')).toMatchObject({ gone: true, says: 'a needs the ConfigMap gone, and there is none by that name.' });
    expect(line(m, 'Deployment/a', 'ConfigMap/gone')!.is).toBe("isn't there");
    // Nobody looked, or it is somebody else who makes them.
    expect(stands(map(up('a', made)))).toEqual([]);
    expect(stands(files(up('a', made)))).toEqual([]);
    const optional = up('a', { pod: { containers: [{ name: 'a', envFrom: [{ configMapRef: { name: 'gone', optional: true } }] }] } });
    expect(stands(map(optional, { read: ['ConfigMap'] }))).toEqual([]);
  });

  it('has the rules for it', () => {
    const m = map(shop);
    expect(m.lines.filter((l) => l.how === 'rule' && l.to === 'Deployment/checkout').map((l) => [l.from, l.says])).toEqual([
      ['NetworkPolicy/checkout-in', 'The rule checkout-in only lets the namespace ingress-nginx in to checkout, on TCP port 8080.'],
      ['HorizontalPodAutoscaler/checkout', 'checkout has between 2 and 6 pods, depending on how busy it is.'],
      ['PodDisruptionBudget/checkout', 'When a node is emptied, at least 2 pods of checkout stay up.'],
    ]);
    expect(thing(m, 'HorizontalPodAutoscaler/checkout')!.more).toBe('2 to 6 pods');
    expect(thing(m, 'PodDisruptionBudget/checkout')!.more).toBe('2 stay up');
    expect(thing(m, 'PodDisruptionBudget/postgres')).toMatchObject({ more: '1 down at most', says: 'When a node is emptied, at most 1 pod of postgres is down at a time.' });
    // The ones for everything have no line to each and every one.
    expect(m.things.filter((t) => t.all).map((t) => [t.id, t.says])).toEqual([
      ['NetworkPolicy/nobody-by-default', 'The rule nobody-by-default lets nobody in to anything here, unless another rule does. And it only lets them out to each other, and to the namespace kube-system on UDP port 53.'],
      ['NetworkPolicy/metrics', 'The rule metrics only lets the namespace monitoring in to everything here, on TCP port 9090.'],
    ]);
    expect(thing(m, 'NetworkPolicy/proxy-to-outside')!.says).toBe('The rule proxy-to-outside only lets egress-proxy out to anywhere, on TCP port 443.');
  });

  it('has rules that are for nobody', () => {
    const m = map([...up('a'), autoscaler('b', 1, 2), budget('c', { maxUnavailable: '50%' }), letsIn('d-in', 'd', from('a'), 80)]);
    expect(m.notes.map((n) => [n.id, n.is, n.words])).toEqual([
      ['NetworkPolicy/d-in', 'is for nobody', 'the rule d-in is for nobody here'], ['HorizontalPodAutoscaler/b', 'is for nobody', 'b scales something that isn\'t there'], ['PodDisruptionBudget/c', 'is for nobody', 'the rule c is for nobody here'],
    ]);
    expect(thing(m, 'NetworkPolicy/d-in')!.says).toBe('The rule d-in is for pods with app=d, and there are none here.');
  });
});

describe('what there is to say about one that runs', () => {
  it('is what leads to it, what it calls, and how it is doing', () => {
    const m = map(shop);
    const says = (name: string) => m.things.find((t) => t.pods && t.name === name)!.says;
    expect(says('web')).toBe('web gets what comes in for shop.example.com/. It is set up to call cart. It calls search too, but nobody answers there.');
    expect(says('checkout')).toMatch(/^checkout gets what comes in for shop\.example\.com\/api\/checkout\. It is set up to call postgres and egress-proxy\. 1 of 5 pods is not ready\. checkout-6c8f9-e: no node can take it: /);
    expect(says('cart')).toBe('web is set up to call cart. And cart is set up to call redis. It needs postgres too, but a rule keeps it out.');
    expect(says('search')).toBe('Nothing here gets to search. The Service search looks for pods with app=search-api, and there are none. Those of search have app=search.');
    expect(says('postgres')).toBe("checkout and report are set up to call postgres. cart can't get in, but needs to.");
    expect(says('report')).toBe('report starts by itself, every day at 3:00. It is set up to call postgres.');
    expect(thing(map([...up('a', { env: { X: 'http://b' } }), ...up('b', { env: { Y: 'http://nowhere-7:80', Z: 'http://c' } }), service('c', 80, 80, { selector: { app: 'z' } })]), 'Deployment/b')!.says)
      .toBe('a is set up to call b. And b calls nowhere-7 and c, but nobody answers there.');
    expect(says('egress-proxy')).toBe('checkout is set up to call egress-proxy. And egress-proxy goes outside, to api.payments.example.');
    // Many a program knows by itself who to call, so that no setting names it doesn't mean that nobody does.
    const quiet = map([...up('a', { env: { X: 'http://b' } }), ...up('b'), ...up('c'), ...up('worker', { env: { X: 'http://b' } }).slice(0, 2)]);
    expect(['a', 'c', 'worker'].map((name) => thing(quiet, `Deployment/${name}`)!.says)).toEqual([
      "a is set up to call b. No setting here names a, so this map can't tell who calls it.", "No setting here names c, so this map can't tell who calls it.",
      'worker has no Service, so nothing calls it by name. It is set up to call b.',
    ]);
  });
});

/** Whoever changes something by hand has to know that it won't last. */
describe('where it comes from', () => {
  const made = (metadata: Record<string, unknown>, more = {}): string | undefined => {
    const d = deployment('web');
    return thing(map([{ ...d, metadata: { ...d.metadata as object, ...metadata } }, ...podsOf(d, ['n'])], more), 'Deployment/web')!.made;
  };

  it('is a Helm release, or what keeps a cluster the way a repository says', () => {
    expect(made({})).toBeUndefined();
    expect(made({ annotations: { 'meta.helm.sh/release-name': 'shop' } })).toBe('It comes from the Helm release shop, and the next upgrade can undo a change by hand.');
    expect(made({ annotations: { 'argocd.argoproj.io/tracking-id': 'store:apps/Deployment:shop/web' } })).toBe('It comes from the Argo CD application store, and the next sync can undo a change by hand.');
    expect(made({ labels: { 'kustomize.toolkit.fluxcd.io/name': 'apps' } })).toBe('It comes from the Flux Kustomization apps, and Flux can undo a change by hand.');
    // Flux uses Helm, and then it is Flux that decides about the next upgrade.
    expect(made({ labels: { 'helm.toolkit.fluxcd.io/name': 'web' }, annotations: { 'meta.helm.sh/release-name': 'shop-web' } })).toBe('It comes from the Flux HelmRelease web, and Flux can undo a change by hand.');
  });

  it('is what an operator made it for, and not what Kubernetes itself does', () => {
    const by = (apiVersion: string, kind: string) => made({ ownerReferences: [{ apiVersion, kind, name: 'main', controller: true }] });
    expect(by('acid.zalan.do/v1', 'postgresql')).toBe('It comes from the postgresql main, and that can undo a change by hand.');
    expect(by('apps/v1', 'StatefulSet')).toBeUndefined();
    expect(by('v1', 'Pod')).toBeUndefined();
  });

  it('is said of everything that has it, and not about files', () => {
    const release = (o: Json): Json => ({ ...o, metadata: { ...o.metadata as object, annotations: { 'meta.helm.sh/release-name': 'shop' } } });
    const all = [...up('web', { from: ['colours'] }), plain('ConfigMap', 'colours', {}), policy('web-in', 'web', {})].map(release);
    const m = map(all, { read: ['Service', 'Pod', 'ConfigMap', 'NetworkPolicy'] });
    expect(m.things.filter((t) => t.made !== undefined).map((t) => t.id).sort()).toEqual(['ConfigMap/colours', 'Deployment/web', 'NetworkPolicy/web-in', 'Service/web']);
    expect(files(all).things.some((t) => t.made !== undefined)).toBe(false);
  });
});

describe('what could not be read', () => {
  it('leaves a StatefulSet all its disks', () => {
    const m = map(shop, { read: ['Service', 'PersistentVolumeClaim'] });
    expect(thing(m, 'PersistentVolumeClaim/data-postgres')).toMatchObject({ name: 'data-postgres-0, -1' });
    expect(stands(m)).not.toContainEqual(['PersistentVolumeClaim/data-postgres-1', 'nothing uses it']);
  });

  it('is not taken for gone', () => {
    const [web] = up('web', { env: { PG: 'postgres://pg' } });
    const m = map([web!, service('pg', 5432)], { read: ['Service'] });
    expect(m.notes).toEqual([]);
    expect(thing(m, 'Deployment/web')).toEqual({ id: 'Deployment/web', kind: 'Deployment', name: 'web', pods: [], says: 'web has no Service, so nothing calls it by name. It is set up to call pg.' });
    expect(thing(map([web!], { read: [] }), 'Deployment/web')!.says).toBe("web is set up to call pg. No setting here names web, so this map can't tell who calls it.");
    expect(thing(m, 'Service/pg')).toMatchObject({ says: "The Service pg looks for pods with app=pg. This map can't tell whose those are." });
    expect(line(m, 'Deployment/web', 'Service/pg')).toMatchObject({ label: 'TCP 5432', says: 'web is set up to call pg, on TCP port 5432: PG in its settings names it.' });
  });
});

describe('what may never be in it', () => {
  it('is the value of a setting, or what is in a Secret or a ConfigMap', () => {
    const made = {
      env: { A: 'hunter2', DB_URL: 'postgres://hunter2:hunter2@b:5432/hunter2', PASSWORD: 'b', HOST: 'https://hunter2:hunter2@api.example.com/hunter2?hunter2' },
      from: ['conf'], args: ['--token', 'hunter2', '--password=hunter2', 'hunter2'], command: ['hunter2'], files: { '/x': { configMap: 'conf' } },
    };
    const m = [
      ...up('a', made), ...up('b'), plain('ConfigMap', 'conf', { data: { x: 'hunter2', y: 'http://hunter2:hunter2@b' }, metadata: { name: 'conf', namespace: 'shop', annotations: { z: 'hunter2' } } }),
      plain('Secret', 's', { data: { x: 'hunter2' }, stringData: { y: 'hunter2' } }), { ...deployment('c', { env: { X: 'hunter2' } }), metadata: { name: 'c', namespace: 'shop', annotations: { q: 'hunter2' } } },
    ];
    for (const answer of [map(m), files(m)]) {
      expect(answer.lines.some((l) => l.from === 'Deployment/a' && l.to === 'Service/b')).toBe(true);
      expect(JSON.stringify(answer)).not.toContain('hunter2');
    }
  });

  it('is what a program said about a password when it stopped', () => {
    const a = deployment('a');
    expect(JSON.stringify(map([a, ...podsOf(a, ['n'], crashing('cannot connect: Authorization: Bearer abcdefghijklmnop123456'))]))).not.toContain('abcdefghijklmnop');
  });
});

describe('a map', () => {
  it('leaves out what is somewhere else, and takes files that say nothing about where', () => {
    const elsewhere = { ...deployment('x'), metadata: { name: 'x', namespace: 'other' } };
    const nowhere = { ...deployment('y'), metadata: { name: 'y' } };
    expect(run(map([elsewhere, nowhere]))).toEqual([]);
    expect(run(files([elsewhere, nowhere]))).toEqual(['Deployment/y']);
  });

  it('makes something of anything', () => {
    const odd: unknown[] = [null, 1, 'x', [], {}, { kind: 'Deployment' }, { kind: 'Pod', metadata: { name: 'p', namespace: 'shop' } }];
    for (const kind of ['Deployment', 'StatefulSet', 'CronJob', 'Job', 'Pod', 'Service', 'Ingress', 'HTTPRoute', 'Gateway', 'NetworkPolicy', 'ConfigMap', 'HorizontalPodAutoscaler', 'PodDisruptionBudget', 'PersistentVolumeClaim']) {
      for (const spec of [undefined, null, 'x', [], {}, { template: 1, rules: 'x', selector: 'y', ports: 3, tls: {}, jobTemplate: [], containers: [null, 'x', {}], volumes: [1], volumeClaimTemplates: [null], hostnames: 1, listeners: [2], ingress: [1], parentRefs: 'z' }, { template: { spec: { containers: [{ env: 'x', ports: [null], volumeMounts: 'q', envFrom: [{ configMapRef: 1 }] }] } }, rules: [{ http: { paths: [null, { backend: 1 }] } }, { backendRefs: [null] }] }]) {
        odd.push({ kind, apiVersion: 7, metadata: { name: `${kind}-${odd.length}`.toLowerCase(), namespace: 'shop', labels: 3, ownerReferences: 'x' }, spec, status: spec });
      }
    }
    for (const live of [true, false]) expect(() => mapOf(odd, { namespace: 'shop', live, now: NOW, read: ['Service', 'ConfigMap'] })).not.toThrow();
  });

  it('is there in no time for a namespace with hundreds in it', () => {
    const big = Array.from({ length: 300 }, (_, i) => [...up(`app-${i}`, { env: { A: `http://app-${(i * 7) % 300}`, B: `app-${(i * 13) % 300}:80` }, from: ['conf'], files: { '/c': { configMap: 'conf' } } }), letsIn(`in-${i}`, `app-${i}`, from(`app-${(i * 3) % 300}`), 8080)]).flat();
    const conf = plain('ConfigMap', 'conf', { data: { big: 'some words that say nothing, and http://app-7 as well\n'.repeat(5000) } });
    let m: MapAnswer | undefined;
    expect(work(() => { m = map([...big, conf]); })).toBeLessThan(2500);
    expect(m!.lines.filter((l) => l.how === 'call').length).toBeGreaterThan(500);
  });
});
