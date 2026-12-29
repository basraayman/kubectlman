/**
 * Whether something that is not ready is on its way or stuck, and what it waits for, in words.
 *
 * kubectl's STATUS says `Pending` both for a pod whose node is being added and for one that no node will
 * ever take. The cluster does know: it is in the conditions of the object, in the state of its
 * containers, and in the events about it. This reads those the way somebody would who has to find out.
 *
 * To teach it another kind, add a function to `BY_KIND`. The rest falls back to the conditions that
 * most types have.
 */

export type Why = {
  /** `waiting` is for what can go either way, or needs something from outside. `ready` is news since the table. */
  state: 'starting' | 'waiting' | 'stuck' | 'failed' | 'stopping' | 'ready';
  words: string;
};

type Condition = { type: string; status: string; reason?: string; message?: string; lastTransitionTime?: string };
type Terminated = { exitCode?: number; reason?: string; message?: string; finishedAt?: string };
type Port = { port?: number; containerPort?: number; protocol?: string };
type Container = { name: string; restartPolicy?: string; ports?: Port[] };
type ContainerStatus = {
  name: string; ready?: boolean; started?: boolean; restartCount?: number; image?: string;
  state?: { waiting?: { reason?: string; message?: string }; running?: { startedAt?: string }; terminated?: Terminated };
  lastState?: { terminated?: Terminated };
};
export type KubeObject = {
  apiVersion?: string; kind?: string;
  metadata?: { name?: string; namespace?: string; uid?: string; creationTimestamp?: string; deletionTimestamp?: string; finalizers?: string[] };
  spec?: {
    nodeName?: string; schedulerName?: string; schedulingGates?: { name: string }[]; replicas?: number; type?: string;
    restartPolicy?: string; suspend?: boolean; ports?: Port[];
    containers?: Container[]; initContainers?: Container[]; template?: { spec?: { containers?: Container[]; initContainers?: Container[] } };
    selector?: { matchLabels?: Record<string, string>; matchExpressions?: { key: string; operator: string; values?: string[] }[] };
  };
  status?: {
    phase?: string; reason?: string; message?: string; conditions?: Condition[];
    initContainerStatuses?: ContainerStatus[]; containerStatuses?: ContainerStatus[];
    loadBalancer?: { ingress?: unknown[] };
  };
};
export type KubeEvent = {
  type?: string; reason?: string; message?: string;
  lastTimestamp?: string | null; eventTime?: string | null; series?: { lastObservedTime?: string } | null;
  involvedObject?: { kind?: string; name?: string; namespace?: string };
};
/** What there is to know about an object besides itself: the events of its namespace, and the pods it made. */
export type Around = { events: readonly KubeEvent[]; pods: readonly KubeObject[] };

type About = { object: KubeObject; events: readonly KubeEvent[]; pods: readonly KubeObject[]; all: readonly KubeEvent[]; now: number };

const MINUTE = 60_000;

const starting = (words: string): Why => ({ state: 'starting', words });
const waiting = (words: string): Why => ({ state: 'waiting', words });
const stuck = (words: string): Why => ({ state: 'stuck', words });

/** As kubectl writes one: `45s`, `12m`, `5h`, `3d`. */
function time(ms: number): string {
  const [s, m, h] = [ms / 1000, ms / MINUTE, ms / (60 * MINUTE)];
  return s < 120 ? `${String(Math.round(s))}s` : m < 180 ? `${String(Math.floor(m))}m` : h < 48 ? `${String(Math.floor(h))}h` : `${String(Math.floor(h / 24))}d`;
}

const when = (e: KubeEvent): number => Date.parse(e.series?.lastObservedTime ?? e.lastTimestamp ?? e.eventTime ?? '') || 0;
const conditionOf = (o: KubeObject, type: string): Condition | undefined => o.status?.conditions?.find((c) => c.type === type);

