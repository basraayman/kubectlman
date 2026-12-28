import { describe, expect, it } from 'vitest';
import { besidesNames, createReach, lets, matches, type Far, type Side } from '../src/map/reach.js';

const pod = (app: string, more: Partial<Side> = {}): Side => ({ namespace: 'shop', labels: { app }, ...more });
const policy = (name: string, app: string | undefined, spec: object, namespace = 'shop') => ({
  kind: 'NetworkPolicy', metadata: { name, namespace }, spec: { podSelector: app === undefined ? {} : { matchLabels: { app } }, ...spec },
});
const like = (app: string) => ({ podSelector: { matchLabels: { app } } });
const space = (name: string) => ({ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': name } } });
const tcp = (port: number | string) => ({ protocol: 'TCP', port });
const only = (port: number, protocol = 'TCP', to = port) => ({ protocol, from: port, to });

const [web, cart, report] = [pod('web'), pod('cart'), pod('report')];
const all = (policies: object[], from: Side | undefined, to: Side | Far | undefined, spaces = new Map<string, Record<string, string>>()) => createReach(policies, spaces)(from, to);
/** What comes out of it. What each of the two says by itself has a test of its own. */
const reach = (...args: Parameters<typeof all>) => { const { leaves, enters, isAsked, ...both } = all(...args); void leaves; void enters; void isAsked; return both; };

describe('who a NetworkPolicy lets through', () => {
  it('is everybody without one', () => {
    expect(reach([], web, cart)).toEqual({ ports: 'all', by: [], out: [], into: [] });
    expect(reach([policy('other', 'cart', {}, 'elsewhere')], web, cart).ports).toBe('all');
    expect(reach([], undefined, cart).ports).toBe('all');
  });

  it('is only who it names, on the ports it names', () => {
    const rules = [policy('nobody', undefined, { policyTypes: ['Ingress'] }), policy('cart-in', 'cart', { ingress: [{ from: [like('web')], ports: [tcp(8080), { protocol: 'UDP', port: 53 }] }] })];
    expect(reach(rules, web, cart)).toEqual({ ports: [only(8080), only(53, 'UDP')], by: ['cart-in'], out: [], into: [] });
    // Nobody lets it in, and these are the ones that could have.
    expect(reach(rules, report, cart)).toEqual({ ports: [], by: [], out: [], into: ['nobody', 'cart-in'] });
    // The rules are for who comes in. Nothing is said about who goes out.
    expect(reach(rules, cart, undefined).ports).toBe('all');
  });

  it('is everybody when a rule names nobody, and nobody when there is no rule', () => {
    expect(reach([policy('p', 'cart', { ingress: [{ ports: [tcp(80)] }] })], report, cart).ports).toEqual([only(80)]);
    expect(reach([policy('p', 'cart', { ingress: [{ from: [] }] })], report, cart).ports).toBe('all');
    expect(reach([policy('p', 'cart', { ingress: [{ from: [{}] }] })], report, cart).ports).toEqual([]);
    expect(reach([policy('p', 'cart', { ingress: [] })], report, cart).ports).toEqual([]);
    // Every rule of every policy adds to it.
    expect(reach([policy('a', 'cart', { ingress: [{ from: [like('web')], ports: [tcp(1)] }, { from: [like('web')], ports: [tcp(2)] }] }), policy('b', 'cart', { ingress: [{ from: [like('web')], ports: [tcp(3)] }] })], web, cart))
      .toEqual({ ports: [only(1), only(2), only(3)], by: ['a', 'b'], out: [], into: [] });
  });

  it('takes a yes on both sides', () => {
    const out = policy('web-out', 'web', { policyTypes: ['Egress'], egress: [{ to: [like('cart')], ports: [{ port: 8000, endPort: 8100 }, tcp(1)] }] });
    const into = policy('cart-in', 'cart', { ingress: [{ from: [like('web')], ports: [tcp(8080), { port: 8090, endPort: 9000 }] }] });
    expect(reach([out, into], web, cart)).toEqual({ ports: [only(8080), only(8090, 'TCP', 8100)], by: ['web-out', 'cart-in'], out: [], into: [] });
    expect(reach([out], web, report)).toEqual({ ports: [], by: [], out: ['web-out'], into: [] });
    expect(reach([out], cart, web).ports).toBe('all');
    // Both are fine with it, and never on the same port.
    const never = [out, policy('cart-in', 'cart', { ingress: [{ ports: [tcp(5)] }] })];
    expect(reach(never, web, cart)).toEqual({ ports: [], by: [], out: ['web-out'], into: ['cart-in'] });
    expect(all(never, web, cart)).toMatchObject({ enters: [only(5)] });
    expect(all([out], web, report)).toMatchObject({ leaves: [], enters: 'all' });
  });

  it('is about who goes out too as soon as a file without a policyTypes says something about that', () => {
    expect(reach([policy('p', 'web', { egress: [{ to: [like('cart')] }] })], web, report).ports).toEqual([]);
    expect(reach([policy('p', 'web', { egress: [{ to: [like('cart')] }] })], report, web).ports).toEqual([]);
    expect(reach([policy('p', 'web', {})], web, report).ports).toBe('all');
  });

  it('knows a port by the name it has in the pod', () => {
    const named = { ports: [{ name: 'http', containerPort: 8080 }, { name: 'dns', containerPort: 53, protocol: 'UDP' }] };
    const rules = [policy('p', 'cart', { ingress: [{ ports: [tcp('http'), tcp('dns')] }] })];
    expect(reach(rules, web, pod('cart', named)).ports).toEqual([only(8080)]);
    // A pod nobody can look into may have it.
    expect(reach(rules, web, cart).ports).toBe('all');
    expect(reach([policy('p', 'cart', { ingress: [{ ports: [{ protocol: 'UDP' }] }] })], web, cart).ports).toEqual([only(1, 'UDP', 65535)]);
    expect(reach([policy('p', 'cart', { ingress: [{ ports: [tcp('80')] }] })], web, pod('cart', named)).ports).toEqual([only(80)]);
    // It lets nothing through that is there, so it is not what lets it through either.
    expect(reach([policy('p', 'cart', { ingress: [{ ports: [tcp('grpc')] }] })], web, pod('cart', named))).toEqual({ ports: [], by: [], out: [], into: ['p'] });
  });

  it('knows a namespace by its labels', () => {
    const far = pod('prometheus', { namespace: 'monitoring' });
    const by = (peer: object, spaces?: Map<string, Record<string, string>>) => reach([policy('p', 'cart', { ingress: [{ from: [peer] }] })], far, cart, spaces).ports;
    expect(by(space('monitoring'))).toBe('all');
    expect(by(space('other'))).toEqual([]);
    expect(by({ namespaceSelector: {} })).toBe('all');
    // Without a namespace it is about the pods next to it.
    expect(by(like('prometheus'))).toEqual([]);
    expect(by({ ...space('monitoring'), ...like('prometheus') })).toBe('all');
    expect(by({ ...space('monitoring'), ...like('grafana') })).toEqual([]);
    const team = { namespaceSelector: { matchLabels: { team: 'ops' } } };
    expect(by(team, new Map([['monitoring', { team: 'ops' }]]))).toBe('all');
    expect(by(team, new Map([['monitoring', { team: 'web' }]]))).toEqual([]);
    // Nobody may read what the labels are, so it may.
    expect(by(team)).toBe('all');
    expect(by({ namespaceSelector: { matchLabels: { team: 'ops', 'kubernetes.io/metadata.name': 'other' } } })).toEqual([]);
  });

  it('knows an address', () => {
    const by = (ipBlock: object, from: Side | undefined) => reach([policy('p', 'cart', { ingress: [{ from: [{ ipBlock }] }] })], from, cart).ports;
    const at = (ip: string) => pod('web', { ips: [ip] });
    expect(by({ cidr: '10.1.0.0/16' }, at('10.1.2.3'))).toBe('all');
    expect(by({ cidr: '10.1.0.0/16' }, at('10.2.2.3'))).toEqual([]);
    expect(by({ cidr: '10.1.0.0/16', except: ['10.1.2.0/24'] }, at('10.1.2.3'))).toEqual([]);
    expect(by({ cidr: 'fd00::/8' }, at('fd00::1'))).toBe('all');
    // One without an address yet, and somebody outside, can have any. Then it's open for the ones in there.
    const some = [{ protocol: '', from: 1, to: 65535, at: 'in 10.1.0.0/16' }];
    expect(by({ cidr: '10.1.0.0/16' }, web)).toEqual(some);
    expect(by({ cidr: '10.1.0.0/16' }, undefined)).toEqual(some);
    expect([by({ cidr: '0.0.0.0/0' }, undefined), by({ cidr: '::/0' }, undefined)]).toEqual(['all', 'all']);
    expect(reach([policy('p', 'web', { policyTypes: ['Egress'], egress: [{ to: [like('cart')] }] })], web, undefined)).toEqual({ ports: [], by: [], out: ['p'], into: [] });
  });

  it('keeps with a port which addresses that is for', () => {
    const block = (cidr: string, except?: string[]) => ({ ipBlock: { cidr, ...(except && { except }) } });
    const out = (...egress: object[]) => all([policy('p', 'web', { policyTypes: ['Egress'], egress })], web, undefined).ports;
    const db = { to: [block('10.20.0.0/16')], ports: [tcp(5432)] };
    expect(out(db, { to: [block('0.0.0.0/0')], ports: [tcp(443)] })).toEqual([only(443), { ...only(5432), at: 'in 10.20.0.0/16' }]);
    expect(out({ to: [block('0.0.0.0/0', ['10.0.0.0/8', '172.16.0.0/12'])], ports: [tcp(443)] })).toEqual([{ ...only(443), at: 'outside 10.0.0.0/8 and 172.16.0.0/12' }]);
    expect(out({ to: [block('10.20.0.0/16', ['10.20.5.0/24']), block('10.30.0.0/16')] })).toEqual([{ protocol: '', from: 1, to: 65535, at: 'in 10.20.0.0/16 and outside 10.20.5.0/24, or in 10.30.0.0/16' }]);
    // What is open for every address is open for these.
    expect(out(db, { ports: [{ ...tcp(5000), endPort: 6000 }] })).toEqual([only(5000, 'TCP', 6000)]);
    expect(out(db, { ports: [{ protocol: 'UDP', port: 5000, endPort: 6000 }] })).toEqual([only(5000, 'UDP', 6000), { ...only(5432), at: 'in 10.20.0.0/16' }]);
    expect(out(db, {})).toBe('all');
    // A pod is let in for what it is, and then it doesn't matter which address it has.
    const into = (from: object[]) => all([policy('p', 'cart', { ingress: [{ from, ports: [tcp(80)] }] })], web, cart).ports;
    expect([into([block('10.1.0.0/16'), like('web')]), into([block('10.1.0.0/16')])]).toEqual([[only(80)], [{ ...only(80), at: 'in 10.1.0.0/16' }]]);
    // With a rule at both ends it takes both.
    const both = [policy('a', 'web', { policyTypes: ['Egress'], egress: [{ to: [block('10.1.0.0/16')] }] }), policy('b', 'cart', { ingress: [{ from: [block('10.2.0.0/16')], ports: [tcp(80)] }] })];
    expect(all(both, web, cart).ports).toEqual([{ ...only(80), at: 'in 10.1.0.0/16, and the one it comes from in 10.2.0.0/16' }]);
  });

  it('knows somewhere outside by its address', () => {
    const block = (cidr: string) => ({ ipBlock: { cidr } });
    const out = (address: string, ...to: object[]) => all([policy('p', 'web', { policyTypes: ['Egress'], egress: [{ to, ports: [tcp('http')] }] })], web, { address });
    expect(out('10.20.0.5', block('10.20.0.0/16'))).toMatchObject({ ports: 'all', by: ['p'] });
    expect(out('10.9.9.9', block('10.20.0.0/16'))).toMatchObject({ ports: [], by: [], out: ['p'], into: [] });
    // It is no pod, so nothing that picks pods is about it.
    expect(out('10.9.9.9', { namespaceSelector: {} }, { podSelector: {} }).ports).toEqual([]);
    expect(all([policy('p', 'web', { policyTypes: ['Ingress'] })], web, { address: '10.9.9.9' }).ports).toBe('all');
  });

  it('is of no use to a pod on the network of its node', () => {
    const proxy = pod('proxy', { hostNetwork: true });
    expect(reach([policy('nobody', undefined, { policyTypes: ['Ingress', 'Egress'] })], proxy, pod('dns', { hostNetwork: true })).ports).toBe('all');
    // What the others make of it differs from one network to the next, so nothing is said to be in the way.
    expect(reach([policy('p', 'cart', { ingress: [{ from: [like('web')], ports: [tcp(80)] }] })], proxy, cart).ports).toEqual([only(80)]);
  });

  it('makes nothing of what is not one', () => {
    for (const spec of [null, 'x', { podSelector: 'x', ingress: 'y' }, { podSelector: {}, ingress: [null, { from: 'x', ports: [null, 3] }] }]) {
      expect(() => reach([{ metadata: { name: 'p', namespace: 'shop' }, spec }, null as unknown as object, {}], web, cart)).not.toThrow();
    }
    expect(reach([{ metadata: { name: 'p', namespace: 'shop' }, spec: { podSelector: {}, ingress: [{ from: [{ ipBlock: { cidr: 'nonsense' } }] }] } }], pod('web', { ips: ['10.1.1.1'] }), cart).ports).toBe('all');
    for (const [ipBlock, at] of [[{}, 'in undefined'], [{ cidr: 7, except: 'x' }, 'in 7'], [{ cidr: '10.0.0.0/8', except: [null, 3] }, 'in 10.0.0.0/8']] as const) {
      expect(all([policy('p', 'cart', { ingress: [{ from: [{ ipBlock }] }] })], undefined, cart).ports).toMatchObject([{ at }]);
    }
  });
});

describe('what is let through', () => {
  it('is a port in one of the ranges, with the same protocol', () => {
    expect(lets('all', 'TCP', 1)).toBe(true);
    const ports = [only(80), only(8000, 'TCP', 8100), only(53, 'UDP')];
    expect([80, 81, 8000, 8050, 8100, 8101, 53].map((port) => lets(ports, 'TCP', port))).toEqual([true, false, true, true, true, false, false]);
    expect(lets(ports, 'UDP', 53)).toBe(true);
    // One without a protocol is for each of them.
    expect(['TCP', 'UDP'].map((protocol) => lets([only(80, '')], protocol, 80))).toEqual([true, true]);
  });

  it('is no more than a question for a name when it is only that port, and not when that one is in a range', () => {
    expect(besidesNames('all')).toBe('all');
    expect(besidesNames([only(53, 'UDP'), only(53), only(80), only(53, 'TCP', 100), only(1, 'TCP', 53)])).toEqual([only(80), only(53, 'TCP', 100), only(1, 'TCP', 53)]);
  });
});

describe('a selector', () => {
  it('matches labels the way Kubernetes does', () => {
    const labels = { app: 'web', tier: 'front' };
    expect(matches({}, labels)).toBe(true);
    expect(matches(undefined, labels)).toBe(false);
    expect(matches({ matchLabels: { app: 'web', tier: 'front' } }, labels)).toBe(true);
    expect(matches({ matchLabels: { app: 'web', tier: 'back' } }, labels)).toBe(false);
    const by = (key: string, operator: string, values?: string[]) => matches({ matchExpressions: [{ key, operator, values }] }, labels);
    expect([by('app', 'In', ['x', 'web']), by('app', 'In', ['x']), by('app', 'NotIn', ['x']), by('app', 'NotIn', ['web']), by('gone', 'NotIn', ['web'])]).toEqual([true, false, true, false, true]);
    expect([by('app', 'Exists'), by('gone', 'Exists'), by('gone', 'DoesNotExist'), by('app', 'DoesNotExist'), by('app', 'Gt', ['1'])]).toEqual([true, false, true, false, false]);
  });
});
