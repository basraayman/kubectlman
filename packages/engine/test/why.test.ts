import { describe, expect, it } from 'vitest';
import { why, type Around, type KubeObject } from '../src/why.js';

/*
  What kubelets, schedulers and autoscalers really say: copied from docker-desktop and from a GKE
  cluster that was starting, on 26 December 2026, and cut down to what is read here.
*/
const NOW = Date.parse('2026-12-26T18:00:00Z');
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

type Status = Record<string, unknown>;
const container = (state: object, more: Status = {}): Status => ({ name: 'app', ready: false, restartCount: 0, image: 'nginx:1.29', state, ...more });
const pod = (status: Status, { minutes = 1, spec = {}, metadata = {} }: { minutes?: number; spec?: Status; metadata?: Status } = {}): KubeObject => ({
  apiVersion: 'v1', kind: 'Pod',
  metadata: { name: 'web', namespace: 'shop', uid: 'u1', creationTimestamp: ago(minutes), ...metadata },
  spec: { nodeName: 'n1', schedulerName: 'default-scheduler', containers: [{ name: 'app' }], ...spec },
  status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'True', lastTransitionTime: ago(minutes) }], ...status },
} as KubeObject);
const unplaced = (message: string, minutes: number, reason = 'Unschedulable'): KubeObject => pod(
  { conditions: [{ type: 'PodScheduled', status: 'False', reason, message, lastTransitionTime: ago(minutes) }] }, { minutes, spec: { nodeName: undefined } },
);
const event = (reason: string, message: string, { minutes = 0.5, type = 'Normal', kind = 'Pod', name = 'web' } = {}): Around['events'][number] => ({
  type, reason, message, lastTimestamp: ago(minutes), involvedObject: { kind, name, namespace: 'shop' },
});
const warning = (reason: string, message: string, more = {}): Around['events'][number] => event(reason, message, { type: 'Warning', ...more });

const say = (object: object, events: Around['events'] = [], pods: KubeObject[] = []): string | undefined => {
  const it_ = why(object as KubeObject, { events, pods }, NOW);
  return it_ && `${it_.state}: ${it_.words}`;
};