/** What fits on a line or two. The way there, through containerd and runc, is of no use to anybody. */
function short(message = ''): string {
  const all = message.trim().replace(/\s+/g, ' ');
  const words = all.slice(Math.max(0, all.indexOf('exec: "')));
  return words.length > 300 ? `${words.slice(0, 299)}…` : words;
}
const andWhy = (message?: string): string => (short(message) === '' ? '' : `: ${short(message)}`);

/** Without its digest when it has a tag as well: 64 characters nobody reads, in front of the words that count. */
const imageName = (image: string): string => image.replace(/(:[^:@/]+)?@(sha256:[0-9a-f]{12})[0-9a-f]*$/, (_, tag: string | undefined, digest: string) => tag ?? `@${digest}`);

/* ------------------------------------------------------------------ pods */

const endOf = ({ reason, exitCode }: Terminated): string => (reason === 'OOMKilled' ? 'ran out of memory' : `stopped with exit code ${String(exitCode)}`);

/**
 * What stands in the way of a container for as long as nobody does something about it.
 * @param again whether it is started again after it ended with this code
 */
function troubleWith(c: ContainerStatus, who: string, again: (exitCode: number | undefined) => boolean, events: readonly KubeEvent[]): Why | undefined {
  const { waiting: waits, terminated } = c.state ?? {};
  const reason = String(waits?.reason ?? '');
  if (/^(ErrImage|ImagePull|ImageInspect|InvalidImageName|RegistryUnavailable)/.test(reason)) {
    const { image = '' } = c;
    const said = [waits?.message, ...events.filter((e) => e.reason === 'Failed' && e.message?.includes(`"${image}"`)).map((e) => e.message)]
      .find((m) => m !== undefined && /: /.test(m));
    // Each program on the way there put its own words in front. The last ones are the reason.
    return stuck(`cannot get the image ${imageName(image)}${andWhy(said?.split(': ').at(-1))}`);
  }
  const last = terminated ?? (reason === 'CrashLoopBackOff' ? c.lastState?.terminated : undefined);
  if (/^(CreateContainer|RunContainer|PreStartHook|PostStartHook)/.test(reason)) return stuck(`${who}cannot be started${andWhy(waits?.message)}`);
  if (/^(StartError|ContainerCannotRun)$/.test(last?.reason ?? '')) return stuck(`${who}cannot be started${andWhy(last?.message)}`);
  if (last === undefined) return reason === 'CrashLoopBackOff' ? stuck(`${who}keeps stopping`) : undefined;
  if (last === terminated && !again(last.exitCode)) return last.exitCode === 0 ? undefined : stuck(`${who}${endOf(last)}, and is not started again`);
  const { restartCount: times = 0 } = c;
  const how = last.reason === 'OOMKilled' ? 'runs out of memory'
    : last.exitCode === 0 ? 'ends by itself, as if it is done,' : `stops with exit code ${String(last.exitCode)}`;
  const often = times === 0 ? '' : ` and was restarted ${times === 1 ? 'once' : `${String(times)} times`} so far`;
  return stuck(`${who}${often === '' ? how.replace(/,$/, '') : how.replace(/,?$/, ',')}${often}${andWhy(last.message?.trim().split('\n')[0])}`);
}

