/**
 * A made-up shop, in the shape `kubectl get -o json` gives. Five mistakes are in it on purpose: the Service
 * search looks for a label no pod has, cart may not reach postgres, web may reach redis for nothing, checkout
 * wants five pods where only four fit, and nothing uses the ConfigMap old-banner.
 */

export type Json = Record<string, unknown>;
type File = { configMap?: string; secret?: string; claim?: string; template?: string; subPath?: string };
type Made = {
  env?: Record<string, string>; secrets?: Record<string, [string, string]>; settings?: Record<string, [string, string]>; from?: string[]; files?: Record<string, File>;
  port?: number; ports?: Json[]; args?: string[]; command?: string[]; cpu?: string; memory?: string;
  /** More for the pod, for the workload, and the labels of its pods. */
  pod?: Json; spec?: Json; labels?: Record<string, string>; replicas?: number; namespace?: string;
};

export const NOW = Date.parse('2026-12-27T12:00:00Z');
const LONG_AGO = '2026-12-01T08:00:00Z';
const HOST = 'kubernetes.io/hostname';
const ZONE = 'topology.kubernetes.io/zone';
const like = (app: string): Json => ({ matchLabels: { app } });
const meta = (name: string, namespace = 'shop', more: Json = {}): Json => ({ name, namespace, creationTimestamp: LONG_AGO, ...more });
export const plain = (kind: string, name: string, more: Json = {}): Json => ({ apiVersion: 'v1', kind, metadata: meta(name), ...more });

/** What the pods of something are made with. */
export function podSpec(name: string, { env = {}, secrets = {}, settings = {}, from = [], files = {}, port, ports, args, command, cpu, memory, pod }: Made): Json {
  const volume = ({ configMap, secret, claim, template }: File): string => configMap ?? secret ?? claim ?? template ?? '';
  const kept = Object.values(files).filter((f) => f.template === undefined);
  return {
    containers: [{
      name, image: `registry.example.com/${name}:1.8.2`, ...(command && { command }), ...(args && { args }),
      ports: ports ?? (port === undefined ? [] : [{ containerPort: port }]),
      resources: cpu === undefined ? {} : { requests: { cpu, memory } },
      env: [
        ...Object.entries(env).map(([key, value]) => ({ name: key, value })),
        ...Object.entries(secrets).map(([as, [secret, key]]) => ({ name: as, valueFrom: { secretKeyRef: { name: secret, key } } })),
        ...Object.entries(settings).map(([as, [map, key]]) => ({ name: as, valueFrom: { configMapKeyRef: { name: map, key } } })),
      ],
      envFrom: from.map((map) => ({ configMapRef: { name: map } })),
      volumeMounts: Object.entries(files).map(([mountPath, f]) => ({ mountPath, name: volume(f), ...(f.subPath && { subPath: f.subPath }) })),
    }],
    volumes: kept.map((f) => ({
      name: volume(f),
      ...(f.configMap ? { configMap: { name: f.configMap } } : f.secret ? { secret: { secretName: f.secret } } : { persistentVolumeClaim: { claimName: f.claim } }),
    })),
    ...pod,
  };
}

export function workload(kind: string, name: string, made: Made = {}): Json {
  const labels = made.labels ?? { app: name };
  return {
    apiVersion: 'apps/v1', kind, metadata: meta(name, made.namespace),
    spec: { ...(kind !== 'DaemonSet' && { replicas: made.replicas ?? 1 }), selector: { matchLabels: labels }, template: { metadata: { labels }, spec: podSpec(name, made) }, ...made.spec },
    status: {},
  };
}
export const deployment = (name: string, made: Made = {}): Json => workload('Deployment', name, made);
export const cronJob = (name: string, schedule: string, made: Made = {}): Json => ({
  apiVersion: 'batch/v1', kind: 'CronJob', metadata: meta(name),
  spec: { schedule, jobTemplate: { spec: { template: { metadata: { labels: { app: name } }, spec: podSpec(name, made) } } }, ...made.spec }, status: {},
});

