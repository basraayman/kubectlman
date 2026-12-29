import { describe, expect, it } from 'vitest';
import { attentionIn, type Attention, type Row } from '../src/map/attention.js';
import { NOW, autoscaler, claim, crashing, cronJob, deployment, from, ingress, letsIn, node, plain, podsOf, service, shop, workload, type Json } from './shop.js';

/** Secrets are never read, so nothing can be said about one that isn't there. */
const ALL = ['Pod', 'Deployment', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job', 'Service', 'ConfigMap', 'PersistentVolumeClaim', 'NetworkPolicy', 'Ingress'];
const look = (objects: Json[], more: Partial<Parameters<typeof attentionIn>[1]> = {}): Attention => attentionIn(objects, { namespace: 'shop', now: NOW, read: ALL, ...more });
const short = (rows: Row[]) => rows.map((r) => `${r.state} ${r.kind}/${r.name}`);
const row = (rows: Row[], name: string): Row | undefined => rows.find((r) => r.name === name);
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

/** Nothing is wrong with one of these: two copies, a probe and a limit. */
const GOOD = { port: 8080, replicas: 2 };
function sound(name: string, made: Parameters<typeof deployment>[1] = {}): Json {
  const d = deployment(name, { ...GOOD, ...made });
  const [c] = ((d.spec as Json).template as { spec: { containers: Json[] } }).spec.containers;
  Object.assign(c!, { readinessProbe: { httpGet: { path: '/', port: 8080 } }, resources: { limits: { memory: '64Mi' } } });
  return d;
}
const container = (d: Json): Json => ((d.spec as Json).template as { spec: { containers: Json[] } }).spec.containers[0]!;
const placed = (minutes: number): Json => ({ type: 'PodScheduled', status: 'True', lastTransitionTime: ago(minutes) });
const noImage = (minutes = 4): Json => ({
  phase: 'Pending', conditions: [placed(minutes), { type: 'Ready', status: 'False', lastTransitionTime: ago(minutes) }],
  containerStatuses: [{ name: 'it', image: 'nginx:1.99', ready: false, restartCount: 0, state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image "nginx:1.99": ErrImagePull: not found' } } }],
});
const inits = (minutes = 4): Json => ({
  phase: 'Pending', conditions: [placed(minutes), { type: 'Ready', status: 'False', lastTransitionTime: ago(minutes) }],
  initContainerStatuses: [{ name: 'build-index', ready: false, restartCount: 0, state: { running: { startedAt: ago(1) } } }], containerStatuses: [{ name: 'it', ready: false, restartCount: 0, state: { waiting: { reason: 'PodInitializing' } } }],
});
/** Somebody who calls it, by its Service. */
const callerOf = (name: string, who = 'web'): Json[] => { const d = sound(who, { env: { URL: `http://${name}` } }); return [d, ...podsOf(d, ['n', 'n'])]; };

describe('what is wrong now', () => {
  it('is nothing when all is well', () => {
    const web = sound('web');
    expect(look([web, ...podsOf(web, ['a', 'b']), service('web', 80, 8080)])).toEqual({ now: [], risks: [], count: 4, quiet: [] });
  });

  it('is what is stuck, with the reason, since when and who needs it', () => {
    const checkout = sound('checkout', { replicas: 1 });
    const { now } = look([checkout, ...podsOf(checkout, ['a'], noImage()), service('checkout', 80, 8080), ...callerOf('checkout')]);
    expect(now).toEqual([{
      state: 'Stuck', kind: 'Deployment', name: 'checkout', namespace: 'shop', ready: '0 of 1 ready', says: 'Cannot get the image nginx:1.99: not found.',
      more: 'for 4 minutes · web needs it', pod: 'checkout-6c8f9-a', helps: ['map', 'edit'],
    }]);
  });

  it('is what is starting, and that comes after what is stuck', () => {
    const [a, b] = [sound('a', { replicas: 1 }), sound('b', { replicas: 1 })];
    const { now } = look([a, ...podsOf(a, ['n'], inits()), b, ...podsOf(b, ['n'], noImage())]);
    expect(short(now)).toEqual(['Stuck Deployment/b', 'Starting Deployment/a']);
    // A name stays as it is written, and what runs has something to read.
    expect(now[1]).toMatchObject({ says: 'build-index has to finish first (1 of 1).', more: 'for 4 minutes', helps: ['logs'] });
  });

  it('has the logs of the pod that is in trouble, and does not say when it began for one that starts again and again', () => {
    const cart = sound('cart', { replicas: 3 });
    const [well, ill] = [podsOf(cart, ['a', 'b']), podsOf(cart, ['a', 'b', 'c'], crashing('no such table'))[2]!];
    expect(look([cart, ...well, ill]).now).toEqual([expect.objectContaining({
      ready: '2 of 3 ready', says: 'Stops with exit code 1, and was restarted 12 times so far: no such table.', pod: 'cart-6c8f9-c', helps: ['logs', 'edit'],
    })]);
    expect(look([cart, ...well, ill]).now[0]).not.toHaveProperty('more');
  });

  it('has the reason of the pod that is worst, and not of one that is on its way', () => {
    const cart = sound('cart');
    const { now } = look([cart, ...podsOf(cart, ['a'], inits()), podsOf(cart, ['a', 'b'], noImage())[1]!]);
    expect(now).toEqual([expect.objectContaining({ state: 'Stuck', pod: 'cart-6c8f9-b', says: 'Cannot get the image nginx:1.99: not found.' })]);
  });

  it('says it when there are no pods to say it', () => {
    const web = sound('web');
    const refused = { ...web, status: { conditions: [{ type: 'ReplicaFailure', status: 'True', lastTransitionTime: ago(90), message: 'pods "web-1" is forbidden: exceeded quota: small' }] } };
    expect(look([refused]).now).toEqual([expect.objectContaining({ state: 'Stuck', ready: '0 of 2 ready', says: 'Cannot make its pods: exceeded quota: small.', more: 'for 90 minutes', helps: ['map', 'edit'] })]);
  });

  it('has the last run of a CronJob that failed, which nobody can edit into working', () => {
    const report = cronJob('report', '*/5 * * * *');
    const job = { ...workload('Job', 'report-1'), metadata: { name: 'report-1', namespace: 'shop', creationTimestamp: ago(3), ownerReferences: [{ kind: 'CronJob', name: 'report', controller: true }] } };
    const failed = { ...job, status: { conditions: [{ type: 'Failed', status: 'True', lastTransitionTime: ago(2), message: 'Job has reached the specified backoff limit' }] } };
    const ended = { phase: 'Failed', containerStatuses: [{ name: 'it', restartCount: 0, state: { terminated: { exitCode: 2 } } }] };
    expect(look([report, failed, ...podsOf(job, ['n'], ended)]).now).toEqual([expect.objectContaining({ state: 'Failed', kind: 'CronJob', name: 'report', says: 'Stopped with exit code 2.', helps: ['logs', 'map'] })]);
  });

  it('does not count pods that failed once another one took their place', () => {
    const web = sound('web');
    const gone = podsOf(web, ['a', 'b', 'c'], { phase: 'Failed', reason: 'Evicted', message: 'The node was low on resource: memory.' })[2]!;
    expect(look([web, ...podsOf(web, ['a', 'b']), gone]).now).toEqual([]);
    // One that is on its way in an update is another matter, also when there are enough that work.
    const next = podsOf(web, ['a', 'b', 'c'], noImage())[2]!;
    expect(short(look([web, ...podsOf(web, ['a', 'b']), next]).now)).toEqual(['Stuck Deployment/web']);
  });

  it('is what does not run, but waits too: a disk, a load balancer, something that should have been gone', () => {
    const disk = plain('PersistentVolumeClaim', 'files', { status: { phase: 'Pending' } });
    const event = { kind: 'Event', metadata: { name: 'e', namespace: 'shop' }, type: 'Warning', reason: 'ProvisioningFailed', message: 'no such storage class', lastTimestamp: ago(1), involvedObject: { kind: 'PersistentVolumeClaim', name: 'files', namespace: 'shop' } };
    const old = { ...plain('ConfigMap', 'stays'), metadata: { name: 'stays', namespace: 'shop', deletionTimestamp: ago(30), finalizers: ['example.com/keep'] } };
    const { now } = look([disk, event, old, service('lb', 80, 80, { type: 'LoadBalancer', selector: null })]);
    expect(now.map((r) => [r.state, r.name, r.says, r.helps])).toEqual([
      ['Stuck', 'files', 'No such storage class.', ['describe']],
      ['Stuck', 'lb', 'Has no address after 26d, and nothing says that it is working on one.', ['describe']],
      ['Stuck', 'stays', 'Should have been gone 30m ago. It waits for example.com/keep.', ['describe']],
    ]);
    // It has its time in the words already.
    expect(now[1]).not.toHaveProperty('more');
  });

  it('leaves out a disk that waits for somebody to use it', () => {
    const disk = plain('PersistentVolumeClaim', 'files', { status: { phase: 'Pending' } });
    const event = { kind: 'Event', metadata: { name: 'e', namespace: 'shop' }, type: 'Normal', reason: 'WaitForFirstConsumer', message: 'waiting', lastTimestamp: ago(1), involvedObject: { kind: 'PersistentVolumeClaim', name: 'files', namespace: 'shop' } };
    expect(look([disk, event]).now).toEqual([]);
  });

  it('is who gets no answer, in the words of the map', () => {
    const { now } = look(shop);
    expect(short(now)).toEqual(['Stuck Deployment/checkout', 'Broken Deployment/cart', 'Broken Service/search']);
    expect(row(now, 'cart')).toMatchObject({ says: expect.stringMatching(/^cart needs postgres.* But /), helps: ['map'] });
    expect(row(now, 'search')).toMatchObject({ says: expect.stringMatching(/^The Service search looks for pods with app=search-api, and there are none\./), more: 'web needs it', helps: ['map', 'edit'] });
  });

  it('goes by the labels of the namespace, for a rule that lets in some of them', () => {
    const cart = sound('cart'), blocked = (team: string): string[] => short(look([
      { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'shop', labels: { team } } }, cart, ...podsOf(cart, ['a', 'b']), service('cart', 80, 8080), ...callerOf('cart'),
      letsIn('cart-in', 'cart', [{ namespaceSelector: { matchLabels: { team: 'a' } } }], 8080),
    ]).now);
    expect([blocked('a'), blocked('b')]).toEqual([[], ['Broken Deployment/web']]);
  });

  it('is an address that leads to nothing', () => {
    const web = sound('web');
    const { now } = look([web, ...podsOf(web, ['a', 'b']), service('web', 80, 8080), ingress('shop', 'shop.example', [['/', 'web'], ['/api', 'api']])]);
    expect(now).toEqual([expect.objectContaining({ state: 'Broken', kind: 'Ingress', name: 'shop', says: expect.stringMatching(/goes to the Service api, and there is none by that name/), helps: ['map', 'edit'] })]);
  });
});

describe('what could go wrong', () => {
  const risksOf = (objects: Json[], more = {}): Row[] => look(objects, more).risks;

  it('is one copy that others need', () => {
    const cart = sound('cart', { replicas: 1 });
    const alone = [cart, ...podsOf(cart, ['a']), service('cart', 80, 8080)];
    expect(risksOf([...alone, ...callerOf('cart'), ...callerOf('cart', 'checkout')])).toEqual([{
      state: 'Risk', sort: 'copy', kind: 'Deployment', name: 'cart', namespace: 'shop', says: 'Has one copy. When its node goes away, so does cart.', more: 'web and checkout need it', helps: ['scale'],
    }]);
    // Nobody is known to need it, so this can't tell.
    expect(risksOf(alone)).toEqual([]);
    expect(risksOf([...alone, ingress('shop', 'shop.example', [['/', 'cart']])])[0]).toMatchObject({ more: 'what comes in from outside needs it' });
    // When it isn't there now either, that's what counts.
    expect(risksOf([cart, ...podsOf(cart, ['a'], noImage()), service('cart', 80, 8080), ...callerOf('cart')])).toEqual([]);
  });

  it('does not tell anybody to scale what has a disk of its own', () => {
    const redis = sound('redis', { replicas: 1, files: { '/data': { claim: 'redis-data' } } });
    expect(risksOf([redis, ...podsOf(redis, ['a']), claim('redis-data', '2Gi'), service('redis', 80, 8080), ...callerOf('redis')])).toEqual([expect.objectContaining({ name: 'redis', helps: ['map'] })]);
  });

  it('is not one copy of a DaemonSet, because that has one on each node there is', () => {
    const agent = { ...sound('agent'), kind: 'DaemonSet' }, status = { desiredNumberScheduled: 1, numberReady: 1 };
    expect(risksOf([{ ...agent, status }, ...podsOf(agent, ['a']), service('agent', 80, 8080), ...callerOf('agent')])).toEqual([]);
  });

  it('is requests before it is ready, for what gets any', () => {
    const web = sound('web');
    delete container(web).readinessProbe;
    const all = [web, ...podsOf(web, ['a', 'b'])];
    expect(risksOf([...all, service('web', 80, 8080)])).toEqual([expect.objectContaining({ says: 'Gets requests before it is ready: it has no readiness probe.', sort: 'probe', more: 'an update can drop some of them', helps: ['edit'] })]);
    expect(risksOf(all)).toEqual([]);
  });

  it('leaves it to something else to say when it is ready, if that was asked for', () => {
    const web = sound('web');
    delete container(web).readinessProbe;
    const about = (): Row[] => risksOf([web, ...podsOf(web, ['a', 'b']), service('web', 80, 8080)]);
    expect(short(about())).toEqual(['Risk Deployment/web']);
    Object.assign(((web.spec as Json).template as { spec: Json }).spec, { readinessGates: [{ conditionType: 'example.com/lb' }] });
    expect(about()).toEqual([]);
  });

  it('goes by the container that gets them', () => {
    const web = sound('web'), { spec } = (web.spec as Json).template as { spec: { containers: Json[] } };
    spec.containers.unshift({ name: 'sidecar', ports: [{ containerPort: 9090 }], resources: { limits: { memory: '1Mi' } } });
    expect(risksOf([web, ...podsOf(web, ['a', 'b']), service('web', 80, 8080)])).toEqual([]);
    expect(short(risksOf([web, ...podsOf(web, ['a', 'b']), service('web', 80, 9090)]))).toEqual(['Risk Deployment/web']);
  });

  it('is no memory limit, unless its namespace gives it one', () => {
    const web = sound('web');
    container(web).resources = {};
    const pods = podsOf(web, ['a', 'b']);
    expect(risksOf([web, ...pods])).toEqual([expect.objectContaining({ sort: 'limit', says: 'Has no memory limit, so a leak can take other pods on its node down with it.', helps: ['edit'] })]);
    const limited = pods.map((p) => ({ ...p, spec: { nodeName: 'a', containers: [{ name: 'web', resources: { limits: { memory: '1Gi' } } }] } }));
    expect(risksOf([web, ...limited])).toEqual([]);
    // The whole pod can have one as well.
    expect(risksOf([web, ...pods.map((p) => ({ ...p, spec: { ...(p.spec as Json), resources: { limits: { memory: '1Gi' } } } }))])).toEqual([]);
  });

  it('names the containers without one when the others have it', () => {
    const web = sound('web'), { spec } = (web.spec as Json).template as { spec: { containers: Json[]; initContainers?: Json[] } };
    spec.containers.push({ name: 'proxy' });
    // One that is done before the rest starts can't leak for long.
    spec.initContainers = [{ name: 'once' }, { name: 'logs', restartPolicy: 'Always' }];
    expect(risksOf([web, ...podsOf(web, ['a', 'b'])])[0]!.says).toBe('logs and proxy have no memory limit, so a leak can take other pods on its node down with it.');
  });

  it('is nothing for what is scaled to nothing, or runs once', () => {
    const off = deployment('off', { replicas: 0, port: 8080 });
    expect(look([off, service('off', 80, 8080), cronJob('report', '0 3 * * *'), ...callerOf('off')])).toMatchObject({ now: [], risks: [] });
  });

  it('is something that is gone, while what runs has it already', () => {
    const web = sound('web', { from: ['settings'] });
    expect(risksOf([web, ...podsOf(web, ['a', 'b'])])).toEqual([expect.objectContaining({
      state: 'Risk', sort: 'gone', name: 'web', says: 'web needs the ConfigMap settings, and there is none by that name.', more: 'what runs has it already, and a new pod will not start', helps: ['map', 'edit'],
    })]);
    expect(risksOf([cronJob('report', '0 3 * * *', { from: ['settings'] })])).toEqual([expect.objectContaining({ name: 'report', more: 'the next run will not start' })]);
    expect(risksOf([sound('off', { from: ['settings'], replicas: 0 })])).toEqual([]);
    // When it is stuck on that, once is enough.
    expect(risksOf([web, ...podsOf(web, ['a', 'b'], noImage())])).toEqual([]);
  });

  it('is what nothing uses, when that can be known', () => {
    const web = sound('web'), all = [web, ...podsOf(web, ['a', 'b']), plain('ConfigMap', 'old-banner'), claim('old-files', '10Gi')];
    expect(risksOf(all)).toEqual([
      { state: 'Unused', sort: 'unused', kind: 'ConfigMap', name: 'old-banner', namespace: 'shop', says: 'Nothing that runs here uses it.', more: 'made 26 days ago · something may still read it by way of the cluster', helps: ['yaml', 'delete'] },
      { state: 'Unused', sort: 'unused', kind: 'PersistentVolumeClaim', name: 'old-files', namespace: 'shop', says: 'Nothing that runs here uses it.', more: '10Gi · made 26 days ago', helps: ['yaml', 'delete'] },
    ]);
    for (const missing of ['Pod', 'Deployment', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job']) expect([missing, risksOf(all, { read: ALL.filter((kind) => kind !== missing) })]).toEqual([missing, []]);
  });

  it('is not what somebody made for another program, or names in a setting', () => {
    const banner = plain('ConfigMap', 'banner');
    const with1 = (made: Parameters<typeof deployment>[1], map = banner): Row[] => { const web = sound('web', made); return risksOf([web, ...podsOf(web, ['a', 'b']), map]); };
    expect(short(with1({}))).toEqual(['Unused ConfigMap/banner']);
    expect(with1({ args: ['--configmap=$(POD_NAMESPACE)/banner'] })).toEqual([]);
    expect(with1({ env: { BANNER: 'banner' } })).toEqual([]);
    // A dashboard of Grafana is found by its label.
    const labelled = { ...banner, metadata: { ...(banner.metadata as Json), labels: { grafana_dashboard: '1' } } };
    expect(with1({ env: { LABEL: 'grafana_dashboard' } }, labelled)).toEqual([]);
    expect(short(with1({ env: { LABEL: 'something_else' } }, labelled))).toEqual(['Unused ConfigMap/banner']);
    const owned = { ...banner, metadata: { ...(banner.metadata as Json), ownerReferences: [{ apiVersion: 'example.com/v1', kind: 'Page', name: 'p' }] } };
    expect(with1({}, owned)).toEqual([]);
    // One that is on its way out needs no second Delete.
    expect(with1({}, { ...banner, metadata: { ...(banner.metadata as Json), deletionTimestamp: ago(0) } })).toEqual([]);
  });

  it('says what a change by hand is worth when something else made it', () => {
    const web = sound('web');
    container(web).resources = {};
    Object.assign(web.metadata as Json, { annotations: { 'meta.helm.sh/release-name': 'shop' } });
    expect(risksOf([web, ...podsOf(web, ['a', 'b'])])[0]!.made).toBe('It comes from the Helm release shop, and the next upgrade can undo a change by hand.');
  });

  it('is in the order of what hurts most, and then by name', () => {
    expect(risksOf(shop).map((r) => [r.name, r.says.split(/[.,:]/)[0]])).toEqual([
      ['egress-proxy', 'Has one copy'], ['redis', 'Has one copy'],
      ...['cart', 'checkout', 'egress-proxy', 'postgres', 'redis', 'web'].map((name) => [name, 'Gets requests before it is ready']),
      ...['cart', 'checkout', 'egress-proxy', 'postgres', 'redis', 'search', 'web'].map((name) => [name, 'Has no memory limit']),
      ['old-banner', 'Nothing that runs here uses it'],
    ]);
  });
});

describe('a whole cluster', () => {
  const inSpace = (objects: Json[], namespace: string): Json[] => objects.map((o) => ({ ...o, metadata: { ...(o.metadata as Json), namespace } }));
  const spaces = ['shop', 'other', 'kube-system'].map((name) => ({ apiVersion: 'v1', kind: 'Namespace', metadata: { name } }));
  const all = (objects: Json[]): Attention => look([...spaces, ...objects], { namespace: undefined });

  it('is what goes for each namespace, together and by how bad it is', () => {
    const [a, b] = [sound('a', { replicas: 1 }), sound('b', { replicas: 1 })];
    const { now } = all([a, ...podsOf(a, ['n'], inits()), ...inSpace([b, ...podsOf(b, ['n'], noImage())], 'other')]);
    expect(now.map((r) => [r.state, r.name, r.namespace])).toEqual([['Stuck', 'b', 'other'], ['Starting', 'a', 'shop']]);
  });

  it('does not take the pods or the Services of one namespace for those of another', () => {
    const [web, same] = [sound('web'), sound('web')];
    expect(all([web, ...podsOf(web, ['a', 'b']), ...inSpace([same, ...podsOf(same, ['a', 'b'], noImage()), service('web', 80)], 'other')]).now.map((r) => r.namespace)).toEqual(['other']);
    // And in one of them there is nothing about the other.
    expect(look([web, ...podsOf(web, ['a', 'b']), ...inSpace([same, ...podsOf(same, ['a', 'b'], noImage())], 'other')])).toMatchObject({ now: [], count: 3 });
  });

  it('has the nodes, and a namespace that does not go away', () => {
    const lost = { ...node('worker-1'), status: { conditions: [{ type: 'Ready', status: 'Unknown', lastTransitionTime: ago(12) }] } };
    const leaving = { kind: 'Namespace', metadata: { name: 'old', deletionTimestamp: ago(60) } };
    const { now } = all([lost, node('worker-2'), leaving]);
    expect(now).toEqual([
      { state: 'Stuck', kind: 'Namespace', name: 'old', says: 'Should have been gone 60m ago.', helps: ['describe'] },
      { state: 'Stuck', kind: 'Node', name: 'worker-1', says: 'Nothing has been heard from it for 12m.', helps: ['describe'] },
    ]);
    // In one namespace that is somebody else's business.
    expect(look([lost, leaving]).now).toEqual([]);
  });

  it('only has what is wrong now of what Kubernetes runs for itself, and says so', () => {
    const dns = deployment('coredns', { replicas: 1, port: 53 }), bad = deployment('proxy');
    const got = all(inSpace([dns, ...podsOf(dns, ['n']), bad, ...podsOf(bad, ['n'], noImage()), plain('ConfigMap', 'nobody')], 'kube-system'));
    expect([short(got.now), got.risks, got.quiet]).toEqual([['Stuck Deployment/proxy'], [], ['kube-system']]);
  });
});

describe('what may never be in it', () => {
  it('has no values of settings, and no passwords out of what a program said', () => {
    const web = sound('web', { replicas: 1, env: { DB_URL: 'postgres://app:hunter2@db/shop', TOKEN: 'hunter2' } });
    const said = JSON.stringify(look([web, ...podsOf(web, ['n'], crashing('cannot log in with password=hunter2')), service('web', 80, 8080), letsIn('x', 'web', from('nobody'), 80), autoscaler('web', 1, 2)]));
    expect(said).toContain('Stops with exit code 1');
    expect(said).not.toContain('hunter2');
  });
});
