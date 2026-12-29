import { describe, expect, it } from 'vitest';
import { compareIn, type Comparison, type Setting } from '../src/map/compare.js';
import { autoscaler, claim, cronJob, deployment, ingress, letsIn, plain, podsOf, service, shop, type Json } from './shop.js';

const ALL = ['Pod', 'Deployment', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job', 'Service', 'ConfigMap', 'PersistentVolumeClaim', 'NetworkPolicy', 'Ingress', 'HorizontalPodAutoscaler', 'Event', 'Namespace'];
const compare = (left: Json[], right: Json[], { read = ALL, namespace = 'shop' }: { read?: string[]; namespace?: string } = {}): Comparison =>
  compareIn({ namespace: 'shop', objects: left, read: ALL }, { namespace, objects: right, read });
const rowsOf = ({ things }: Comparison): string[] => things.flatMap(({ kind, name, on, settings }) => (on === 'both' ? settings.map((s) => `${name}: ${s.name}: ${s.left ?? '-'} | ${s.right ?? '-'}`) : [`${kind} ${name} only ${on}`]));
const spec = (d: Json): Json => ((d.spec as Json).template as { spec: Json }).spec;
const container = (d: Json): Json => (spec(d).containers as Json[])[0]!;
/** The settings that differ between two of these. */
function between(change: (d: Json) => void, made: Parameters<typeof deployment>[1] = {}): Setting[] {
  const [a, b] = [deployment('web', made), deployment('web', made)];
  change(b);
  return compare([a], [b]).things[0]?.settings ?? [];
}

describe('two that are the same', () => {
  it('have nothing but their names', () => {
    const got = compare(shop, shop);
    expect(got.things).toEqual([]);
    expect(got.same).toContainEqual({ kind: 'Deployment', name: 'web' });
    expect(got.same).toContainEqual({ kind: 'ConfigMap', name: 'old-banner' });
  });

  it('are still the same with what a cluster fills in by itself', () => {
    const inCluster = (n: string): Json[] => {
      const web = deployment('web'), web80 = service('web', 80, 8080, { clusterIP: `10.0.0.${n}`, clusterIPs: [`10.0.0.${n}`] }), files = claim('files', '1Gi');
      Object.assign(web.metadata as Json, {
        uid: n, resourceVersion: n, generation: Number(n), creationTimestamp: `2026-12-0${n}T00:00:00Z`, managedFields: [{ manager: n }],
        annotations: { 'deployment.kubernetes.io/revision': n, 'kubectl.kubernetes.io/last-applied-configuration': n },
      });
      ((web.spec as Json).template as Json).metadata = { labels: { app: 'web', 'pod-template-hash': n }, annotations: { 'kubectl.kubernetes.io/restartedAt': n } };
      (web80.spec as { ports: Json[] }).ports[0]!.nodePort = 30000 + Number(n);
      Object.assign(files.spec as Json, { volumeName: `pvc-${n}` });
      Object.assign(files.metadata as Json, { annotations: { 'pv.kubernetes.io/bind-completed': n, 'volume.kubernetes.io/selected-node': n } });
      return [{ ...web, status: { replicas: Number(n) } }, web80, files, ...podsOf(web, [n])];
    };
    expect(compare(inCluster('1'), inCluster('2'))).toMatchObject({ things: [], same: [{ name: 'web' }, { name: 'files' }, { name: 'web' }] });
  });

  it('can be in namespaces with another name', () => {
    const there = shop.map((o) => ({ ...o, metadata: { ...(o.metadata as Json), namespace: 'shop-prod' } }));
    expect(compare(shop, there, { namespace: 'shop-prod' }).things).toEqual([]);
    // And what is in another one isn't in this one.
    expect(compare([...shop, ...there, { ...there[0]!, metadata: { name: 'more', namespace: 'shop-prod' } }], shop).things).toEqual([]);
  });

  it('can have their containers and settings in another order', () => {
    const [a, b] = [deployment('web', { env: { A: '1', B: '2' } }), deployment('web', { env: { B: '2', A: '1' } })];
    (spec(a).containers as Json[]).push({ name: 'proxy', image: 'envoy:1' });
    (spec(b).containers as Json[]).unshift({ name: 'proxy', image: 'envoy:1' });
    expect(compare([a], [b]).things).toEqual([]);
    const from = (ref: Json) => (d: Json): void => { container(d).env = [{ name: 'A', valueFrom: { configMapKeyRef: ref } }]; };
    const [c, d] = [deployment('web'), deployment('web')];
    from({ name: 'x', key: 'y' })(c);
    from({ key: 'y', name: 'x' })(d);
    expect(compare([c], [d]).things).toEqual([]);
  });

  it('can say nothing in two ways', () => {
    expect(between((b) => { Object.assign(container(b), { resources: {}, args: [] }); })).toEqual([]);
  });
});

describe('a setting that differs', () => {
  it('has the name people know it by', () => {
    const [a, b] = [deployment('web', { env: { CURRENCY: 'EUR' }, replicas: 2 }), deployment('web', { env: { CURRENCY: 'EUR, USD' }, replicas: 6 })];
    Object.assign(container(a), { image: 'nginx:1.29.4', resources: { limits: { memory: '256Mi', cpu: '1' }, requests: { memory: '64Mi' } } });
    Object.assign(container(b), { image: 'nginx:1.27.0', resources: { limits: { memory: '1Gi', cpu: '2' }, requests: { memory: '128Mi' } } });
    expect(rowsOf(compare([a], [b]))).toEqual([
      'web: image: nginx:1.29.4 | nginx:1.27.0', 'web: replicas: 2 | 6', 'web: memory limit: 256Mi | 1Gi', 'web: memory request: 64Mi | 128Mi', 'web: cpu limit: 1 | 2', 'web: CURRENCY: EUR | EUR, USD',
    ]);
  });

  it('says which container it is of, when there are more', () => {
    const [a, b] = ['1', '2'].map((n) => { const d = deployment('web'); (spec(d).containers as Json[]).push({ name: 'proxy', image: `envoy:${n}` }); return d; });
    expect(rowsOf(compare([a!], [b!]))).toEqual(['web: proxy: image: envoy:1 | envoy:2']);
    // Also when only one of the two has more.
    expect(rowsOf(compare([deployment('web')], [(() => { const d = structuredClone(b!); container(d).image = 'nginx:9'; return d; })()]))).toEqual([expect.stringMatching(/^web: web: image: .* \| nginx:9$/), 'web: container proxy: - | envoy:2']);
  });

  it('comes after the environment when it is not one of those people look for first', () => {
    expect(between((b) => { container(b).args = ['b']; container(b).env = [{ name: 'ZONE', value: 'b' }]; }, { args: ['a'], env: { ZONE: 'a' } }).map((s) => s.name)).toEqual(['ZONE', 'args']);
  });

  it('is said once when Kubernetes has two names for it', () => {
    const as = (name: string): Json => { const d = deployment('web'); Object.assign(spec(d), { serviceAccountName: name, serviceAccount: name }); return d; };
    expect(rowsOf(compare([as('one')], [as('two')]))).toEqual(['web: serviceAccountName: one | two']);
  });

  it('can be that a Service has no address on purpose', () => {
    expect(rowsOf(compare([service('db', 80, 80, { clusterIP: 'None' })], [service('db', 80, 80, { clusterIP: '10.0.0.1' })]))).toEqual(['db: clusterIP: None | -']);
  });

  it('can be which Secret it uses, because that is only a name', () => {
    const uses = (name: string): Json => { const d = deployment('web'); spec(d).volumes = [{ name: 'tls', secret: { secretName: name } }]; return d; };
    expect(rowsOf(compare([uses('one')], [uses('two')]))).toEqual(['web: volume tls: secret.secretName: one | two']);
  });

  it('can be a word near a flag for a password', () => {
    expect(between((b) => { container(b).args = ['--password=x', 'work']; }, { args: ['--password=x', 'serve'] })).toMatchObject([{ left: expect.stringMatching(/ serve$/), right: expect.stringMatching(/ work$/) }]);
    expect(between((b) => { container(b).args = ['--auth', '--level=2']; }, { args: ['--auth', '--level=1'] })).toEqual([{ name: 'args', left: '--auth --level=1', right: '--auth --level=2' }]);
  });

  it('is about the whole list when its parts have nothing to tell them apart', () => {
    const [tcp, udp] = ['TCP', 'UDP'].map((protocol) => ({ containerPort: 53, protocol }));
    const has = (ports: Json[]): Json => { const d = deployment('dns'); container(d).ports = ports; return d; };
    expect(rowsOf(compare([has([tcp!, udp!])], [has([udp!])]))).toEqual(['dns: ports: containerPort: 53, protocol: TCP, containerPort: 53, protocol: UDP | containerPort: 53, protocol: UDP']);
  });

  it('is one row for a part that only one of them has', () => {
    expect(between((b) => { container(b).readinessProbe = { httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 5 }; }))
      .toEqual([{ name: 'readinessProbe', right: 'httpGet: path: /healthz, port: 8080; periodSeconds: 5' }]);
    expect(between((b) => { (spec(b).containers as Json[]).push({ name: 'proxy', image: 'envoy:1', args: ['-c', 'x'] }); })).toEqual([{ name: 'container proxy', right: 'envoy:1' }]);
  });

  it('is said in its own words when nobody has better ones', () => {
    expect(between((b) => { (b.spec as Json).strategy = { type: 'Recreate' }; })).toEqual([{ name: 'strategy', right: 'type: Recreate' }]);
    expect(between((b) => { container(b).args = ['--level', 'debug']; }, { args: ['--level', 'info'] })).toEqual([{ name: 'args', left: '--level info', right: '--level debug' }]);
    expect(between((b) => { (b.metadata as Json).labels = { team: 'a' }; })).toEqual([{ name: 'label team', right: 'a' }]);
    expect(between((b) => { spec(b).nodeSelector = { disk: 'ssd' }; })).toEqual([{ name: 'nodeSelector', right: 'disk: ssd' }]);
  });

  it('can be about where a value comes from', () => {
    const from = (what: Json) => (d: Json): void => { container(d).env = [{ name: 'LEVEL', valueFrom: what }]; };
    expect(between(from({ configMapKeyRef: { name: 'web', key: 'level' } }), { env: { LEVEL: 'info' } })).toEqual([{ name: 'LEVEL', left: 'info', right: 'level from the ConfigMap web' }]);
    expect(between(from({ secretKeyRef: { name: 'web', key: 'level' } }), { env: { LEVEL: 'info' } })).toEqual([{ name: 'LEVEL', left: 'info', right: 'level from the Secret web' }]);
  });

  it('is there for what is not a workload too', () => {
    expect(rowsOf(compare(
      [service('web', 80, 8080), ingress('shop', 'shop.test', [['/', 'web', 80]]), cronJob('clean', '0 3 * * *'), claim('files', '1Gi'), autoscaler('web', 1, 3), letsIn('in', 'web', [{ podSelector: { matchLabels: { app: 'a' } } }], 80)],
      [service('web', 80, 9090), ingress('shop', 'shop.test', [['/', 'web', 80], ['/api', 'api', 80]]), cronJob('clean', '0 4 * * *'), claim('files', '2Gi'), autoscaler('web', 2, 3), letsIn('in', 'web', [{ podSelector: { matchLabels: { app: 'b' } } }], 80)],
    ))).toEqual([
      'clean: schedule: 0 3 * * * | 0 4 * * *', 'files: storage: 1Gi | 2Gi',
      expect.stringMatching(/^in: ingress: .*app: a, .* \| .*app: b, /), 'shop: shop.test/api: - | api, port 80', 'web: minReplicas: 1 | 2', 'web: port 80: targetPort: 8080 | 9090',
    ]);
  });

  it('is not the number of copies when something else sets that', () => {
    const [a, b] = [deployment('web', { replicas: 2 }), deployment('web', { replicas: 6 })];
    expect(rowsOf(compare([a, autoscaler('web', 1, 9)], [b, autoscaler('web', 1, 9)]))).toEqual([]);
    expect(rowsOf(compare([a], [b, autoscaler('web', 1, 9)]))).toEqual(['web: replicas: 2 | as many as web needs', 'HorizontalPodAutoscaler web only right']);
  });
});

describe('something that is on one side only', () => {
  it('is said once, and not with all it has', () => {
    const got = compare([deployment('web'), deployment('search')], [deployment('web'), plain('ConfigMap', 'flags')]);
    expect(got.things).toEqual([{ kind: 'Deployment', name: 'search', on: 'left', settings: [] }, { kind: 'ConfigMap', name: 'flags', on: 'right', settings: [] }]);
  });

  it('is not said of what could not be read on the other side', () => {
    const got = compare([deployment('web'), plain('ConfigMap', 'flags')], [deployment('web')], { read: ALL.filter((kind) => kind !== 'ConfigMap') });
    expect([rowsOf(got), got.skipped]).toEqual([[], ['ConfigMap']]);
  });

  it('is not said when there was nothing to go by', () => {
    expect(compare([deployment('web')], [], { read: ['Namespace'] })).toEqual({ things: [], same: [], isRead: false, skipped: [] });
  });

  it('leaves out what something else made, and what every namespace has', () => {
    const web = deployment('web'), owned = { ...plain('ConfigMap', 'made'), metadata: { name: 'made', namespace: 'shop', ownerReferences: [{ kind: 'Page', name: 'p' }] } };
    expect(compare([web, ...podsOf(web, ['a']), owned, plain('ConfigMap', 'kube-root-ca.crt')], [web])).toMatchObject({ things: [], same: [{ name: 'web' }] });
  });
});

describe('what may never be in it', () => {
  const said = (left: Json[], right: Json[]): string => { const got = compare(left, right); expect(got.things.length).toBeGreaterThan(0); return JSON.stringify(got); };
  const both = (put: (d: Json, secret: string) => void): string => {
    const [a, b] = ['hunter2', 'hunter3'].map((secret) => { const d = deployment('web'); put(d, secret); return d; });
    return said([a!], [b!]);
  };

  it('is a password in a setting: it says that they differ, and not what they are', () => {
    const got = both((d, s) => { container(d).env = [{ name: 'DB_PASSWORD', value: s }]; });
    expect(got).toContain('{"name":"DB_PASSWORD","left":"not shown","right":"not shown"}');
    expect(got).not.toContain('hunter');
  });

  it.each<[string, (d: Json, secret: string) => void]>([
    ['an address with a password', (d, s) => { container(d).env = [{ name: 'DB_URL', value: `postgres://app:${s}@db/shop` }]; }],
    ['a flag', (d, s) => { container(d).args = [`--password=${s}`]; }],
    ['the word after a flag', (d, s) => { container(d).args = ['--db-password', s, '--level', 'info']; }],
    ['a command for a shell', (d, s) => { container(d).command = ['sh', '-c', `PASSWORD=${s} ./run`]; }],
    ['a header of a probe', (d, s) => { container(d).livenessProbe = { httpGet: { path: '/', port: 80, httpHeaders: [{ name: 'Authorization', value: `Basic ${s}` }] } }; }],
    ['an annotation', (d, s) => { (d.metadata as Json).annotations = { 'example.com/api-token': s }; }],
    ['a long annotation, which can be a whole file', (d, s) => { (d.metadata as Json).annotations = { 'example.com/snippet': `auth_basic on;\nset $x ${s};` }; }],
    ['a long annotation on one line', (d, s) => { (d.metadata as Json).annotations = { 'example.com/snippet': `${'x '.repeat(100)}${s}` }; }],
    ['a value of a part that only one of them has', (d, s) => { if (s === 'hunter3') (spec(d).containers as Json[])[0]!.env = [{ name: 'API_TOKEN', value: s }]; }],
  ])('is a password in %s', (_, put) => { expect(both(put)).not.toContain('hunter'); });

  it('is what is in a ConfigMap: it says which key differs', () => {
    const map = (data: Json): Json => plain('ConfigMap', 'web', { data });
    const got = compare([map({ 'app.yaml': 'a: hunter2', same: 'x', gone: 'hunter2' })], [map({ 'app.yaml': 'a: hunter3', same: 'x', new: 'hunter3' })]);
    expect(got.things).toEqual([{ kind: 'ConfigMap', name: 'web', on: 'both', settings: [
      { name: 'app.yaml', left: 'not shown', right: 'not shown' }, { name: 'gone', left: 'not shown' }, { name: 'new', right: 'not shown' },
    ] }]);
    const file = (s: string): Json => ({ ...plain('ConfigMap', 'web'), binaryData: { logo: s } });
    expect(rowsOf(compare([file('aHVudGVyMg==')], [file('aHVudGVyMw==')]))).toEqual(['web: logo: not shown | not shown']);
  });

  it('is anything of a Secret', () => {
    const secret = (s: string): Json => ({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'key', namespace: 'shop' }, data: { key: s } });
    expect(JSON.stringify(compareIn({ namespace: 'shop', objects: [secret('hunter2')], read: [...ALL, 'Secret'] }, { namespace: 'shop', objects: [secret('hunter3')], read: [...ALL, 'Secret'] }))).not.toContain('key');
  });
});

it('shows where two long texts part ways', () => {
  const long = 'x'.repeat(5000);
  const [setting] = between((b) => { container(b).args = [`${long}b`]; }, { args: [`${long}a`] });
  expect([setting!.left!.length < 500, setting!.left!.endsWith('a'), setting!.right!.endsWith('b')]).toEqual([true, true, true]);
});