const ready = { phase: 'Running', conditions: [{ type: 'PodScheduled', status: 'True', lastTransitionTime: LONG_AGO }, { type: 'Ready', status: 'True' }], containerStatuses: [{ name: 'it', ready: true, started: true, state: { running: { startedAt: LONG_AGO } } }] };
const unplaced = (message: string): Json => ({ phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', lastTransitionTime: LONG_AGO, message }] });
/** Stopping again and again, with what it said last. */
export const crashing = (message: string): Json => ({
  phase: 'Running', conditions: [{ type: 'PodScheduled', status: 'True', lastTransitionTime: LONG_AGO }, { type: 'Ready', status: 'False' }],
  containerStatuses: [{ name: 'it', ready: false, restartCount: 12, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 1, message } } }],
});

/** The pods of a workload, the way they come out of a cluster: those of a Deployment belong to a ReplicaSet. */
export function podsOf(owner: Json, nodes: readonly (string | undefined)[], status: Json = {}): Json[] {
  const { name, namespace } = owner.metadata as { name: string; namespace: string };
  const { template } = owner.spec as { template: { metadata: { labels: Json }; spec: Json } };
  const isDeployment = owner.kind === 'Deployment';
  return nodes.map((nodeName, i) => ({
    apiVersion: 'v1', kind: 'Pod',
    metadata: meta(`${name}-${isDeployment ? `6c8f9-${'abcdefgh'[i] ?? i}` : i}`, namespace, {
      labels: { ...template.metadata.labels, ...(isDeployment && { 'pod-template-hash': '6c8f9' }) },
      ownerReferences: [{ apiVersion: 'apps/v1', kind: isDeployment ? 'ReplicaSet' : owner.kind, name: isDeployment ? `${name}-6c8f9` : name, controller: true }],
    }),
    spec: { ...template.spec, ...(nodeName !== undefined && { nodeName }) },
    status: nodeName === undefined ? unplaced("0/6 nodes are available: 2 node(s) had untolerated taint {dedicated: database}, 4 node(s) didn't match pod anti-affinity rules. preemption: 0/6 nodes are available.")
      : { ...ready, podIP: `10.1.${name.length}.${i + 1}`, podIPs: [{ ip: `10.1.${name.length}.${i + 1}` }], ...status },
  }));
}

export const service = (name: string, port: number, targetPort: number | string = port, { selector = { app: name }, namespace, ports, ...spec }: Json = {}): Json => ({
  apiVersion: 'v1', kind: 'Service', metadata: meta(name, namespace as string | undefined),
  spec: { type: 'ClusterIP', ...(selector !== null && { selector }), ports: ports ?? [{ port, targetPort, protocol: 'TCP' }], ...spec }, status: { loadBalancer: {} },
});

/** `paths` are [path, Service, port], and `status` has the address it got. */
export const ingress = (name: string, host: string | undefined, paths: [string, string, (number | string)?][], more: Json = {}, address = '203.0.113.10'): Json => ({
  apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: meta(name),
  spec: { ingressClassName: 'nginx', rules: [{ ...(host !== undefined && { host }), http: { paths: paths.map(([path, to, port = 80]) => ({ path, pathType: 'Prefix', backend: { service: { name: to, port: typeof port === 'number' ? { number: port } : { name: port } } } })) } }], ...more },
  status: { loadBalancer: address === '' ? {} : { ingress: [{ ip: address }] } },
});

