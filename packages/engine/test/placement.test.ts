import { describe, expect, it } from 'vitest';
import { mapOf, type MapAnswer } from '../src/map/map.js';
import { disksOfWaiting, type Placement } from '../src/map/placement.js';
import { NOW, asked, askedBy, cronJob, deployment, node, nodes, plain, podsOf, shop, workload, type Json } from './shop.js';

const HOST = 'kubernetes.io/hostname', ZONE = 'topology.kubernetes.io/zone';
const like = (app: string): Json => ({ matchLabels: { app } });
const READ = ['Service', 'Pod', 'NetworkPolicy', 'Node'];
/** `load` is what the pods of all namespaces ask for, and null when nobody could read that. */
const map = (objects: readonly Json[], load: string | null = askedBy(objects.filter((o) => o.kind === 'Pod')), read = READ): MapAnswer =>
  mapOf(objects, { namespace: 'shop', live: true, now: NOW, read, placement: load === null ? {} : { asked: load } });
const placed = (...args: Parameters<typeof map>): Placement => map(...args).placement!;
/** One that runs on these nodes. With undefined for a node, that pod waits. */
const on = (where: (string | undefined)[], name: string, made: Parameters<typeof deployment>[1] = {}): Json[] => { const d = deployment(name, { replicas: where.length, ...made }); return [d, ...podsOf(d, where)]; };
/** Why each node doesn't take what waits, in the few words that go on the node. */
const no = (p: Placement, who = 0): Record<string, string> => Object.fromEntries(p.waits[who]!.why.map((w) => [w.node.slice(5), w.words]));
const rule = (p: Placement, name: string): string | undefined => p.runs.find((r) => r.id.endsWith(`/${name}`))!.rule;
const never = (key: string, app: string, more: Json = {}): Json => ({ affinity: { podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: key, labelSelector: like(app), ...more }] } } });
const only = (key: string, app: string, more: Json = {}): Json => ({ affinity: { podAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: key, labelSelector: like(app), ...more }] } } });
const rather = (kind: 'podAffinity' | 'podAntiAffinity', key: string, app: string, more: Json = {}): Json => ({ affinity: { [kind]: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 1, podAffinityTerm: { topologyKey: key, labelSelector: like(app), ...more } }] } } });
const terms = (...all: Json[]): Json => ({ affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: all } } } });
const asks = (key: string, operator: string, ...values: string[]): Json => ({ matchExpressions: [{ key, operator, ...(values.length > 0 && { values }) }] });
const spread = (key: string, more: Json = {}): Json => ({ topologySpreadConstraints: [{ maxSkew: 1, topologyKey: key, whenUnsatisfiable: 'DoNotSchedule', labelSelector: like('api'), ...more }] });
const tainted = (key: string, more: Json = {}): Json => ({ taints: [{ key, effect: 'NoSchedule' }], ...more });
/** What is asked for on nodes by others: [node, CPU]. */
const full = (...rows: [string, string][]): string => askedBy([], rows.map(([name, cpu]) => [name, 'x', cpu, '1Gi']));
const waiting = (made: Parameters<typeof deployment>[1], where: Json[], more: Json[] = [], load?: string): Placement => placed([...on([undefined], 'api', made), ...more, ...where], load);
const says = (p: Placement, name: string): string => p.waits[0]!.why.find((w) => w.node === `Node/${name}`)!.says.replace(`${name} can't take it. `, '');

describe('where it runs', () => {
  const m = map([...shop, ...nodes], asked), p = m.placement!;

  it('has the nodes by zone, with what runs on them and how much of them is asked for', () => {
    const percent = (n?: number): number | undefined => n && Math.round(n * 100);
    expect(p.nodes.map((n) => [n.name, n.zone, percent(n.cpu), percent(n.memory), n.on.map(({ id, pods }) => `${id.split('/')[1]!} ${String(pods.length)}`).join(', '), n.others])).toEqual([
      ['worker-1', 'eu-west-1a', 78, 32, 'web 1, checkout 1, cart 1, redis 1', undefined],
      ['worker-2', 'eu-west-1a', 83, 30, 'web 1, checkout 1, search 1', 1],
      // The ones that are only for some come last.
      ['db-1', 'eu-west-1a', 78, 57, 'postgres 1', undefined],
      ['worker-3', 'eu-west-1b', 70, 19, 'web 1, checkout 1, cart 1, egress-proxy 1', undefined],
      ['worker-4', 'eu-west-1b', 57, 37, 'checkout 1', 2],
      ['db-2', 'eu-west-1b', 78, 57, 'postgres 1', undefined],
    ]);
    expect(p.nodes.map((n) => n.only)).toEqual([undefined, undefined, 'only for dedicated=database', undefined, undefined, 'only for dedicated=database']);
    expect(p.nodes[0]!.on[2]).toEqual({ id: 'Deployment/cart', pods: ['cart-6c8f9-a'] });
    expect(p.nodes.slice(1, 5).map((n) => n.says)).toEqual([
      'worker-2 is in the zone eu-west-1a. 83% of its CPU and 30% of its memory is asked for. web, checkout and search run on it, and a pod of another namespace.',
      'db-1 is in the zone eu-west-1a, and only for dedicated=database. 78% of its CPU and 57% of its memory is asked for. postgres runs on it.',
      'worker-3 is in the zone eu-west-1b. 70% of its CPU and 19% of its memory is asked for. web, checkout, cart and egress-proxy run on it.',
      'worker-4 is in the zone eu-west-1b. 57% of its CPU and 37% of its memory is asked for. checkout runs on it, and 2 pods of other namespaces.',
    ]);
  });

  it('says of what waits why no node takes it, and what would help', () => {
    expect(p.waits).toEqual([{
      id: 'Deployment/checkout', pods: ['checkout-6c8f9-e'], bad: true,
      says: 'No node takes it: 4 have one already, and 2 are only for dedicated=database.',
      help: 'One more node like worker-1, 4 pods instead of 5, or a rule that says "rather not" instead of "never".',
      why: [
        { node: 'Node/worker-1', has: 'Deployment/checkout', words: 'has one already and is too full', says: "worker-1 can't take it. It has checkout-6c8f9-a already, and never two of them go on one node. It has 430m CPU left, and checkout asks for 500m." },
        { node: 'Node/worker-2', has: 'Deployment/checkout', words: 'has one already and is too full', says: "worker-2 can't take it. It has checkout-6c8f9-b already, and never two of them go on one node. It has 330m CPU left, and checkout asks for 500m." },
        { node: 'Node/db-1', words: 'is only for dedicated=database and is too full', says: "db-1 can't take it. It is only for dedicated=database, and checkout has no toleration for that. It has 430m CPU left, and checkout asks for 500m." },
        { node: 'Node/worker-3', has: 'Deployment/checkout', words: 'has one already', says: "worker-3 can't take it. It has checkout-6c8f9-c already, and never two of them go on one node." },
        { node: 'Node/worker-4', has: 'Deployment/checkout', words: 'has one already', says: "worker-4 can't take it. It has checkout-6c8f9-d already, and never two of them go on one node." },
        { node: 'Node/db-2', words: 'is only for dedicated=database and is too full', says: "db-2 can't take it. It is only for dedicated=database, and checkout has no toleration for that. It has 430m CPU left, and checkout asks for 500m." },
      ],
    }]);
  });

  it('says what the rules for it are, and how that turned out', () => {
    expect(Object.fromEntries(p.runs.map((r) => [r.id.split('/')[1]!, r.rule]))).toEqual({
      web: 'spread over the zones: 2 and 1', checkout: 'never two on a node: 4 fit, 1 waits', cart: 'rather near redis: 1 of 2 is', postgres: 'only on nodes with disk=ssd, never two in a zone',
      search: undefined, redis: undefined, 'egress-proxy': undefined, report: undefined,
    });
    expect(p.runs.filter((r) => r.isKept === false).map((r) => r.id)).toEqual(['Deployment/checkout']);
    expect(p.runs.filter((r) => /web|checkout|search|report/.test(r.id)).map((r) => r.says)).toEqual([
      'web runs on worker-1, worker-2 and worker-3. They are spread over the zones: 2 and 1.',
      'checkout runs on worker-1, worker-2, worker-3 and worker-4, and one pod waits. Never two of them go on one node.',
      'search runs on worker-2. It has no rules about where.',
      'report has no pods now. It has no rules about where.',
    ]);
    expect(p.runs.filter((r) => /cart|postgres/.test(r.id))).toEqual([
      { id: 'Deployment/cart', rule: 'rather near redis: 1 of 2 is', near: [{ id: 'Deployment/redis' }], says: 'cart runs on worker-1 and worker-3. It would rather be near redis, and 1 of 2 is.' },
      { id: 'StatefulSet/postgres', rule: 'only on nodes with disk=ssd, never two in a zone', says: 'postgres runs on db-1 and db-2. It only goes on nodes with disk=ssd. Never two of them go in one zone.' },
    ]);
  });

  it('points at what waits, and at who would rather be somewhere else', () => {
    const mine = ['a pod waits', 'rather elsewhere', 'all on one node', 'a node has trouble', 'a node takes no new pods'];
    expect(m.notes.filter((n) => mine.includes(n.is))).toEqual([
      { id: 'Deployment/checkout>nowhere', is: 'a pod waits', words: 'no node takes a pod of checkout', bad: true },
      { id: 'Deployment/cart>Deployment/redis', is: 'rather elsewhere', words: 'a pod of cart would rather be near redis', bad: false },
    ]);
  });

  it('is only there when somebody asked for it', () => {
    const without = mapOf([...shop, ...nodes], { namespace: 'shop', live: true, now: NOW, read: READ });
    expect(without.placement).toBeUndefined();
    expect(without.notes.map((n) => n.is)).not.toContain('a pod waits');
    // Nodes aren't in a namespace, so they don't count for one.
    expect([without.count, m.count, m.things.filter((t) => t.kind === 'Node')]).toEqual([map(shop).count, map(shop).count, []]);
  });

  it('has what is known when nobody may list nodes, or the pods of other namespaces', () => {
    const blind = placed(shop, null, ['Service', 'Pod', 'NetworkPolicy']);
    expect(blind.nodes.map((n) => [n.name, n.zone, n.cpu, n.on.length])).toEqual([['db-1', undefined, undefined, 1], ['db-2', undefined, undefined, 1], ['worker-1', undefined, undefined, 4], ['worker-2', undefined, undefined, 3], ['worker-3', undefined, undefined, 4], ['worker-4', undefined, undefined, 1]]);
    expect(blind.nodes[0]!.says).toBe('postgres runs on db-1.');
    // The scheduler has seen them, so it's the one to say why.
    expect(blind.waits).toEqual([{ id: 'Deployment/checkout', pods: ['checkout-6c8f9-e'], bad: true, says: "No node takes it: 2 node(s) had untolerated taint {dedicated: database}, 4 node(s) didn't match pod anti-affinity rules.", help: '4 pods instead of 5.', why: [] }]);
    // Without the others nobody can tell how full a node is.
    const alone = placed([...shop, ...nodes], null);
    expect([alone.nodes[0]!.cpu, no(alone)['worker-1'], alone.nodes[0]!.says]).toEqual([undefined, 'has one already', 'worker-1 is in the zone eu-west-1a. web, checkout, cart and redis run on it.']);
  });
});

