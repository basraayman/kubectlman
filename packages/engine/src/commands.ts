/**
 * Every command the bar offers, which is every one this app runs, each with an example to start from.
 *
 * What the cluster and its RBAC say about a type comes from `capabilities.ts`. This is the part that
 * no cluster knows: that a command exists at all, and which types kubectl itself takes it on.
 */
import { flagArity, freeze, parseCommand, readsManifest } from './command.js';
import { classify } from './gate.js';

type Command = {
  /** `rollout restart` is two words. */
  verb: string;
  example: string;
  /** The types kubectl takes it on, where that is a list inside kubectl and not something a cluster serves. */
  only?: readonly string[];
};

/** For a pod kubectl picks out of what these run. For a pod itself the cluster has the answer. */
const HAS_PODS = ['deployments', 'replicasets', 'statefulsets', 'daemonsets', 'jobs', 'services', 'replicationcontrollers'] as const;
const ROLLS = ['deployments', 'daemonsets', 'statefulsets'] as const;
const command = (verb: string, rest = '', only?: readonly string[]): Command =>
  ({ verb, example: `kubectl ${verb}${rest === '' ? '' : ` ${rest}`}`, ...(only && { only }) });

export const COMMANDS: readonly Command[] = [
  command('get', 'pods'),
  command('describe', 'deployment web'),
  command('logs', 'web-1 --tail=100', HAS_PODS),
  command('exec', '-it web-1 -- sh', HAS_PODS),
  command('attach', 'web-1', HAS_PODS),
  command('port-forward', 'service/web 8080:80', HAS_PODS),
  command('edit', 'deployment web'),
  command('delete', 'pod web-1'),
  command('scale', 'deployment web --replicas=3'),
  command('rollout status', 'deployment/web', ROLLS),
  command('rollout restart', 'deployment/web', ROLLS),
  command('rollout undo', 'deployment/web', ROLLS),
  command('rollout history', 'deployment/web', ROLLS),
  command('rollout pause', 'deployment/web', ['deployments']),
  command('rollout resume', 'deployment/web', ['deployments']),
  command('autoscale', 'deployment web --min=2 --max=5', ['deployments', 'replicasets', 'statefulsets', 'replicationcontrollers']),
  command('expose', 'deployment web --port=80', ['pods', 'services', 'deployments', 'replicasets', 'replicationcontrollers']),
  command('label', 'pod web-1 team=shop'),
  command('annotate', 'pod web-1 note=hello'),
  command('patch', `deployment web -p '{"spec":{"replicas":3}}'`),
  command('top', 'pods', ['pods', 'nodes']),
  command('wait', 'pod web-1 --for=condition=Ready'),
  command('explain', 'pods'),
  command('apply', '-f -'),
  command('create', '-f -'),
  command('replace', '-f -'),
  command('diff', '-f -'),
  command('events', '-n shop'),
  command('run', 'web --image=nginx'),
  command('debug', '-it web-1 --image=busybox'),
  command('cp', 'web-1:/etc/hosts /tmp/hosts'),
  command('set', 'image deployment/web web=nginx:1.29'),
  command('drain', 'node-1 --ignore-daemonsets'),
  command('cordon', 'node-1'),
  command('uncordon', 'node-1'),
  command('taint', 'nodes node-1 key=value:NoSchedule'),
  command('auth', 'can-i delete pods'),
  command('certificate', 'approve my-request'),
  command('kustomize', '/path/to/folder'),
  command('cluster-info'),
  command('api-resources'),
  command('api-versions'),
  command('version'),
];

/** The list as the page gets it: what is true of each comes from the parser and the gate. */
export function commandList(platform: NodeJS.Platform = process.platform): (Command & { fields: boolean; output: boolean; manifest: boolean; asks: boolean })[] {
  // On Windows every path has a colon in it, and `kubectl cp` reads what is before that as a pod.
  return COMMANDS.filter((c) => c.verb !== 'cp' || platform !== 'win32').map((c) => ({
    ...c,
    fields: parseCommand(`kubectl ${c.verb} pods`).kind === 'structured',
    output: flagArity('-o', c.verb) === 'value',
    manifest: readsManifest(freeze(c.example)),
    asks: classify(freeze(c.example), { plugins: [] }, platform).decision === 'confirm',
  }));
}