/** Nobody has given it a node yet. */
function unplaced({ object, events, now }: About): Why {
  const { spec = {}, metadata = {} } = object;
  const no = conditionOf(object, 'PodScheduled');
  const since = now - Date.parse(no?.lastTransitionTime ?? metadata.creationTimestamp ?? '');
  if (no?.reason === 'SchedulingGated') {
    return waiting(`held back until something takes away the scheduling gate ${(spec.schedulingGates ?? []).map((g) => g.name).join(', ')}`);
  }
  if (no === undefined) {
    const { schedulerName = 'default-scheduler' } = spec;
    return since < MINUTE ? starting('waits for a node to be picked')
      : stuck(`no scheduler has looked at it${schedulerName === 'default-scheduler' ? '' : `. It asks for one called ${schedulerName}`}`);
  }
  // `0/3 nodes are available: 3 Insufficient cpu. preemption: …`, and only the middle says something.
  const reasons = andWhy(no.message?.replace(/^\d+\/\d+ nodes are available: /, '').split(/\. (?:no new claims|preemption)/)[0]);
  // From the cluster autoscaler, which GKE, EKS and AKS have as well, and from Karpenter.
  const more = events.find((e) => /^(TriggeredScaleUp|Nominated|NotTriggerScaleUp|FailedScaleUp)$/.test(e.reason ?? ''));
  if (more?.reason === 'TriggeredScaleUp' || more?.reason === 'Nominated') {
    const long = now - when(more);
    // After so long the autoscaler itself no longer counts on it.
    return long < 15 * MINUTE ? starting('waits for a node, and the cluster is adding one')
      : stuck(`the cluster was going to add a node ${time(long)} ago, and it is not there${reasons}`);
  }
  if (more?.reason === 'FailedScaleUp') return stuck(`the cluster could not add a node${andWhy(more.message)}`);
  if (more !== undefined) return stuck(`no node can take it, and the cluster will not add one${andWhy(more.message?.replace(/^.*didn't trigger scale-up[^:]*:/, ''))}`);
  if (/^no nodes/.test(no.message ?? '')) return since < 5 * MINUTE ? waiting('the cluster has no nodes yet') : stuck('the cluster has no nodes');
  return since < MINUTE ? waiting(`no node can take it yet${reasons}`) : stuck(`no node can take it${reasons}`);
}

/** On its node, and its containers are not there yet. */
function gettingReady({ object, events, now }: About, image?: string): Why {
  const placed = Date.parse(conditionOf(object, 'PodScheduled')?.lastTransitionTime ?? object.metadata?.creationTimestamp ?? '');
  const [newest] = events.filter((e) => when(e) >= placed - 1000 && e.reason !== 'FailedScheduling' && (e.type === 'Warning' || e.reason === 'Pulling' || e.reason === 'Pulled'));
  if (newest?.type === 'Warning') {
    // A volume is often late for a pod that is new, and then it is there.
    return now - placed < 2 * MINUTE ? starting(`gets its image and volumes. The last try${andWhy(newest.message)}`) : stuck(short(newest.message));
  }
  if (newest?.reason !== 'Pulling') return starting('gets its image and volumes');
  const long = now - when(newest);
  return starting(`gets the image ${imageName(/"([^"]+)"/.exec(newest.message ?? '')?.[1] ?? image ?? '')}${long < 2 * MINUTE ? '' : `, for ${time(long)} so far`}`);
}