describe('why a node does not take a pod', () => {
  it('goes by its taints, in words for the ones everybody has', () => {
    const taint = (key: string, value?: string, effect = 'NoSchedule'): Json => ({ taints: [{ key, ...(value !== undefined && { value }), effect }] });
    const where = [
      node('a', undefined, taint('dedicated', 'database')), node('b', undefined, taint('nvidia.com/gpu')), node('c', undefined, taint('node-role.kubernetes.io/control-plane')),
      node('d', undefined, { spec: { unschedulable: true }, ...taint('node.kubernetes.io/unschedulable') }), node('e', undefined, { taints: [...taint('node.kubernetes.io/not-ready').taints as Json[], ...taint('node.kubernetes.io/not-ready', undefined, 'NoExecute').taints as Json[]] }),
      node('f', undefined, taint('node.kubernetes.io/disk-pressure')), node('g', undefined, taint('ToBeDeletedByClusterAutoscaler', '1766836800')), node('h', undefined, taint('rather', 'not', 'PreferNoSchedule')),
    ];
    const m = map([...on([undefined], 'api'), ...where]), p = m.placement!;
    expect(no(p)).toEqual({ a: 'is only for dedicated=database', b: 'is only for nvidia.com/gpu', c: 'is only for the control plane', d: 'takes no new pods', e: "isn't ready", f: 'is short of disk space', g: 'is about to go' });
    expect(Object.fromEntries(p.nodes.map((n) => [n.name, n.only ?? n.off]))).toEqual({ a: 'only for dedicated=database', b: 'only for nvidia.com/gpu', c: 'only for the control plane', d: 'takes no new pods', e: "isn't ready", f: 'is short of disk space', g: 'is about to go', h: undefined });
    expect(m.notes.filter((n) => n.id.startsWith('Node/'))).toEqual([
      { id: 'Node/e', is: 'a node has trouble', words: "e isn't ready", bad: true }, { id: 'Node/f', is: 'a node has trouble', words: 'f is short of disk space', bad: true },
      { id: 'Node/d', is: 'a node takes no new pods', words: 'd takes no new pods', bad: false },
    ]);
    expect(p.nodes.find((n) => n.name === 'd')!.says).toBe('d takes no new pods. Nothing of shop runs on it.');
  });

  it('knows that a node is in trouble before Kubernetes put a taint on it, and says that first', () => {
    const bad = (name: string, status: string, spec: Json = {}): Json => ({ ...node(name, undefined, { spec }), status: { conditions: [{ type: 'MemoryPressure', status: 'False' }, { type: 'Ready', status }] } });
    const where = [bad('a', 'False'), bad('b', 'Unknown', { unschedulable: true }), { ...node('c'), status: {} }, node('d', undefined, tainted('node.kubernetes.io/unreachable'))];
    const p = waiting({}, where);
    expect(p.nodes.map((n) => n.off)).toEqual(["isn't ready", "isn't ready", undefined, "can't be reached"]);
    expect(no(p)).toEqual({ a: "isn't ready", b: "isn't ready", d: "can't be reached" });
    expect([says(p, 'a'), says(p, 'd')]).toEqual(["It isn't ready.", "It can't be reached."]);
    expect(waiting({}, where.slice(0, 1)).waits[0]!.help).toBe('One more node or getting a to work again.');
    // Kubernetes lets the pods of a DaemonSet stay on one like that.
    expect(no(waiting({ pod: { tolerations: [{ key: 'node.kubernetes.io/not-ready', operator: 'Exists' }] } }, where))).toEqual({ b: 'takes no new pods', d: "can't be reached" });
    expect(says(waiting({}, [node('a', undefined, { spec: { unschedulable: true } })]), 'a')).toBe('Somebody closed it for new pods.');
    expect(no(waiting({}, [node('a', undefined, tainted('node.cilium.io/agent-not-ready'))]))).toEqual({ a: 'is still starting' });
    expect(waiting({}, [node('a', undefined, tainted('ToBeDeletedByClusterAutoscaler'))]).waits[0]).toMatchObject({ says: 'No node takes it: a is about to go.', help: 'One more node.' });
  });

  it('counts a toleration, the way Kubernetes reads one', () => {
    const where = [node('a', undefined, { taints: [{ key: 'dedicated', value: 'database', effect: 'NoSchedule' }] })];
    const lets = (toleration: Json): boolean => no(waiting({ pod: { tolerations: [toleration] } }, where)).a === undefined;
    expect([{ key: 'dedicated', value: 'database' }, { key: 'dedicated', operator: 'Equal', value: 'database', effect: 'NoSchedule' }, { key: 'dedicated', operator: 'Exists' }, { operator: 'Exists' }].map(lets)).toEqual([true, true, true, true]);
    expect([{ key: 'dedicated', value: 'web' }, { key: 'dedicated', operator: 'Exists', effect: 'NoExecute' }, { key: 'other', operator: 'Exists' }, { key: 'dedicated' }].map(lets)).toEqual([false, false, false, false]);
  });

  it('goes by the labels it asks for', () => {
    const where = [node('a', 'west', { labels: { disk: 'ssd', cores: '8' } }), node('b', 'east', { labels: { 'example.com/pool': 'big', cores: '4' } })];
    const says = (pod: Json): Record<string, string> => no(waiting({ pod }, where));
    expect(says({ nodeSelector: { disk: 'ssd' } })).toEqual({ b: 'has no disk=ssd' });
    expect(says({ nodeSelector: { 'example.com/pool': 'big' } })).toEqual({ a: 'has no pool=big' });
    expect(says({ nodeSelector: { [ZONE]: 'west' } })).toEqual({ b: "isn't in west" });
    expect(says({ nodeSelector: { [HOST]: 'b' } })).toEqual({ a: "isn't b" });
    expect(says(terms(asks('disk', 'In', 'ssd', 'nvme')))).toEqual({ b: 'has no disk in (ssd, nvme)' });
    expect(says(terms(asks(ZONE, 'In', 'east', 'north')))).toEqual({ a: "isn't in east or north" });
    expect(says(terms(asks('disk', 'Exists')))).toEqual({ b: 'has no disk' });
    expect(says(terms(asks('disk', 'DoesNotExist')))).toEqual({ a: 'has disk=ssd' });
    expect(says(terms(asks('disk', 'NotIn', 'ssd')))).toEqual({ a: 'has disk=ssd' });
    expect(says(terms(asks('cores', 'Gt', '6')))).toEqual({ b: 'has no cores over 6' });
    expect(says(terms(asks('cores', 'Lt', '6')))).toEqual({ a: 'has no cores under 6' });
    expect(says(terms({ matchFields: [{ key: 'metadata.name', operator: 'In', values: ['b'] }] }))).toEqual({ a: "isn't b" });
    // One of these is enough, and all of what is in one.
    expect(says(terms(asks('disk', 'In', 'ssd'), asks('cores', 'In', '4')))).toEqual({});
    expect(says(terms({ matchExpressions: [...asks('disk', 'In', 'ssd').matchExpressions as Json[], ...asks('cores', 'In', '4').matchExpressions as Json[]] }))).toEqual({ a: 'has no cores=4', b: 'has no disk=ssd' });
    const p = waiting({ pod: { nodeSelector: { 'example.com/pool': 'big' } } }, where.slice(0, 1));
    expect(p.waits[0]).toMatchObject({ says: 'No node takes it: a has no pool=big.', why: [{ says: "a can't take it. It has no label example.com/pool=big, and api only goes on nodes with that." }] });
  });

  it('has words of its own for a zone, for a name, and for more than one kind of node', () => {
    const where = [node('a', 'west', { labels: { gpu: '' } }), node('b', 'east', { labels: { cores: '4', disk: 'hdd' } }), node('c')];
    const words = (pod: Json): Record<string, string> => no(waiting({ pod }, where));
    expect(words({ nodeSelector: { [ZONE]: 'west' } })).toEqual({ b: "isn't in west", c: 'is in no zone' });
    expect(words(terms(asks(ZONE, 'NotIn', 'west')))).toEqual({ a: 'is in west' });
    expect(words(terms(asks(HOST, 'NotIn', 'a')))).toEqual({ a: 'is where it may not go' });
    expect(words(terms(asks('gpu', 'DoesNotExist')))).toEqual({ a: 'has gpu' });
    // Kubernetes takes one that asks for nothing for one that no node can be.
    expect(words(terms({}, asks('cores', 'In', '4')))).toEqual({ a: "isn't where it may go", c: "isn't where it may go" });
    expect(says(waiting({ pod: terms(asks('disk', 'In', 'ssd'), asks(ZONE, 'In', 'east')) }, where), 'a')).toBe('api only goes on nodes with disk=ssd, or in east.');
    const [zoned, many, few] = [{ nodeSelector: { [ZONE]: 'west' } }, terms(asks('cores', 'Gt', '6')), terms(asks('disk', 'NotIn', 'hdd'))].map((pod) => waiting({ pod }, where));
    expect([says(zoned!, 'b'), says(zoned!, 'c'), says(many!, 'b'), says(many!, 'c'), says(few!, 'b')]).toEqual([
      'It is in the zone east, and api only goes in west.', 'It is in no zone, and api only goes in west.', 'api only goes on nodes with cores over 6, and here it is 4.', 'api only goes on nodes with cores over 6.',
      'It has the label disk=hdd, and api never goes on nodes with that.',
    ]);
    expect(waiting({ pod: terms(asks('disk', 'In', 'ssd', 'nvme')) }, where).waits[0]!.help).toBe('The label disk=ssd on a node.');
    expect(zoned!.waits[0]!.help).toBeUndefined();
    expect(waiting({ pod: { nodeSelector: { [ZONE]: 'north' } } }, where).waits[0]!.help).toBe('A rule that allows more zones.');
  });

  it('knows how much there is left, and how much a pod asks for', () => {
    const small = (allocatable: Json): Json[] => [node('a', undefined, { allocatable })];
    const load = (...rows: [string, string, string, string][]): string => askedBy([], rows);
    const says = (made: Parameters<typeof deployment>[1], allocatable: Json, asked1: string): string | undefined => waiting(made, small(allocatable), [], asked1).waits[0]!.why[0]?.says.replace("a can't take it. ", '');
    expect(says({ cpu: '500m', memory: '1Gi' }, { cpu: '2', memory: '4Gi' }, load(['a', 'x', '1', '1Gi'], ['a', 'y', '250m,350m', '<none>']))).toBe('It has 400m CPU left, and api asks for 500m.');
    expect(says({ cpu: '500m', memory: '1Gi' }, { cpu: '2', memory: '4194304Ki' }, load(['a', 'x', '1700m', '3584Mi']))).toBe('It has 300m CPU and 512Mi memory left, and api asks for 500m and 1Gi.');
    expect(says({ cpu: '4', memory: '1.5G' }, { cpu: '2', memory: '1e9' }, load())).toBe('It has 2 CPU and 954Mi memory in all, and api asks for 4 and 1.4Gi.');
    expect(says({}, { pods: '2' }, load(['a', 'x', '<none>', '<none>'], ['a', 'x', '<none>', '<none>']))).toBe('It has 2 pods already, and can take no more.');
    expect(says({ cpu: '500m' }, { cpu: '2' }, load(['b', 'x', '2', '1Gi'], ['<none>', 'x', '2', '1Gi']))).toBeUndefined();
    // What is asked for something nobody else has.
    const gpu = { pod: { containers: [{ name: 'api', resources: { requests: { 'nvidia.com/gpu': '1' } } }] } };
    expect(says(gpu, {}, load())).toBe('It has no nvidia.com/gpu, and api asks for 1.');
    expect(says(gpu, { 'nvidia.com/gpu': '2' }, load())).toBeUndefined();
    // A sidecar stays, and what runs first only counts when it asks for more than the rest together.
    const asks = (cpu: string): Json => ({ resources: { requests: { cpu } } });
    const pod = (more: Json): Parameters<typeof deployment>[1] => ({ pod: { containers: [{ name: 'api', ...asks('500m') }, { name: 'two', ...asks('100m') }], ...more } });
    const left = load(['a', 'x', '1', '1Gi']);
    expect(says(pod({ initContainers: [{ name: 'mesh', restartPolicy: 'Always', ...asks('500m') }, { name: 'copy', ...asks('600m') }] }), { cpu: '2' }, left)).toBe('It has 1 CPU left, and api asks for 1.1.');
    expect(says(pod({ initContainers: [{ name: 'mesh', restartPolicy: 'Always', ...asks('500m') }] }), { cpu: '2' }, left)).toBe('It has 1 CPU left, and api asks for 1.1.');
    expect(says(pod({ initContainers: [{ name: 'copy', ...asks('1200m') }] }), { cpu: '2' }, left)).toBe('It has 1 CPU left, and api asks for 1.2.');
    expect(says(pod({ initContainers: [{ name: 'copy', ...asks('900m') }] }), { cpu: '2' }, left)).toBeUndefined();
    expect(says(pod({ resources: { requests: { cpu: '1500m' } } }), { cpu: '2' }, left)).toBe('It has 1 CPU left, and api asks for 1.5.');
    expect(says(pod({ overhead: { cpu: '500m' } }), { cpu: '2' }, left)).toBe('It has 1 CPU left, and api asks for 1.1.');
  });

  it('says amounts so that you can see the difference', () => {
    const at = (made: Parameters<typeof deployment>[1], allocatable: Json, ...rows: [string, string][]): Placement => waiting(made, [node('a', undefined, { allocatable })], [], full(...rows));
    expect(says(at({ cpu: '2' }, {}), 'a')).toBe('It has 1930m CPU in all, and api asks for 2.');
    expect(says(at({ memory: '1434Mi', cpu: '0' }, { memory: '1433Mi' }), 'a')).toBe('It has 1433Mi memory in all, and api asks for 1434Mi.');
    expect(says(at({ cpu: '500m' }, {}, ['a', '2500m']), 'a')).toBe('It has no CPU left, and api asks for 500m.');
    // With more CPU than a node has, a node with room for the memory wouldn't be enough.
    expect(at({ cpu: '5', memory: '7Gi' }, {}, ['a', '1']).waits[0]).toMatchObject({ help: 'Asking for less CPU and memory.', why: [{ words: 'is too small' }] });
    const other = (what: string, n: string): Parameters<typeof deployment>[1] => ({ pod: { containers: [{ name: 'api', resources: { requests: { [what]: n } } }] } });
    expect(at(other('nvidia.com/gpu', '2'), { 'nvidia.com/gpu': '1' }).waits[0]!.why[0]).toMatchObject({ words: 'has too little gpu', says: "a can't take it. It has 1 nvidia.com/gpu in all, and api asks for 2." });
    expect(at(other('nvidia.com/gpu', '2'), {}).waits[0]!.why[0]!.words).toBe('has no gpu');
    expect(says(at(other('ephemeral-storage', '20Gi'), { 'ephemeral-storage': '10Gi' }), 'a')).toBe('It has 10Gi ephemeral-storage in all, and api asks for 20Gi.');
  });

  it('counts sidecars, and what is asked for a whole pod, of the pods that are there', () => {
    const p = placed([...on(['a'], 'api'), node('a', undefined, { allocatable: { cpu: '2', memory: '4Gi' } })], [
      'a   shop    100m,100m   1Gi      300m     1Gi      <none>   <none>', 'a   other   5           8Gi      5        8Gi      500m     1Gi', '',
    ].join('\n'));
    expect([p.nodes[0]!.cpu, p.nodes[0]!.memory]).toEqual([0.5, 0.75]);
    expect(p.nodes[0]!.says).toBe('50% of the CPU and 75% of the memory of a is asked for. api runs on it, and a pod of another namespace.');
    // Nothing is on b yet, and what c has nobody has said.
    const [b, c] = placed([node('b'), { ...node('c'), status: {} }], full(['a', '1'])).nodes;
    expect([b!.cpu, b!.memory, c!.cpu]).toEqual([0, 0, undefined]);
    expect(placed([node('b', 'west')], full(['b', '1'], ['b', '500m'])).nodes[0]!.says).toBe('b is in the zone west. 78% of its CPU and 29% of its memory is asked for. Nothing of shop runs on it, only 2 pods of other namespaces.');
  });

  it('knows who may not be together', () => {
    const where = [node('a', 'west'), node('b', 'west'), node('c', 'east'), node('d')];
    const says = (pod: Json, more: Json[]): Record<string, string> => no(waiting({ pod }, where, more));
    expect(says(never(HOST, 'redis'), on(['a'], 'redis'))).toEqual({ a: 'runs redis' });
    expect(says(never(ZONE, 'redis'), on(['a'], 'redis'))).toEqual({ a: 'its zone runs redis', b: 'its zone runs redis' });
    // The other way around it counts too.
    expect(says({}, on(['c'], 'redis', { pod: never(HOST, 'api') }))).toEqual({ c: 'runs redis' });
    // Another namespace can have pods with that label, and this map doesn't have those.
    expect(says(never(HOST, 'redis', { namespaces: ['other'] }), on(['a'], 'redis'))).toEqual({});
    expect(says(never(HOST, 'redis', { namespaces: ['other', 'shop'] }), on(['a'], 'redis'))).toEqual({ a: 'runs redis' });
    expect(says(never(HOST, 'redis', { namespaceSelector: {} }), on(['a'], 'redis'))).toEqual({ a: 'runs redis' });
    expect(says(never(HOST, 'redis', { namespaceSelector: { matchLabels: { team: 'x' } } }), on(['a'], 'redis'))).toEqual({});
    const p = waiting({ pod: never(ZONE, 'redis') }, where, on(['a'], 'redis'));
    expect(p.waits[0]!.why[1]!.says).toBe("b can't take it. redis runs in its zone, west, and api never goes in the same zone.");
    expect(waiting({}, where, on(['c'], 'redis', { pod: never(HOST, 'api') })).waits[0]!.why[0]!.says).toBe("c can't take it. redis runs on it, and that never goes on the same node as api.");
    // Which namespaces that is about can be said by their labels too, and every namespace has its name for one.
    const space = { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'shop', labels: { team: 'x' } } };
    for (const matchLabels of [{ 'kubernetes.io/metadata.name': 'shop' }, { team: 'x' }]) expect(says(never(HOST, 'redis', { namespaceSelector: { matchLabels } }), [...on(['a'], 'redis'), space])).toEqual({ a: 'runs redis' });
    expect(says({}, on(['c'], 'redis', { pod: never(HOST, 'api', { namespaces: ['other'] }) }))).toEqual({});
    // Only where redis is, and not where anything is.
    expect(says({}, [...on(['c'], 'redis', { pod: never(HOST, 'api') }), ...on(['a'], 'web')])).toEqual({ c: 'runs redis' });
    // Two rules that come down to the same are one reason.
    expect(says({ affinity: { podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: HOST, labelSelector: like('redis') }, { topologyKey: HOST, labelSelector: { matchExpressions: [{ key: 'app', operator: 'In', values: ['redis'] }] } }] } } }, on(['a'], 'redis'))).toEqual({ a: 'runs redis' });
    const aisle = 'example.com/aisle', near = never(aisle, 'redis'), p2 = placed([...on([undefined], 'api', { pod: near }), ...on(['a'], 'redis'), node('a', undefined, { labels: { [aisle]: '4' } })]);
    expect([no(p2), rule(p2, 'api')]).toEqual([{ a: 'its aisle runs redis' }, 'never in an aisle with redis']);
    // Of another tenant, or of the same one.
    const of = (tenant: string, more: Json): Record<string, string> => no(placed([...on([undefined], 'api', { labels: { app: 'api', tenant: 'one' }, pod: never(HOST, 'redis', more) }), ...on(['a'], 'redis', { labels: { app: 'redis', tenant } }), node('a')]));
    const tenants = on(['a'], 'redis', { labels: { app: 'redis', tenant: 'one' } });
    expect(says(never(HOST, 'redis', { matchLabelKeys: ['tenant'] }), tenants)).toEqual({ a: 'runs redis' });
    expect([of('two', { mismatchLabelKeys: ['tenant'] }), of('one', { mismatchLabelKeys: ['tenant'] }), of('two', { matchLabelKeys: ['tenant'] }), of('two', { matchLabelKeys: ['nothing'] })]).toEqual([{ a: 'runs redis' }, {}, {}, { a: 'runs redis' }]);
    // Of an older version of itself it doesn't mind the pods, when it says so.
    const d = deployment('api', { replicas: 2, pod: never(HOST, 'api', { matchLabelKeys: ['pod-template-hash'] }) }), [old, fresh] = podsOf(d, ['a', undefined]) as [Json, Json];
    (fresh.metadata as { labels: Json }).labels = { app: 'api', 'pod-template-hash': '7d9c4' };
    expect(no(placed([d, old, fresh, node('a')]))).toEqual({});
  });

  it('knows who has to be together', () => {
    const where = [node('a', 'west'), node('b', 'west'), node('c', 'east')];
    const says = (pod: Json, more: Json[] = []): Record<string, string> => no(waiting({ pod }, where, more));
    expect(says(only(HOST, 'redis'), on(['a'], 'redis'))).toEqual({ b: 'has no redis', c: 'has no redis' });
    expect(says(only(ZONE, 'redis'), on(['a'], 'redis'))).toEqual({ c: 'its zone has no redis' });
    expect(says(only(HOST, 'redis'))).toEqual({ a: 'has no pods with app=redis', b: 'has no pods with app=redis', c: 'has no pods with app=redis' });
    // The first of its own kind can go anywhere.
    expect(says(only(HOST, 'api'))).toEqual({});
    for (const more of [{ namespaces: ['other'] }, { namespaces: ['shop', 'other'] }, { namespaceSelector: {} }]) expect(says(only(HOST, 'redis', more), on(['a'], 'redis'))).toEqual({});
    expect(says(only(HOST, 'redis', { namespaces: ['shop'] }), on(['a', 'a'], 'redis'))).toEqual({ b: 'has no redis', c: 'has no redis' });
    const zoned = waiting({ pod: only(ZONE, 'redis') }, [...where, node('d')], on(['a'], 'redis'));
    expect(no(zoned)).toEqual({ c: 'its zone has no redis', d: 'is in no zone' });
    expect(zoned.waits[0]!.why.map((w) => w.says)).toEqual(["c can't take it. There is no redis in its zone, east, and api only goes in a zone with that.", "d can't take it. There is no redis near it, because it is in no zone, and api only goes in a zone with that."]);
    expect(waiting({ pod: only(HOST, 'redis') }, where).waits[0]!.why[0]!.says).toBe("c can't take it. There are no pods with app=redis on it, and api only goes on a node with those.");
    expect(waiting({ pod: only(HOST, 'redis') }, where, on(['a'], 'redis')).waits[0]!.why[1]!.says).toBe("b can't take it. There is no redis on it, and api only goes on a node with that.");
  });

  it('knows when they are not spread evenly', () => {
    const where = [node('a', 'west'), node('b', 'west'), node('c', 'east'), node('d')];
    const says = (pod: Json, there: string[], nodes1 = where): Record<string, string> => no(placed([...on([...there, undefined], 'api', { pod }), ...nodes1]));
    expect(says(spread(ZONE), ['a'])).toEqual({ a: 'its zone has its share already', b: 'its zone has its share already', d: 'is in no zone' });
    expect(says(spread(HOST), ['a', 'b'])).toEqual({ a: 'has its share already', b: 'has its share already' });
    expect(says(spread(ZONE, { maxSkew: 2 }), ['a'])).toEqual({ d: 'is in no zone' });
    expect(says(spread(ZONE, { whenUnsatisfiable: 'ScheduleAnyway' }), ['a'])).toEqual({});
    // Zones it can't go to don't count, unless they are only shut by a taint.
    const [gone, shut] = [node('c', 'east', { labels: { disk: 'no' } }), node('c', 'east', { taints: [{ key: 'x', effect: 'NoSchedule' }] })];
    const west = { nodeSelector: { [ZONE]: 'west' } };
    expect(says({ ...spread(ZONE), ...west }, ['a'], [node('a', 'west'), gone])).toEqual({ c: "isn't in west" });
    expect(says(spread(ZONE), ['a'], [node('a', 'west'), shut])).toEqual({ a: 'its zone has its share already', c: 'is only for x' });
    expect(says(spread(ZONE, { nodeTaintsPolicy: 'Honor' }), ['a'], [node('a', 'west'), shut])).toEqual({ c: 'is only for x' });
    expect(says(spread(ZONE, { minDomains: 2 }), ['a'], [node('a', 'west')])).toEqual({ a: 'its zone has its share already' });
    expect(says(spread(ZONE), ['a'], [node('a', 'west')])).toEqual({});
    expect(says(spread(ZONE, { minDomains: 2, nodeTaintsPolicy: 'Honor' }), ['a'], [node('a', 'west'), shut])).toEqual({ a: 'its zone has its share already', c: 'is only for x' });
    expect(says({ ...spread(ZONE, { nodeAffinityPolicy: 'Ignore' }), ...west }, ['a'], [node('a', 'west'), node('c', 'east')])).toEqual({ a: 'its zone has its share already', c: "isn't in west" });
    // What counts is only on nodes that count, and it needn't be itself.
    const ssd = { labels: { disk: 'ssd' } };
    expect(says({ ...spread(ZONE), nodeSelector: { disk: 'ssd' } }, ['b'], [node('a', 'west', ssd), node('b', 'west'), node('c', 'east', ssd)])).toEqual({ b: 'has no disk=ssd' });
    expect(no(waiting({ pod: spread(ZONE, { labelSelector: like('web') }) }, where, on(['a'], 'web')))).toEqual({ d: 'is in no zone' });
    const uneven = (more: Json, there: string[], nodes1 = where): string => placed([...on([...there, undefined], 'api', { pod: spread(ZONE, more) }), ...nodes1]).waits[0]!.why.find((w) => w.node === 'Node/a')!.says;
    expect(uneven({}, ['a'])).toBe("a can't take it. They have to be spread over the zones, and west has 1 already while another has none.");
    expect(uneven({ minDomains: 2 }, ['a'], [node('a', 'west')])).toBe("a can't take it. They have to be spread over 2 zones or more, and west has 1 already.");
    const p = placed([...on(['a', 'b', 'c', undefined], 'api', { pod: spread(ZONE) }), ...where]);
    expect(p.waits[0]!.why[0]!.says).toBe("a can't take it. They have to be spread over the zones, and west has 2 already while another has 1.");
  });

  it('only wants to know about the disks of pods that wait', () => {
    const claim = (name: string): Json => plain('PersistentVolumeClaim', name, { spec: { volumeName: `pv-${name}` } });
    const has = (name: string, where: string | undefined): Json[] => on([where], name, { files: { '/data': { claim: name } } });
    expect(disksOfWaiting([...has('placed', 'a'), ...has('waits', undefined), ...has('new', undefined), claim('placed'), claim('waits'), claim('nobody'), plain('PersistentVolumeClaim', 'new')])).toEqual(['pv-waits']);
  });

  it('knows where a disk is, and which ports of a node are taken', () => {
    const disk = (zone: string): Json[] => [
      plain('PersistentVolumeClaim', 'files', { spec: { volumeName: 'pv-1' }, status: { phase: 'Bound' } }),
      { apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name: 'pv-1' }, spec: { nodeAffinity: { required: { nodeSelectorTerms: [{ matchExpressions: [{ key: ZONE, operator: 'In', values: [zone] }] }] } } } },
    ];
    const p = waiting({ files: { '/data': { claim: 'files' } } }, [node('a', 'west'), node('b', 'east')], disk('east'));
    expect(no(p)).toEqual({ a: "can't reach its disk" });
    // Whoever makes the disks has a label of its own for the zone.
    const zone = 'topology.gke.io/zone', [claim, volume] = disk('east') as [Json, Json];
    const gke = [claim, { ...volume, spec: { nodeAffinity: { required: { nodeSelectorTerms: [{ matchExpressions: [{ key: zone, operator: 'In', values: ['east'] }] }] } } } }];
    expect(waiting({ files: { '/data': { claim: 'files' } } }, [node('a', undefined, { labels: { [zone]: 'west' } })], gke).waits[0]).toMatchObject({ help: 'One more node in east.', why: [{ says: "a can't take it. Its disk files is in east." }] });
    expect(p.waits[0]!.why[0]!.says).toBe("a can't take it. Its disk files is in east.");
    const port = { ports: [{ containerPort: 8080, hostPort: 80 }] };
    expect(no(placed([...on(['a', undefined], 'api', port), node('a'), node('b')]))).toEqual({ a: 'uses port 80 already' });
    expect(placed([...on(['a', undefined], 'api', port), node('a')]).waits[0]).toMatchObject({ help: 'One more node, 1 pod instead of 2, or not asking for port 80 of a node.', why: [{ has: 'Deployment/api', says: "a can't take it. api-6c8f9-a uses port 80 of it already, and only one can." }] });
    const host = { port: 80, pod: { hostNetwork: true } };
    expect(no(placed([...on(['a'], 'edge', host), ...on([undefined], 'api', port), node('a')]))).toEqual({ a: 'uses port 80 already' });
    expect(no(placed([...on(['a'], 'edge', { ports: [{ containerPort: 80, hostPort: 80, protocol: 'UDP' }] }), ...on([undefined], 'api', port), node('a')]))).toEqual({});
  });
});