export const from = (...apps: string[]): Json[] => apps.map((app) => ({ podSelector: like(app) }));
export const space = (name: string): Json => ({ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': name } } });
export const policy = (name: string, app: string | undefined, spec: Json): Json => ({
  apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: meta(name), spec: { podSelector: app === undefined ? {} : like(app), policyTypes: ['Ingress'], ...spec },
});
export const letsIn = (name: string, app: string | undefined, who: Json[], port: number): Json => policy(name, app, { ingress: [{ from: who, ports: [{ protocol: 'TCP', port }] }] });

export const autoscaler = (name: string, min: number, max: number): Json => ({ apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', metadata: meta(name), spec: { scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name }, minReplicas: min, maxReplicas: max } });
export const budget = (name: string, spec: Json): Json => ({ apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', metadata: meta(name), spec: { selector: like(name), ...spec } });
export const claim = (name: string, storage: string): Json => plain('PersistentVolumeClaim', name, { spec: { storageClassName: 'ssd', resources: { requests: { storage } } }, status: { phase: 'Bound' } });

export const node = (name: string, zone?: string, more: { labels?: Json; taints?: Json[]; allocatable?: Json; spec?: Json } = {}): Json => ({
  apiVersion: 'v1', kind: 'Node', metadata: { name, labels: { [HOST]: name, ...(zone !== undefined && { [ZONE]: zone }), ...more.labels } },
  spec: { ...(more.taints && { taints: more.taints }), ...more.spec }, status: { allocatable: { cpu: '1930m', memory: '7Gi', pods: '110', ...more.allocatable }, conditions: [{ type: 'Ready', status: 'True' }] },
});
const forDatabases = { labels: { disk: 'ssd' }, taints: [{ key: 'dedicated', value: 'database', effect: 'NoSchedule' }] };

export const nodes = [
  node('worker-1', 'eu-west-1a'), node('worker-2', 'eu-west-1a'), node('db-1', 'eu-west-1a', forDatabases),
  node('worker-3', 'eu-west-1b'), node('worker-4', 'eu-west-1b'), node('db-2', 'eu-west-1b', forDatabases),
];

const web = deployment('web', {
  replicas: 3, cpu: '500m', memory: '512Mi', port: 8080, env: { CART_URL: 'http://cart', SEARCH_URL: 'http://search' }, from: ['web-settings'],
  pod: { topologySpreadConstraints: [{ maxSkew: 1, topologyKey: ZONE, whenUnsatisfiable: 'DoNotSchedule', labelSelector: like('web') }] },
});
const checkout = deployment('checkout', {
  replicas: 5, cpu: '500m', memory: '512Mi', port: 8080, env: { DB_HOST: 'postgres', PAYMENTS_URL: 'http://egress-proxy:3128' }, secrets: { DB_PASSWORD: ['db-login', 'password'] },
  files: { '/etc/prices': { configMap: 'prices' }, '/etc/payments': { secret: 'payments-key' } },
  pod: { serviceAccountName: 'checkout', affinity: { podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: HOST, labelSelector: like('checkout') }] } } },
});
const cart = deployment('cart', {
  replicas: 2, cpu: '250m', memory: '256Mi', port: 8080, env: { REDIS_URL: 'redis://redis:6379', DB_HOST: 'postgres' }, secrets: { DB_PASSWORD: ['db-login', 'password'] },
  files: { '/etc/prices': { configMap: 'prices' } },
  pod: { affinity: { podAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 100, podAffinityTerm: { topologyKey: HOST, labelSelector: like('redis') } }] } } },
});
const search = deployment('search', { cpu: '500m', memory: '1Gi', port: 8080, files: { '/etc/synonyms': { configMap: 'search-synonyms' } } });
const redis = deployment('redis', { cpu: '250m', memory: '1Gi', port: 6379, files: { '/data': { claim: 'redis-data' } } });
const postgres = workload('StatefulSet', 'postgres', {
  replicas: 2, cpu: '1500m', memory: '4Gi', port: 5432, secrets: { POSTGRES_PASSWORD: ['db-login', 'password'] }, files: { '/var/lib/postgresql': { template: 'data' } },
  spec: { serviceName: 'postgres', volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { storageClassName: 'ssd', resources: { requests: { storage: '50Gi' } } } }] },
  pod: {
    nodeSelector: { disk: 'ssd' }, tolerations: [{ key: 'dedicated', operator: 'Equal', value: 'database', effect: 'NoSchedule' }],
    affinity: { podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: ZONE, labelSelector: like('postgres') }] } },
  },
});
const proxy = deployment('egress-proxy', { cpu: '100m', memory: '64Mi', port: 3128, env: { UPSTREAM: 'payments' } });
const report = cronJob('report', '0 3 * * *', { cpu: '100m', memory: '128Mi', env: { DB_HOST: 'postgres' }, secrets: { DB_PASSWORD: ['db-login', 'password'] } });