function pod(about: About): Why | undefined {
  const { object, events, now } = about;
  const { spec = {}, status = {} } = object;
  const first = status.initContainerStatuses ?? [];
  const rest = status.containerStatuses ?? [];
  if (status.phase === 'Succeeded') return undefined;
  if (status.phase === 'Failed') {
    const last = [...first, ...rest].map((c) => c.state?.terminated).find((t) => t !== undefined && t.exitCode !== 0);
    return { state: 'failed', words: short(status.message) || (last === undefined ? short(status.reason) || 'is over' : endOf(last)) };
  }
  if (spec.nodeName === undefined) return unplaced(about);

  const alone = (spec.containers?.length ?? 1) + (spec.initContainers?.length ?? 0) === 1;
  const { restartPolicy = 'Always' } = spec;
  for (const c of [...first, ...rest]) {
    const again = (exitCode?: number): boolean => (restartPolicy === 'Always' && rest.includes(c)) || (restartPolicy !== 'Never' && exitCode !== 0);
    const trouble = troubleWith(c, alone ? '' : `container ${c.name} `, again, events);
    if (trouble !== undefined) return trouble;
  }

  // These run one after the other, before the rest. A sidecar is one that stays.
  const stays = new Set((spec.initContainers ?? []).filter((c) => c.restartPolicy === 'Always').map((c) => c.name));
  const at = first.findIndex((c) => (stays.has(c.name) ? c.started !== true : c.state?.terminated === undefined));
  if (at !== -1 && first[at]!.state?.running !== undefined) {
    const long = now - Date.parse(first[at]!.state!.running!.startedAt ?? '');
    return starting(`${first[at]!.name} has to finish first (${String(at + 1)} of ${String(first.length)})${long < 2 * MINUTE ? '' : `, and has run for ${time(long)}`}`);
  }
  if (at !== -1 || rest.length === 0 || rest.some((c) => c.state?.waiting !== undefined)) return gettingReady(about, (first[at] ?? rest[0])?.image);

  const busy = rest.filter((c) => c.state?.running !== undefined);
  const unready = busy.filter((c) => c.ready !== true);
  if (unready.length > 0) {
    const long = now - Math.max(...unready.map((c) => Date.parse(c.state?.running?.startedAt ?? '') || 0));
    const probe = andWhy(events.find((e) => e.reason === 'Unhealthy')?.message);
    return long < 5 * MINUTE ? starting(`runs, and is not ready yet${probe}`) : stuck(`has run for ${time(long)} and is still not ready${probe}`);
  }
  const done = rest.filter((c) => c.state?.terminated !== undefined);
  if (done.length > 0) {
    const names = (all: ContainerStatus[]): string => all.map((c) => c.name).join(', ');
    // A Job is not done before the sidecar in its pod is, and that one may not know.
    return busy.length === 0 ? undefined : waiting(`for ${names(busy)} to stop. Done already: ${names(done)}`);
  }
  // Something else than its containers, which a load balancer can ask for.
  const ready = conditionOf(object, 'Ready');
  return ready?.status === 'False' ? waiting(short(ready.message)) : { state: 'ready', words: 'by now' };
}

/* ------------------------------------------------------------------ the rest */

/** What makes pods is as its worst pod is. */
function workload(about: About): Why | undefined {
  const { object, events, pods, all, now } = about;
  const over = conditionOf(object, 'Failed');
  if (over?.status === 'True') return { state: 'failed', words: short(over.message ?? over.reason) };
  const refused = conditionOf(object, 'ReplicaFailure');
  const no = refused?.status === 'True' ? refused.message : events.find((e) => e.reason === 'FailedCreate')?.message;

  const ways = pods.map((p) => ({ name: p.metadata?.name ?? '', way: explain(p, { events: all, pods: [] }, now) }))
    .filter(({ way }) => way !== undefined && way.state !== 'ready') as { name: string; way: Why }[];
  if (no !== undefined && ways.length === 0) return stuck(`cannot make its pods${andWhy(no.replace(/^.*? is forbidden: /, ''))}`);
  if (pods.length === 0 && object.spec?.suspend === true) return waiting('suspended, until somebody resumes it');
  if (ways.length === 0) return pods.length === 0 ? starting('its pods are being made') : undefined;
  const worst = ways.find(({ way }) => way.state === 'stuck') ?? ways.find(({ way }) => way.state === 'waiting') ?? ways[0]!;
  // Most of it goes on after the name of the pod, and some of it is about something else.
  const isAside = /^(no|the) | has to finish first /.test(worst.way.words);
  // Kubernetes stops waiting after ten minutes, unless the Deployment says otherwise.
  const state = conditionOf(object, 'Progressing')?.status === 'False' ? 'stuck' : worst.way.state;
  return {
    state,
    words: `${String(ways.length)} of ${String(pods.length)} ${pods.length === 1 ? 'pod' : 'pods'} ${ways.length === 1 ? 'is' : 'are'} not ready. ${worst.name}${isAside ? ':' : ''} ${worst.way.words}`,
  };
}

function node({ object, now }: About): Why | undefined {
  const ready = conditionOf(object, 'Ready');
  if (ready === undefined || ready.status === 'True') return undefined;
  if (ready.status === 'Unknown') return stuck(`nothing has been heard from it for ${time(now - Date.parse(ready.lastTransitionTime ?? ''))}`);
  const words = short(ready.message);
  return now - Date.parse(object.metadata?.creationTimestamp ?? '') < 5 * MINUTE ? starting(words) : stuck(words);
}