describe('what would help one that waits', () => {
  const help = (objects: Json[], load?: string | null): string | undefined => placed(objects, load).waits[0]!.help;

  it('names what keeps it off a node by itself, and not what only helps together with something else', () => {
    const api = (made: Parameters<typeof deployment>[1] = {}): Json[] => on([undefined], 'api', { cpu: '500m', memory: '64Mi', ...made });
    expect(help([...api(), node('a')], full(['a', '1900m']))).toBe('One more node or asking for less CPU.');
    expect(help([...api({ cpu: '5' }), node('a')], full())).toBe('Asking for less CPU.');
    expect(help([...api({ memory: '7Gi' }), node('a')], full(['a', '1']))).toBe('One more node or asking for less memory.');
    // How full it is doesn't matter when it is too small, so nobody has to know.
    expect(help([...api({ cpu: '5' }), node('a')], null)).toBe('Asking for less CPU.');
    // Always in the same words, and what is enough for one node is enough.
    expect(help([...api({ cpu: '1', memory: '8Gi' }), node('a')], full(['a', '1500m']))).toBe('Asking for less CPU and memory.');
    expect(help([...api({ cpu: '5', memory: '1Gi' }), node('a'), node('b', undefined, { allocatable: { memory: '512Mi' } })], full())).toBe('Asking for less CPU.');
    expect(help([...api(), node('a', undefined, { taints: [{ key: 'dedicated', value: 'x', effect: 'NoSchedule' }] })], full())).toBe('A toleration for dedicated=x.');
    expect(help([...api(), node('a', undefined, { spec: { unschedulable: true } })], full())).toBe('One more node or letting a take new pods again.');
    expect(help([...api({ pod: { nodeSelector: { disk: 'ssd' } } }), node('a'), node('b')], full())).toBe('The label disk=ssd on a node.');
    expect(help([...api({ pod: only(HOST, 'redis') }), node('a')], full())).toBe('A rule that says "rather" instead of "only".');
    // Without the taint it would still be too full, so neither of the two is enough.
    expect(help([...api(), node('a', undefined, { taints: [{ key: 'dedicated', value: 'x', effect: 'NoSchedule' }] })], full(['a', '1900m']))).toBeUndefined();
  });

  it('counts every node once, and starts with what most of them have', () => {
    const sum = (made: Parameters<typeof deployment>[1], where: Json[], more: Json[] = [], load?: string): string => waiting(made, where, more, load).waits[0]!.says.replace('No node takes it: ', '');
    const [a, b, c] = [node('a', 'east'), node('b', 'east'), node('c', 'east')], port = { ports: [{ containerPort: 8080, hostPort: 80 }] };
    expect(sum({ pod: { nodeSelector: { [ZONE]: 'west' } } }, [a, b])).toBe("both aren't in west.");
    expect(sum({}, [node('a', undefined, { spec: { unschedulable: true } }), node('b', undefined, { spec: { unschedulable: true } })])).toBe('both take no new pods.');
    expect(sum({ pod: never(HOST, 'redis') }, [a, b, c], on(['a', 'b', 'c'], 'redis'))).toBe('all 3 run redis.');
    expect(sum(port, [a, b], on(['a', 'b'], 'edge', port))).toBe('both use port 80 already.');
    expect(sum({ pod: { nodeSelector: { disk: 'ssd' } } }, [a, b])).toBe('both have no disk=ssd.');
    expect(sum({ pod: never(ZONE, 'redis') }, [a, b], on(['a'], 'redis'))).toBe('the zone of both runs redis.');
    expect(sum({ pod: never(ZONE, 'redis') }, [a, node('d', 'west', tainted('x'))], on(['a'], 'redis'))).toBe('the zone of a runs redis, and d is only for x.');
    const share = placed([...on(['a', 'b', undefined], 'api', { cpu: '500m', memory: '1Mi', pod: spread(HOST) }), a, b, c], full(['c', '1900m']));
    expect(share.waits[0]!.says).toBe('No node takes it: 2 have their share already, and c is too full.');
    expect(sum({ cpu: '500m' }, [node('a', undefined, { spec: { unschedulable: true } }), node('b'), node('c')], [], full(['b', '1900m'], ['c', '1900m']))).toBe('2 are too full, and a takes no new pods.');
    // On the node itself there is room for two reasons. The sentence has them all.
    const three = placed([...on(['a', undefined], 'api', { cpu: '500m', memory: '1Mi', pod: never(HOST, 'api') }), node('a', undefined, tainted('x'))], full(['a', '1900m'])).waits[0]!.why[0]!;
    expect([three.words, three.says]).toEqual(['is only for x and has one already', "a can't take it. It is only for x, and api has no toleration for that. It has api-6c8f9-a already, and never two of them go on one node. It has 30m CPU left, and api asks for 500m."]);
    expect(sum({}, ['t1', 't2', 't3', 't4', 't5'].map((key) => node(key.replace('t', 'n'), undefined, tainted(key))))).toBe('n1 is only for t1, n2 is only for t2, n3 is only for t3, and 2 more have something else.');
  });

  it('says which node to have one more of, when not every one would do', () => {
    const where = [node('small', undefined, { allocatable: { cpu: '250m' } }), node('big')];
    expect(help([...on([undefined], 'api', { cpu: '500m', memory: '1Gi' }), ...where], full(['big', '1900m']))).toBe('One more node like big or asking for less CPU.');
    // One more in the same zone is no help against a rule about zones.
    expect(help([...on(['a', undefined], 'api', { pod: never(ZONE, 'api') }), node('a', 'west'), node('b', 'west')])).toBe('1 pod instead of 2 or a rule that says "rather not" instead of "never".');
    expect(help([...on(['a', undefined], 'api', { pod: spread(ZONE) }), node('a', 'west'), node('c', 'east', tainted('x'))])).toBe('1 pod instead of 2, a toleration for x, or a rule that says "rather spread" instead of "spread".');
    expect(help([...on(['a', undefined], 'api', { cpu: '500m', memory: '1Mi', pod: spread(HOST) }), node('a'), node('b')], full(['b', '1900m']))).toBe('One more node, 1 pod instead of 2, a rule that says "rather spread" instead of "spread", or asking for less CPU.');
    // The disk is where b is, so one more like b says it all.
    const disk = [plain('PersistentVolumeClaim', 'files', { spec: { volumeName: 'pv-1' } }), { apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name: 'pv-1' }, spec: { nodeAffinity: { required: { nodeSelectorTerms: [asks(ZONE, 'In', 'east')] } } } }];
    expect(help([...on([undefined], 'api', { cpu: '500m', memory: '1Mi', files: { '/data': { claim: 'files' } } }), ...disk, node('a', 'west'), node('b', 'east')], full(['b', '1900m']))).toBe('One more node like b or asking for less CPU.');
    const five = ['t1', 't2', 't3', 't4', 't5'].map((key) => node(key, undefined, tainted(key)));
    expect(help([...on([undefined], 'api'), ...five])).toBe('A toleration for t1, a toleration for t2, a toleration for t3, or a toleration for t4.');
  });

  it('says how many do fit', () => {
    const where = [node('a'), node('b')], pod = never(HOST, 'api');
    expect(help([...on(['a', 'b', undefined, undefined], 'api', { pod }), ...where])).toBe('2 more nodes, 2 pods instead of 4, or a rule that says "rather not" instead of "never".');
    expect(placed([...on(['a', 'b', undefined, undefined], 'api', { pod }), ...where]).waits[0]!.says).toBe('No node takes them: both have one already.');
    // Three of these fit on a node.
    expect(help([...on([undefined, undefined, undefined, undefined], 'api', { cpu: '500m', memory: '1Mi' }), node('a')], full(['a', '1900m']))).toBe('2 more nodes or asking for less CPU.');
    // During an update the old ones are all there still.
    expect(help([...on(['a', 'b', undefined], 'api', { replicas: 2, pod }), ...where])).toBe('One more node or a rule that says "rather not" instead of "never".');
  });
});

