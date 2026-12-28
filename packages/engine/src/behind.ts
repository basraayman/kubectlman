/** What is behind an object in a table: which pods are its own, and how to get at what runs in them. */

import net from 'node:net';
import type { KubeObject } from './why.js';

export type Behind = {
  /** Its pods, the way kubectl takes a selector. Empty for what has none, or doesn't say which. */
  selector: string;
  /** Where it listens, as far as kubectl can forward that: only TCP. */
  ports: number[];
  /** The container that has logs from before a restart, of a pod that has several. */
  restarted?: string;
  /** What runs in it, when that is more than one. An init container that goes on is one like the others. */
  containers?: Container[];
};
/** `is` only of a pod: `ended` has logs, also when it's about to start again, and `waiting` never ran. */
type Container = { name: string; init?: true; is?: 'running' | 'waiting' | 'ended' };

/** These have the labels right there. The others have them in `matchLabels`, with more to choose by next to it. */
const ONLY_LABELS = ['Service', 'ReplicationController'];

export function selectorOf({ kind = '', spec }: KubeObject): string {
  const selector = spec?.selector ?? {};
  const { matchLabels = {}, matchExpressions = [] } = ONLY_LABELS.includes(kind) ? { matchLabels: selector as Record<string, string> } : selector;
  return [
    ...Object.entries(matchLabels).map(([key, value]) => `${key}=${value}`),
    ...matchExpressions.map(({ key, operator, values = [] }) => (operator === 'Exists' ? key
      : operator === 'DoesNotExist' ? `!${key}` : `${key} ${operator.toLowerCase()} (${values.join(',')})`)),
  ].join(',');
}

function portsOf({ spec }: KubeObject): number[] {
  const { ports = [], containers = [], initContainers = [] } = { ...spec, ...spec?.template?.spec };
  const running = [...containers, ...initContainers.filter((c) => c.restartPolicy === 'Always')];
  const all = [...ports, ...running.flatMap((c) => c.ports ?? [])];
  return [...new Set(all.filter((p) => (p.protocol ?? 'TCP') === 'TCP').map((p) => p.port ?? p.containerPort ?? 0))];
}

function restartedIn({ spec, status }: KubeObject): string | undefined {
  if ([...spec?.containers ?? [], ...spec?.initContainers ?? []].length < 2) return undefined;
  const ended = (c: { lastState?: { terminated?: { finishedAt?: string } } }): string => c.lastState?.terminated?.finishedAt ?? '';
  const [last] = [...status?.containerStatuses ?? [], ...status?.initContainerStatuses ?? []].sort((a, b) => ended(b).localeCompare(ended(a)));
  return last !== undefined && ended(last) !== '' ? last.name : undefined;
}

function containersOf({ kind, spec, status }: KubeObject): Container[] {
  const { containers = [], initContainers = [] } = { ...spec, ...spec?.template?.spec };
  const said = [...status?.containerStatuses ?? [], ...status?.initContainerStatuses ?? []];
  const stateOf = (name: string): Container['is'] => {
    const { state, lastState } = said.find((c) => c.name === name) ?? {};
    return state?.running ? 'running' : state?.terminated ?? lastState?.terminated ? 'ended' : 'waiting';
  };
  return [...containers.map(({ name }) => ({ name })), ...initContainers.map(({ name, restartPolicy }) => ({ name, ...(restartPolicy !== 'Always' && { init: true as const }) }))]
    .map((c) => ({ ...c, ...(kind === 'Pod' && { is: stateOf(c.name) }) }));
}

export function behind(object: KubeObject): Behind {
  const restarted = restartedIn(object), containers = containersOf(object);
  return { selector: selectorOf(object), ports: portsOf(object), ...(restarted !== undefined && { restarted }), ...(containers.length > 1 && { containers }) };
}

/**
 * Whether nothing listens there. It knocks instead of trying to listen, because on a Mac two programs can
 * have one port: kubectl would get it, and whatever was there before would be gone from `localhost`.
 */
const nobodyAt = (port: number): Promise<boolean> => new Promise((resolve) => {
  const knock = net.connect({ port, host: 'localhost', timeout: 500 });
  const is = (free: boolean) => (): void => { knock.destroy(); resolve(free); };
  knock.once('connect', is(false)).once('timeout', is(true)).once('error', is(true));
});

/**
 * The port on this computer to forward this one from: the same, and 8000 further for one that only root may
 * have. Or the next that nobody uses. 0 when there is none close by, and then kubectl picks one.
 */
export async function localPort(port: number, taken: ReadonlySet<number>, isFree = nobodyAt): Promise<number> {
  const first = port < 1024 ? 8000 + port : port;
  for (let at = first; at < first + 20 && at < 65536; at++) if (!taken.has(at) && await isFree(at)) return at;
  return 0;
}
