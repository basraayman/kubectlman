import { describe, expect, it } from 'vitest';
import { aboutIt, findIn, inShort } from '../src/map/lookup.js';
import { mapOf, type MapAnswer } from '../src/map/map.js';
import { NOW, cronJob, deployment, ingress, plain, podsOf, policy, service, shop, written, type Json } from './shop.js';

const map = (objects: Json[], more: Partial<Parameters<typeof mapOf>[1]> = {}): MapAnswer =>
  mapOf(objects, { namespace: 'shop', live: true, now: NOW, read: ['Service', 'Pod', 'ConfigMap', 'NetworkPolicy'], ...more });
const up = (name: string, env: Record<string, string> = {}): Json[] => { const d = deployment(name, { port: 8080, env }); return [d, ...podsOf(d, ['n']), service(name, 80, 8080)]; };
const about = (m: MapAnswer, name: string): string => findIn(m, name).map((t) => aboutIt(m, t)).join('\n\n');

describe('a map in words, in short', () => {
  const words = inShort(map(shop));

  it('starts with what stands out, the worst first, with what each is about', () => {
    expect(words).toMatch(/^What stands out:\n- the Service search finds no pods \(Service\/search\)\n- a pod of checkout isn't ready \(Deployment\/checkout\)/);
    expect(words).toContain("\n- cart can't reach postgres (Deployment/cart > Service/postgres)\n");
    expect(words.indexOf('nothing uses old-banner')).toBeGreaterThan(words.indexOf("cart can't reach postgres"));
    expect(inShort(map(up('a')))).toContain('What stands out:\n- no rule guards a (Deployment/a)');
    expect(inShort(map([plain('ConfigMap', 'one', {})], { live: false }))).not.toMatch(/^What stands out:\n\n/);
  });

  it('has a line for each thing, with where it goes', () => {
    const line = (id: string): string | undefined => words.split('\n').find((l) => l.startsWith(id));
    expect(line('Outside')).toBe('Outside leads to Door/203.0.113.10 (HTTPS 443)');
    expect(line('Ingress/shop')).toBe('Ingress/shop (shop.example.com) leads to Service/web (HTTP 80) and Service/checkout (HTTP 80), and uses Secret/shop-tls');
    expect(line('Deployment/web')).toBe('Deployment/web (3 of 3 pods ready) calls Service/cart (HTTP 80) and Service/search (HTTP 80, finds no pods), and uses ConfigMap/web-settings');
    expect(line('Deployment/cart')).toMatch(/calls Service\/redis \(TCP 6379\) and Service\/postgres \(TCP 5432, a rule blocks it\), and uses /);
    expect(line('CronJob/report')).toMatch(/^CronJob\/report \(every day at 3:00\) calls /);
    expect(line('Deployment/checkout')).toMatch(/^Deployment\/checkout \(4 of 5 pods ready\) calls /);
    expect(line('NetworkPolicy/cart-in')).toBe('NetworkPolicy/cart-in is for Deployment/cart');
    expect(line('NetworkPolicy/metrics')).toBe('NetworkPolicy/metrics is for everything here');
    // What leads nowhere and is led to is in the line of somebody else already.
    expect(line('Secret/db-login')).toBeUndefined();
    expect(words.split('\n').at(-1)).toBe('Not connected to anything: ConfigMap/old-banner');
    // One that isn't there at all isn't ready either.
    const few = deployment('few', { replicas: 3 });
    expect(inShort(map([few, ...podsOf(few, ['n'])]))).toContain('Deployment/few (1 of 3 pods ready)');
  });

  it('says what a Door is when there is one', () => {
    expect(words).toContain('\n\nHow it hangs together (a Door is an address that people outside can get to):\nDoor/203.0.113.10 (nginx) leads to Ingress/shop\n');
    expect(inShort(map(up('a')))).toContain('\n\nHow it hangs together:\nService/a leads to Deployment/a');
  });

  it('is a lot shorter than the map itself', () => {
    expect(words.length).toBeLessThan(JSON.stringify(map(shop)).length / 5);
  });

  it('says nothing about pods in files', () => {
    expect(inShort(map(written, { live: false }))).toContain('\nDeployment/web calls Service/cart');
  });
});

describe('one thing on a map', () => {
  it('is found by its kind and name, by its name alone, and by the name of one of its pods', () => {
    const ids = (name: string): string[] => findIn(map(shop), name).map((t) => t.id);
    expect(ids('deployment/CART')).toEqual(['Deployment/cart']);
    expect(ids('postgres')).toEqual(['Service/postgres', 'StatefulSet/postgres', 'PodDisruptionBudget/postgres']);
    expect(ids('checkout-6c8f9-e')).toEqual(['Deployment/checkout']);
    expect(ids('nobody')).toEqual([]);
  });

  it('comes with what it is, what it needs, what needs it, the rules for it, and who notices', () => {
    expect(about(map(shop), 'Deployment/cart')).toBe([
      'Deployment/cart (2 of 2 pods ready)',
      'web is set up to call cart. And cart is set up to call redis. It needs postgres too, but a rule keeps it out.',
      '',
      'What it needs:',
      '- Service/redis: cart is set up to call redis, on TCP port 6379: REDIS_URL in its settings names it. The rule redis-in allows it.',
      '- Service/postgres: cart needs postgres, on TCP port 5432: DB_HOST in its settings names it. But the rule postgres-in only lets checkout, report and postgres in.',
      '- Secret/db-login: cart reads the Secret db-login when it starts, as DB_PASSWORD. After a change it needs a restart.',
      '- ConfigMap/prices: cart has the ConfigMap prices as files in /etc/prices. A change gets there by itself after a minute or so.',
      '',
      'What needs it:',
      '- Service/cart: The Service cart takes requests on port 80 and hands them to port 8080 of its 2 pods.',
      '- Deployment/web, by way of Service/cart: web is set up to call cart over HTTP, on port 80: CART_URL in its settings names it. The Service hands it to port 8080 of a pod. The rule cart-in allows it.',
      '',
      'Rules for it:',
      '- NetworkPolicy/cart-in: The rule cart-in only lets web in to cart, on TCP port 8080.',
      '- Where it may go: cart may get to redis on TCP port 6379. It needs postgres too, but can\'t get there.',
      '- Who may get in: web may get to cart on TCP port 8080, and the namespace monitoring on 9090.',
      '',
      'To let cart get to postgres, add this to postgres-in, under ingress › from:',
      '- podSelector:',
      '    matchLabels:',
      '      app: cart',
      '',
      'When it changes or fails, as far as this map knows:',
      '- First to notice: Deployment/web',
      '- After that: Ingress/shop and Outside',
      '- Not affected: Deployment/checkout, Deployment/search, Deployment/redis, StatefulSet/postgres, Deployment/egress-proxy and CronJob/report',
    ].join('\n'));
  });

  /** The lines at the end, about who notices. */
  const end = (m: MapAnswer, id: string, isAll = true): string[] => aboutIt(m, findIn(m, id)[0]!, isAll).split('as far as this map knows:\n- ')[1]?.split('\n- ') ?? [];

  it('says who notices a change, the nearest first, and steps over what only passes a request on', () => {
    const m = map(shop);
    expect(end(m, 'StatefulSet/postgres')).toEqual([
      'First to notice: Deployment/checkout, Deployment/cart and CronJob/report', 'After that: Ingress/shop, Deployment/web and Outside',
      'Not affected: Deployment/search, Deployment/redis and Deployment/egress-proxy',
    ]);
    expect(end(m, 'Service/postgres')).toEqual([
      'First to notice: Deployment/checkout, Deployment/cart and CronJob/report', 'After that: Ingress/shop, Deployment/web and Outside',
      'Not affected: Deployment/search, Deployment/redis, StatefulSet/postgres and Deployment/egress-proxy',
    ]);
    expect(end(m, 'Secret/db-login')[0]).toBe('First to notice: Deployment/checkout, Deployment/cart, StatefulSet/postgres and CronJob/report');
    expect(about(m, 'Secret/db-login')).toContain('checkout, cart and postgres read it when they start, so they need a restart.');
    expect(end(m, 'Ingress/shop')).toEqual(['First to notice: Outside', expect.stringMatching(/^Not affected: Deployment\/web, Deployment\/checkout, /)]);
    expect(about(m, 'ConfigMap/old-banner')).toMatch(/\n\nNothing on this map is set up to use it, which is no proof that nothing does\.$/);
    // Two that call each other are not a circle to get lost in.
    const both = map([...up('a', { B: 'http://b' }), ...up('b', { A: 'http://a' })]);
    expect(end(both, 'Deployment/a')).toEqual(['First to notice: Deployment/b']);
  });

  it('says who notices a rule: who it is for, and then who goes there', () => {
    const m = map(shop);
    expect(end(m, 'NetworkPolicy/redis-in').slice(0, 2)).toEqual(['First to notice: Deployment/redis', 'After that: Deployment/cart, Deployment/web, Ingress/shop and Outside']);
    expect(end(m, 'PodDisruptionBudget/postgres')).toEqual(['First to notice: StatefulSet/postgres', expect.stringMatching(/^Not affected: Deployment\/web, /)]);
    expect(about(m, 'NetworkPolicy/metrics')).toMatch(/\n\nWhen it changes, everything that runs here can notice\.$/);
  });

  it('knows that anybody can need what answers names, though no setting says so', () => {
    const dns = deployment('coredns', { from: ['corefile'], env: { STORE: 'http://store' } }), ports = [{ port: 53, protocol: 'UDP' }, { port: 53, protocol: 'TCP' }];
    const m = map([dns, ...podsOf(dns, ['n']), service('kube-dns', 53, 53, { ports, selector: { app: 'coredns' } }), plain('ConfigMap', 'corefile'), ...up('web', { API: 'http://api' }), ...up('api'), ...up('store')]);
    const anybody = (name: string): string => `Anything in the cluster that looks up a name can notice, because ${name} answers those (DNS)`;
    expect([end(m, 'Deployment/coredns'), end(m, 'Service/kube-dns')]).toEqual([[anybody('coredns')], [anybody('kube-dns')]]);
    expect(end(m, 'ConfigMap/corefile')).toEqual(['First to notice: Deployment/coredns', anybody('coredns')]);
    expect(end(m, 'Deployment/api')).toEqual(['First to notice: Deployment/web', 'Not affected: Deployment/coredns and Deployment/store']);
    // The same goes for what it can't do without itself.
    const secret = deployment('store', { from: ['disk'] }), far = map([dns, ...podsOf(dns, ['n']), service('kube-dns', 53, 53, { ports, selector: { app: 'coredns' } }), secret, ...podsOf(secret, ['n']), service('store', 80), plain('ConfigMap', 'disk')]);
    expect(end(far, 'ConfigMap/disk')).toEqual(['First to notice: Deployment/store', 'After that: Deployment/coredns', anybody('coredns')]);
  });

  it('only says what is not affected when nothing is missing from the map', () => {
    expect(end(map(shop), 'Deployment/cart', false)).toEqual(['First to notice: Deployment/web', 'After that: Ingress/shop and Outside']);
  });

  it('names everybody who is first to notice, and keeps the rest short', () => {
    const many = Array.from({ length: 60 }, (_, i) => up(`job-${i}`, { DB: 'http://db' })).flat(), m = map([...many, ...up('db'), ...Array.from({ length: 30 }, (_, i) => up(`other-${i}`)).flat()]);
    const [first, not] = end(m, 'Deployment/db') as [string, string];
    expect(first.split(/, | and /)).toHaveLength(60);
    expect(not).toMatch(/^Not affected: Deployment\/other-0, .* and 10 more$/);
    expect(about(m, 'Deployment/db')).toMatch(/\n- Deployment\/job-18, by way of Service\/db: .*\n- and 41 more\n\n/);
  });

  it('says where it comes from, for whoever wants to change it', () => {
    const d = deployment('web'), kept = { ...d, metadata: { ...d.metadata as object, annotations: { 'meta.helm.sh/release-name': 'shop' } } };
    expect(about(map([kept, ...podsOf(d, ['n'])]), 'Deployment/web')).toContain('\nIt comes from the Helm release shop, and the next upgrade can undo a change by hand.\n');
  });

  it('has a rule to add when there is none to change', () => {
    const m = map([...up('api', { DB: 'http://db' }), ...up('db'), policy('nobody', undefined, { policyTypes: ['Ingress'] })]);
    for (const id of ['Deployment/api', 'Deployment/db']) expect(about(m, id)).toMatch(/\nTo let api get to db, add this NetworkPolicy:\napiVersion: networking\.k8s\.io\/v1\nkind: NetworkPolicy\n/);
    // That is between those two, and nobody else has to hear it.
    expect(about(m, 'Service/db')).not.toContain('To let');
  });

  it('says in a sentence what to open for something somewhere else', () => {
    const shut = policy('nobody', undefined, { policyTypes: ['Ingress', 'Egress'] }), open = service('web', 80, 8080, { type: 'LoadBalancer' });
    const m = map([...up('web', { PAY: 'https://api.stripe.com', AUTH_URL: 'http://auth.identity.svc' }).slice(0, -1), open, shut]);
    expect([...about(m, 'Deployment/web').matchAll(/\n(To let .*):\n/g)].map((found) => found[1])).toEqual([
      'To let everybody outside get to web, add this NetworkPolicy', 'To let web get to the namespace identity, add this NetworkPolicy', 'To let web go outside, add this NetworkPolicy',
    ]);
  });

  it('says who may get where when several are taken together, too', () => {
    const many = Array.from({ length: 20 }, (_, i) => up(`job-${i}`)).flat(), m = map([...many, ...up('db'), policy('db-in', 'db', { policyTypes: ['Ingress'] })]);
    expect(m.access!.from.some((e) => e.of?.includes('Deployment/job-7'))).toBe(true);
    expect(about(m, 'Deployment/job-7')).toMatch(/\n- Where it may go: job-0, job-1, job-2 and 18 more may get to /);
  });

  it('never has a value that somebody wrote down', () => {
    const m = map([...up('api', { CACHE: 'redis://user:hunter2@redis:6379', PAY: 'https://pay.example.com/?key=hunter2' }), ...up('redis'), cronJob('job', '0 3 * * *', { env: { DB: 'postgres://app:hunter2@api/db' } }), ingress('in', 'shop.example.com', [['/', 'api']])]);
    const all = inShort(m) + m.things.map((t) => aboutIt(m, t)).join('');
    expect(all).toContain('Host/pay.example.com');
    expect(all).not.toContain('hunter2');
  });
});