describe('what is about where it runs', () => {
  it('says every kind of rule in the same few words', () => {
    const where = [node('a', 'west', { labels: { disk: 'ssd' } }), node('b', 'west'), node('c', 'east')];
    const of = (pod: Json, there: string[] = ['a', 'b'], more: Json[] = on(['a'], 'redis')): string | undefined => rule(placed([...on(there, 'api', { pod }), ...more, ...where]), 'api');
    expect(of(never(HOST, 'redis'), ['b'])).toBe('never on a node with redis');
    expect(of(never(ZONE, 'redis'), ['c'])).toBe('never in a zone with redis');
    expect(of(only(HOST, 'redis'), ['a'])).toBe('only on a node with redis');
    expect(of(rather('podAffinity', ZONE, 'redis'), ['a', 'c'])).toBe('rather in a zone with redis: 1 of 2 is');
    expect(of(rather('podAffinity', HOST, 'redis'), ['a', 'a'])).toBe('rather near redis: both are');
    expect(of(rather('podAntiAffinity', HOST, 'redis'), ['a', 'b', 'c'])).toBe('rather not near redis: 1 of 3 is');
    expect(of(rather('podAntiAffinity', HOST, 'api'), ['a', 'b'])).toBe('rather not two on a node');
    expect(of(rather('podAntiAffinity', HOST, 'api'), ['a', 'a', 'b'])).toBe('rather not two on a node: 2 of 3 share one');
    expect(of({ topologySpreadConstraints: [{ maxSkew: 1, topologyKey: ZONE, whenUnsatisfiable: 'ScheduleAnyway', labelSelector: like('api') }] }, ['a', 'b', 'b'])).toBe('rather spread over the zones: 3 and 0');
    expect(of({ topologySpreadConstraints: [{ maxSkew: 1, topologyKey: HOST, whenUnsatisfiable: 'DoNotSchedule', labelSelector: like('api') }] }, ['a', 'b'])).toBe('spread over the nodes: 1, 1 and 0');
    expect(of({ nodeSelector: { [ZONE]: 'west' } })).toBe('only in west');
    expect(of({ nodeSelector: { disk: 'ssd' } }, ['a'])).toBe('only on nodes with disk=ssd');
    expect(of({ affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'disk', operator: 'DoesNotExist' }] }] } } } }, ['b'])).toBe('only on nodes without disk');
    expect(of({ affinity: { nodeAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 1, preference: { matchExpressions: [{ key: 'disk', operator: 'In', values: ['ssd'] }] } }] } } })).toBe('rather on nodes with disk=ssd: 1 of 2 is');
    expect(of({ nodeName: 'a' }, ['a'])).toBe('only on a');
    expect(of(terms(asks(ZONE, 'NotIn', 'west')))).toBe('only outside west');
    expect(of(terms(asks(HOST, 'NotIn', 'a')))).toBe('only on others than a');
    expect(of(terms(asks('disk', 'In', 'ssd'), asks(ZONE, 'In', 'east')))).toBe('only on nodes with disk=ssd, or in east');
    expect(of({ nodeSelector: { [ZONE]: 'west', 'example.com/pool': 'big' } })).toBe('only in west, on nodes with pool=big');
    expect(of(never(HOST, 'mail', { namespaces: ['other'] }))).toBe('never on a node with pods with app=mail of another namespace');
    expect(of(never(HOST, 'mail'))).toBe('never on a node with pods with app=mail');
    expect(of(only(ZONE, 'api'))).toBe('only in a zone with the others of its own');
    // A rule can be about itself and about others.
    const both = { labelSelector: { matchExpressions: [{ key: 'app', operator: 'In', values: ['api', 'redis'] }] } };
    expect(of(never(HOST, '', both))).toBe('never two on a node, never on a node with redis');
    expect(of(rather('podAntiAffinity', HOST, '', both), ['a', 'b'])).toBe('rather not two on a node, rather not near redis: 1 of 2 is');
    expect(of(never(HOST, '', { labelSelector: { matchExpressions: [{ key: 'app', operator: 'NotIn', values: ['api'] }] } }), ['c'], ['r1', 'r2', 'r3', 'r4', 'r5'].flatMap((r) => on(['a'], r)))).toBe('never on a node with r1, r2, r3 and 2 more');
    // One is not a spread, and more than a few places are a range.
    const many = ['1', '2', '3', '4', '5'].map((n) => node(`n${n}`)), over = (there: string[]): string | undefined => rule(placed([...on(there, 'api', { pod: spread(HOST) }), ...many]), 'api');
    expect([over(['n1']), over(['n1', 'n2']), over(['n1', 'n2', 'n3', 'n4', 'n5'])]).toEqual(['spread over the nodes', 'spread over the nodes: 0 to 1 on each', 'spread over the nodes: 1 on each']);
    expect(rule(placed([...on([undefined, undefined], 'api', { pod: never(HOST, 'api') }), ...where]), 'api')).toBe('never two on a node');
  });

  it('takes the node of a pod that nobody made for where it is, and not for a rule', () => {
    const [pod] = podsOf(deployment('debug'), ['a']) as [Json], { ownerReferences: _, ...metadata } = pod.metadata as Json;
    expect(placed([{ ...pod, metadata }, node('a')]).runs[0]).toEqual({ id: 'Pod/debug-6c8f9-a', says: 'debug-6c8f9-a runs on a. It has no rules about where.' });
    // The same for a kind that nobody has read.
    expect(placed([{ ...pod, metadata: { ...metadata, ownerReferences: [{ kind: 'Rollout', name: 'debug', controller: true }] } }, node('a')]).runs[0]!.rule).toBeUndefined();
  });

  it('leaves out that it asks for Linux, when there is nothing else', () => {
    const linux = { nodeSelector: { 'kubernetes.io/os': 'linux' } }, has = (os: string): Json => ({ labels: { 'kubernetes.io/os': os } });
    expect(rule(placed([...on(['a'], 'api', { pod: linux }), node('a', undefined, has('linux'))]), 'api')).toBeUndefined();
    expect(rule(placed([...on(['a'], 'api', { pod: linux }), node('a', undefined, has('linux')), node('b', undefined, has('windows'))]), 'api')).toBe('only on nodes with os=linux');
    expect(rule(placed([...on(['a'], 'api', { pod: { nodeSelector: { disk: 'ssd' } } }), node('a', undefined, { labels: { disk: 'ssd' } })]), 'api')).toBe('only on nodes with disk=ssd');
  });

  it('says the same in a sentence, with where it runs in front', () => {
    const where = [node('a', 'west', { labels: { disk: 'ssd' } }), node('b', 'west'), node('c', 'east')];
    const tell = (pod: Json, there: (string | undefined)[], more: Json[] = on(['a'], 'redis')): string => placed([...on(there, 'api', { pod }), ...more, ...where]).runs[0]!.says;
    expect(tell({ nodeSelector: { 'example.com/pool': 'big' } }, [undefined])).toBe('The pod of api has no node yet. It only goes on nodes with example.com/pool=big.');
    expect(tell(terms(asks('disk', 'In', 'ssd'), asks('example.com/pool', 'Exists')), [undefined, undefined])).toBe('None of the 2 pods of api has a node yet. It only goes on nodes with disk=ssd, or on nodes with example.com/pool.');
    expect(tell(rather('podAntiAffinity', HOST, 'api'), ['a', 'a', 'b'])).toBe('api runs on a and b. Rather not two of them on one node, and 2 of 3 share one.');
    expect(tell(rather('podAntiAffinity', HOST, 'redis'), ['b', 'b', undefined, undefined])).toBe('api runs on b, and 2 pods wait. It would rather not be near redis.');
    expect(tell(rather('podAntiAffinity', ZONE, 'redis'), ['a', 'c'])).toBe('api runs on a and c. It would rather not be in a zone with redis, and 1 of 2 is.');
    expect(tell(rather('podAffinity', ZONE, 'mail'), ['a'])).toBe('api runs on a. It would rather be in a zone with pods with app=mail.');
    expect(tell(rather('podAffinity', HOST, 'redis'), [undefined])).toBe('The pod of api has no node yet. It would rather be near redis.');
    expect(tell(spread(ZONE), ['a'])).toBe('api runs on a. With more of them they would be spread over the zones.');
    expect(tell(only(HOST, 'redis'), ['a'])).toBe('api runs on a. It only goes on a node with redis.');
  });

  it('says who goes with whom, and whether that is a must', () => {
    const near = (pod: Json): unknown => placed([...on(['a'], 'api', { pod }), ...on(['a'], 'redis'), node('a', 'west')]).runs[0]!.near;
    expect([near(only(HOST, 'redis')), near(rather('podAffinity', HOST, 'redis')), near(rather('podAffinity', ZONE, 'redis')), near({})]).toEqual([[{ id: 'Deployment/redis', isMust: true }], [{ id: 'Deployment/redis' }], undefined, undefined]);
  });

  it('points at what would rather be somewhere else, and not at what is where it should be', () => {
    const where = [node('a', 'west', { labels: { disk: 'ssd' } }), node('b', 'west'), node('c', 'east')];
    const notes = (pod: Json, there: string[], nodes1 = where, read = READ): string[] => map([...on(there, 'api', { pod }), ...on(['a'], 'redis'), ...nodes1], null, read).notes.filter((n) => ['rather elsewhere', 'all on one node'].includes(n.is)).map((n) => `${n.id}: ${n.words}`);
    const ssd = { affinity: { nodeAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 1, preference: asks('disk', 'In', 'ssd') }] } } };
    expect([notes(ssd, ['a', 'b', 'c']), notes(ssd, ['a']), notes(ssd, ['a', 'b'], [], ['Pod'])]).toEqual([['Deployment/api: 2 pods of api would rather be on nodes with disk=ssd'], [], []]);
    expect([notes(rather('podAffinity', HOST, 'redis'), ['b', 'c']), notes(rather('podAffinity', HOST, 'redis'), ['a'])]).toEqual([['Deployment/api>Deployment/redis: 2 pods of api would rather be near redis'], []]);
    expect([notes(rather('podAntiAffinity', HOST, 'redis'), ['a', 'b']), notes(rather('podAntiAffinity', HOST, 'redis'), ['b'])]).toEqual([['Deployment/api>Deployment/redis: a pod of api would rather not be near redis'], []]);
    expect([notes(rather('podAntiAffinity', HOST, 'api'), ['b', 'b']), notes(rather('podAntiAffinity', HOST, 'api'), ['a', 'b'])]).toEqual([['Deployment/api: 2 pods of api share a node, and would rather not'], []]);
    // With one node there is nowhere else to be, and the same goes for a kind of node there is none of.
    expect(notes(rather('podAntiAffinity', HOST, 'api'), ['a', 'a'], [node('a'), node('b', undefined, tainted('x'))])).toEqual([]);
    expect(notes(rather('podAntiAffinity', HOST, 'api'), ['a', 'a', 'b'], [node('a'), node('b')])).toEqual([]);
    expect(notes(ssd, ['b', 'c'], where.slice(1))).toEqual([]);
    expect(map([...on(['b'], 'api', { pod: rather('podAffinity', HOST, 'redis') }), deployment('redis', { replicas: 0 }), ...where]).notes.filter((n) => n.is === 'rather elsewhere')).toEqual([]);
    const even = spread(ZONE, { whenUnsatisfiable: 'ScheduleAnyway' });
    expect([notes(even, ['a', 'b']), notes(even, ['a', 'c']), notes(spread(ZONE), ['a', 'b'])]).toEqual([['Deployment/api: api would rather be spread over the zones'], [], []]);
  });

  it('counts a node once when more than one pod of a DaemonSet waits', () => {
    // Normally each of them is tied to a node. Whoever made these didn't do that.
    const agent = workload('DaemonSet', 'agent', { cpu: '3' }), p = placed([agent, ...podsOf(agent, [undefined, undefined]), node('a'), node('b')]);
    expect(p.waits.map(({ says, why }) => [says, why.map((w) => w.node)])).toEqual([['No node takes them: both are too small.', ['Node/a', 'Node/b']]]);
  });

  it('knows that a DaemonSet has one on every node that takes it, and why one of those is missing', () => {
    const agent = workload('DaemonSet', 'agent', { cpu: '500m', memory: '64Mi' }), its = (name: string): Json => ({ affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchFields: [{ key: 'metadata.name', operator: 'In', values: [name] }] }] } } } });
    const [a, b] = podsOf(agent, ['a', undefined]) as [Json, Json];
    b.spec = { ...b.spec as Json, ...its('b') };
    const p = placed([{ ...agent, status: { desiredNumberScheduled: 2 } }, { ...a, spec: { ...a.spec as Json, ...its('a') } }, b, node('a'), node('b')], askedBy([], [['a', 'x', '1', '1Gi'], ['b', 'x', '1900m', '1Gi']]));
    expect(rule(p, 'agent')).toBe('one on every node that takes it: 1 of 2');
    expect(p.runs[0]).toMatchObject({ isKept: false, says: 'agent runs on a, and one pod waits. It has one on every node that takes it, and 1 of 2 so far.' });
    const every = placed([{ ...agent, status: { desiredNumberScheduled: 1 } }, a, node('a')]).runs[0]!;
    expect([every.rule, every.isKept]).toEqual(['one on every node that takes it', undefined]);
    // The pod that waits is for b, so the other nodes have nothing to do with it.
    expect(p.waits).toEqual([{ id: 'DaemonSet/agent', pods: ['agent-1'], bad: true, says: 'No node takes it: b is too full.', help: 'Asking for less CPU.', why: [{ node: 'Node/b', words: 'is too full', says: "b can't take it. It has 30m CPU left, and agent asks for 500m." }] }]);
    const c = { ...b, metadata: { ...b.metadata as Json, name: 'agent-2' }, spec: { ...b.spec as Json, ...its('c') } };
    const two = placed([agent, b, c, node('b'), node('c', undefined, tainted('x')), node('d')], full(['b', '1900m'])).waits[0]!;
    expect([two.pods, two.says, two.why.map((w) => w.node)]).toEqual([['agent-1', 'agent-2'], 'No node takes them: b is too full, and c is only for x.', ['Node/b', 'Node/c']]);
  });

  it('points at what is all on one node, when there are others it could go to', () => {
    const notes = (objects: Json[]): string[] => map(objects).notes.filter((n) => n.is === 'all on one node').map((n) => `${n.id}: ${n.words}`);
    expect(notes([...on(['a', 'a', 'a'], 'api'), ...on(['a', 'a'], 'web'), ...on(['a'], 'one'), ...on(['a', 'b'], 'two'), node('a'), node('b')])).toEqual(['Deployment/api>Node/a: all 3 pods of api are on a', 'Deployment/web>Node/a: both pods of web are on a']);
    expect(notes([...on(['a', 'a'], 'api'), node('a')])).toEqual([]);
    expect(notes([...on(['a', 'a'], 'api'), node('a'), node('b', undefined, { taints: [{ key: 'x', effect: 'NoSchedule' }] })])).toEqual([]);
    const ssd = { labels: { disk: 'ssd' } }, on1 = ['Deployment/api>Node/a: both pods of api are on a'];
    expect(notes([...on(['a', 'a'], 'api', { pod: { nodeSelector: { disk: 'ssd' } } }), node('a', undefined, ssd), node('b')])).toEqual([]);
    const either = terms(asks('disk', 'In', 'ssd'), asks('disk', 'In', 'nvme'));
    expect([notes([...on(['a', 'a'], 'api', { pod: either }), node('a', undefined, ssd), node('b')]), notes([...on(['a', 'a'], 'api', { pod: either }), node('a', undefined, ssd), node('b', undefined, ssd)])]).toEqual([[], on1]);
    // One that has to be where redis is has no choice, and what is meant to end needn't stay up.
    expect(notes([...on(['a', 'a'], 'api', { pod: only(HOST, 'redis') }), ...on(['a'], 'redis'), node('a'), node('b')])).toEqual([]);
    const job = { apiVersion: 'batch/v1', kind: 'Job', metadata: { name: 'load', namespace: 'shop' }, spec: { template: { metadata: { labels: { app: 'load' } }, spec: { containers: [] } } } };
    expect(notes([job, ...podsOf(job, ['a', 'a']), node('a'), node('b')])).toEqual([]);
  });

  it('leaves out what is done, and says what a pod without a node waits for', () => {
    const report = cronJob('report', '0 3 * * *'), job = { apiVersion: 'batch/v1', kind: 'Job', metadata: { name: 'report-1', namespace: 'shop', creationTimestamp: '2026-12-27T03:00:00Z', ownerReferences: [{ kind: 'CronJob', name: 'report', controller: true }] }, spec: { template: { spec: {} } }, status: {} };
    const [pod] = podsOf({ ...deployment('report'), kind: 'Job', metadata: { name: 'report-1', namespace: 'shop' } }, ['a'], { phase: 'Succeeded' });
    expect(placed([report, job, pod!, node('a')]).nodes[0]).toMatchObject({ on: [], says: 'Nothing of shop runs on a.' });
    // One that was made a moment ago, and one the cluster is making a node for.
    const [young] = podsOf(deployment('api'), [undefined]) as [Json];
    young.metadata = { ...young.metadata as Json, creationTimestamp: '2026-12-27T11:59:50Z' };
    expect(placed([deployment('api'), { ...young, status: { phase: 'Pending' } }, node('a')]).waits).toEqual([{ id: 'Deployment/api', pods: ['api-6c8f9-a'], bad: false, says: 'It waits for a node to be picked.', why: [] }]);
    const more = { apiVersion: 'v1', kind: 'Event', metadata: { name: 'e', namespace: 'shop' }, reason: 'TriggeredScaleUp', type: 'Normal', lastTimestamp: '2026-12-27T11:58:00Z', involvedObject: { kind: 'Pod', name: 'api-6c8f9-a', namespace: 'shop' } };
    const adding = map([...on([undefined], 'api', { cpu: '500m', memory: '64Mi' }), node('a'), more], askedBy([], [['a', 'x', '1900m', '1Gi']]));
    expect(adding.placement!.waits[0]).toMatchObject({ bad: false, says: 'It waits for a node, and the cluster is adding one. No node takes it now: a is too full.' });
    expect(adding.placement!.waits[0]!.help).toBeUndefined();
    expect(adding.notes.find((n) => n.is === 'a pod waits')).toEqual({ id: 'Deployment/api>nowhere', is: 'a pod waits', words: 'a pod of api waits for a node', bad: false });
  });

  it('says what else keeps it waiting', () => {
    const small = [node('a')], load = full(['a', '1900m']), made = { cpu: '500m', memory: '1Mi' };
    const wait = (pods: Json[], more: Json[] = small): { m: MapAnswer; wait: Placement['waits'][number]; note: string } => { const m = map([deployment('api', made), ...pods, ...more], load), n = m.notes.find((x) => x.is === 'a pod waits')!; return { m, wait: m.placement!.waits[0]!, note: `${n.words}, ${n.bad ? 'bad' : 'fine'}` }; };
    const [pod, other] = podsOf(deployment('api', made), [undefined, undefined]) as [Json, Json];
    const since = (at: string, more: Json): Json => ({ ...pod, status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', lastTransitionTime: at, ...more }] } });
    const event = (reason: string, message: string, at: string): Json => ({ apiVersion: 'v1', kind: 'Event', metadata: { name: 'e', namespace: 'shop' }, reason, message, type: 'Normal', lastTimestamp: at, involvedObject: { kind: 'Pod', name: 'api-6c8f9-a', namespace: 'shop' } });
    const [soon, long] = ['2026-12-27T11:59:30Z', '2026-12-27T11:40:00Z'];

    const held = wait([{ ...since(long, { reason: 'SchedulingGated' }), spec: { ...pod.spec as Json, schedulingGates: [{ name: 'example.com/quota' }] } }]);
    expect([held.wait, held.note]).toEqual([{ id: 'Deployment/api', pods: ['api-6c8f9-a'], bad: false, says: 'It is held back until something takes away the scheduling gate example.com/quota.', why: [] }, 'a pod of api waits for a node, fine']);
    // Fewer of them has nothing to do with that.
    const [there] = podsOf(deployment('api', made), ['a']) as [Json];
    expect(map([deployment('api', { ...made, replicas: 2 }), { ...there, metadata: { ...there.metadata as Json, name: 'api-there' } }, since(long, { reason: 'SchedulingGated' }), ...small], load).placement!.waits[0]!.help).toBeUndefined();
    const alone = wait([{ ...pod, status: { phase: 'Pending' } }]);
    expect([alone.wait.says, alone.note]).toEqual(['No scheduler has looked at it.', 'a pod of api waits for a node, bad']);
    const young = wait([since(soon, { reason: 'Unschedulable', message: '0/1 nodes are available: 1 Insufficient cpu.' })]);
    expect([young.wait.says, young.wait.help, young.note]).toEqual(['No node takes it: a is too full.', 'One more node or asking for less CPU.', 'a pod of api waits for a node, fine']);
    expect(wait([pod, event('NotTriggerScaleUp', "pod didn't trigger scale-up: 1 max node group size reached", soon)]).wait.says).toBe('No node takes it: a is too full. The cluster will not add one: 1 max node group size reached.');
    expect(wait([pod, event('TriggeredScaleUp', 'pod triggered scale-up', long)]).wait.says).toBe('The cluster was going to add a node 20m ago, and it is not there. No node takes it now: a is too full.');
    expect(wait([pod, event('TriggeredScaleUp', 'pod triggered scale-up', long)], []).wait.says).toMatch(/^The cluster was going to add a node 20m ago, and it is not there: 2 node\(s\) had/);

    const fresh = (of: Json): Json => ({ ...of, metadata: { ...of.metadata as Json, creationTimestamp: soon }, status: { phase: 'Pending' } });
    expect(wait([fresh(pod), fresh(other)]).wait.says).toBe('They wait for a node to be picked.');
    // The one that is worst off is the one to talk about.
    expect(wait([fresh(pod), other]).wait).toMatchObject({ bad: true, says: 'No node takes them: a is too full.' });
  });

  it('goes by what the scheduler says when it can\'t tell for every node', () => {
    // Another namespace can have what keeps it off b, and nobody here knows.
    const p = waiting({ pod: never(HOST, 'mail', { namespaces: ['other'] }) }, [node('a', undefined, tainted('x')), node('b')]);
    expect(p.waits[0]).toMatchObject({ says: "No node takes it: 2 node(s) had untolerated taint {dedicated: database}, 4 node(s) didn't match pod anti-affinity rules.", why: [{ node: 'Node/a' }] });
    expect(p.waits[0]!.help).toBeUndefined();
  });

  it('shows a node that is not in the list, and none of a list that is not complete', () => {
    const p = placed([...on(['a', 'gone', undefined], 'api', { pod: tainted('x') }), node('a', undefined, tainted('y'))]);
    expect([p.nodes.map((n) => n.name), Object.keys(no(p))]).toEqual([['a', 'gone'], ['a']]);
    expect(p.runs[0]!.isKept).toBeUndefined();
    const half = placed([...on(['b', undefined], 'api'), node('a', 'west'), node('b', 'west')], null, ['Pod']);
    expect([half.nodes.map((n) => [n.name, n.zone]), half.waits[0]!.why]).toEqual([[['b', undefined]], []]);
    // The name of a node is enough to see who is on the same one.
    expect(rule(placed(shop, null, ['Pod']), 'cart')).toBe('rather near redis: 1 of 2 is');
    expect(mapOf(shop, { namespace: 'shop', live: false, now: NOW, read: READ, placement: {} }).placement).toBeUndefined();
  });

  it('puts nodes in the order of their numbers, also without a zone', () => {
    const p = placed([...on(['n-10', 'n-2'], 'api'), node('n-10', 'b'), node('n-2', 'b'), node('n-1'), node('n-3', 'a')]);
    expect(p.nodes.map((n) => [n.zone, n.name])).toEqual([['a', 'n-3'], ['b', 'n-2'], ['b', 'n-10'], [undefined, 'n-1']]);
  });
});