describe('a pod without a node', () => {
  const FULL = '0/3 nodes are available: 3 Insufficient cpu. no new claims to deallocate, preemption: 0/3 nodes are available: 3 Preemption is not helpful for scheduling.';
  const NONE = 'no nodes available to schedule pods';

  it('is starting when the cluster is adding one, for as long as that takes', () => {
    const adding = event('TriggeredScaleUp', 'pod triggered scale-up: [{https://…/gk3-1 0->1 (max: 1000)}]', { minutes: 3 });
    expect(say(unplaced(NONE, 4), [adding])).toBe('starting: waits for a node, and the cluster is adding one');
    // Karpenter has words of its own for it.
    expect(say(unplaced(FULL, 4), [event('Nominated', 'Pod should schedule on: nodeclaim/default-x7')])).toMatch(/^starting: .*adding one/);
  });

  it('is stuck when that one does not come', () => {
    const long = event('TriggeredScaleUp', 'pod triggered scale-up', { minutes: 40 });
    expect(say(unplaced(FULL, 41), [long])).toBe('stuck: the cluster was going to add a node 40m ago, and it is not there: 3 Insufficient cpu');
  });

  it('is stuck when it stays too big for every one there is', () => {
    expect(say(unplaced(FULL, 0.5))).toBe('waiting: no node can take it yet: 3 Insufficient cpu');
    expect(say(unplaced(FULL, 5))).toBe('stuck: no node can take it: 3 Insufficient cpu');
    expect(say(unplaced('0/1 nodes are available: 1 node(s) had untolerated taint {gpu: true}. preemption: …', 5)))
      .toBe('stuck: no node can take it: 1 node(s) had untolerated taint {gpu: true}');
  });

  it('is stuck when the autoscaler says that it will not help, also after it tried', () => {
    const tried = event('TriggeredScaleUp', 'pod triggered scale-up', { minutes: 9 });
    const no = event('NotTriggerScaleUp', "pod didn't trigger scale-up: 1 max node group size reached", { minutes: 1 });
    expect(say(unplaced(FULL, 0.5), [no])).toBe('stuck: no node can take it, and the cluster will not add one: 1 max node group size reached');
    expect(say(unplaced(FULL, 10), [no, tried])).toMatch(/^stuck: .*will not add one/);
    const older = event('NotTriggerScaleUp', "pod didn't trigger scale-up (it wouldn't fit if a new node is added): 2 Insufficient cpu");
    expect(say(unplaced(FULL, 0.5), [older])).toBe('stuck: no node can take it, and the cluster will not add one: 2 Insufficient cpu');
    expect(say(unplaced(FULL, 10), [tried, warning('FailedScaleUp', 'Node scale up in zones europe-west4-a failed: GCE quota exceeded.')]))
      .toBe('stuck: the cluster could not add a node: Node scale up in zones europe-west4-a failed: GCE quota exceeded.');
  });

  it('says so when the cluster has no nodes at all, which takes a new one a few minutes', () => {
    expect(say(unplaced(NONE, 3))).toBe('waiting: the cluster has no nodes yet');
    expect(say(unplaced(NONE, 30))).toBe('stuck: the cluster has no nodes');
  });

  it('is waiting when somebody holds it back on purpose', () => {
    const held = unplaced('Scheduling is blocked due to non-empty scheduling gates', 60, 'SchedulingGated');
    held.spec!.schedulingGates = [{ name: 'example.com/quota' }];
    expect(say(held)).toBe('waiting: held back until something takes away the scheduling gate example.com/quota');
  });

  it('names the scheduler that does not come', () => {
    const nobody = (schedulerName: string, minutes: number): KubeObject => pod({ conditions: [] }, { minutes, spec: { nodeName: undefined, schedulerName } });
    expect(say(nobody('default-scheduler', 0.1))).toBe('starting: waits for a node to be picked');
    expect(say(nobody('not-there', 5))).toBe('stuck: no scheduler has looked at it. It asks for one called not-there');
    expect(say(nobody('default-scheduler', 5))).toBe('stuck: no scheduler has looked at it');
  });
});