function claim({ object, events }: About): Why | undefined {
  if (object.status?.phase !== 'Pending') return undefined;
  const [newest] = events;
  if (newest?.reason === 'WaitForFirstConsumer') return waiting('for a pod that uses it');
  return newest?.type === 'Warning' || newest?.reason === 'FailedBinding' ? stuck(short(newest.message)) : starting('its disk is being made');
}

function service({ object, events, now }: About): Why | undefined {
  if (object.spec?.type !== 'LoadBalancer' || (object.status?.loadBalancer?.ingress ?? []).length > 0) return undefined;
  const [newest] = events;
  if (newest?.type === 'Warning') return stuck(short(newest.message));
  if (newest !== undefined) return starting('its load balancer is being made');
  const long = now - Date.parse(object.metadata?.creationTimestamp ?? '');
  return long < 2 * MINUTE ? waiting('has no address yet') : stuck(`has no address after ${time(long)}, and nothing says that it is working on one`);
}

/** Deleted, and still there. For a pod the time in it is when it has to be gone, and for the rest when somebody asked. */
function leaving({ object, now }: About): Why {
  const { deletionTimestamp = '', finalizers = [] } = object.metadata!;
  const late = now - Date.parse(deletionTimestamp);
  if (late < 0) return { state: 'stopping', words: `has ${time(-late)} left to stop` };
  if (late < MINUTE) return { state: 'stopping', words: 'is about to be gone' };
  // A namespace says what is left in it.
  const left = object.status?.conditions?.find((c) => c.status === 'True' && c.message)?.message;
  const waitsFor = object.kind === 'Namespace' && left !== undefined ? `. ${short(left)}` : finalizers.length > 0 ? `. It waits for ${finalizers.join(', ')}` : '';
  return stuck(`should have been gone ${time(late)} ago${waitsFor}`);
}

/** Most types say whether they are ready in a condition, and why not. */
function anything({ object, events, now }: About): Why | undefined {
  const no = ['Ready', 'Available', 'Healthy', 'Synced', 'Programmed', 'Accepted', 'ScalingActive', 'AbleToScale'].map((type) => conditionOf(object, type))
    .find((c) => c?.status === 'False' && c.reason !== 'ScalingDisabled');
  const words = short(no?.message || events.find((e) => e.type === 'Warning')?.message || no?.reason);
  if (no === undefined || words === '') return undefined;
  return now - Date.parse(no.lastTransitionTime ?? '') < 5 * MINUTE ? waiting(words) : stuck(words);
}

const BY_KIND: Record<string, (about: About) => Why | undefined> = {
  Pod: pod, Deployment: workload, ReplicaSet: workload, StatefulSet: workload, DaemonSet: workload, Job: workload,
  Node: node, PersistentVolumeClaim: claim, Service: service,
};

function explain(object: KubeObject, { events, pods }: Around, now: number): Why | undefined {
  const { name, namespace, deletionTimestamp } = object.metadata ?? {};
  const own = events
    .filter(({ involvedObject: o }) => o?.name === name && o?.kind === object.kind && (namespace === undefined || o?.namespace === namespace))
    .sort((a, b) => when(b) - when(a));
  const about: About = { object, events: own, pods, all: events, now };
  return deletionTimestamp !== undefined ? leaving(about) : (BY_KIND[object.kind ?? ''] ?? anything)(about);
}

/** The kinds that are explained by their pods, which somebody has to read for `Around.pods`. */
export const hasPods = (object: KubeObject): boolean => BY_KIND[object.kind ?? ''] === workload;

/** Undefined for something that is as it should be, and for what this cannot make out. */
export function why(object: KubeObject, around: Around, now: number): Why | undefined {
  try {
    return explain(object, around, now);
  } catch {
    // The types above are what Kubernetes writes. An answer that isn't like that has no words in it.
    return undefined;
  }
}