/** What somebody wrote, with nothing in it that a cluster adds later. */
export const written: Json[] = [
  web, checkout, cart, search, redis, postgres, proxy, report,
  service('web', 80, 8080), service('checkout', 80, 8080), service('cart', 80, 8080), service('search', 80, 8080, { selector: { app: 'search-api' } }),
  service('redis', 6379), service('postgres', 5432, 5432, { clusterIP: 'None' }), service('egress-proxy', 3128),
  service('payments', 443, 443, { selector: null, ports: null, type: 'ExternalName', externalName: 'api.payments.example' }),
  ingress('shop', 'shop.example.com', [['/', 'web'], ['/api/checkout', 'checkout']], { tls: [{ hosts: ['shop.example.com'], secretName: 'shop-tls' }] }),
  policy('nobody-by-default', undefined, { policyTypes: ['Ingress', 'Egress'], egress: [{ to: [{ podSelector: {} }] }, { to: [space('kube-system')], ports: [{ protocol: 'UDP', port: 53 }] }] }),
  letsIn('web-in', 'web', [space('ingress-nginx')], 8080), letsIn('checkout-in', 'checkout', [space('ingress-nginx')], 8080),
  letsIn('cart-in', 'cart', from('web'), 8080), letsIn('search-in', 'search', from('web'), 8080), letsIn('redis-in', 'redis', from('cart', 'web'), 6379),
  letsIn('postgres-in', 'postgres', from('checkout', 'report', 'postgres'), 5432), letsIn('egress-proxy-in', 'egress-proxy', from('checkout'), 3128),
  letsIn('metrics', undefined, [space('monitoring')], 9090),
  policy('proxy-to-outside', 'egress-proxy', { policyTypes: ['Egress'], egress: [{ to: [{ ipBlock: { cidr: '0.0.0.0/0' } }], ports: [{ protocol: 'TCP', port: 443 }] }] }),
  autoscaler('web', 3, 10), autoscaler('checkout', 2, 6), budget('checkout', { minAvailable: 2 }), budget('postgres', { maxUnavailable: 1 }),
  plain('ConfigMap', 'web-settings', { data: { THEME: 'summer' } }), plain('ConfigMap', 'prices', { data: { 'prices.csv': 'tea,4\n' } }),
  plain('ConfigMap', 'search-synonyms', { data: { 'synonyms.txt': 'tea, chai\n' } }), plain('ConfigMap', 'old-banner', { data: { text: 'Sale!' } }),
  plain('ServiceAccount', 'checkout'), claim('redis-data', '2Gi'),
];

export const pods = [
  ...podsOf(web, ['worker-1', 'worker-2', 'worker-3']), ...podsOf(checkout, ['worker-1', 'worker-2', 'worker-3', 'worker-4', undefined]), ...podsOf(cart, ['worker-1', 'worker-3']),
  ...podsOf(search, ['worker-2']), ...podsOf(redis, ['worker-1']), ...podsOf(postgres, ['db-1', 'db-2']), ...podsOf(proxy, ['worker-3']),
];

/** The same in a cluster: with its pods, and what every namespace has. */
export const shop: Json[] = [
  ...written, ...pods, claim('data-postgres-0', '50Gi'), claim('data-postgres-1', '50Gi'), plain('ConfigMap', 'kube-root-ca.crt', { data: { 'ca.crt': 'x' } }), plain('ServiceAccount', 'default'),
];

/** What `kubectl get pods -A -o custom-columns=…` says of these, and of others with what they ask for: a node, a namespace, CPU and memory. */
export const askedBy = (all: readonly Json[], others: readonly [string, string, string, string][] = []): string => [
  ...all.map(({ metadata, spec }) => {
    const { nodeName = '<none>', containers } = spec as { nodeName?: string; containers: { resources?: { requests?: { cpu?: string; memory?: string } } }[] }, asks = containers.map((c) => c.resources?.requests);
    const list = (what: 'cpu' | 'memory'): string => asks.flatMap((a) => a?.[what] ?? []).join(',') || '<none>';
    return [nodeName, (metadata as { namespace: string }).namespace, list('cpu'), list('memory')];
  }), ...others,
].map((row) => [...row, '<none>', '<none>', '<none>', '<none>'].join('   ') + '\n').join('');
export const asked = askedBy(pods, [['worker-2', 'ingress-nginx', '100m', '90Mi'], ['worker-4', 'ingress-nginx', '100m', '90Mi'], ['worker-4', 'monitoring', '500m', '2Gi']]);