describe('a pod on its node', () => {
  const creating = container({ waiting: { reason: 'ContainerCreating' } });

  it('is starting while it gets its image and volumes', () => {
    expect(say(pod({ containerStatuses: [creating] }))).toBe('starting: gets its image and volumes');
    const pulling = event('Pulling', 'Pulling image "nginx:1.29"', { minutes: 0.5 });
    expect(say(pod({ containerStatuses: [creating] }), [pulling])).toBe('starting: gets the image nginx:1.29');
    expect(say(pod({ containerStatuses: [creating] }, { minutes: 12 }), [{ ...pulling, lastTimestamp: ago(12) }])).toBe('starting: gets the image nginx:1.29, for 12m so far');
    // That one is there. It is about something else now.
    expect(say(pod({ containerStatuses: [creating] }), [pulling, event('Pulled', 'Successfully pulled image "nginx:1.29" in 2s', { minutes: 0.2 })])).toBe('starting: gets its image and volumes');
  });

  it('leaves the digest out of the name of an image, which nobody reads', () => {
    const digest = `@sha256:${'9f51677f'.repeat(8)}`;
    expect(say(pod({ containerStatuses: [creating] }), [event('Pulling', `Pulling image "gcr.io/daemon:v36${digest}"`)])).toBe('starting: gets the image gcr.io/daemon:v36');
    const no = (image: string): KubeObject => pod({ containerStatuses: [container({ waiting: { reason: 'ErrImagePull', message: 'a: not found' } }, { image })] });
    expect(say(no(`gcr.io/daemon:v36${digest}`))).toBe('stuck: cannot get the image gcr.io/daemon:v36: not found');
    // Without a tag it is all there is to tell two apart.
    expect(say(no(`gcr.io/daemon${digest}`))).toBe('stuck: cannot get the image gcr.io/daemon@sha256:9f51677f9f51: not found');
  });

  it('is stuck when that goes on not working', () => {
    const mount = warning('FailedMount', 'MountVolume.SetUp failed for volume "cfg" : configmap "not-there" not found');
    expect(say(pod({ containerStatuses: [creating] }, { minutes: 1 }), [mount]))
      .toBe('starting: gets its image and volumes. The last try: MountVolume.SetUp failed for volume "cfg" : configmap "not-there" not found');
    expect(say(pod({ containerStatuses: [creating] }, { minutes: 5 }), [mount]))
      .toBe('stuck: MountVolume.SetUp failed for volume "cfg" : configmap "not-there" not found');
    // About the node it has by now, and events are written a moment later than they happen.
    const old = warning('FailedScheduling', '0/1 nodes are available: 1 node(s) had untolerated taint(s).', { minutes: 0.9 });
    expect(say(pod({ containerStatuses: [creating] }, { minutes: 1 }), [old])).toBe('starting: gets its image and volumes');
  });

  it('is stuck without its image, whatever the kubelet calls it, with the end of a long story', () => {
    const long = 'rpc error: code = NotFound desc = failed to pull and unpack image "docker.io/library/nginx:9": failed to resolve reference "docker.io/library/nginx:9": docker.io/library/nginx:9: not found';
    const no = (reason: string, message?: string): KubeObject => pod({ containerStatuses: [container({ waiting: { reason, ...(message && { message }) } }, { image: 'nginx:9' })] });
    const said = 'stuck: cannot get the image nginx:9: not found';
    expect(say(no('ErrImagePull', long))).toBe(said);
    expect(say(no('ImagePullBackOff', `Back-off pulling image "nginx:9": ErrImagePull: ${long}`))).toBe(said);
    // An older kubelet only says that it waits. The event knows why.
    expect(say(no('ImagePullBackOff', 'Back-off pulling image "nginx:9"'), [warning('Failed', `Failed to pull image "nginx:9": ${long}`)])).toBe(said);
    expect(say(no('ImagePullBackOff', 'Back-off pulling image "nginx:9"'))).toBe('stuck: cannot get the image nginx:9');
    expect(say(no('InvalidImageName', 'Failed to apply default image tag "nginx:9:9": couldn\'t parse image name "nginx:9:9": invalid reference format')))
      .toBe('stuck: cannot get the image nginx:9: invalid reference format');
  });

  it('is stuck when it cannot be started', () => {
    expect(say(pod({ containerStatuses: [container({ waiting: { reason: 'CreateContainerConfigError', message: 'secret "db" not found' } })] })))
      .toBe('stuck: cannot be started: secret "db" not found');
    const oci = 'failed to create containerd task: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: exec: "/no/such/program": stat /no/such/program: no such file or directory';
    const words = 'stuck: cannot be started: exec: "/no/such/program": stat /no/such/program: no such file or directory';
    expect(say(pod({ containerStatuses: [container({ waiting: { reason: 'RunContainerError', message: oci } })] }))).toBe(words);
    expect(say(pod({ containerStatuses: [container({ waiting: { reason: 'CrashLoopBackOff', message: 'back-off 20s' } }, {
      restartCount: 2, lastState: { terminated: { exitCode: 128, reason: 'StartError', message: oci } },
    })] }))).toBe(words);
  });

  it('is stuck when it keeps stopping, and says how it went the last time', () => {
    const stopped = (terminated: object, restartCount: number): KubeObject => pod({
      phase: 'Running', containerStatuses: [container({ waiting: { reason: 'CrashLoopBackOff', message: 'back-off 40s' } }, { restartCount, lastState: { terminated } })],
    });
    expect(say(stopped({ exitCode: 3, reason: 'Error' }, 5))).toBe('stuck: stops with exit code 3, and was restarted 5 times so far');
    expect(say(stopped({ exitCode: 137, reason: 'OOMKilled' }, 1))).toBe('stuck: runs out of memory, and was restarted once so far');
    expect(say(stopped({ exitCode: 0, reason: 'Completed' }, 4))).toBe('stuck: ends by itself, as if it is done, and was restarted 4 times so far');
    expect(say(stopped({ exitCode: 1, reason: 'Error', message: 'no database at db:5432\nbye\n' }, 1))).toBe('stuck: stops with exit code 1, and was restarted once so far: no database at db:5432');
    expect(say(pod({ phase: 'Running', containerStatuses: [container({ terminated: { exitCode: 0, reason: 'Completed' } }, { restartCount: 2 })] }))).toBe('stuck: ends by itself, as if it is done, and was restarted 2 times so far');
    // In the moment between two tries.
    expect(say(pod({ phase: 'Running', containerStatuses: [container({ terminated: { exitCode: 3, reason: 'Error' } })] }))).toBe('stuck: stops with exit code 3');
  });

  it('names the container when there are more', () => {
    const two = { spec: { nodeName: 'n1', containers: [{ name: 'app' }, { name: 'proxy' }] } };
    expect(say(pod({ phase: 'Running', containerStatuses: [
      container({ running: { startedAt: ago(1) } }, { ready: true }),
      container({ waiting: { reason: 'CrashLoopBackOff' } }, { name: 'proxy', restartCount: 2, lastState: { terminated: { exitCode: 1 } } }),
    ] }, two))).toBe('stuck: container proxy stops with exit code 1, and was restarted 2 times so far');
  });

  it('is starting while something else has to finish first', () => {
    const init = (minutes: number): KubeObject => pod({
      initContainerStatuses: [
        container({ terminated: { exitCode: 0, reason: 'Completed' } }, { name: 'first', ready: true }),
        container({ running: { startedAt: ago(minutes) } }, { name: 'wait-for-db', started: true }),
      ],
      containerStatuses: [container({ waiting: { reason: 'PodInitializing' } })],
    }, { minutes, spec: { nodeName: 'n1', initContainers: [{ name: 'first' }, { name: 'wait-for-db' }], containers: [{ name: 'app' }] } });
    expect(say(init(0.2))).toBe('starting: wait-for-db has to finish first (2 of 2)');
    expect(say(init(12))).toBe('starting: wait-for-db has to finish first (2 of 2), and has run for 12m');
  });

  it('does not wait for a sidecar, which never finishes', () => {
    expect(say(pod({
      initContainerStatuses: [container({ running: { startedAt: ago(1) } }, { name: 'mesh', started: true, ready: true })],
      containerStatuses: [container({ waiting: { reason: 'PodInitializing' } })],
    }, { spec: { nodeName: 'n1', initContainers: [{ name: 'mesh', restartPolicy: 'Always' }], containers: [{ name: 'app' }] } }))).toBe('starting: gets its image and volumes');
  });

  it('is stuck when it runs for minutes and is still not ready', () => {
    const runs = (minutes: number): KubeObject => pod({ phase: 'Running', containerStatuses: [container({ running: { startedAt: ago(minutes) } })] }, { minutes });
    const probe = warning('Unhealthy', 'Readiness probe failed: HTTP probe failed with statuscode: 503');
    expect(say(runs(0.5))).toBe('starting: runs, and is not ready yet');
    expect(say(runs(0.5), [probe])).toBe('starting: runs, and is not ready yet: Readiness probe failed: HTTP probe failed with statuscode: 503');
    expect(say(runs(12), [probe])).toBe('stuck: has run for 12m and is still not ready: Readiness probe failed: HTTP probe failed with statuscode: 503');
  });

  it('waits for its other container, when only one of the two is done', () => {
    const two = (restartPolicy: string, exitCode = 0): KubeObject => pod({ phase: 'Running', conditions: [{ type: 'PodScheduled', status: 'True' }, { type: 'Ready', status: 'False', message: 'containers with unready status: [app]' }], containerStatuses: [
      container({ terminated: { exitCode, reason: 'Completed' } }), container({ running: { startedAt: ago(600) } }, { name: 'proxy', ready: true }),
    ] }, { spec: { nodeName: 'n1', restartPolicy, containers: [{ name: 'app' }, { name: 'proxy' }] } });
    expect(say(two('Never'))).toBe('waiting: for proxy to stop. Done already: app');
    expect(say(two('OnFailure'))).toBe('waiting: for proxy to stop. Done already: app');
    expect(say(two('Never', 1))).toBe('stuck: container app stopped with exit code 1, and is not started again');
  });

  it('is ready by now, when it was not a moment ago', () => {
    expect(say(pod({ phase: 'Running', conditions: [{ type: 'PodScheduled', status: 'True' }, { type: 'Ready', status: 'True' }], containerStatuses: [container({ running: { startedAt: ago(1) } }, { ready: true })] })))
      .toBe('ready: by now');
  });

  it('can wait for something outside of it', () => {
    expect(say(pod({ phase: 'Running', conditions: [
      { type: 'PodScheduled', status: 'True' }, { type: 'ContainersReady', status: 'True' },
      { type: 'Ready', status: 'False', reason: 'ReadinessGatesNotReady', message: 'corresponding condition of pod readiness gate "target-health" does not exist.' },
    ], containerStatuses: [container({ running: { startedAt: ago(1) } }, { ready: true })] })))
      .toBe('waiting: corresponding condition of pod readiness gate "target-health" does not exist.');
  });

  it('that is over says why', () => {
    expect(say(pod({ phase: 'Failed', reason: 'Evicted', message: 'The node was low on resource: memory.' }))).toBe('failed: The node was low on resource: memory.');
    expect(say(pod({ phase: 'Failed', containerStatuses: [container({ terminated: { exitCode: 2, reason: 'Error' } })] }))).toBe('failed: stopped with exit code 2');
    expect(say(pod({ phase: 'Succeeded' }))).toBeUndefined();
  });
});

