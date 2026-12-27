import { describe, expect, it } from 'vitest';
import { createReach, lets, matches, type Side } from '../src/map/reach.js';

const pod = (app: string, more: Partial<Side> = {}): Side => ({ namespace: 'shop', labels: { app }, ...more });
const policy = (name: string, app: string | undefined, spec: object, namespace = 'shop') => ({
  kind: 'NetworkPolicy', metadata: { name, namespace }, spec: { podSelector: app === undefined ? {} : { matchLabels: { app } }, ...spec },
});
const like = (app: string) => ({ podSelector: { matchLabels: { app } } });
const space = (name: string) => ({ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': name } } });
const tcp = (port: number | string) => ({ protocol: 'TCP', port });
const only = (port: number, protocol = 'TCP', to = port) => ({ protocol, from: port, to });

const [web, cart, report] = [pod('web'), pod('cart'), pod('report')];
const all = (policies: object[], from: Side | undefined, to: Side | undefined, spaces = new Map<string, Record<string, string>>()) => createReach(policies, spaces)(from, to);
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
    // One without an address yet, and somebody outside, can have any.
    expect(by({ cidr: '10.1.0.0/16' }, web)).toBe('all');
    expect(by({ cidr: '10.1.0.0/16' }, undefined)).toBe('all');
    expect(reach([policy('p', 'web', { policyTypes: ['Egress'], egress: [{ to: [like('cart')] }] })], web, undefined)).toEqual({ ports: [], by: [], out: ['p'], into: [] });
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
  });
});

describe('what is let through', () => {
  it('is a port in one of the ranges, with the same protocol', () => {
    expect(lets('all', 'TCP', 1)).toBe(true);
    const ports = [only(80), only(8000, 'TCP', 8100), only(53, 'UDP')];
    expect([80, 81, 8000, 8050, 8100, 8101, 53].map((port) => lets(ports, 'TCP', port))).toEqual([true, false, true, true, true, false, false]);
    expect(lets(ports, 'UDP', 53)).toBe(true);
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