describe('something that goes away', () => {
  const leaving = (minutes: number, more: Status = {}): KubeObject => pod({ phase: 'Running' }, { metadata: { deletionTimestamp: ago(minutes), ...more } });

  it('gets its time, and is stuck after that', () => {
    expect(say(leaving(-0.5))).toBe('stopping: has 30s left to stop');
    expect(say(leaving(0.3))).toBe('stopping: is about to be gone');
    expect(say(leaving(12))).toBe('stuck: should have been gone 12m ago');
    expect(say(leaving(12, { finalizers: ['example.com/disk'] }))).toBe('stuck: should have been gone 12m ago. It waits for example.com/disk');
  });

  it('can be a namespace, which says what is left in it', () => {
    const conditions = [
      { type: 'NamespaceDeletionDiscoveryFailure', status: 'False', message: 'All resources successfully discovered' },
      { type: 'NamespaceFinalizersRemaining', status: 'True', message: 'Some content in the namespace has finalizers remaining: example.com/disk in 1 resource instances' },
    ];
    expect(say({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'old', deletionTimestamp: ago(12) }, spec: { finalizers: ['kubernetes'] }, status: { phase: 'Terminating', conditions } }))
      .toBe('stuck: should have been gone 12m ago. Some content in the namespace has finalizers remaining: example.com/disk in 1 resource instances');
  });
});

describe('what makes pods', () => {
  const deployment = (status: Status, spec: Status = {}): KubeObject => ({
    apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'shop', creationTimestamp: ago(5) }, spec: { replicas: 3, ...spec }, status,
  });
  const named = (name: string, p: KubeObject): KubeObject => ({ ...p, metadata: { ...p.metadata, name } });
  const stuck = named('web-b', pod({ containerStatuses: [container({ waiting: { reason: 'ErrImagePull', message: 'a: b: not found' } })] }));
  const starting = named('web-a', pod({ containerStatuses: [container({ waiting: { reason: 'ContainerCreating' } })] }));
  const fine = named('web-c', pod({ phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }], containerStatuses: [container({ running: { startedAt: ago(1) } }, { ready: true })] }));

  it('is as its worst pod is', () => {
    expect(say(deployment({ readyReplicas: 1 }), [], [starting, stuck, fine])).toBe('stuck: 2 of 3 pods are not ready. web-b cannot get the image nginx:1.29: not found');
    expect(say(deployment({ readyReplicas: 1 }), [], [starting, fine])).toBe('starting: 1 of 2 pods is not ready. web-a gets its image and volumes');
  });

  it('names the pod in a way that reads well whatever comes after it', () => {
    const waits = named('web-d', unplaced('0/3 nodes are available: 3 Insufficient cpu. preemption: …', 5));
    expect(say(deployment({}), [], [waits])).toBe('stuck: 1 of 1 pod is not ready. web-d: no node can take it: 3 Insufficient cpu');
    const first = named('web-e', pod({ initContainerStatuses: [{ name: 'wait-for-db', ready: false, state: { running: { startedAt: ago(0.1) } } }], containerStatuses: [] }, { spec: { initContainers: [{ name: 'wait-for-db' }] } }));
    expect(say(deployment({}), [], [first])).toBe('starting: 1 of 1 pod is not ready. web-e: wait-for-db has to finish first (1 of 1)');
  });

  it('says that it may not make them', () => {
    const quota = 'pods "web-7d4-x" is forbidden: exceeded quota: small, requested: pods=1, used: pods=2, limited: pods=2';
    expect(say(deployment({ conditions: [{ type: 'ReplicaFailure', status: 'True', reason: 'FailedCreate', message: quota }] }), [], [fine]))
      .toBe('stuck: cannot make its pods: exceeded quota: small, requested: pods=1, used: pods=2, limited: pods=2');
    // A Job has no condition for it, only an event.
    const job = { apiVersion: 'batch/v1', kind: 'Job', metadata: { name: 'gives-up', namespace: 'shop' }, spec: {}, status: { ready: 0 } };
    expect(say(job, [warning('FailedCreate', `Error creating: ${quota}`, { kind: 'Job', name: 'gives-up' })])).toMatch(/^stuck: cannot make its pods: exceeded quota: small/);
  });

  it('has none while somebody holds it back', () => {
    const job = (spec: Status) => ({ apiVersion: 'batch/v1', kind: 'Job', metadata: { name: 'j', namespace: 'shop' }, spec, status: {} });
    expect(say(job({ suspend: true }))).toBe('waiting: suspended, until somebody resumes it');
    expect(say(job({}))).toBe('starting: its pods are being made');
  });

  it('is starting before it has made any', () => {
    expect(say(deployment({}))).toBe('starting: its pods are being made');
  });

  it('is stuck when Kubernetes gave up waiting for it, even if its pods look as if they start', () => {
    const conditions = [{ type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded', message: 'ReplicaSet "web-1" has timed out progressing.' }];
    expect(say(deployment({ conditions }), [], [starting])).toBe('stuck: 1 of 1 pod is not ready. web-a gets its image and volumes');
  });

  it('can have failed for good', () => {
    const conditions = [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' }];
    expect(say({ apiVersion: 'batch/v1', kind: 'Job', metadata: { name: 'j' }, status: { conditions } })).toBe('failed: Job has reached the specified backoff limit');
  });
});

describe('the rest of what a cluster has', () => {
  it('has a node that starts, and one that nobody hears of', () => {
    const node = (ready: object, minutes: number): object => ({ apiVersion: 'v1', kind: 'Node', metadata: { name: 'n1', creationTimestamp: ago(minutes) }, status: { conditions: [{ type: 'Ready', lastTransitionTime: ago(minutes), ...ready }] } });
    const cni = 'container runtime network not ready: NetworkReady=false reason:NetworkPluginNotReady message:Network plugin returns error: cni plugin not initialized';
    expect(say(node({ status: 'False', reason: 'KubeletNotReady', message: cni }, 1))).toBe(`starting: ${cni}`);
    expect(say(node({ status: 'False', reason: 'KubeletNotReady', message: cni }, 20))).toBe(`stuck: ${cni}`);
    expect(say(node({ status: 'Unknown', reason: 'NodeStatusUnknown', message: 'Kubelet stopped posting node status.' }, 20))).toBe('stuck: nothing has been heard from it for 20m');
  });

  it('has a claim for a disk', () => {
    const claim: KubeObject = { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'data', namespace: 'shop', creationTimestamp: ago(9) }, status: { phase: 'Pending' } };
    const about = { kind: 'PersistentVolumeClaim', name: 'data' };
    expect(say(claim, [event('WaitForFirstConsumer', 'waiting for first consumer to be created before binding', about)])).toBe('waiting: for a pod that uses it');
    expect(say(claim, [event('ExternalProvisioning', 'Waiting for a volume to be created …', about)])).toBe('starting: its disk is being made');
    expect(say(claim, [warning('ProvisioningFailed', 'storageclass.storage.k8s.io "not-there" not found', about)])).toBe('stuck: storageclass.storage.k8s.io "not-there" not found');
  });

  it('has a load balancer without an address', () => {
    const service = (minutes: number): KubeObject => ({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'web', namespace: 'shop', creationTimestamp: ago(minutes) }, spec: { type: 'LoadBalancer' }, status: { loadBalancer: {} } });
    const about = { kind: 'Service', name: 'web' };
    expect(say(service(1), [event('EnsuringLoadBalancer', 'Ensuring load balancer', about)])).toBe('starting: its load balancer is being made');
    expect(say(service(1), [warning('SyncLoadBalancerFailed', 'Error syncing load balancer: quota', about)])).toBe('stuck: Error syncing load balancer: quota');
    expect(say(service(1))).toBe('waiting: has no address yet');
    expect(say(service(30))).toBe('stuck: has no address after 30m, and nothing says that it is working on one');
  });

  it('has types nobody here knows, which mostly say themselves what they wait for', () => {
    const cert = (minutes: number): KubeObject => ({
      apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: { name: 'web', namespace: 'shop' },
      status: { conditions: [{ type: 'Issuing', status: 'True' }, { type: 'Ready', status: 'False', reason: 'DoesNotExist', message: 'Issuing certificate as Secret does not exist', lastTransitionTime: ago(minutes) }] },
    });
    expect(say(cert(1))).toBe('waiting: Issuing certificate as Secret does not exist');
    expect(say(cert(30))).toBe('stuck: Issuing certificate as Secret does not exist');
    expect(say({ apiVersion: 'v1', kind: 'Thing', metadata: { name: 'x' } })).toBeUndefined();
    // Scaled to nothing on purpose, and then there is nothing to scale by.
    expect(say({ apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', metadata: { name: 'off' }, status: { conditions: [
      { type: 'ScalingActive', status: 'False', reason: 'ScalingDisabled', message: 'scaling is disabled since the replica count of the target is zero', lastTransitionTime: ago(9) },
    ] } })).toBeUndefined();
    expect(say({ apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', metadata: { name: 'web' }, status: { conditions: [
      { type: 'AbleToScale', status: 'True' }, { type: 'ScalingActive', status: 'False', reason: 'FailedGetResourceMetric', message: 'failed to get cpu utilization: missing request for cpu', lastTransitionTime: ago(9) },
    ] } })).toBe('stuck: failed to get cpu utilization: missing request for cpu');
  });
});

it('says nothing about an answer it cannot read, instead of falling over it', () => {
  for (const status of [null, 7, { conditions: 'none' }, { conditions: [null] }, { containerStatuses: [{ state: { waiting: { reason: 7 } } }] }]) {
    expect(why({ kind: 'Pod', metadata: { name: 'x' }, spec: { nodeName: 'n' }, status } as unknown as KubeObject, { events: [], pods: [] }, NOW)?.state).not.toBe('stuck');
  }
});
